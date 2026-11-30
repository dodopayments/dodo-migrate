import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { stripeFake } from '../helpers/providers/stripe';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: stripeProvider } = await import('../../src/providers/stripe/index');

const monthlyPrice = {
    id: 'price_monthly',
    product: 'prod_pro',
    active: true,
    type: 'recurring',
    unit_amount: 900,
    currency: 'usd',
    billing_scheme: 'per_unit',
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' }
};

describe('stripe: non-interactive mode (no TTY)', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('migrates products, coupons and customers without asking anything', async () => {
        stripeFake.reset({
            products: [{ id: 'prod_pro', name: 'Pro', description: null, active: true }],
            prices: [monthlyPrice],
            coupons: [{ id: 'SAVE10', name: 'Save 10', valid: true, percent_off: 10, amount_off: null, max_redemptions: null, redeem_by: null }],
            customers: [{ id: 'cus_1', email: 'buyer@example.com', name: 'Buyer', phone: null }]
        });

        const result = await runHandler(stripeProvider.handler, {
            'provider-api-key': 'sk_test_fake',
            ...dodoArgv(dodo.brandId),
            'migrate-types': 'products,coupons,customers'
        });

        expect(result.unexpectedPrompts).toEqual([]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([1, 1, 1]);
        expect(result.output).toContain('Non-interactive mode');
    });

    test('skips the legacy 240-interval billing repair with a warning instead of prompting', async () => {
        stripeFake.reset({ products: [{ id: 'prod_pro', name: 'Pro', description: null, active: true }], prices: [monthlyPrice] });
        const legacy = dodo.seedProduct({
            name: 'Pro',
            metadata: { stripe_price_id: 'price_monthly', stripe_product_id: 'prod_pro', migrated_from: 'stripe' },
            price: {
                type: 'recurring_price',
                currency: 'USD',
                price: 900,
                discount: 0,
                purchasing_power_parity: false,
                payment_frequency_count: 240,
                payment_frequency_interval: 'Month',
                subscription_period_count: 240,
                subscription_period_interval: 'Month'
            }
        });

        const result = await runHandler(stripeProvider.handler, { 'provider-api-key': 'sk_test_fake', ...dodoArgv(dodo.brandId), 'migrate-types': 'products' });

        expect(result.unexpectedPrompts).toEqual([]);
        expect(legacy.price.payment_frequency_count).toBe(240);
        expect(result.output).toMatch(/Non-interactive mode: .*repair/i);
    });
});
