import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { answerPrompts, expectPrompt, pendingAnswers, resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createPaddleFake, type PaddleFakeData, type PaddleFakeOptions } from '../helpers/providers/paddle';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { requestLog, resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const paddle = await import('../../src/providers/paddle/index');

type Obj = Record<string, any>;

const product = (id: string, overrides: Obj = {}) => ({ id, name: `Product ${id}`, description: `About ${id}`, status: 'active', ...overrides });

const price = (id: string, productId: string, overrides: Obj = {}) => ({
    id,
    product_id: productId,
    status: 'active',
    billing_cycle: { interval: 'month', frequency: 1 },
    trial_period: null,
    unit_price: { amount: '900', currency_code: 'USD' },
    tax_mode: 'external',
    ...overrides
});

const oneTime = (id: string, productId: string, overrides: Obj = {}) => price(id, productId, { billing_cycle: null, unit_price: { amount: '4900', currency_code: 'USD' }, ...overrides });

const discount = (code: string, overrides: Obj = {}) => ({
    id: `dsc_${code}`,
    status: 'active',
    code,
    description: `${code} description`,
    type: 'percentage',
    amount: '10',
    recur: false,
    maximum_recurring_intervals: null,
    restrict_to: null,
    expires_at: null,
    usage_limit: null,
    ...overrides
});

const customer = (id: string, email: string, overrides: Obj = {}) => ({ id, email, name: `Name ${id}`, status: 'active', ...overrides });

const FUTURE = '2099-01-01T00:00:00Z';
const PAST = '2001-01-01T00:00:00Z';

/** Two products: pro_1 (monthly + one-time) and pro_2 (yearly). */
const catalog = (): Pick<PaddleFakeData, 'products' | 'prices'> => ({
    products: [product('pro_1'), product('pro_2')],
    prices: [price('pri_monthly', 'pro_1'), oneTime('pri_lifetime', 'pro_1'), price('pri_yearly', 'pro_2', { billing_cycle: { interval: 'year', frequency: 1 }, unit_price: { amount: '9000', currency_code: 'USD' } })]
});

describe('paddle provider (mocked contract)', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    const argv = (types: string, extra: Obj = { 'paddle-environment': 'sandbox' }) => ({
        'provider-api-key': 'pdl_sdbx_fake',
        ...extra,
        ...dodoArgv(dodo.brandId),
        'migrate-types': types
    });

    const run = (args: Obj) => runHandler(paddle.default.handler, args);

    const posted = (path: string) => dodo.calls.filter((call) => call.method === 'POST' && call.path === path).map((call) => call.body as Obj);
    const productBody = (paddlePriceId: string) => posted('/products').find((body) => body.metadata?.paddle_price_id === paddlePriceId);
    const discountBody = (code: string) => posted('/discounts').find((body) => body.code === code);
    const dodoIdsOfPrices = (...paddlePriceIds: string[]) =>
        paddlePriceIds.map((id) => dodo.products.find((p) => p.metadata.paddle_price_id === id)?.product_id).sort();

    describe('re-run idempotency', () => {
        test('a second run creates no products, discounts or customers that already exist', async () => {
            createPaddleFake({
                products: [product('pro_1')],
                prices: [price('pri_monthly', 'pro_1'), oneTime('pri_lifetime', 'pro_1')],
                discounts: [discount('PADDLE10')],
                customers: [customer('ctm_1', 'buyer@example.com')]
            });

            const first = await run(argv('products,discounts,customers'));
            const second = await run(argv('products,discounts,customers'));

            expect([first.exitCodes, second.exitCodes]).toEqual([[0], [0]]);
            expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([2, 1, 1]);
            expect(second.output).toContain('2 price(s) were already migrated');
            expect(second.output).toContain('1 discount(s) already exist');
            expect(second.output).toContain('1 customer(s) already exist');
        });

        test('existing Dodo products are found across more than one Dodo page (>100)', async () => {
            const ids = Array.from({ length: 120 }, (_, i) => `pri_${String(i).padStart(3, '0')}`);
            createPaddleFake({ products: [product('pro_1')], prices: ids.map((id) => price(id, 'pro_1')) });
            for (const id of ids) {
                dodo.seedProduct({ metadata: { paddle_product_id: 'pro_1', paddle_price_id: id, migrated_from: 'paddle' }, price: { type: 'one_time_price', currency: 'USD', price: 900 } });
            }

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/products')).toHaveLength(0);
            expect(result.output).toContain('120 price(s) were already migrated');
        });

        test('discount codes and customer emails are matched case-insensitively', async () => {
            createPaddleFake({ discounts: [discount('Summer20')], customers: [customer('ctm_1', 'Buyer@Example.com')] });
            dodo.discounts.push({ discount_id: 'dsc_existing', code: 'SUMMER20', type: 'percentage', amount: 2000, restricted_to: [], created_at: dodo.timestamp() });
            dodo.customers.push({ customer_id: 'cus_existing', email: 'buyer@example.com', name: 'Buyer', phone_number: null, metadata: {}, created_at: dodo.timestamp() });

            const result = await run(argv('discounts,customers'));

            expect(result.exitCodes).toEqual([0]);
            expect([posted('/discounts').length, posted('/customers').length]).toEqual([0, 0]);
        });
    });

    describe('Paddle environment and base URL', () => {
        const paddleHosts = () => [...new Set(requestLog.map((r) => new URL(r.url).host).filter((host) => host !== 'test.dodopayments.com'))];

        test('--paddle-environment production reads from api.paddle.com', async () => {
            createPaddleFake(catalog(), 'production');

            const result = await run(argv('products', { 'paddle-environment': 'production' }));

            expect(result.exitCodes).toEqual([0]);
            expect(paddleHosts()).toEqual(['api.paddle.com']);
            expect(dodo.products).toHaveLength(3);
        });

        test('--paddle-environment sandbox reads from sandbox-api.paddle.com', async () => {
            createPaddleFake(catalog(), 'sandbox');

            const result = await run(argv('products', { 'paddle-environment': 'sandbox' }));

            expect(result.exitCodes).toEqual([0]);
            expect(paddleHosts()).toEqual(['sandbox-api.paddle.com']);
        });

        test('without --paddle-environment a live key reads from api.paddle.com', async () => {
            createPaddleFake({ products: [] });

            await run({ ...argv('products', {}), 'provider-api-key': 'pdl_live_fake' });

            expect(paddleHosts()).toEqual(['api.paddle.com']);
        });

        test('without --paddle-environment a sandbox key reads from sandbox-api.paddle.com', async () => {
            createPaddleFake(catalog(), 'sandbox');

            const result = await run(argv('products', {}));

            expect(result.exitCodes).toEqual([0]);
            expect(paddleHosts()).toEqual(['sandbox-api.paddle.com']);
        });

        test('a key for the other environment fails the connection check and exits 1 before writing', async () => {
            createPaddleFake(catalog(), 'production');

            const result = await run(argv('products', { 'paddle-environment': 'sandbox' }));

            expect(result.exitCodes).toEqual([1]);
            expect(result.output).toContain('Failed to connect to Paddle');
            expect(dodo.calls).toHaveLength(0);
        });

        test('sends the bearer key on every Paddle request', async () => {
            const seen: string[] = [];
            const original = globalThis.fetch;
            createPaddleFake(catalog(), 'sandbox');
            globalThis.fetch = Object.assign(async (input: any, init?: RequestInit) => {
                const request = new Request(input, init);
                if (new URL(request.url).host === 'sandbox-api.paddle.com') seen.push(`${request.headers.get('authorization')} v${request.headers.get('paddle-version')}`);
                return original(request);
            }, { preconnect: () => {} });
            try {
                await run(argv('products'));
            } finally {
                globalThis.fetch = original;
            }

            expect(seen.length).toBeGreaterThan(0);
            expect(new Set(seen)).toEqual(new Set(['Bearer pdl_sdbx_fake v1']));
        });
    });

    describe('pagination', () => {
        // Real Paddle caps per_page at its maximum and returns `next` on every page, including the last one
        const realistic: PaddleFakeOptions = { maxPerPage: 2, alwaysReturnNext: true };

        test('reads every page of products, prices, discounts and customers', async () => {
            const n = 5;
            const table = createPaddleFake({
                products: Array.from({ length: n }, (_, i) => product(`pro_${i}`)),
                prices: Array.from({ length: n }, (_, i) => price(`pri_${i}`, `pro_${i}`)),
                discounts: Array.from({ length: n }, (_, i) => discount(`CODE${i}`)),
                customers: Array.from({ length: n }, (_, i) => customer(`ctm_${i}`, `c${i}@example.com`))
            }, 'sandbox', realistic);

            const result = await run(argv('products,discounts,customers'));

            expect(result.exitCodes).toEqual([0]);
            expect([dodo.products.length, dodo.discounts.length, dodo.customers.length]).toEqual([n, n, n]);
            const afters = table.calls.filter((c) => c.path === '/prices').map((c) => c.query.after ?? null);
            expect(afters).toEqual([null, 'pri_1', 'pri_3', 'pri_4']);
        });

        test('stops when the next page is empty even though `next` is always set', async () => {
            const table = createPaddleFake({ products: [product('pro_1')], prices: [price('pri_1', 'pro_1')] }, 'sandbox', { alwaysReturnNext: true });

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(table.calls.filter((c) => c.path === '/prices')).toHaveLength(2);
            expect(dodo.products).toHaveLength(1);
        });

        test('asks for 200 items per page', async () => {
            const table = createPaddleFake(catalog());

            await run(argv('products'));

            expect(table.calls.filter((c) => c.path === '/prices').map((c) => c.query.per_page)).toEqual(['200']);
        });
    });

    describe('products: one-time vs recurring prices', () => {
        test('a monthly price becomes a 20-year recurring product, a one-time price a one-time product', async () => {
            createPaddleFake({ products: [product('pro_1', { description: null })], prices: [price('pri_monthly', 'pro_1'), oneTime('pri_lifetime', 'pro_1')] });

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(productBody('pri_monthly')).toEqual({
                name: 'Product pro_1',
                description: '',
                tax_category: 'saas',
                brand_id: dodo.brandId,
                price: {
                    currency: 'USD',
                    price: 900,
                    discount: 0,
                    purchasing_power_parity: false,
                    type: 'recurring_price',
                    billing_period: 'monthly',
                    payment_frequency_interval: 'Month',
                    payment_frequency_count: 1,
                    subscription_period_interval: 'Year',
                    subscription_period_count: 20
                },
                metadata: { paddle_product_id: 'pro_1', paddle_price_id: 'pri_monthly', migrated_from: 'paddle' }
            });
            expect(productBody('pri_lifetime')?.price).toEqual({ currency: 'USD', price: 4900, discount: 0, purchasing_power_parity: false, type: 'one_time_price' });
        });

        test('maps yearly and multi-month cycles, uppercases the currency and keeps tax-inclusive pricing', async () => {
            createPaddleFake({
                products: [product('pro_1')],
                prices: [
                    price('pri_yearly', 'pro_1', { billing_cycle: { interval: 'year', frequency: 1 }, tax_mode: 'internal' }),
                    price('pri_quarterly', 'pro_1', { billing_cycle: { interval: 'month', frequency: 3 }, unit_price: { amount: '2500', currency_code: 'eur' } }),
                    oneTime('pri_once_incl', 'pro_1', { tax_mode: 'internal' })
                ]
            });

            await run(argv('products'));

            const yearly = productBody('pri_yearly')!.price;
            const quarterly = productBody('pri_quarterly')!.price;
            expect([yearly.payment_frequency_interval, yearly.payment_frequency_count, yearly.billing_period, yearly.tax_inclusive]).toEqual(['Year', 1, 'yearly', true]);
            expect([quarterly.payment_frequency_interval, quarterly.payment_frequency_count, quarterly.currency, quarterly.price]).toEqual(['Month', 3, 'EUR', 2500]);
            expect('tax_inclusive' in quarterly).toBe(false);
            expect(productBody('pri_once_incl')!.price.tax_inclusive).toBe(true);
        });

        test('skips archived products, archived prices, products without prices, weekly/daily cycles and invalid amounts', async () => {
            createPaddleFake({
                products: [product('pro_ok'), product('pro_archived', { status: 'archived' }), product('pro_empty')],
                prices: [
                    price('pri_ok', 'pro_ok'),
                    price('pri_archived', 'pro_ok', { status: 'archived' }),
                    price('pri_weekly', 'pro_ok', { billing_cycle: { interval: 'week', frequency: 1 } }),
                    price('pri_daily', 'pro_ok', { billing_cycle: { interval: 'day', frequency: 7 } }),
                    price('pri_bad_amount', 'pro_ok', { unit_price: { amount: 'abc', currency_code: 'USD' } }),
                    price('pri_of_archived', 'pro_archived')
                ]
            });

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/products').map((b) => b.metadata.paddle_price_id)).toEqual(['pri_ok']);
            expect(result.output).toContain('Skipping archived product: Product pro_archived');
            expect(result.output).toContain('Skipping product Product pro_empty - no prices found');
            expect(result.output).toContain('Unsupported billing interval "week"');
            expect(result.output).toContain('Unsupported billing interval "day"');
            expect(result.output).toContain('Invalid price amount "abc"');
        });

        test('asks before creating when interactive, and creates nothing when declined', async () => {
            setTTY(true);
            createPaddleFake(catalog());
            answerPrompts(expectPrompt(/Proceed with migrating 3 products/, 'no'));

            const result = await run(argv('products'));

            expect(result.unexpectedPrompts).toEqual([]);
            expect(pendingAnswers()).toBe(0);
            expect(dodo.products).toHaveLength(0);
            expect(result.output).toContain('Products migration cancelled by user.');
        });
    });

    describe('products: free trials (PR #53, paddleTrialDays)', () => {
        test.each([
            ['14 days', { interval: 'day', frequency: 14 }, 14],
            ['2 weeks', { interval: 'week', frequency: 2 }, 14],
            ['1 month', { interval: 'month', frequency: 1 }, 30],
            ['3 months', { interval: 'month', frequency: 3 }, 90],
            ['1 year', { interval: 'year', frequency: 1 }, 365]
        ])('a %s trial is kept as trial_period_days', async (_label, trial, days) => {
            createPaddleFake({ products: [product('pro_1')], prices: [price('pri_trial', 'pro_1', { trial_period: trial })] });

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(productBody('pri_trial')!.price.trial_period_days).toBe(days);
            expect(dodo.products[0].price.trial_period_days).toBe(days);
            expect(result.output).toContain(`Free trial: ${days} days`);
        });

        test.each([
            ['null', null],
            ['missing', undefined]
        ])('no trial (%s) means 0 days: trial_period_days is not sent', async (_label, trial) => {
            createPaddleFake({ products: [product('pro_1')], prices: [price('pri_no_trial', 'pro_1', { trial_period: trial })] });

            await run(argv('products'));

            expect('trial_period_days' in productBody('pri_no_trial')!.price).toBe(false);
        });

        test.each([
            ['an unknown interval', { interval: 'hour', frequency: 1 }],
            ['frequency 0', { interval: 'day', frequency: 0 }],
            ['a negative frequency', { interval: 'week', frequency: -1 }],
            ['no frequency', { interval: 'day' }],
            ['no interval', { frequency: 14 }],
            ['a non-numeric frequency', { interval: 'day', frequency: '14' }]
        ])('a trial with %s cannot be converted: that price is skipped with a warning, the rest migrate', async (_label, trial) => {
            createPaddleFake({ products: [product('pro_1')], prices: [price('pri_bad_trial', 'pro_1', { trial_period: trial }), price('pri_fine', 'pro_1')] });

            const result = await run(argv('products'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/products').map((b) => b.metadata.paddle_price_id)).toEqual(['pri_fine']);
            expect(result.output).toContain(`Unsupported trial period ${JSON.stringify(trial)} for product "Product pro_1", skipping this price.`);
        });

        test('one-time prices never carry a trial', async () => {
            createPaddleFake({ products: [product('pro_1')], prices: [oneTime('pri_once', 'pro_1', { trial_period: { interval: 'day', frequency: 7 } })] });

            await run(argv('products'));

            expect('trial_period_days' in productBody('pri_once')!.price).toBe(false);
        });
    });

    describe('discounts: duration on subscriptions (PR #51)', () => {
        test.each([
            ['recur=false (first payment only) -> 1 cycle', { recur: false, maximum_recurring_intervals: null }, 1],
            ['recur=false ignores maximum_recurring_intervals -> 1 cycle', { recur: false, maximum_recurring_intervals: 6 }, 1],
            ['recur=true with maximum_recurring_intervals=3 -> 3 cycles', { recur: true, maximum_recurring_intervals: 3 }, 3],
            ['recur=true with maximum_recurring_intervals=12 -> 12 cycles', { recur: true, maximum_recurring_intervals: 12 }, 12],
            ['recur=true forever (null) -> every renewal', { recur: true, maximum_recurring_intervals: null }, null],
            ['recur=true without maximum_recurring_intervals -> every renewal', { recur: true, maximum_recurring_intervals: undefined }, null]
        ])('%s', async (_label, fields, cycles) => {
            createPaddleFake({ discounts: [discount('DUR', fields)] });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(discountBody('DUR')!.subscription_cycles).toBe(cycles);
            expect(result.output).toContain(`Subscription duration: ${cycles ? `${cycles} billing period(s)` : 'Every renewal'}`);
        });
    });

    describe('discounts: amounts, limits and skips', () => {
        test('maps a percentage to basis points with code, name, usage limit and expiry', async () => {
            createPaddleFake({
                discounts: [
                    discount('HALF', { amount: '12.5', usage_limit: 50, expires_at: FUTURE }),
                    discount('NODESC', { description: null })
                ]
            });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(discountBody('HALF')).toEqual({
                code: 'HALF',
                name: 'HALF description',
                type: 'percentage',
                amount: 1250,
                usage_limit: 50,
                expires_at: new Date(FUTURE).toISOString(),
                restricted_to: null,
                subscription_cycles: 1,
                brand_id: dodo.brandId
            });
            expect(discountBody('NODESC')).toMatchObject({ name: 'NODESC', usage_limit: null, expires_at: null });
        });

        test('counts only the uses left and skips a discount with none left', async () => {
            createPaddleFake({
                discounts: [
                    discount('MOSTLYUSED', { usage_limit: 100, times_used: 95 }),
                    discount('USEDUP', { usage_limit: 10, times_used: 10 }),
                    discount('OVERUSED', { usage_limit: 10, times_used: 12 }),
                    discount('OPENUSED', { usage_limit: null, times_used: 40 })
                ]
            });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(discountBody('MOSTLYUSED')!.usage_limit).toBe(5);
            expect(discountBody('OPENUSED')!.usage_limit).toBeNull();
            expect(discountBody('USEDUP')).toBeUndefined();
            expect(discountBody('OVERUSED')).toBeUndefined();
            expect(result.output).toContain('Skipping discount "USEDUP" - all 10 of its uses have been redeemed');
            expect(result.output).toContain('Skipping discount "OVERUSED" - all 10 of its uses have been redeemed');
        });

        test('skips per-seat and unknown types, inactive, expired, code-less and out-of-range discounts', async () => {
            createPaddleFake({
                discounts: [
                    discount('OK'),
                    discount('NOCURRENCY', { type: 'flat', amount: '500' }),
                    discount('SEAT5', { type: 'flat_per_seat', amount: '500' }),
                    discount('ARCHIVED', { status: 'archived' }),
                    discount('OLD', { expires_at: PAST }),
                    discount('', { id: 'dsc_nocode', code: null }),
                    discount('TOOMUCH', { amount: '150' }),
                    discount('NOTANUM', { amount: 'ten' })
                ]
            });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/discounts').map((b) => b.code)).toEqual(['OK']);
            expect(result.output).toContain('Skipping flat-amount discount "NOCURRENCY" - invalid amount "500" or missing currency');
            expect(result.output).toContain('Skipping discount "SEAT5" - unsupported type: flat_per_seat');
            expect(result.output).toContain('Skipping inactive discount: ARCHIVED');
            expect(result.output).toContain('Skipping expired discount: OLD');
            expect(result.output).toContain('Skipping discount "dsc_nocode" - no code found');
            expect(result.output).toContain('Invalid discount amount "150"');
            expect(result.output).toContain('Invalid discount amount "ten"');
        });

        test('a flat discount becomes a Dodo flat discount in its currency', async () => {
            createPaddleFake({ discounts: [discount('FLAT5', { type: 'flat', amount: '500', currency_code: 'EUR' })] });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            const d = dodo.discounts.find((x) => x.code === 'FLAT5') as any;
            expect([d?.type, d?.amount, d?.currency_options]).toEqual(['flat', 500, [{ currency: 'EUR', max_amount_possible: 500, minimum_subtotal: 0, is_default: true }]]);
            expect(result.output).toContain('EUR 5.00 off');
        });
    });

    describe('discounts: product restrictions (PR #51)', () => {
        test('restrict_to by product (pro_) and price (pri_) ids maps to the Dodo products migrated in the same run', async () => {
            createPaddleFake({
                ...catalog(),
                discounts: [
                    discount('BYPRODUCT', { restrict_to: ['pro_1'] }),
                    discount('BYPRICE', { restrict_to: ['pri_yearly'] }),
                    discount('MIXED', { restrict_to: ['pri_monthly', 'pro_2'] }),
                    discount('PARTIAL', { restrict_to: ['pro_2', 'pro_never_migrated', 'pri_never_migrated'] }),
                    discount('EVERYTHING')
                ]
            });

            const result = await run(argv('products,discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(discountBody('BYPRODUCT')!.restricted_to.sort()).toEqual(dodoIdsOfPrices('pri_monthly', 'pri_lifetime'));
            expect(discountBody('BYPRICE')!.restricted_to).toEqual(dodoIdsOfPrices('pri_yearly'));
            expect(discountBody('MIXED')!.restricted_to.sort()).toEqual(dodoIdsOfPrices('pri_monthly', 'pri_yearly'));
            expect(discountBody('PARTIAL')!.restricted_to).toEqual(dodoIdsOfPrices('pri_yearly'));
            expect(discountBody('EVERYTHING')!.restricted_to).toBeNull();
            expect(result.output).toContain('Applies to: 2 product(s)');
            expect(result.output).toContain('Applies to: All products');
        });

        test('a restriction listing a product and one of its prices does not duplicate the Dodo product', async () => {
            createPaddleFake({ ...catalog(), discounts: [discount('BOTH', { restrict_to: ['pro_2', 'pri_yearly'] })] });

            await run(argv('products,discounts'));

            expect(discountBody('BOTH')!.restricted_to).toEqual(dodoIdsOfPrices('pri_yearly'));
        });

        test('restrictions resolve to products migrated by an earlier run', async () => {
            createPaddleFake({ ...catalog(), discounts: [discount('LATER', { restrict_to: ['pri_monthly'] })] });
            await run(argv('products'));
            const productCalls = posted('/products').length;

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/products')).toHaveLength(productCalls);
            expect(discountBody('LATER')!.restricted_to).toEqual(dodoIdsOfPrices('pri_monthly'));
        });

        test('a restricted discount whose products were not migrated is skipped with a warning; unrestricted ones still migrate', async () => {
            createPaddleFake({
                ...catalog(),
                discounts: [discount('ORPHAN', { restrict_to: ['pro_1', 'pri_yearly'] }), discount('OPEN')]
            });

            const result = await run(argv('discounts'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/discounts').map((b) => b.code)).toEqual(['OPEN']);
            expect(result.output).toContain('Skipping discount "ORPHAN" - it is restricted to specific products, none of which have been migrated to Dodo Payments yet.');
        });

        test('products of another brand do not satisfy a restriction', async () => {
            dodo.brands.push({ brand_id: 'brd_other', name: 'Other' });
            dodo.seedProduct({ brand_id: 'brd_other', metadata: { paddle_product_id: 'pro_1', paddle_price_id: 'pri_monthly' }, price: { type: 'one_time_price', currency: 'USD', price: 900 } });
            createPaddleFake({ discounts: [discount('OTHERBRAND', { restrict_to: ['pro_1'] })] });

            const result = await run(argv('discounts'));

            expect(posted('/discounts')).toHaveLength(0);
            expect(result.output).toContain('Skipping discount "OTHERBRAND"');
        });

        test('an empty restrict_to array means every product', async () => {
            createPaddleFake({ discounts: [discount('EMPTY', { restrict_to: [] })] });

            await run(argv('discounts'));

            expect(discountBody('EMPTY')!.restricted_to).toBeNull();
        });
    });

    describe('customers', () => {
        test('migrates email, name and the Paddle id; skips inactive and email-less customers', async () => {
            createPaddleFake({
                customers: [
                    customer('ctm_1', 'named@example.com', { name: 'Named Buyer' }),
                    customer('ctm_2', 'archived@example.com', { status: 'archived' }),
                    customer('ctm_3', null as any)
                ]
            });

            const result = await run(argv('customers'));

            expect(result.exitCodes).toEqual([0]);
            expect(posted('/customers')).toHaveLength(1);
            expect(posted('/customers')[0]).toMatchObject({
                email: 'named@example.com',
                name: 'Named Buyer',
                brand_id: dodo.brandId,
                metadata: { paddle_customer_id: 'ctm_1', migrated_from: 'paddle' }
            });
            expect(result.output).toContain('Skipping inactive customer: ctm_2');
            expect(result.output).toContain('Skipping customer ctm_3 - no email address');
        });

        test('a customer without a name is still migrated', async () => {
            createPaddleFake({ customers: [customer('ctm_1', 'anon@example.com', { name: null })] });

            const result = await run(argv('customers'));

            expect(result.exitCodes).toEqual([0]);
            expect(dodo.customers.map((c) => c.email)).toEqual(['anon@example.com']);
            expect(result.output).toContain('1. anon@example.com');
        });

        test('a customer without a name is sent with a name, as the Dodo API requires', async () => {
            createPaddleFake({ customers: [customer('ctm_1', 'anon@example.com', { name: null })] });

            await run(argv('customers'));

            expect(typeof posted('/customers')[0].name).toBe('string');
        });
    });
});
