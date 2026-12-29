import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { answerPrompts, expectPrompt, pendingAnswers, resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { stripeFake, type StripeFakeData } from '../helpers/providers/stripe';
import { createFakeDodo, type FakeDodo, type FakeProduct } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler, type RunResult } from '../helpers/run';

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

type StripeObject = Record<string, any> & { id: string };
type Overrides = Record<string, unknown>;

const product = (id: string, overrides: Overrides = {}): StripeObject => ({ id, name: `Product ${id}`, description: null, active: true, ...overrides });

const recurring = (interval: string, intervalCount = 1, usageType = 'licensed') => ({ interval, interval_count: intervalCount, usage_type: usageType });

/** An active, licensed, per-unit price of 9.00 USD a month */
const price = (id: string, productId: string, overrides: Overrides = {}): StripeObject => ({
    id,
    product: productId,
    active: true,
    type: 'recurring',
    unit_amount: 900,
    currency: 'usd',
    billing_scheme: 'per_unit',
    custom_unit_amount: null,
    recurring: recurring('month'),
    ...overrides
});

const coupon = (id: string, overrides: Overrides = {}): StripeObject => ({
    id, name: `Coupon ${id}`, valid: true, percent_off: 10, amount_off: null, max_redemptions: null, redeem_by: null, ...overrides
});

const customer = (id: string, email: string | null, overrides: Overrides = {}): StripeObject => ({ id, email, name: `Customer ${id}`, phone: null, ...overrides });

/** `${prefix}1` ... `${prefix}${count}` */
const numbered = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);

/** `count` active products prod_1..prod_N, each with one monthly price price_1..price_N */
const catalog = (count: number): Pick<StripeFakeData, 'products' | 'prices'> => ({
    products: numbered('prod_', count).map((id) => product(id)),
    prices: numbered('', count).map((n) => price(`price_${n}`, `prod_${n}`))
});

const migrate = (dodo: FakeDodo, migrateTypes: string): Promise<RunResult> =>
    runHandler(stripeProvider.handler, { 'provider-api-key': 'sk_test_fake', ...dodoArgv(dodo.brandId), 'migrate-types': migrateTypes });

/** Requests with `method` that the fake Dodo API received after its first `from` requests */
const requestsAfter = (dodo: FakeDodo, from: number, method: string) => dodo.calls.slice(from).filter((call) => call.method === method);

/** Lines logged at one of `levels` (WARNING, ERROR, ...) that mention `text` */
const logged = (result: RunResult, levels: string[], text: string): string[] =>
    result.logs.filter((line) => levels.some((level) => line.startsWith(`[${level}]`)) && line.includes(text));

/** The price of a subscription made by an earlier version of the migrator: charged once every 240 months */
const legacyPrice = () => ({
    type: 'recurring_price',
    currency: 'USD',
    price: 900,
    discount: 0,
    purchasing_power_parity: false,
    payment_frequency_count: 240,
    payment_frequency_interval: 'Month',
    subscription_period_count: 240,
    subscription_period_interval: 'Month'
});

const seedLegacyProduct = (dodo: FakeDodo, stripePriceId: string): FakeProduct => dodo.seedProduct({
    name: `Legacy ${stripePriceId}`,
    metadata: { stripe_price_id: stripePriceId, stripe_product_id: 'prod_pro', migrated_from: 'stripe' },
    price: legacyPrice()
});

