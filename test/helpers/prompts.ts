/**
 * Replaces @inquirer/prompts with an answer queue. Each prompt call takes the next queued answer, in call order.
 * A prompt with nothing queued is recorded in `unexpectedPrompts` and throws UnexpectedPromptError, so a test can
 * prove that a run asked nothing (providers often swallow the throw in a try/catch, hence the record).
 *
 * Import this module in every test file that runs a provider handler.
 */
import { mock } from 'bun:test';
// Evaluate the real module first: mock.module() then patches it in place, so modules that imported it before or after
// this file (statically or dynamically) all see the fake. Mocking a module that is linked but not yet evaluated would
// be overwritten when it evaluates.
import '@inquirer/prompts';

export class UnexpectedPromptError extends Error {
    constructor(readonly kind: string, readonly promptMessage: string) {
        super(`Unexpected ${kind} prompt: "${promptMessage}"`);
        this.name = 'UnexpectedPromptError';
    }
}

type ExpectedPrompt = { readonly expectedPrompt: true; match: RegExp; answer: unknown };
export type PromptCall = { kind: string; message: string; answer?: unknown };

const queue: unknown[] = [];
/** Every prompt shown, in order */
export const promptLog: PromptCall[] = [];
/** Prompts that were shown with no answer queued */
export const unexpectedPrompts: string[] = [];

/** Queues an answer that is only valid for a prompt whose message matches `match`. */
export function expectPrompt(match: RegExp, answer: unknown): ExpectedPrompt {
    return { expectedPrompt: true, match, answer };
}

function isExpectedPrompt(value: unknown): value is ExpectedPrompt {
    return typeof value === 'object' && value !== null && 'expectedPrompt' in value;
}

/** Queues answers for the next prompts, in call order. */
export function answerPrompts(...answers: unknown[]): void {
    queue.push(...answers);
}

/** Answers still queued (a test can assert this is empty to prove every expected prompt was shown). */
export function pendingAnswers(): number {
    return queue.length;
}

export function resetPrompts(): void {
    queue.length = 0;
    promptLog.length = 0;
    unexpectedPrompts.length = 0;
}

function ask(kind: string, config: { message?: string } | undefined): Promise<unknown> {
    const message = String(config?.message ?? '');
    if (queue.length === 0) {
        promptLog.push({ kind, message });
        unexpectedPrompts.push(`${kind}: ${message}`);
        return Promise.reject(new UnexpectedPromptError(kind, message));
    }
    const next = queue.shift();
    let answer = next;
    if (isExpectedPrompt(next)) {
        if (!next.match.test(message)) {
            promptLog.push({ kind, message });
            unexpectedPrompts.push(`${kind}: ${message} (expected ${next.match})`);
            return Promise.reject(new UnexpectedPromptError(kind, message));
        }
        answer = next.answer;
    }
    promptLog.push({ kind, message, answer });
    return Promise.resolve(answer);
}

const prompt = (kind: string) => (config?: { message?: string }) => ask(kind, config);

class Separator {
    readonly type = 'separator';
    constructor(readonly separator = '--------') {}
}

mock.module('@inquirer/prompts', () => ({
    input: prompt('input'),
    password: prompt('password'),
    select: prompt('select'),
    checkbox: prompt('checkbox'),
    confirm: prompt('confirm'),
    number: prompt('number'),
    editor: prompt('editor'),
    expand: prompt('expand'),
    rawlist: prompt('rawlist'),
    search: prompt('search'),
    Separator
}));

const originalIsTTY = process.stdin.isTTY;

/** Makes the run look interactive (true) or piped / CI (false). Call restoreTTY() afterwards. */
export function setTTY(isTTY: boolean): void {
    Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true, writable: true });
}

export function restoreTTY(): void {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true, writable: true });
}
