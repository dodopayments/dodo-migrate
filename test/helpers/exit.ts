/**
 * Replaces process.exit so a handler can "exit" inside a test. Every call is recorded in `exitCodes` and throws
 * ExitError to stop the handler. Providers sometimes catch that throw in a try/catch and carry on, so tests assert on
 * the recorded codes rather than on the throw.
 */

export class ExitError extends Error {
    constructor(readonly code: number) {
        super(`process.exit(${code})`);
        this.name = 'ExitError';
    }
}

/** Codes passed to process.exit since the last trapExit(), in order */
export const exitCodes: number[] = [];

const realExit = process.exit;

export function trapExit(): void {
    exitCodes.length = 0;
    process.exit = (code?: number | string | null): never => {
        const numeric = code === undefined || code === null ? 0 : Number(code);
        exitCodes.push(numeric);
        throw new ExitError(numeric);
    };
}

export function restoreExit(): void {
    process.exit = realExit;
}
