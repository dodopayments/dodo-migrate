/**
 * The shared shape of every provider E2E: guard -> seed -> run the CLI -> verify Dodo -> run again -> nothing new ->
 * cleanup. Each provider file only supplies its seeder, argv, filter and expectations.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PROVIDERS, RUN, envKey, ensureSafe, trace, providerKey, providerKeyName, writeEvidence, EVIDENCE_DIR, type Provider } from './env';
import { cleanupDodo, counts, e2eBrandId, snapshot, type RunFilter, type Snapshot } from './dodo';
import { builtCommands, commandFlags, runCli } from './run';
import { Checks } from './checks';

export type ProviderE2E<S> = {
    provider: Provider;
    /** Flags the CLI must accept before the run is meaningful (confirmed via `<provider> --help`) */
    requiredFlags: string[];
    /** A reason to skip this provider entirely, or null */
    skipReason?: () => Promise<string | null>;
    /** Creates the fixtures, recording each id on `into` as soon as it exists so a failed seed is still cleaned up */
    seed: (into: Partial<S>) => Promise<void>;
    /** Provider argv; the suite appends --dodo-api-key, --mode test_mode and --dodo-brand-id */
    argv: (seed: S) => string[];
    filter: (seed: S) => RunFilter;
    verify: (seed: S, snap: Snapshot, checks: Checks) => void | Promise<void>;
    /** Deletes/archives provider fixtures where the API allows it; returns errors (never throws) */
    cleanupProvider: (seed: Partial<S>) => Promise<string[]>;
};

const dodoArgs = (brandId: string): string[] => ['--dodo-api-key', envKey('DODO_KEY'), '--mode', 'test_mode', '--dodo-brand-id', brandId];

const STEPS = 3;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)));
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type Outcome = { status: 'pass' | 'fail' | 'skip'; reason: string };
const results = ((globalThis as any).__e2eResults ??= new Map<Provider, Outcome>()) as Map<Provider, Outcome>;

function summarize(): void {
    if (results.size < PROVIDERS.length) return;
    const lines = PROVIDERS.map((p) => `${p.padEnd(13)} ${results.get(p)!.status.toUpperCase().padEnd(5)} ${results.get(p)!.reason}`);
    const text = [`E2E run ${RUN} - evidence: ${EVIDENCE_DIR}`, ...lines].join('\n');
    console.log(`\n${text}\n`);
    writeEvidence('SUMMARY.txt', text);
    const everySkipped = [...results.values()].every((r) => r.status === 'skip');
    if (everySkipped && process.env.E2E_ALLOW_SKIP !== '1') {
        process.exitCode = 1;
        throw new Error('Every provider was skipped; set E2E_ALLOW_SKIP=1 to allow an all-skipped run');
    }
}

export function providerE2E<S>(def: ProviderE2E<S>): void {
    const { provider } = def;
    const state: { skip?: string; brandId?: string; seed?: S; partial: Partial<S>; failed: string[]; completed: number; firstCounts?: Record<string, number> } = { failed: [], partial: {}, completed: 0 };
    let skipPrinted = false;
    const skipped = (): boolean => {
        if (state.skip && !skipPrinted) console.log(`SKIPPED: ${provider}: ${state.skip}`);
        skipPrinted ||= Boolean(state.skip);
        return Boolean(state.skip);
    };
    const step = (name: string, timeoutMs: number, body: () => Promise<void>) =>
        test(`${provider}: ${name}`, async () => {
            if (skipped()) return;
            if (state.seed === undefined && name !== 'seed fixtures') throw new Error(`not run: seeding failed (${state.failed[0]})`);
            trace(provider, `step start: ${name}`);
            try {
                await withTimeout(body(), timeoutMs, `${name} took longer than ${timeoutMs / 1000}s`);
                state.completed++;
                trace(provider, `step done: ${name}`);
            } catch (error) {
                trace(provider, `step failed: ${name}: ${(error as Error).message.slice(0, 300)}`);
                state.failed.push(`${name}: ${(error as Error).message.split('\n')[0].slice(0, 400)}`);
                throw error;
            }
        });

    describe(`${provider} live sandbox E2E (${RUN})`, () => {
        beforeAll(async () => {
            await ensureSafe();
            if (!providerKey(provider)) {
                state.skip = `${providerKeyName(provider)} is not set`;
                return;
            }
            if (!(await builtCommands()).includes(provider)) {
                state.skip = `${provider} command not built yet`;
                return;
            }
            const flags = await commandFlags(provider);
            const missing = def.requiredFlags.filter((flag) => !flags.includes(flag));
            if (missing.length > 0) console.warn(`WARNING: ${provider} CLI does not list --${missing.join(', --')} (expected until the parallel provider work is merged)`);
            state.skip = (await def.skipReason?.()) ?? undefined;
            if (!state.skip) state.brandId = await e2eBrandId();
        });

        step('seed fixtures', 8 * 60_000, async () => {
            try {
                await def.seed(state.partial);
            } finally {
                writeEvidence(`${provider}-seed.json`, state.partial);
            }
            state.seed = state.partial as S;
        });

        step('first run migrates the fixtures', 12 * 60_000, async () => {
            const result = await runCli(provider, [...def.argv(state.seed!), ...dodoArgs(state.brandId!)], 1);
            const snap = await snapshot(state.brandId!, def.filter(state.seed!));
            state.firstCounts = counts(snap);
            writeEvidence(`${provider}-dodo-after-run1.json`, { counts: state.firstCounts, ...snap });
            const checks = new Checks(provider);
            checks.equal('CLI exit code (run 1)', result.code, 0);
            await def.verify(state.seed!, snap, checks);
            checks.finish(`${provider}-checks.json`);
        });

        step('second run creates nothing new', 12 * 60_000, async () => {
            const result = await runCli(provider, [...def.argv(state.seed!), ...dodoArgs(state.brandId!)], 2);
            const after = counts(await snapshot(state.brandId!, def.filter(state.seed!)));
            writeEvidence(`${provider}-dodo-after-run2.json`, { before: state.firstCounts, after });
            if (result.code !== 0) throw new Error(`CLI exit code (run 2) ${result.code}`);
            if (JSON.stringify(after) !== JSON.stringify(state.firstCounts)) throw new Error(`re-run changed Dodo counts: ${JSON.stringify(state.firstCounts)} -> ${JSON.stringify(after)}`);
            expect(after).toEqual(state.firstCounts!);
        });

        afterAll(async () => {
            if (Object.keys(state.partial).length > 0) {
                const dodoCleanup = state.seed && state.brandId
                    ? await cleanupDodo(state.brandId, def.filter(state.seed)).catch((e) => ({ errors: [String(e)] }))
                    : { skipped: 'seeding failed before the CLI ran' };
                const providerErrors = await def.cleanupProvider(state.partial).catch((e) => [String(e)]);
                writeEvidence(`${provider}-cleanup.json`, { dodo: dodoCleanup, provider: { errors: providerErrors } });
            }
            const outcome: Outcome = state.skip
                ? { status: 'skip', reason: state.skip }
                : state.failed.length > 0 || state.completed < STEPS
                  ? { status: 'fail', reason: state.failed.join(' | ') || `only ${state.completed}/${STEPS} steps completed (a step hung or timed out)` }
                  : { status: 'pass', reason: '' };
            results.set(provider, outcome);
            summarize();
        });
    });
}
