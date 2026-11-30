import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createLemonSqueezyFake, type LemonSqueezyFakeData } from '../helpers/providers/lemonsqueezy';
import { type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';
import { catalog, discount, licenseKey, freshDodo, oneTimeProduct, subscriptionProduct, variantIdOf } from './lemonsqueezy.fixtures';

const { default: lemonSqueezyProvider } = await import('../../src/providers/lemonsqueezy/index');

// Lemon Squeezy requests are throttled (200ms each), so a full run takes a few seconds
const LS_TIMEOUT = 20_000;

describe('lemonsqueezy: non-interactive mode (no TTY)', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = freshDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('migrates products, coupons, customers and license keys without asking anything', async () => {
        createLemonSqueezyFake({
            products: [{ id: '10', attributes: { name: 'Ebook', store_id: 1, price: 500 } }],
            variants: [{ id: '100', attributes: { product_id: 10, name: 'Default', status: 'published' } }],
            prices: [{ id: '1000', attributes: { variant_id: 100, category: 'one_time', scheme: 'standard', unit_price: 500 } }],
            discounts: [{
                id: '5',
                attributes: {
                    name: 'Ten off', code: 'LS10', status: 'published', amount_type: 'percent', amount: 10, duration: 'once',
                    duration_in_months: 1, is_limited_to_products: false, is_limited_redemptions: false, max_redemptions: 0, expires_at: null
                }
            }],
            customers: [{ id: '7', attributes: { name: 'Buyer', email: 'buyer@example.com' } }],
            licenseKeys: [{
                id: '9',
                attributes: { key: 'LS-KEY-0001-ABCDEF', status: 'active', disabled: 0, product_id: 10, user_email: 'buyer@example.com', activation_limit: 3, expires_at: null }
            }]
        });

        const result = await runHandler(lemonSqueezyProvider.handler, {
            'provider-api-key': 'ls_fake',
            ...dodoArgv(dodo.brandId),
            types: 'products,coupons,customers,license_keys'
        });

        expect(result.unexpectedPrompts).toEqual([]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([1, 1, 1, 1]);
        expect(result.output).toContain('Non-interactive mode');
    }, LS_TIMEOUT);
});

describe('lemonsqueezy: products, license keys, failures and re-runs', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = freshDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    const run = (data: Partial<LemonSqueezyFakeData>, types: string, extra: Record<string, unknown> = {}) => {
        createLemonSqueezyFake(data);
        return runHandler(lemonSqueezyProvider.handler, { 'provider-api-key': 'ls_fake', ...dodoArgv(dodo.brandId), types, ...extra });
    };

    test('subscriptions get a recurring price with their interval and trial; usage-based ones are skipped', async () => {
        const { output } = await run(catalog(
            oneTimeProduct(10, 'Ebook'),
            subscriptionProduct(20, 'month', { trial_interval_unit: 'week', trial_interval_quantity: 2 }),
            subscriptionProduct(21, 'year'),
            subscriptionProduct(22, 'month', { usage_aggregation: 'sum' })
        ), 'products');

        const priceOf = (lsId: number) => dodo.products.find((p) => p.metadata.ls_product_id === String(lsId))?.price;
        expect(dodo.products.length).toBe(3);
        expect(priceOf(10)).toMatchObject({ type: 'one_time_price', price: 500 });
        expect(priceOf(20)).toMatchObject({ type: 'recurring_price', payment_frequency_interval: 'Month', payment_frequency_count: 1, subscription_period_interval: 'Year', subscription_period_count: 20, trial_period_days: 14 });
        expect(priceOf(21)).toMatchObject({ type: 'recurring_price', payment_frequency_interval: 'Year' });
        expect(output).toContain('uses usage-based or tiered pricing');
    }, LS_TIMEOUT);

    test('a failed products list still stops the run with exit code 1', async () => {
        const { exitCodes, output } = await run({ ...catalog(oneTimeProduct(10)), failures: { '/v1/products': 500 } }, 'products');

        expect([exitCodes, dodo.products.length]).toEqual([[1], 0]);
        expect(output).toContain('Failed to fetch products from Lemon Squeezy!');
    }, LS_TIMEOUT);

    test('a failed customers list still stops the run with exit code 1', async () => {
        const { exitCodes } = await run({ customers: [{ id: '7', attributes: { name: 'Buyer', email: 'buyer@example.com' } }], failures: { '/v1/customers': 503 } }, 'customers');

        expect([exitCodes, dodo.customers.length]).toEqual([[1], 0]);
    }, LS_TIMEOUT);

    const licenseData = (): Partial<LemonSqueezyFakeData> => ({
        ...catalog(oneTimeProduct(10)),
        customers: [{ id: '7', attributes: { name: 'Buyer', email: 'Buyer@Example.com' } }],
        licenseKeys: [
            licenseKey(1, 10, { activation_limit: 0 }),
            licenseKey(2, 10, { status: 'disabled', disabled: 1 }),
            licenseKey(3, 10, { status: 'expired', expires_at: null })
        ]
    });

    test('license keys: only active keys by default, unlimited activations for a limit of 0', async () => {
        const { output } = await run(licenseData(), 'products,customers,license_keys');

        expect(dodo.licenseKeys.map((k) => [k.key, k.activations_limit, k.status])).toEqual([['LS-KEY-0001-ABCDEF', null, 'active']]);
        expect(output).toContain('1 disabled');
        expect(output).toContain('1 expired');
    }, LS_TIMEOUT);

    test('license keys: --include-inactive-licenses creates disabled keys disabled and expired keys with an expiry', async () => {
        await run(licenseData(), 'products,customers,license_keys', { 'include-inactive-licenses': true });

        const byKey = Object.fromEntries(dodo.licenseKeys.map((k) => [k.key, k]));
        expect(Object.keys(byKey).length).toBe(3);
        expect(byKey['LS-KEY-0002-ABCDEF'].status).toBe('disabled');
        expect(byKey['LS-KEY-0003-ABCDEF'].expires_at).not.toBeNull();
    }, LS_TIMEOUT);

    test('a second run creates nothing that already exists', async () => {
        const data = {
            ...licenseData(),
            ...catalog(oneTimeProduct(10), subscriptionProduct(20, 'month')),
            discounts: [discount(5, { code: 'AGAIN', is_limited_to_products: true })],
            discountVariants: { '5': [variantIdOf(20)] }
        };
        const types = 'products,coupons,customers,license_keys';

        const first = await run(data, types);
        const second = await run(data, types);

        expect([first.exitCodes, second.exitCodes]).toEqual([[], []]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([2, 1, 1, 1]);
        expect(second.output).toContain('already migrated');
    }, LS_TIMEOUT);

    // BUG: coupons are not recognised on a re-run. The second run posts the same code again, Dodo answers 409 and the
    // run reports "All coupon migrations failed!" (no duplicate is created, but the coupon step is never marked done).
    // Paddle and Polar skip discounts that already exist; Lemon Squeezy should too. Out of scope for todo 7.
    test.skip('a second run reports existing coupons as already migrated, not as failed', async () => {
        const data = { discounts: [discount(5, { code: 'AGAIN' })] };

        await run(data, 'coupons');
        const second = await run(data, 'coupons');

        expect(second.output).not.toContain('All coupon migrations failed!');
        expect(second.output).toContain('already migrated');
    }, LS_TIMEOUT);
});
