import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { CREEM_ORIGINS, createCreemFake, creemDiscount, creemLicense, creemProduct, licenseKeyFeature, type CreemFakeData } from '../helpers/providers/creem';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { requestLog, resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: creemProvider } = await import('../../src/providers/creem/index');

const ALL_TYPES = 'products,discounts,customers,license_keys';
const FUTURE = '2099-01-01T00:00:00.000Z';

const ebook = creemProduct({ id: 'prod_ebook', name: 'Ebook', price: 500, currency: 'usd', tax_category: 'ebooks' });
const monthly = creemProduct({
    id: 'prod_monthly', name: 'Monthly', price: 900, billing_type: 'recurring', billing_period: 'every-month',
    recurring_interval: 'month', recurring_interval_count: 1, trial_period_days: 14
});
const quarterly = creemProduct({
    id: 'prod_quarterly', name: 'Quarterly', price: 2500, billing_type: 'recurring', billing_period: 'every-three-months',
    recurring_interval: 'month', recurring_interval_count: 3
});
const yearly = creemProduct({
    id: 'prod_yearly', name: 'Yearly', price: 9000, billing_type: 'recurring', billing_period: 'every-year',
    recurring_interval: 'year', recurring_interval_count: 1, features: [licenseKeyFeature(3)]
});
const archived = creemProduct({ id: 'prod_archived', name: 'Archived', status: 'archived' });

const buyer = { id: 'cust_1', object: 'customer', email: 'buyer@example.com', name: 'Buyer', country: 'US' };

const happyData = (): Partial<CreemFakeData> => ({
    products: [ebook, monthly, quarterly, yearly, archived],
    discounts: [
        creemDiscount({
            id: 'dis_rep', code: 'REP14', percentage: 25, duration: 'repeating', duration_in_months: 14,
            max_redemptions: 10, expiry_date: FUTURE, applies_to_products: ['prod_yearly']
        }),
        creemDiscount({ id: 'dis_once', code: 'ONCE10', percentage: 10, duration: 'once', applies_to_products: ['prod_monthly', 'prod_ebook'] }),
        creemDiscount({ id: 'dis_forever', code: 'FOREVER5', percentage: 5, duration: 'forever', applies_to_products: ['prod_monthly'] })
    ],
    customers: [buyer],
    licenses: { cust_1: [creemLicense({ id: 'lk_1', key: 'AAAAA-BBBBB-CCCCC', product_id: 'prod_yearly', status: 'inactive', activation_limit: 3, expires_at: null })] }
});

const argv = (dodo: FakeDodo, types: string, extra: Record<string, unknown> = {}) => ({
    'provider-api-key': 'creem_test_fake',
    ...dodoArgv(dodo.brandId),
    'migrate-types': types,
    ...extra
});

const productByCreemId = (dodo: FakeDodo, creemId: string) => dodo.products.find((p) => p.metadata.creem_product_id === creemId);

