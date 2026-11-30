/**
 * Runs a provider's command handler the way the CLI would, with process.exit trapped and console output captured.
 *
 *   const { default: stripe } = await import('../../src/providers/stripe/index.ts');
 *   const result = await runHandler(stripe.handler, { 'provider-api-key': 'sk_test_x', ... });
 *   expect(result.exitCodes).toEqual([]);
 */
import { ExitError, exitCodes, restoreExit, trapExit } from './exit';
import { unexpectedPrompts } from './prompts';

export type RunResult = {
    /** Codes passed to process.exit, in order (empty when the handler returned normally) */
    exitCodes: number[];
    /** Every console.log / console.error line */
    logs: string[];
    /** logs joined with newlines, for toContain() checks */
    output: string;
    /** Prompts shown with no queued answer */
    unexpectedPrompts: string[];
};

const ECHO_LOGS = process.env.TEST_ECHO_LOGS === '1';

/** Standard Dodo flags for a handler run against the fake Dodo API. */
export function dodoArgv(brandId: string): Record<string, string> {
    return { 'dodo-api-key': 'dodo_fake_key', mode: 'test_mode', 'dodo-brand-id': brandId };
}

export async function runHandler(handler: (argv: any) => Promise<unknown>, argv: Record<string, unknown>): Promise<RunResult> {
    const logs: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const capture = (...args: unknown[]) => {
        const line = args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');
        logs.push(line);
        if (ECHO_LOGS) originalLog(line);
    };
    console.log = capture;
    console.error = capture;
    trapExit();
    try {
        await handler(argv);
    } catch (error) {
        if (!(error instanceof ExitError)) throw error;
    } finally {
        console.log = originalLog;
        console.error = originalError;
        restoreExit();
    }
    return { exitCodes: [...exitCodes], logs, output: logs.join('\n'), unexpectedPrompts: [...unexpectedPrompts] };
}
