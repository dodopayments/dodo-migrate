/**
 * Spawns the built CLI (`node dist/index.js <provider> …`) the way a user would in CI: stdin is /dev/null (not a TTY),
 * the environment is inherited. Output is redacted before it is returned or saved as evidence.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { REPO_ROOT, redact, writeEvidence, type Provider } from './env';

/** E2E_CLI points the suite at another build (for example a worktree's dist/index.js); default is this repo's build. */
export const CLI_PATH = (() => {
    const override = process.env.E2E_CLI;
    if (!override) return join(REPO_ROOT, 'dist', 'index.js');
    return isAbsolute(override) ? override : join(REPO_ROOT, override);
})();

export type CliResult = { code: number | null; output: string; evidencePath: string };

const CLI_TIMEOUT_MS = 10 * 60 * 1000;

function spawnCli(args: string[]): Promise<{ code: number | null; output: string }> {
    const stdin = openSync('/dev/null', 'r');
    return new Promise((resolve, reject) => {
        const child = spawn('node', [CLI_PATH, ...args], { cwd: REPO_ROOT, env: process.env, stdio: [stdin, 'pipe', 'pipe'] });
        closeSync(stdin);
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));
        const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS);
        child.on('error', reject);
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, output });
        });
    });
}

/** Runs the CLI once and writes the redacted output to `<provider>-run<N>.txt`. */
export async function runCli(provider: Provider, args: string[], runNumber: number): Promise<CliResult> {
    if (!existsSync(CLI_PATH)) throw new Error(`CLI build not found at ${CLI_PATH}; run "bun run build" (bun run test:e2e builds first)`);
    const started = Date.now();
    const { code, output } = await spawnCli([provider, ...args]);
    const header = [
        `$ node ${CLI_PATH} ${provider} ${args.join(' ')} </dev/null`,
        `exit code: ${code}`,
        `duration: ${Math.round((Date.now() - started) / 1000)}s`,
        '',
    ].join('\n');
    const evidencePath = writeEvidence(`${provider}-run${runNumber}.txt`, header + output);
    return { code, output: redact(output), evidencePath };
}

/** The commands the built CLI registers, read from its top-level --help. */
export async function builtCommands(): Promise<string[]> {
    const { output } = await spawnCli(['--help']);
    return [...output.matchAll(/dodo-migrate (\w+) \[arguments\]/g)].map((match) => match[1]);
}

/** The option names one command accepts, read from `<provider> --help`. */
export async function commandFlags(provider: Provider): Promise<string[]> {
    const { output } = await spawnCli([provider, '--help']);
    return [...output.matchAll(/--([a-z][a-z-]+)/g)].map((match) => match[1]);
}