describe('creem', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    describe('happy path, all four types', () => {
        test('creates one Dodo product per active Creem product and skips archived ones', async () => {
            createCreemFake(happyData());

            const result = await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));

            expect(result.exitCodes).toEqual([0]);
            expect(dodo.products.map((p) => p.metadata.creem_product_id).sort()).toEqual(['prod_ebook', 'prod_monthly', 'prod_quarterly', 'prod_yearly']);
        });

        test('maps a one-time product to a one-time price with an uppercased currency and its tax category', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, 'products'));

            const product = productByCreemId(dodo, 'prod_ebook')!;
            expect(product.price).toMatchObject({ type: 'one_time_price', price: 500, currency: 'USD' });
            expect(product.tax_category).toBe('e_book');
            expect(product.metadata.migrated_from).toBe('creem');
        });

        test('maps recurring products to their billing frequency with a 20-year subscription period and keeps the trial', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, 'products'));

            const frequency = (id: string) => {
                const price = productByCreemId(dodo, id)!.price;
                return [price.payment_frequency_count, price.payment_frequency_interval, price.subscription_period_count, price.subscription_period_interval];
            };
            expect([frequency('prod_monthly'), frequency('prod_quarterly'), frequency('prod_yearly')]).toEqual([
                [1, 'Month', 20, 'Year'],
                [3, 'Month', 20, 'Year'],
                [1, 'Year', 20, 'Year']
            ]);
            expect(productByCreemId(dodo, 'prod_monthly')!.price.trial_period_days).toBe(14);
        });

        test('enables license keys on products with a licenseKey feature', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, 'products'));

            expect([productByCreemId(dodo, 'prod_yearly')!.license_key_enabled, productByCreemId(dodo, 'prod_monthly')!.license_key_enabled]).toEqual([true, false]);
        });

        test('migrates percentage discounts in basis points with durations, limits, expiry and product restrictions', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            const byCode = Object.fromEntries(dodo.discounts.map((d) => [d.code, d]));
            expect(byCode.REP14).toMatchObject({
                amount: 2500, subscription_cycles: 2, usage_limit: 10, expires_at: FUTURE,
                restricted_to: [productByCreemId(dodo, 'prod_yearly')!.product_id]
            });
            expect(byCode.ONCE10).toMatchObject({ amount: 1000, subscription_cycles: 1 });
            expect([...byCode.ONCE10.restricted_to].sort()).toEqual([productByCreemId(dodo, 'prod_ebook')!.product_id, productByCreemId(dodo, 'prod_monthly')!.product_id].sort());
            expect(byCode.FOREVER5.subscription_cycles).toBeNull();
        });

        test('migrates customers with email and name', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, 'customers'));

            expect(dodo.customers.map((c) => [c.email, c.name])).toEqual([['buyer@example.com', 'Buyer']]);
        });

        test('migrates license keys with the same key, customer, product, activation limit and expiry', async () => {
            createCreemFake(happyData());

            await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));

            expect(dodo.licenseKeys.map((lk) => [lk.key, lk.customer_id, lk.product_id, lk.activations_limit, lk.expires_at, lk.status])).toEqual([
                ['AAAAA-BBBBB-CCCCC', dodo.customers[0].customer_id, productByCreemId(dodo, 'prod_yearly')!.product_id, 3, null, 'active']
            ]);
        });
    });

    describe('environment', () => {
        const reachedHosts = () => new Set(requestLog.filter((r) => new URL(r.url).hostname.endsWith('.creem.io')).map((r) => new URL(r.url).origin));

        test('a creem_test_ key reads from the test API', async () => {
            createCreemFake({ customers: [buyer] }, 'test');

            await runHandler(creemProvider.handler, argv(dodo, 'customers'));

            expect([...reachedHosts()]).toEqual([CREEM_ORIGINS.test]);
            expect(dodo.customers).toHaveLength(1);
        });

        test('any other key reads from the live API', async () => {
            createCreemFake({ customers: [buyer] }, 'live');

            await runHandler(creemProvider.handler, argv(dodo, 'customers', { 'provider-api-key': 'creem_live_fake' }));

            expect([...reachedHosts()]).toEqual([CREEM_ORIGINS.live]);
            expect(dodo.customers).toHaveLength(1);
        });

        test('--creem-environment overrides the key prefix', async () => {
            createCreemFake({ customers: [buyer] }, 'live');

            await runHandler(creemProvider.handler, argv(dodo, 'customers', { 'creem-environment': 'live' }));

            expect([...reachedHosts()]).toEqual([CREEM_ORIGINS.live]);
            expect(dodo.customers).toHaveLength(1);
        });
    });

    test('reads every page of a Creem list', async () => {
        const customers = Array.from({ length: 120 }, (_, i) => ({ id: `cust_${i}`, object: 'customer', email: `c${i}@example.com`, name: `C${i}` }));
        const creem = createCreemFake({ customers });

        await runHandler(creemProvider.handler, argv(dodo, 'customers'));

        expect(dodo.customers).toHaveLength(120);
        expect(new Set(creem.calls.filter((c) => c.path === '/v1/customers/list').map((c) => c.query.page_number)).size).toBeGreaterThan(1);
    });

    describe('discounts', () => {
        test('fixed amount discounts are skipped with a warning', async () => {
            createCreemFake({
                products: [monthly],
                discounts: [creemDiscount({ id: 'dis_fixed', code: 'FIXED5', type: 'fixed', percentage: null, amount: 500, currency: 'USD', applies_to_products: ['prod_monthly'] })]
            });

            const result = await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            expect(dodo.discounts).toEqual([]);
            expect(result.output).toContain('FIXED5');
            expect(result.output).toContain('[WARNING]');
        });

        test('repeating months become cycles: per month on monthly plans, per started year on yearly plans', async () => {
            createCreemFake({
                products: [monthly, yearly],
                discounts: [
                    creemDiscount({ id: 'd1', code: 'MONTHLY3', percentage: 20, duration: 'repeating', duration_in_months: 3, applies_to_products: ['prod_monthly'] }),
                    creemDiscount({ id: 'd2', code: 'YEARLY14', percentage: 20, duration: 'repeating', duration_in_months: 14, applies_to_products: ['prod_yearly'] }),
                    creemDiscount({ id: 'd3', code: 'YEARLY12', percentage: 20, duration: 'repeating', duration_in_months: 12, applies_to_products: ['prod_yearly'] })
                ]
            });

            await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            const cycles = Object.fromEntries(dodo.discounts.map((d) => [d.code, d.subscription_cycles]));
            expect(cycles).toEqual({ MONTHLY3: 3, YEARLY14: 2, YEARLY12: 1 });
        });

        test('a repeating discount on monthly and yearly plans keeps months and warns in the preview', async () => {
            createCreemFake({
                products: [monthly, yearly],
                discounts: [creemDiscount({ id: 'd1', code: 'MIXED3', percentage: 20, duration: 'repeating', duration_in_months: 3, applies_to_products: ['prod_monthly', 'prod_yearly'] })]
            });

            const result = await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            expect(dodo.discounts.map((d) => d.subscription_cycles)).toEqual([3]);
            expect(result.output).toContain('on yearly plans this is 3 renewals');
        });

        test('a discount restricted to products that were never migrated is skipped with a warning', async () => {
            createCreemFake({
                products: [monthly],
                discounts: [creemDiscount({ id: 'd1', code: 'NOPROD', applies_to_products: ['prod_monthly'] })]
            });

            const result = await runHandler(creemProvider.handler, argv(dodo, 'discounts'));

            expect(dodo.discounts).toEqual([]);
            expect(result.output).toContain('NOPROD');
            expect(result.output).toContain('[WARNING]');
        });

        test('a limited discount counts only the uses left, and one with none left is skipped', async () => {
            createCreemFake({
                products: [monthly],
                discounts: [
                    creemDiscount({ id: 'd1', code: 'MOSTLYUSED', max_redemptions: 100, redeem_count: 95, applies_to_products: ['prod_monthly'] }),
                    creemDiscount({ id: 'd2', code: 'USEDUP', max_redemptions: 10, redeem_count: 10, applies_to_products: ['prod_monthly'] }),
                    creemDiscount({ id: 'd3', code: 'OVERUSED', max_redemptions: 10, redeem_count: 12, applies_to_products: ['prod_monthly'] }),
                    creemDiscount({ id: 'd4', code: 'OPENUSED', max_redemptions: null, redeem_count: 40, applies_to_products: ['prod_monthly'] })
                ]
            });

            const result = await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            expect(dodo.discounts.map(({ code, usage_limit }) => ({ code, usage_limit }))).toEqual([
                { code: 'MOSTLYUSED', usage_limit: 5 },
                { code: 'OPENUSED', usage_limit: null }
            ]);
            expect(result.output).toContain('Skipping discount "USEDUP" - all 10 of its uses have been redeemed');
            expect(result.output).toContain('Skipping discount "OVERUSED" - all 10 of its uses have been redeemed');
        });

        test('inactive discounts are skipped', async () => {
            createCreemFake({
                products: [monthly],
                discounts: [creemDiscount({ id: 'd1', code: 'OLD', status: 'expired', applies_to_products: ['prod_monthly'] })]
            });

            await runHandler(creemProvider.handler, argv(dodo, 'products,discounts'));

            expect(dodo.discounts).toEqual([]);
        });
    });

    describe('license keys', () => {
        const licenseData = (): Partial<CreemFakeData> => ({
            products: [yearly],
            customers: [buyer],
            licenses: {
                cust_1: [
                    creemLicense({ id: 'lk_inactive', key: 'KEY-INACTIVE', product_id: 'prod_yearly', status: 'inactive' }),
                    creemLicense({ id: 'lk_active', key: 'KEY-ACTIVE', product_id: 'prod_yearly', status: 'active', activation: 1 }),
                    creemLicense({ id: 'lk_disabled', key: 'KEY-DISABLED', product_id: 'prod_yearly', status: 'disabled' }),
                    creemLicense({ id: 'lk_expired', key: 'KEY-EXPIRED', product_id: 'prod_yearly', status: 'expired', expires_at: '2025-01-01T00:00:00.000Z' })
                ]
            }
        });

        test('inactive (issued) and active keys stay enabled; disabled and expired keys are created then disabled', async () => {
            createCreemFake(licenseData());

            await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));

            expect(Object.fromEntries(dodo.licenseKeys.map((lk) => [lk.key, lk.status]))).toEqual({
                'KEY-INACTIVE': 'active', 'KEY-ACTIVE': 'active', 'KEY-DISABLED': 'disabled', 'KEY-EXPIRED': 'disabled'
            });
        });

        test('without the customers type, a key whose customer is not in Dodo is skipped with a warning', async () => {
            createCreemFake(licenseData());

            const result = await runHandler(creemProvider.handler, argv(dodo, 'products,license_keys'));

            expect([dodo.customers.length, dodo.licenseKeys.length]).toEqual([0, 0]);
            expect(result.output).toContain('[WARNING]');
        });

        test('keys attach to products and customers that an earlier run created', async () => {
            createCreemFake(licenseData());
            await runHandler(creemProvider.handler, argv(dodo, 'products,customers'));

            await runHandler(creemProvider.handler, argv(dodo, 'license_keys'));

            expect(dodo.licenseKeys).toHaveLength(4);
            expect(new Set(dodo.licenseKeys.map((lk) => lk.customer_id))).toEqual(new Set([dodo.customers[0].customer_id]));
        });
    });

    test('a second run creates no products, discounts, customers or license keys that already exist', async () => {
        createCreemFake(happyData());

        const first = await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));
        const counts = () => [dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length];
        const afterFirst = counts();
        const second = await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));

        expect([first.exitCodes, second.exitCodes]).toEqual([[0], [0]]);
        expect(afterFirst).toEqual([4, 3, 1, 1]);
        expect(counts()).toEqual(afterFirst);
    });

    test('without a terminal it runs every step without prompting', async () => {
        createCreemFake(happyData());

        const result = await runHandler(creemProvider.handler, argv(dodo, ALL_TYPES));

        expect(result.unexpectedPrompts).toEqual([]);
        expect(result.output).toContain('Non-interactive mode');
        expect(dodo.licenseKeys).toHaveLength(1);
    });

    test('without a terminal and without --provider-api-key it exits with an error instead of prompting', async () => {
        createCreemFake(happyData());

        const result = await runHandler(creemProvider.handler, { ...dodoArgv(dodo.brandId), 'migrate-types': 'customers' });

        expect(result.exitCodes).toEqual([1]);
        expect(result.unexpectedPrompts).toEqual([]);
    });
});
