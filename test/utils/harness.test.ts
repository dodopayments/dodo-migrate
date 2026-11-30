import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { answerPrompts, expectPrompt, promptLog, resetPrompts, restoreTTY, setTTY, UnexpectedPromptError, unexpectedPrompts } from '../helpers/prompts';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { requestLog, resetFetchRouter, RouteTable } from '../helpers/http';
import { runHandler } from '../helpers/run';
import { setupDodoClient } from '../../src/utils/dodo';
import type { Price } from 'dodopayments/resources/products';

/** POSTs a raw JSON body to the fake Dodo API, bypassing the SDK's types so invalid bodies can be sent. */
async function postStatus(path: string, body: unknown): Promise<number> {
    const response = await fetch(`https://test.dodopayments.com${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer dodo_fake_key', 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });
    return response.status;
}

const monthly: Price = {
    type: 'recurring_price',
    currency: 'USD',
    price: 900,
    discount: 0,
    purchasing_power_parity: false,
    payment_frequency_count: 1,
    payment_frequency_interval: 'Month',
    subscription_period_count: 20,
    subscription_period_interval: 'Year'
};

describe('fake Dodo API', () => {
    let dodo: FakeDodo;
    let client: ReturnType<typeof setupDodoClient>;

    beforeEach(() => {
        resetFetchRouter();
        dodo = createFakeDodo();
        client = setupDodoClient('dodo_fake_key', 'test_mode');
    });

    test('creates a valid subscription product through the real SDK', async () => {
        const created = await client.products.create({ name: 'Pro', tax_category: 'saas', brand_id: dodo.brandId, price: monthly });

        expect(dodo.products).toHaveLength(1);
        expect(dodo.products[0].product_id).toBe(created.product_id);
    });

    test.each([
        ['a lowercase currency', { ...monthly, currency: 'usd' }],
        ['a zero price', { ...monthly, price: 0 }],
        ['a fractional price', { ...monthly, price: 9.5 }],
        ['a 240-year subscription period', { ...monthly, subscription_period_count: 240 }]
    ])('rejects a product with %s with 422', async (_label, price) => {
        const status = await postStatus('/products', { name: 'Bad', tax_category: 'saas', brand_id: dodo.brandId, price });

        expect(status).toBe(422);
        expect(dodo.products).toHaveLength(0);
    });

    test.each([
        ['a code longer than 16 characters', { code: 'ABCDEFGHIJKLMNOPQ', amount: 1000 }],
        ['a percentage above 10000 basis points', { code: 'TOOMUCH', amount: 10001 }],
        ['a percentage of 0', { code: 'ZERO', amount: 0 }],
        ['a restriction to an unknown product', { code: 'RESTRICT', amount: 1000, restricted_to: ['pdt_missing'] }]
    ])('rejects a discount with %s with 422', async (_label, body) => {
        const status = await postStatus('/discounts', { type: 'percentage', ...body });

        expect(status).toBe(422);
        expect(dodo.discounts).toHaveLength(0);
    });

    test('answers a duplicate discount code with 409 without SDK retries', async () => {
        await client.discounts.create({ type: 'percentage', code: 'SAVE10', amount: 1000 });
        const started = Date.now();

        const status = await client.discounts.create({ type: 'percentage', code: 'save10', amount: 1000 }).then(() => 'ok', (error) => error.status);

        expect(status).toBe(409);
        expect(Date.now() - started).toBeLessThan(400);
        expect(dodo.calls.filter((call) => call.method === 'POST')).toHaveLength(2);
    });

    test('pages lists from page_number 0 until an empty page', async () => {
        for (const email of ['a@example.com', 'b@example.com', 'c@example.com']) {
            await client.customers.create({ email, name: email });
        }
        const emails: string[] = [];

        for await (const customer of client.customers.list({ page_number: 0, page_size: 2 })) emails.push(customer.email);

        expect(emails).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    });

    test('hides archived products from the default list', async () => {
        const kept = dodo.seedProduct({ price: monthly });
        const archived = dodo.seedProduct({ price: monthly });
        await client.products.archive(archived.product_id);

        const listed = (await client.products.list({ page_number: 0, page_size: 100 })).items.map((p) => p.product_id);

        expect(listed).toEqual([kept.product_id]);
    });
});

describe('fetch router', () => {
    beforeEach(() => resetFetchRouter());

    test('answers 404 for hosts without a fake, so nothing reaches the network', async () => {
        const npm = await fetch('https://registry.npmjs.org/dodo-migrate');
        const live = await fetch('https://live.dodopayments.com/products');

        expect([npm.status, live.status]).toEqual([404, 404]);
        expect(requestLog.every((request) => !request.handled)).toBe(true);
    });

    test('routes a registered origin through its RouteTable with path params', async () => {
        const table = new RouteTable('https://api.example.com').on('GET', '/v1/items/:id', ({ params }) => ({ body: { id: params.id } })).install();

        const response = await fetch('https://api.example.com/v1/items/42?x=1');

        expect(await response.json()).toEqual({ id: '42' });
        expect(table.calls[0].query).toEqual({ x: '1' });
    });
});

describe('prompt queue', () => {
    beforeEach(() => resetPrompts());
    afterEach(() => restoreTTY());

    test('answers queued prompts in call order', async () => {
        const { select, input } = await import('@inquirer/prompts');
        answerPrompts('yes', expectPrompt(/API key/, 'secret'));

        const answers = [await select({ message: 'Proceed?', choices: [] }), await input({ message: 'Enter your API key' })];

        expect(answers).toEqual(['yes', 'secret']);
    });

    test('fails and records a prompt that has no queued answer', async () => {
        const { select } = await import('@inquirer/prompts');

        await expect(select({ message: 'Proceed?', choices: [] })).rejects.toBeInstanceOf(UnexpectedPromptError);
        expect(unexpectedPrompts).toEqual(['select: Proceed?']);
    });

    test('fails a prompt whose message does not match the expected one', async () => {
        const { select } = await import('@inquirer/prompts');
        answerPrompts(expectPrompt(/brand/, 'brd_1'));

        await expect(select({ message: 'Proceed?', choices: [] })).rejects.toBeInstanceOf(UnexpectedPromptError);
        expect(promptLog).toHaveLength(1);
    });

    test('setTTY switches process.stdin.isTTY', () => {
        setTTY(false);
        const piped = process.stdin.isTTY;
        setTTY(true);

        expect([piped, process.stdin.isTTY]).toEqual([false, true]);
    });
});

describe('runHandler', () => {
    test('records process.exit codes even when the handler swallows the throw', async () => {
        const handler = async () => {
            try {
                process.exit(1);
            } catch {
                // a provider's try/catch around the exit
            }
            console.log('still running');
            process.exit(0);
        };

        const result = await runHandler(handler, {});

        expect(result.exitCodes).toEqual([1, 0]);
        expect(result.output).toContain('still running');
    });
});
