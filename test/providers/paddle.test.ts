import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createPaddleFake, type PaddleFakeData } from '../helpers/providers/paddle';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: paddleProvider } = await import('../../src/providers/paddle/index');

const paddleData = (): Partial<PaddleFakeData> => ({
    products: [{ id: 'pro_1', name: 'Pro', description: 'Pro plan', status: 'active' }],
    prices: [
        { id: 'pri_monthly', product_id: 'pro_1', status: 'active', billing_cycle: { interval: 'month', frequency: 1 }, trial_period: null, unit_price: { amount: '900', currency_code: 'USD' }, tax_mode: 'external' },
        { id: 'pri_lifetime', product_id: 'pro_1', status: 'active', billing_cycle: null, trial_period: null, unit_price: { amount: '4900', currency_code: 'USD' }, tax_mode: 'external' }
    ],
    discounts: [{ id: 'dsc_1', status: 'active', code: 'PADDLE10', description: 'Ten off', type: 'percentage', amount: '10', recur: false, restrict_to: null, expires_at: null, usage_limit: null }],
    customers: [{ id: 'ctm_1', email: 'buyer@example.com', name: 'Buyer', status: 'active' }]
});

describe('paddle: re-run idempotency', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('a second run creates no products, discounts or customers that already exist', async () => {
        createPaddleFake(paddleData(), 'sandbox');
        const argv = {
            'provider-api-key': 'pdl_sdbx_fake',
            'paddle-environment': 'sandbox',
            ...dodoArgv(dodo.brandId),
            'migrate-types': 'products,discounts,customers'
        };

        const first = await runHandler(paddleProvider.handler, argv);
        const second = await runHandler(paddleProvider.handler, argv);

        expect([first.exitCodes, second.exitCodes]).toEqual([[0], [0]]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([2, 1, 1]);
    });
});
