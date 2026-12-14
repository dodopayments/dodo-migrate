/**
 * Live sandbox E2E environment: keys from .env (Bun loads it automatically), the run id, redaction and the safety guards.
 *
 * The guards run once per `bun run test:e2e` for every provider that has a key. Any guard failure aborts the whole run
 * (process exit), so nothing ever runs against a live Dodo account or a production provider account.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DodoPayments from 'dodopayments';

export const PROVIDERS = ['stripe', 'paddle', 'polar', 'creem', 'lemonsqueezy', 'waffo'] as const;
export type Provider = (typeof PROVIDERS)[number];

const KEY_ENV = {
    stripe: 'STRIPE_KEY',
    paddle: 'PADDLE_KEY',
    polar: 'POLAR_KEY',
    creem: 'CREEM_KEY',
    lemonsqueezy: 'LEMONSQUEEZY_KEY',
    waffo: 'WAFFO_PRIVATE_KEY',
} as const satisfies Record<Provider, string>;

const ALL_KEY_NAMES = ['DODO_KEY', 'WAFFO_MERCHANT_ID', ...Object.values(KEY_ENV)] as const;

/** The value of an env key, trimmed; empty string when unset. */
export function envKey(name: string): string {
    return (process.env[name] ?? '').trim();
}

export function providerKey(provider: Provider): string {
    return envKey(KEY_ENV[provider]);
}

export function providerKeyName(provider: Provider): string {
    return KEY_ENV[provider];
}

/** Run id shared by every spec of one `bun test` process: 'E' + 6 base36 chars, uppercased (codes like `${RUN}L3` stay ≤16). */
const runEnv = process.env.E2E_RUN ?? `E${Date.now().toString(36).slice(-6).toUpperCase()}`;
process.env.E2E_RUN = runEnv;
export const RUN = runEnv;
export const RUN_LOWER = RUN.toLowerCase();

/** Customer email for this run, on a real domain (Polar and Creem reject example.com). */
export function runEmail(tag: string): string {
    return `ayush+${RUN_LOWER}-${tag}@dodopayments.com`;
}

export const REPO_ROOT = join(import.meta.dir, '..', '..');
export const EVIDENCE_DIR = join(REPO_ROOT, '.omo', 'evidence', 'e2e', RUN);
mkdirSync(EVIDENCE_DIR, { recursive: true });

const SECRET_PATTERN = /\b(sk_test_|rk_test_|sk_live_|rk_live_|pdl_sdbx_|pdl_live_|creem_test_|creem_live_|dodo_test_|polar_oat_|polar_pat_|eyJ0eXAi)[A-Za-z0-9_.\-]+/g;
/** RSA private keys (Waffo): PEM blocks and bare base64 DER */
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|\bMII[A-Za-z0-9+/=]{20,}/g;

/** Replaces every configured key value (and anything shaped like a known key) with <redacted>. */
export function redact(text: string): string {
    let out = text;
    for (const name of ALL_KEY_NAMES) {
        const value = envKey(name);
        if (value.length >= 8) out = out.split(value).join('<redacted>');
    }
    return out.replace(SECRET_PATTERN, '<redacted>').replace(PRIVATE_KEY_PATTERN, '<redacted>');
}

/** Writes a redacted evidence file under .omo/evidence/e2e/<RUN>/ and returns its path. */
export function writeEvidence(fileName: string, content: string | object): string {
    const path = join(EVIDENCE_DIR, fileName);
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    writeFileSync(path, redact(text));
    return path;
}

/** Appends a timestamped progress line to `<name>-trace.txt`, so a hung step still shows how far it got. */
export function trace(name: string, message: string): void {
    appendFileSync(join(EVIDENCE_DIR, `${name}-trace.txt`), redact(`${new Date().toISOString()} ${message}\n`));
}

function abort(reason: string): never {
    const line = `E2E ABORT (safety guard): ${reason}`;
    console.error(line);
    writeEvidence('ABORT.txt', line);
    process.exit(1);
}

async function status(url: string, init: RequestInit): Promise<number> {
    const response = await fetch(url, init);
    return response.status;
}