describe('stripe', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        stripeFake.reset();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    describe('pagination beyond the first 100 objects', () => {
        type PaginationCase = {
            resource: 'products' | 'prices' | 'coupons' | 'customers';
            migrateTypes: string;
            stripe: Partial<StripeFakeData>;
            migrated: (dodo: FakeDodo) => string[];
            expected: string[];
            firstPage: Record<string, unknown>;
            lastIdOfFirstPage: string;
        };

        const cases: PaginationCase[] = [
            {
                resource: 'products',
                migrateTypes: 'products',
                stripe: catalog(150),
                migrated: (dodo) => dodo.products.map((p) => p.metadata.stripe_product_id),
                expected: numbered('prod_', 150),
                firstPage: { active: true, limit: 100 },
                lastIdOfFirstPage: 'prod_100'
            },
            {
                resource: 'prices',
                migrateTypes: 'products',
                stripe: { products: [product('prod_big')], prices: numbered('price_', 120).map((id) => price(id, 'prod_big')) },
                migrated: (dodo) => dodo.products.map((p) => p.metadata.stripe_price_id),
                expected: numbered('price_', 120),
                firstPage: { product: 'prod_big', active: true, limit: 100 },
                lastIdOfFirstPage: 'price_100'
            },
            {
                resource: 'coupons',
                migrateTypes: 'coupons',
                stripe: { coupons: numbered('CODE', 110).map((id) => coupon(id)) },
                migrated: (dodo) => dodo.discounts.map((d) => d.code),
                expected: numbered('CODE', 110),
                firstPage: { limit: 100, expand: ['data.applies_to', 'data.currency_options'] },
                lastIdOfFirstPage: 'CODE100'
            },
            {
                resource: 'customers',
                migrateTypes: 'customers',
                stripe: { customers: numbered('cus_', 150).map((id) => customer(id, `${id}@example.com`)) },
                migrated: (dodo) => dodo.customers.map((c) => c.metadata.stripe_customer_id),
                expected: numbered('cus_', 150),
                firstPage: { limit: 100 },
                lastIdOfFirstPage: 'cus_100'
            }
        ];

        test.each(cases)('migrates all $expected.length $resource, not only the first page', async ({ stripe, migrateTypes, migrated, expected }) => {
            stripeFake.reset(stripe);

            await migrate(dodo, migrateTypes);

            expect(migrated(dodo)).toEqual(expected);
        });

        test.each(cases)('lists $resource 100 at a time and asks for the next page with starting_after', async ({ resource, stripe, migrateTypes, firstPage, lastIdOfFirstPage }) => {
            stripeFake.reset(stripe);

            await migrate(dodo, migrateTypes);

            expect(stripeFake.pageRequests.filter((request) => request.resource === resource).map((request) => request.params))
                .toEqual([firstPage, { ...firstPage, starting_after: lastIdOfFirstPage }]);
        });
    });

    describe('products and prices', () => {
        test.each([
            ['monthly', recurring('month'), { payment_frequency_interval: 'Month', payment_frequency_count: 1 }],
            ['every 3 months', recurring('month', 3), { payment_frequency_interval: 'Month', payment_frequency_count: 3 }],
            ['yearly', recurring('year'), { payment_frequency_interval: 'Year', payment_frequency_count: 1 }]
        ])('creates a price billed %s as a subscription billed at that interval for a 20-year period', async (_label, interval, frequency) => {
            stripeFake.reset({ products: [product('prod_plan')], prices: [price('price_plan', 'prod_plan', { recurring: interval })] });

            await migrate(dodo, 'products');

            expect(dodo.products.map((p) => p.price)).toMatchObject([{
                type: 'recurring_price',
                currency: 'USD',
                price: 900,
                ...frequency,
                subscription_period_interval: 'Year',
                subscription_period_count: 20
            }]);
        });

        test('creates a one-time price as a one-time product that keeps its amount, currency and Stripe IDs', async () => {
            stripeFake.reset({
                products: [product('prod_ebook', { name: 'E-book', description: 'A good read' })],
                prices: [price('price_ebook', 'prod_ebook', { type: 'one_time', recurring: null, unit_amount: 4900, currency: 'eur' })]
            });

            await migrate(dodo, 'products');

            expect(dodo.products).toMatchObject([{
                name: 'E-book',
                description: 'A good read',
                price: { type: 'one_time_price', currency: 'EUR', price: 4900 },
                metadata: { stripe_price_id: 'price_ebook', stripe_product_id: 'prod_ebook', migrated_from: 'stripe' }
            }]);
        });

        test('migrates only active products and their active prices', async () => {
            stripeFake.reset({
                products: [product('prod_live'), product('prod_retired', { active: false })],
                prices: [price('price_live', 'prod_live'), price('price_old', 'prod_live', { active: false }), price('price_retired', 'prod_retired')]
            });

            await migrate(dodo, 'products');

            expect(dodo.products.map((p) => p.metadata.stripe_price_id)).toEqual(['price_live']);
        });

        test.each([
            ['metered (usage-based)', { recurring: recurring('month', 1, 'metered'), unit_amount: 5 }],
            ['tiered', { billing_scheme: 'tiered', unit_amount: null }],
            ['customer-chosen', { unit_amount: null, custom_unit_amount: { minimum: 100, maximum: null, preset: null } }]
        ])('skips a %s price with a warning and still migrates the other prices of its product', async (_label, overrides) => {
            stripeFake.reset({ products: [product('prod_mixed')], prices: [price('price_skipped', 'prod_mixed', overrides), price('price_kept', 'prod_mixed')] });

            const result = await migrate(dodo, 'products');

            expect(dodo.products.map((p) => p.metadata.stripe_price_id)).toEqual(['price_kept']);
            expect(logged(result, ['WARNING'], 'price_skipped')).not.toEqual([]);
        });

        // These are reported (currently as an [ERROR] line) by interval and product rather than by price
        test.each([
            ['weekly', 'week'],
            ['daily', 'day']
        ])('skips a %s price, reporting its unsupported interval, and still migrates the other prices of its product', async (_label, interval) => {
            stripeFake.reset({
                products: [product('prod_mixed')],
                prices: [price('price_skipped', 'prod_mixed', { recurring: recurring(interval) }), price('price_kept', 'prod_mixed')]
            });

            const result = await migrate(dodo, 'products');

            expect(dodo.products.map((p) => p.metadata.stripe_price_id)).toEqual(['price_kept']);
            expect(logged(result, ['WARNING', 'ERROR'], `"${interval}"`)).not.toEqual([]);
        });
    });

    describe('re-running', () => {
        test('a second run creates none of the products, coupons and customers the first run created', async () => {
            stripeFake.reset({
                products: [product('prod_pro')],
                prices: [
                    price('price_monthly', 'prod_pro'),
                    price('price_yearly', 'prod_pro', { recurring: recurring('year'), unit_amount: 9000 }),
                    price('price_lifetime', 'prod_pro', { type: 'one_time', recurring: null, unit_amount: 19900 })
                ],
                coupons: [coupon('SAVE10')],
                customers: [customer('cus_1', 'buyer@example.com')]
            });
            await migrate(dodo, 'products,coupons,customers');
            const callsBefore = dodo.calls.length;

            await migrate(dodo, 'products,coupons,customers');

            expect(requestsAfter(dodo, callsBefore, 'POST')).toEqual([]);
            expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([3, 1, 1]);
        });

        test('a re-run creates only what is new, even with more than 100 products, coupons and customers already in Dodo Payments', async () => {
            stripeFake.reset({
                ...catalog(150),
                coupons: numbered('CODE', 110).map((id) => coupon(id)),
                customers: numbered('cus_', 150).map((id) => customer(id, `${id}@example.com`))
            });
            await migrate(dodo, 'products,coupons,customers');
            stripeFake.data.products.push(product('prod_new'));
            stripeFake.data.prices.push(price('price_new', 'prod_new'));
            stripeFake.data.coupons.push(coupon('NEWCODE'));
            stripeFake.data.customers.push(customer('cus_new', 'new@example.com'));
            const callsBefore = dodo.calls.length;

            await migrate(dodo, 'products,coupons,customers');

            expect(requestsAfter(dodo, callsBefore, 'POST').map((call) => call.body)).toMatchObject([
                { metadata: { stripe_price_id: 'price_new' } },
                { code: 'NEWCODE' },
                { email: 'new@example.com' }
            ]);
        });
    });

    describe('repairing subscriptions an earlier version billed once every 240 intervals', () => {
        beforeEach(() => {
            stripeFake.reset({
                products: [product('prod_pro')],
                prices: [price('price_monthly', 'prod_pro'), price('price_quarterly', 'prod_pro', { recurring: recurring('month', 3) })]
            });
        });

        test('bills them at the Stripe interval for a 20-year period once the user confirms', async () => {
            const monthly = seedLegacyProduct(dodo, 'price_monthly');
            const quarterly = seedLegacyProduct(dodo, 'price_quarterly');
            setTTY(true);
            answerPrompts(expectPrompt(/billing frequency/i, 'yes'));

            const result = await migrate(dodo, 'products');

            const repaired = { subscription_period_count: 20, subscription_period_interval: 'Year' };
            expect([monthly.price, quarterly.price]).toEqual([
                { ...legacyPrice(), ...repaired, payment_frequency_count: 1 },
                { ...legacyPrice(), ...repaired, payment_frequency_count: 3 }
            ]);
            expect(dodo.products).toHaveLength(2);
            expect(result.unexpectedPrompts).toEqual([]);
        });

        test('leaves them untouched when the user declines', async () => {
            const monthly = seedLegacyProduct(dodo, 'price_monthly');
            const quarterly = seedLegacyProduct(dodo, 'price_quarterly');
            setTTY(true);
            answerPrompts(expectPrompt(/billing frequency/i, 'no'));

            await migrate(dodo, 'products');

            expect(dodo.calls.filter((call) => call.method === 'PATCH')).toEqual([]);
            expect([monthly.price, quarterly.price]).toEqual([legacyPrice(), legacyPrice()]);
        });

        test('without a terminal, skips the repair with a warning but still migrates new prices', async () => {
            stripeFake.data.prices.push(price('price_yearly', 'prod_pro', { recurring: recurring('year'), unit_amount: 9000 }));
            seedLegacyProduct(dodo, 'price_monthly');
            seedLegacyProduct(dodo, 'price_quarterly');

            const result = await migrate(dodo, 'products');

            expect(dodo.calls.filter((call) => call.method === 'PATCH')).toEqual([]);
            expect(requestsAfter(dodo, 0, 'POST').map((call) => call.body)).toMatchObject([{ metadata: { stripe_price_id: 'price_yearly' } }]);
            expect(result.unexpectedPrompts).toEqual([]);
            expect(logged(result, ['WARNING'], 'repair')).not.toEqual([]);
        });

        test.each([
            ['metered', { recurring: recurring('month', 1, 'metered'), unit_amount: 5 }],
            ['tiered', { billing_scheme: 'tiered', unit_amount: null }]
        ])('lists one made from a %s price for manual recreation instead of offering to repair it', async (_label, overrides) => {
            stripeFake.reset({ products: [product('prod_api')], prices: [price('price_usage', 'prod_api', overrides)] });
            const legacy = seedLegacyProduct(dodo, 'price_usage');
            setTTY(true);

            const result = await migrate(dodo, 'products');

            expect(result.unexpectedPrompts).toEqual([]);
            expect(dodo.calls.filter((call) => call.method === 'PATCH')).toEqual([]);
            expect(result.logs).toContain(`[LOG] 1. ${legacy.name} (${legacy.product_id})`);
        });
    });

    describe('coupons', () => {
        test.each([
            [15, 1500],
            [12.5, 1250],
            [100, 10000]
        ])('creates a %p%% off coupon as a percentage discount of %p basis points', async (percentOff, basisPoints) => {
            stripeFake.reset({ coupons: [coupon('PERCENT', { percent_off: percentOff })] });

            await migrate(dodo, 'coupons');

            expect(dodo.discounts.map(({ type, amount }) => ({ type, amount }))).toEqual([{ type: 'percentage', amount: basisPoints }]);
        });

        test('creates a 19.9% off coupon as a percentage discount of 1990 basis points', async () => {
            stripeFake.reset({ coupons: [coupon('PERCENT', { percent_off: 19.9 })] });

            await migrate(dodo, 'coupons');

            expect(dodo.discounts.map(({ type, amount }) => ({ type, amount }))).toEqual([{ type: 'percentage', amount: 1990 }]);
        });

        test('uses the coupon ID as the code and keeps its name, falling back to the ID', async () => {
            stripeFake.reset({ coupons: [coupon('LAUNCH', { name: 'Launch week' }), coupon('NONAME', { name: null })] });

            await migrate(dodo, 'coupons');

            expect(dodo.discounts.map(({ code, name, metadata }) => ({ code, name, metadata }))).toEqual([
                { code: 'LAUNCH', name: 'Launch week', metadata: { stripe_coupon_id: 'LAUNCH', migrated_from: 'stripe' } },
                { code: 'NONAME', name: 'NONAME', metadata: { stripe_coupon_id: 'NONAME', migrated_from: 'stripe' } }
            ]);
        });

        test('carries max_redemptions over as usage_limit and redeem_by as expires_at', async () => {
            stripeFake.reset({
                coupons: [
                    coupon('LIMITED', { max_redemptions: 50, redeem_by: Date.UTC(2027, 0, 1) / 1000 }),
                    coupon('OPEN', { max_redemptions: null, redeem_by: null })
                ]
            });

            await migrate(dodo, 'coupons');

            expect(dodo.discounts.map(({ code, usage_limit, expires_at }) => ({ code, usage_limit, expires_at }))).toEqual([
                { code: 'LIMITED', usage_limit: 50, expires_at: '2027-01-01T00:00:00.000Z' },
                { code: 'OPEN', usage_limit: null, expires_at: null }
            ]);
        });

        test('counts only the uses left and skips a coupon with none left', async () => {
            stripeFake.reset({
                coupons: [
                    coupon('MOSTLYUSED', { max_redemptions: 100, times_redeemed: 95 }),
                    coupon('USEDUP', { max_redemptions: 10, times_redeemed: 10 }),
                    coupon('OVERUSED', { max_redemptions: 10, times_redeemed: 12 }),
                    coupon('OPENUSED', { max_redemptions: null, times_redeemed: 40 })
                ]
            });

            const result = await migrate(dodo, 'coupons');

            expect(dodo.discounts.map(({ code, usage_limit }) => ({ code, usage_limit }))).toEqual([
                { code: 'MOSTLYUSED', usage_limit: 5 },
                { code: 'OPENUSED', usage_limit: null }
            ]);
            expect(result.output).toContain('Skipping coupon USEDUP - all 10 of its uses have been redeemed');
            expect(result.output).toContain('Skipping coupon OVERUSED - all 10 of its uses have been redeemed');
        });

        test('migrates fixed-amount coupons as flat discounts, one currency row per Stripe currency', async () => {
            stripeFake.reset({
                coupons: [
                    coupon('FIVEOFF', { percent_off: null, amount_off: 500, currency: 'usd' }),
                    coupon('MULTI', { percent_off: null, amount_off: 1000, currency: 'usd', currency_options: { usd: { amount_off: 1000 }, eur: { amount_off: 900 } } }),
                    coupon('TENPCT')
                ]
            });

            await migrate(dodo, 'coupons');

            const byCode = (code: string) => dodo.discounts.find((d) => d.code === code) as any;
            expect([byCode('FIVEOFF').type, byCode('FIVEOFF').amount, byCode('FIVEOFF').currency_options]).toEqual([
                'flat', 500, [{ currency: 'USD', max_amount_possible: 500, minimum_subtotal: 0, is_default: true }]
            ]);
            expect(byCode('MULTI').currency_options).toEqual([
                { currency: 'USD', max_amount_possible: 1000, minimum_subtotal: 0, is_default: true },
                { currency: 'EUR', max_amount_possible: 900, minimum_subtotal: 0, is_default: false }
            ]);
            expect(byCode('TENPCT').type).toBe('percentage');
        });

        describe('duration and product restrictions', () => {
            const recurring = (interval: 'Month' | 'Year') => ({
                type: 'recurring_price', currency: 'USD', price: 900, discount: 0, purchasing_power_parity: false,
                payment_frequency_count: 1, payment_frequency_interval: interval, subscription_period_count: 20, subscription_period_interval: 'Year'
            });
            const seedMigrated = (stripeProductId: string, interval: 'Month' | 'Year'): FakeProduct => dodo.seedProduct({
                name: stripeProductId,
                metadata: { stripe_price_id: `price_${stripeProductId}`, stripe_product_id: stripeProductId, migrated_from: 'stripe' },
                price: recurring(interval) as any
            });
            const cyclesAndRestriction = (code: string) => {
                const d = dodo.discounts.find((x) => x.code === code) as any;
                // Dodo reports an unrestricted discount as restricted_to: []
                return [d?.subscription_cycles ?? null, d?.restricted_to?.length ? d.restricted_to : null];
            };

            test('once is one billing period, forever has no limit', async () => {
                seedMigrated('prod_monthly', 'Month');
                stripeFake.reset({ coupons: [coupon('ONCE', { duration: 'once' }), coupon('FOREVER', { duration: 'forever' })] });

                await migrate(dodo, 'coupons');

                expect(cyclesAndRestriction('ONCE')).toEqual([1, null]);
                expect(cyclesAndRestriction('FOREVER')).toEqual([null, null]);
            });

            test('keeps the products a coupon is restricted to, and converts repeating months to that plan\'s billing periods', async () => {
                const monthly = seedMigrated('prod_monthly', 'Month');
                const yearly = seedMigrated('prod_yearly', 'Year');
                stripeFake.reset({
                    coupons: [
                        coupon('YEARLY3', { duration: 'repeating', duration_in_months: 3, applies_to: { products: ['prod_yearly'] } }),
                        coupon('MONTHLY3', { duration: 'repeating', duration_in_months: 3, applies_to: { products: ['prod_monthly'] } })
                    ]
                });

                await migrate(dodo, 'coupons');

                expect(cyclesAndRestriction('YEARLY3')).toEqual([1, [yearly.product_id]]);
                expect(cyclesAndRestriction('MONTHLY3')).toEqual([3, [monthly.product_id]]);
            });

            test('skips a restricted coupon whose products have not been migrated, instead of opening it to every product', async () => {
                stripeFake.reset({ coupons: [coupon('PRO_ONLY', { applies_to: { products: ['prod_not_migrated'] } }), coupon('TENPCT')] });

                const result = await migrate(dodo, 'coupons');

                expect(dodo.discounts.map((d) => d.code)).toEqual(['TENPCT']);
                expect(logged(result, ['WARNING'], 'PRO_ONLY')).not.toEqual([]);
            });
        });

        test('skips coupons Stripe no longer considers valid', async () => {
            stripeFake.reset({ coupons: [coupon('EXPIRED', { valid: false }), coupon('TENPCT')] });

            await migrate(dodo, 'coupons');

            expect(dodo.discounts.map((d) => d.code)).toEqual(['TENPCT']);
        });

        test('skips a coupon whose code already exists in Dodo Payments in any letter case, without trying to create it', async () => {
            dodo.discounts.push({ discount_id: dodo.nextId('dsc'), code: 'save10', type: 'percentage', amount: 1000, created_at: dodo.timestamp() });
            stripeFake.reset({ coupons: [coupon('SAVE10'), coupon('NEW20', { percent_off: 20 })] });

            await migrate(dodo, 'coupons');

            expect(requestsAfter(dodo, 0, 'POST').map((call) => call.body)).toMatchObject([{ code: 'NEW20' }]);
        });
    });

    describe('customers', () => {
        test('creates each customer with email, name, international phone number and Stripe customer ID', async () => {
            stripeFake.reset({ customers: [customer('cus_1', 'Buyer@Example.com', { name: 'Buyer', phone: '+1 (415) 555-0123' })] });

            await migrate(dodo, 'customers');

            expect(dodo.customers.map(({ email, name, phone_number, metadata }) => ({ email, name, phone_number, metadata }))).toEqual([
                { email: 'Buyer@Example.com', name: 'Buyer', phone_number: '+14155550123', metadata: { stripe_customer_id: 'cus_1', migrated_from: 'stripe' } }
            ]);
        });

        test('a customer without a name is created with the email as the name, as Dodo Payments requires a name', async () => {
            stripeFake.reset({ customers: [customer('cus_1', ' anon@example.com ', { name: null })] });

            await migrate(dodo, 'customers');

            expect(dodo.customers.map((c) => [c.email, c.name])).toEqual([['anon@example.com', 'anon@example.com']]);
        });

        test('still creates a customer whose phone number is not in international format, without the phone number', async () => {
            stripeFake.reset({ customers: [customer('cus_1', 'buyer@example.com', { phone: '555-0123' })] });

            await migrate(dodo, 'customers');

            expect(dodo.customers.map((c) => [c.email, c.phone_number])).toEqual([['buyer@example.com', null]]);
        });

        test('skips a customer whose email already exists in Dodo Payments in any letter case', async () => {
            dodo.customers.push({ customer_id: dodo.nextId('cus'), email: 'Buyer@Example.com', name: 'Buyer', phone_number: null, metadata: {}, created_at: dodo.timestamp() });
            stripeFake.reset({ customers: [customer('cus_known', 'buyer@example.com'), customer('cus_new', 'new@example.com')] });

            await migrate(dodo, 'customers');

            expect(requestsAfter(dodo, 0, 'POST').map((call) => call.body)).toMatchObject([{ email: 'new@example.com' }]);
        });

        test('skips customers without an email, because Dodo Payments requires one', async () => {
            stripeFake.reset({ customers: [customer('cus_anonymous', null), customer('cus_1', 'buyer@example.com')] });

            await migrate(dodo, 'customers');

            expect(dodo.customers.map((c) => c.metadata.stripe_customer_id)).toEqual(['cus_1']);
        });

        test('migrates only the first of several Stripe customers that share an email', async () => {
            stripeFake.reset({ customers: [customer('cus_first', 'twin@example.com'), customer('cus_second', 'Twin@Example.com')] });

            await migrate(dodo, 'customers');

            expect(dodo.customers.map((c) => c.metadata.stripe_customer_id)).toEqual(['cus_first']);
        });
    });

    describe('connecting and confirming', () => {
        test('stops with exit code 1 before touching Dodo Payments when Stripe rejects the API key', async () => {
            stripeFake.reset({ account: new Error('Invalid API Key provided'), ...catalog(1) });

            const result = await migrate(dodo, 'products');

            expect(result.exitCodes).toEqual([1]);
            expect(dodo.calls).toEqual([]);
        });

        test('in a terminal, asks before creating each type and creates only what the user confirms', async () => {
            stripeFake.reset({ ...catalog(1), coupons: [coupon('SAVE10')], customers: [customer('cus_1', 'buyer@example.com')] });
            setTTY(true);
            answerPrompts(expectPrompt(/products/i, 'yes'), expectPrompt(/coupons/i, 'no'), expectPrompt(/customers/i, 'yes'));

            const result = await migrate(dodo, 'products,coupons,customers');

            expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([1, 0, 1]);
            expect(result.unexpectedPrompts).toEqual([]);
            expect(pendingAnswers()).toBe(0);
        });
    });
});

describe('stripe: free trials', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('keeps the trial on subscription prices, and adds none where Stripe has none', async () => {
        stripeFake.reset({
            products: [{ id: 'prod_pro', name: 'Pro', description: null, active: true }],
            prices: [
                { ...monthlyPrice, id: 'price_trial', recurring: { ...monthlyPrice.recurring, trial_period_days: 14 } },
                { ...monthlyPrice, id: 'price_no_trial', recurring: { ...monthlyPrice.recurring, trial_period_days: null } }
            ]
        });

        const result = await runHandler(stripeProvider.handler, { 'provider-api-key': 'sk_test_fake', ...dodoArgv(dodo.brandId), 'migrate-types': 'products' });

        const byPrice = (id: string) => dodo.products.find((p) => p.metadata?.stripe_price_id === id);
        expect((byPrice('price_trial')?.price as any).trial_period_days).toBe(14);
        expect((byPrice('price_no_trial')?.price as any).trial_period_days ?? 0).toBe(0);
        expect(result.output).toContain('14-day free trial');
    });
});