async function guardDodo(): Promise<void> {
    const key = envKey('DODO_KEY');
    if (!key) abort('DODO_KEY is missing; the E2E run needs the Dodo test-mode key');
    const client = new DodoPayments({ bearerToken: key, environment: 'test_mode' });
    try {
        await client.brands.list();
    } catch (error: any) {
        abort(`Dodo brands.list failed against test_mode (${error?.status ?? error?.message}); the key is not a test-mode key`);
    }
}

async function guardPolar(key: string): Promise<void> {
    const auth = { headers: { Authorization: `Bearer ${key}` } };
    const production = await status('https://api.polar.sh/v1/organizations/', auth);
    if (production !== 401) abort(`Polar token answered ${production} on production (expected 401); refusing to run`);
    const sandbox = await status('https://sandbox-api.polar.sh/v1/organizations/', auth);
    if (sandbox !== 200) abort(`Polar token answered ${sandbox} on sandbox (expected 200)`);
}

async function guardLemonSqueezy(key: string): Promise<void> {
    for (const path of ['/products', '/variants', '/discounts', '/license-keys', '/customers']) {
        const response = await fetch(`https://api.lemonsqueezy.com/v1${path}?page[size]=100`, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/vnd.api+json' },
        });
        if (!response.ok) abort(`Lemon Squeezy ${path} answered ${response.status}`);
        assertLemonSqueezyTestMode((await response.json()) as any, path);
    }
}

/** Every Lemon Squeezy resource the E2E reads must be a test-mode resource. */
export function assertLemonSqueezyTestMode(body: { data?: unknown }, label: string): void {
    const items = Array.isArray(body.data) ? body.data : body.data ? [body.data] : [];
    for (const item of items as any[]) {
        if (item?.attributes && 'test_mode' in item.attributes && item.attributes.test_mode !== true) {
            abort(`Lemon Squeezy ${label}: ${item.type} ${item.id} is not a test-mode resource`);
        }
    }
}

const PREFIX_GUARDS: Partial<Record<Provider, RegExp>> = {
    stripe: /^(sk|rk)_test_/,
    paddle: /^pdl_sdbx_/,
    creem: /^creem_test_/,
};

/**
 * Waffo keys don't reveal their environment, so the run needs WAFFO_KEY_ENV=test, and the merchant's API keys (the
 * GraphQL `apiKeys` query) must all be test keys: then the one signing these requests is a test key too.
 */
async function guardWaffo(): Promise<void> {
    if (envKey('WAFFO_KEY_ENV') !== 'test') abort('WAFFO_KEY_ENV must be "test" for the Waffo E2E');
    if (!envKey('WAFFO_MERCHANT_ID') || !envKey('WAFFO_E2E_STORE_ID')) return; // reported as a skip by the spec
    const { waffoGraphql } = await import('./waffo-api');
    const data = await waffoGraphql<{ apiKeys: { environment: string }[] }>('{ apiKeys { environment } }').catch((error) => abort(`Waffo apiKeys query failed: ${error.message}`));
    const environments = [...new Set(data.apiKeys.map((key) => key.environment))];
    if (environments.length !== 1 || environments[0] !== 'test') abort(`Waffo merchant has non-test API keys (${environments.join(', ')}); refusing to run`);
}

async function runGuards(): Promise<void> {
    await guardDodo();
    for (const provider of PROVIDERS) {
        const key = providerKey(provider);
        if (!key) continue;
        const prefix = PREFIX_GUARDS[provider];
        if (prefix && !prefix.test(key)) abort(`${KEY_ENV[provider]} does not look like a sandbox/test key (${prefix})`);
    }
    if (providerKey('polar')) await guardPolar(providerKey('polar'));
    if (providerKey('lemonsqueezy')) await guardLemonSqueezy(providerKey('lemonsqueezy'));
    if (providerKey('waffo')) await guardWaffo();
}

const guardState = globalThis as typeof globalThis & { __e2eGuards?: Promise<void> };

/** Runs all safety guards once per process; aborts the whole run on any failure. */
export function ensureSafe(): Promise<void> {
    guardState.__e2eGuards ??= runGuards();
    return guardState.__e2eGuards;
}
