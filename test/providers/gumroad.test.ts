import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { answerPrompts, expectPrompt, pendingAnswers, resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createGumroadFake, type GumroadFakeData } from '../helpers/providers/gumroad';
import { createFakeDodo, DODO_TEST_ORIGIN, type FakeDodo, type FakeProduct } from '../helpers/fakeDodo';
import { jsonResponse, registerHost, resetFetchRouter, type FakeRequest, type RouteTable } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: gumroadProvider } = await import('../../src/providers/gumroad/index');

// Gumroad and Dodo list calls are throttled (100ms each), and a 429 retry waits 1s
const TIMEOUT = 20_000;

type Obj = Record<string, any>;
/** A Gumroad API object (products, sales and offer codes all have an id) */
type Gum = Obj & { id: string };

const product = (id: string, overrides: Obj = {}): Gum => ({
    id,
    name: id,
    description: null,
    price: 1000,
    currency: 'usd',
    customizable_price: null,
    published: true,
    deleted: false,
    is_tiered_membership: false,
    recurrences: null,
    subscription_duration: null,
    variants: [],
    ...overrides
});

const tier = (name: string, prices: Record<string, number>, payWhatYouWant = false): Obj => ({
    name,
    price_difference: 0,
    is_pay_what_you_want: payWhatYouWant,
    recurrence_prices: Object.fromEntries(Object.entries(prices).map(([recurrence, cents]) => [recurrence, { price_cents: cents, suggested_price_cents: null }]))
});

/** A tiered membership as Gumroad's API returns it (tiers are the options of the "Tier" variant category). */
const membership = (id: string, name: string, tiers: Obj[]): Gum =>
    product(id, {
        name,
        price: 0,
        is_tiered_membership: true,
        subscription_duration: 'monthly',
        recurrences: [...new Set(tiers.flatMap((t) => Object.keys(t.recurrence_prices)))],
        variants: [{ title: 'Tier', options: tiers }]
    });

const sale = (id: string, productId: string, overrides: Obj = {}): Gum => ({
    id,
    email: `${id}@example.com`,
    purchase_email: `${id}@example.com`,
    full_name: `Buyer ${id}`,
    product_id: productId,
    product_name: productId,
    variants: null,
    subscription_duration: null,
    ...overrides
});

const offerCode = (id: string, name: string, overrides: Obj = {}): Gum => ({
    id,
    name,
    percent_off: 10,
    max_purchase_count: null,
    universal: false,
    valid_at: null,
    expires_at: null,
    ...overrides
});

let dodo: FakeDodo;

const run = (types: string) =>
    runHandler(gumroadProvider.handler, { 'provider-api-key': 'gumroad_fake', ...dodoArgv(dodo.brandId), 'migrate-types': types });

const byKey = (key: string): FakeProduct | undefined => dodo.products.find((p) => p.metadata.gumroad_key === key);
const posts = (path: string) => dodo.calls.filter((call) => call.method === 'POST' && call.path === path);

/** Puts `intercept` in front of the fake Dodo API; returning undefined lets the request through. */
function interceptDodo(intercept: (request: Omit<FakeRequest, 'params'>) => Response | undefined): void {
    registerHost(DODO_TEST_ORIGIN, (request) => intercept(request) ?? dodo.handle(request));
}

/** A one-off Dodo error that the SDK does not retry on its own, so only the migrator's retry logic is exercised. */
const dodoError = (status: number) => jsonResponse(status, { code: 'ERR', message: `fake ${status}` }, { 'x-should-retry': 'false' });

function gumroad(data: Partial<GumroadFakeData>, pageSize?: number): RouteTable & { data: GumroadFakeData } {
    return createGumroadFake(data, pageSize);
}

beforeEach(() => {
    resetFetchRouter();
    resetPrompts();
    dodo = createFakeDodo();
    setTTY(false);
});

afterEach(() => restoreTTY());

describe('gumroad: non-interactive mode (no TTY)', () => {
    test('migrates products, discounts, customers and license keys without asking anything', async () => {
        gumroad({
            products: [product('gum_course', { name: 'Course', price: 1500, description: '<p>Learn things</p>' })],
            offerCodes: { gum_course: [offerCode('oc_1', 'GUM10', { universal: true })] },
            sales: [sale('sale_1', 'gum_course', { email: 'fan@example.com', full_name: 'Fan', license_key: 'GUMKEY-0001' })]
        });

        const result = await run('products,discounts,customers,license_keys');

        expect(result.unexpectedPrompts).toEqual([]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([1, 1, 1, 1]);
        expect(result.output).toContain('Non-interactive mode');
    }, TIMEOUT);
});

describe('gumroad: interactive mode', () => {
    test('creates nothing when the user answers No', async () => {
        setTTY(true);
        gumroad({ products: [product('gum_ebook')] });
        answerPrompts(expectPrompt(/create these products/, 'no'));

        const result = await run('products');

        expect(result.unexpectedPrompts).toEqual([]);
        expect(pendingAnswers()).toBe(0);
        expect(dodo.products).toHaveLength(0);
        expect(result.output).toContain('Products migration skipped by user');
    }, TIMEOUT);
});

describe('gumroad: products', () => {
    test('a one-time product becomes a one-time Dodo product with a plain-text description', async () => {
        gumroad({ products: [product('gum_course', { name: 'Course', price: 1500, description: '<p>Learn <b>things</b> &amp; more</p><p>Two</p>' })] });

        const result = await run('products');

        expect(result.exitCodes).toEqual([]);
        expect(dodo.products).toHaveLength(1);
        const [created] = dodo.products;
        expect(created.name).toBe('Course');
        expect(created.description).toBe('Learn things & more\nTwo');
        expect(created.tax_category).toBe('digital_products');
        expect(created.brand_id).toBe(dodo.brandId);
        expect(created.price).toMatchObject({ type: 'one_time_price', currency: 'USD', price: 1500, pay_what_you_want: false });
        expect(created.metadata).toEqual({ gumroad_product_id: 'gum_course', gumroad_key: 'gum_course::', migrated_from: 'gumroad' });
    }, TIMEOUT);

    test('a pay-what-you-want product keeps Gumroad\'s price as the minimum', async () => {
        gumroad({ products: [product('gum_tip', { price: 300, customizable_price: true })] });

        await run('products');

        expect(dodo.products[0].price).toMatchObject({ type: 'one_time_price', price: 300, pay_what_you_want: true });
    }, TIMEOUT);

    test('a free pay-what-you-want product (0+) is created with a 0 minimum', async () => {
        gumroad({ products: [product('gum_free', { price: 0, customizable_price: true })] });

        await run('products');

        expect(dodo.products.map((p) => [p.price.price, p.price.pay_what_you_want])).toEqual([[0, true]]);
    }, TIMEOUT);

    test('a product with variants becomes one product per option of the first category, priced base + difference', async () => {
        gumroad({
            products: [product('gum_kit', {
                name: 'Kit',
                price: 1000,
                variants: [
                    { title: 'Version', options: [
                        { name: 'Basic', price_difference: 0, is_pay_what_you_want: false, recurrence_prices: null },
                        { name: 'Deluxe', price_difference: 500, is_pay_what_you_want: true, recurrence_prices: null }
                    ] },
                    { title: 'Color', options: [{ name: 'Red', price_difference: 0, is_pay_what_you_want: false, recurrence_prices: null }] }
                ]
            })]
        });

        const result = await run('products');

        expect(dodo.products.map((p) => [p.name, p.price.price, p.price.pay_what_you_want, p.metadata.gumroad_key])).toEqual([
            ['Kit - Basic', 1000, false, 'gum_kit:Basic:'],
            ['Kit - Deluxe', 1500, true, 'gum_kit:Deluxe:']
        ]);
        expect(result.output).toContain('has 2 variant categories; only the first ("Version") is migrated');
    }, TIMEOUT);

    test('each membership tier x billing period becomes its own subscription product renewing for 20 years', async () => {
        gumroad({
            products: [membership('gum_club', 'Club', [
                tier('Basic', { monthly: 500, yearly: 5000 }),
                tier('Pro', { monthly: 2000, quarterly: 5500, biannually: 10000, yearly: 20000, every_two_years: 36000 })
            ])]
        });

        const result = await run('products');

        expect(result.exitCodes).toEqual([]);
        const summary = dodo.products.map((p) => [p.name, p.price.price, p.price.payment_frequency_count, p.price.payment_frequency_interval, p.metadata.gumroad_key]);
        expect(summary).toEqual([
            ['Club - Basic (Monthly)', 500, 1, 'Month', 'gum_club:Basic:monthly'],
            ['Club - Basic (Yearly)', 5000, 1, 'Year', 'gum_club:Basic:yearly'],
            ['Club - Pro (Monthly)', 2000, 1, 'Month', 'gum_club:Pro:monthly'],
            ['Club - Pro (Quarterly)', 5500, 3, 'Month', 'gum_club:Pro:quarterly'],
            ['Club - Pro (Every 6 months)', 10000, 6, 'Month', 'gum_club:Pro:biannually'],
            ['Club - Pro (Yearly)', 20000, 1, 'Year', 'gum_club:Pro:yearly'],
            ['Club - Pro (Every 2 years)', 36000, 2, 'Year', 'gum_club:Pro:every_two_years']
        ]);
        for (const created of dodo.products) {
            expect(created.price).toMatchObject({ type: 'recurring_price', currency: 'USD', subscription_period_count: 20, subscription_period_interval: 'Year' });
        }
    }, TIMEOUT);

    test('a single-tier membership is named after the product and billing period only', async () => {
        gumroad({ products: [membership('gum_news', 'Newsletter', [tier('Untitled', { monthly: 300 })])] });

        await run('products');

        expect(dodo.products.map((p) => p.name)).toEqual(['Newsletter (Monthly)']);
    }, TIMEOUT);

    test('an unsupported billing period is skipped with a warning while the tier\'s other periods migrate', async () => {
        gumroad({ products: [membership('gum_club', 'Club', [tier('Pro', { monthly: 2000, every_three_years: 50000 })])] });

        const result = await run('products');

        expect(dodo.products.map((p) => p.metadata.gumroad_key)).toEqual(['gum_club:Pro:monthly']);
        expect(result.output).toContain('[WARNING] Skipping tier "Pro" of "Club" - unsupported billing period "every_three_years"');
    }, TIMEOUT);

    test('a membership with no priced tiers is skipped with a warning', async () => {
        gumroad({ products: [membership('gum_empty', 'Empty club', [tier('Pro', {})])] });

        const result = await run('products');

        expect(dodo.products).toHaveLength(0);
        expect(result.output).toContain('Skipping membership "Empty club" - it has no tiers with prices');
    }, TIMEOUT);

    test('a pay-what-you-want tier migrates at its minimum price with a warning', async () => {
        gumroad({ products: [membership('gum_club', 'Club', [tier('Supporter', { monthly: 100 }, true)])] });

        const result = await run('products');

        expect(dodo.products.map((p) => p.price.price)).toEqual([100]);
        expect(result.output).toContain('Tier "Supporter" of "Club" is pay-what-you-want; migrated at its minimum price');
    }, TIMEOUT);

    test.each([
        ['monthly', 1, 'Month'],
        ['quarterly', 3, 'Month'],
        ['biannually', 6, 'Month'],
        ['yearly', 1, 'Year'],
        ['every_two_years', 2, 'Year']
    ])('a legacy (non-tiered) %s subscription product becomes a subscription every %i %s', async (duration, count, interval) => {
        gumroad({ products: [product('gum_legacy', { name: 'Legacy', price: 900, subscription_duration: duration })] });

        await run('products');

        expect(dodo.products).toHaveLength(1);
        expect(dodo.products[0].metadata.gumroad_key).toBe(`gum_legacy::${duration}`);
        expect(dodo.products[0].price).toMatchObject({
            type: 'recurring_price',
            price: 900,
            payment_frequency_count: count,
            payment_frequency_interval: interval,
            subscription_period_count: 20,
            subscription_period_interval: 'Year'
        });
    }, TIMEOUT);

    test('a legacy subscription product with an unsupported billing period is skipped with a warning', async () => {
        gumroad({ products: [product('gum_legacy', { name: 'Legacy', subscription_duration: 'weekly' }), product('gum_ok')] });

        const result = await run('products');

        expect(dodo.products.map((p) => p.metadata.gumroad_product_id)).toEqual(['gum_ok']);
        expect(result.output).toContain('Skipping "Legacy" - unsupported billing period "weekly"');
    }, TIMEOUT);

    test('currencies are uppercased for Dodo', async () => {
        gumroad({
            products: [
                product('gum_eur', { currency: 'eur', price: 900 }),
                product('gum_gbp', { currency: 'gbp', price: 700 }),
                product('gum_jpy', { currency: 'jpy', price: 1200 }),
                { ...membership('gum_inr', 'INR club', [tier('Pro', { monthly: 49900 })]), currency: 'inr' }
            ]
        });

        await run('products');

        expect(dodo.products.map((p) => [p.price.currency, p.price.price])).toEqual([['EUR', 900], ['GBP', 700], ['JPY', 1200], ['INR', 49900]]);
    }, TIMEOUT);

    test('deleted Gumroad products are not migrated', async () => {
        gumroad({ products: [product('gum_live'), product('gum_gone', { deleted: true })] });

        const result = await run('products');

        expect(dodo.products.map((p) => p.metadata.gumroad_product_id)).toEqual(['gum_live']);
        expect(result.output).toContain('Found 1 products in Gumroad');
    }, TIMEOUT);

    test('every page of products is read (Gumroad pages them with next_page_key)', async () => {
        const fake = gumroad({ products: Array.from({ length: 12 }, (_, i) => product(`gum_p${i}`)) }, 5);

        await run('products');

        expect(dodo.products).toHaveLength(12);
        expect(fake.calls.filter((call) => call.path === '/v2/products').map((call) => call.query.page_key ?? null)).toEqual([null, '5', '10']);
    }, TIMEOUT);

    test('a product Dodo rejects is reported and the rest still migrate', async () => {
        gumroad({ products: [product('gum_bad', { name: 'Bad' }), product('gum_good', { name: 'Good' })] });
        interceptDodo((request) => (request.method === 'POST' && request.url.pathname === '/products' && (request.body as Obj).name === 'Bad' ? dodoError(422) : undefined));

        const result = await run('products');

        expect(dodo.products.map((p) => p.name)).toEqual(['Good']);
        expect(result.output).toContain('Failed to migrate product: Bad');
        expect(result.output).toContain('Products migration completed: 1 of 2 created');
    }, TIMEOUT);
});

describe('gumroad: offer codes', () => {
    const catalog = () => [
        product('gum_ebook', { name: 'Ebook' }),
        membership('gum_club', 'Club', [tier('Pro', { monthly: 2000, yearly: 20000 })])
    ];

    test('a percentage code becomes a percentage discount in basis points with its usage limit and dates', async () => {
        gumroad({
            products: catalog(),
            offerCodes: {
                gum_ebook: [offerCode('oc_1', 'SAVE15', {
                    percent_off: 15,
                    max_purchase_count: 50,
                    universal: true,
                    valid_at: '2026-01-01T00:00:00Z',
                    expires_at: '2099-01-01T00:00:00Z'
                })]
            }
        });

        await run('products,discounts');

        expect(dodo.discounts).toHaveLength(1);
        expect(dodo.discounts[0]).toMatchObject({
            code: 'SAVE15',
            name: 'SAVE15',
            type: 'percentage',
            amount: 1500,
            usage_limit: 50,
            starts_at: '2026-01-01T00:00:00Z',
            expires_at: '2099-01-01T00:00:00Z',
            metadata: { gumroad_offer_code_id: 'oc_1', migrated_from: 'gumroad' }
        });
    }, TIMEOUT);

    test('a code with no max_purchase_count has no usage limit', async () => {
        gumroad({ products: catalog(), offerCodes: { gum_ebook: [offerCode('oc_1', 'OPEN', { universal: true })] } });

        await run('products,discounts');

        expect(dodo.discounts[0].usage_limit).toBeNull();
    }, TIMEOUT);

    test('a limited code counts only the uses left, and one with none left is skipped', async () => {
        gumroad({
            products: catalog(),
            offerCodes: {
                gum_ebook: [
                    offerCode('oc_1', 'MOSTLYUSED', { universal: true, max_purchase_count: 100, times_used: 95 }),
                    offerCode('oc_2', 'USEDUP', { universal: true, max_purchase_count: 10, times_used: 10 }),
                    offerCode('oc_3', 'OVERUSED', { universal: true, max_purchase_count: 10, times_used: 12 }),
                    offerCode('oc_4', 'OPENUSED', { universal: true, max_purchase_count: null, times_used: 40 })
                ]
            }
        });

        const result = await run('products,discounts');

        expect(dodo.discounts.map(({ code, usage_limit }) => ({ code, usage_limit }))).toEqual([
            { code: 'MOSTLYUSED', usage_limit: 5 },
            { code: 'OPENUSED', usage_limit: null }
        ]);
        expect(result.output).toContain('Skipping discount code USEDUP - all 10 of its uses have been redeemed');
        expect(result.output).toContain('Skipping discount code OVERUSED - all 10 of its uses have been redeemed');
    }, TIMEOUT);

    test('a universal code applies to all products (restricted_to null) and is created once', async () => {
        const universal = offerCode('oc_all', 'ALL10', { universal: true });
        gumroad({ products: catalog(), offerCodes: { gum_ebook: [universal], gum_club: [universal] } });

        const result = await run('products,discounts');

        expect(posts('/discounts').map((call) => (call.body as Obj).restricted_to)).toEqual([null]);
        expect(result.output).toContain('ALL10 - 10% off (all products)');
    }, TIMEOUT);

    test('a product-specific code is restricted to every Dodo product made from its Gumroad products', async () => {
        gumroad({ products: catalog(), offerCodes: { gum_club: [offerCode('oc_club', 'CLUB20', { percent_off: 20 })] } });

        await run('products,discounts');

        const expected = [byKey('gum_club:Pro:monthly')!.product_id, byKey('gum_club:Pro:yearly')!.product_id];
        expect(dodo.discounts).toHaveLength(1);
        expect([...dodo.discounts[0].restricted_to].sort()).toEqual(expected.sort());
        expect(dodo.discounts[0].restricted_to).not.toContain(byKey('gum_ebook::')!.product_id);
    }, TIMEOUT);

    test('a code listed under two products is restricted to both', async () => {
        const shared = offerCode('oc_shared', 'BOTH', {});
        gumroad({ products: catalog(), offerCodes: { gum_ebook: [shared], gum_club: [shared] } });

        await run('products,discounts');

        expect(dodo.discounts).toHaveLength(1);
        expect(dodo.discounts[0].restricted_to).toHaveLength(3);
    }, TIMEOUT);

    test('a fixed-amount code becomes a flat discount in its product\'s currency', async () => {
        gumroad({
            products: catalog(),
            offerCodes: { gum_ebook: [{ id: 'oc_cents', name: '1OFF', amount_cents: 100, max_purchase_count: null, universal: false, valid_at: null, expires_at: null }] }
        });

        const result = await run('products,discounts');

        const d = dodo.discounts.find((x) => x.code === '1OFF') as any;
        expect([d?.type, d?.amount, d?.currency_options]).toEqual(['flat', 100, [{ currency: 'USD', max_amount_possible: 100, minimum_subtotal: 0, is_default: true }]]);
        expect(d?.restricted_to?.length).toBe(1);
        expect(result.output).toContain('USD 1.00 off');
    }, TIMEOUT);

    test('a fixed-amount code on products in different currencies is skipped with a warning', async () => {
        gumroad({
            products: [product('gum_usd'), product('gum_eur', { currency: 'eur', price: 900 })],
            offerCodes: {
                gum_usd: [{ id: 'oc_mixed', name: 'MIXED', amount_cents: 100, max_purchase_count: null, universal: true, valid_at: null, expires_at: null }],
                gum_eur: [{ id: 'oc_mixed', name: 'MIXED', amount_cents: 100, max_purchase_count: null, universal: true, valid_at: null, expires_at: null }]
            }
        });

        const result = await run('products,discounts');

        expect(dodo.discounts.find((x) => x.code === 'MIXED')).toBeUndefined();
        expect(result.output).toContain('products in different currencies (USD, EUR)');
    }, TIMEOUT);

    test('expired and 0% codes are skipped', async () => {
        gumroad({
            products: catalog(),
            offerCodes: { gum_ebook: [offerCode('oc_old', 'OLD', { universal: true, expires_at: '2020-01-01T00:00:00Z' }), offerCode('oc_zero', 'ZERO', { universal: true, percent_off: 0 })] }
        });

        const result = await run('products,discounts');

        expect(dodo.discounts).toHaveLength(0);
        expect(result.output).toContain('Skipping expired discount code: OLD');
        expect(result.output).toContain('Skipping discount code ZERO - it gives a 0% discount');
    }, TIMEOUT);

    test('a product-specific code whose products were never migrated is skipped with a warning', async () => {
        gumroad({ products: catalog(), offerCodes: { gum_ebook: [offerCode('oc_1', 'EBOOK5', {})] } });

        const result = await run('discounts');

        expect(dodo.discounts).toHaveLength(0);
        expect(result.output).toContain('Skipping discount code EBOOK5 - none of its products have been migrated');
    }, TIMEOUT);

    test('a code that already exists in Dodo (any case) is skipped', async () => {
        gumroad({ products: catalog(), offerCodes: { gum_ebook: [offerCode('oc_1', 'Save10', { universal: true })] } });
        dodo.discounts.push({ discount_id: 'dsc_existing', code: 'SAVE10', type: 'percentage', amount: 1000, created_at: dodo.timestamp() });

        const result = await run('discounts');

        expect(posts('/discounts')).toHaveLength(0);
        expect(result.output).toContain('1 discount code(s) already exist in Dodo Payments and will be skipped');
    }, TIMEOUT);
});

describe('gumroad: customers', () => {
    test('every unique buyer email on a sale becomes one customer', async () => {
        gumroad({
            products: [product('gum_ebook')],
            sales: [
                sale('s1', 'gum_ebook', { email: 'Ann@Example.com', full_name: null }),
                sale('s2', 'gum_ebook', { email: 'ann@example.com', full_name: 'Ann Lee' }),
                sale('s3', 'gum_ebook', { email: 'bob@example.com', full_name: 'Bob' }),
                sale('s4', 'gum_ebook', { email: null, purchase_email: 'carol@example.com', full_name: '  Carol  ' }),
                sale('s5', 'gum_ebook', { email: null, purchase_email: null })
            ]
        });

        const result = await run('customers');

        expect(dodo.customers.map((c) => [c.email, c.name])).toEqual([
            ['ann@example.com', 'Ann Lee'],
            ['bob@example.com', 'Bob'],
            ['carol@example.com', 'Carol']
        ]);
        expect(dodo.customers.every((c) => c.metadata.migrated_from === 'gumroad')).toBe(true);
        expect(result.output).toContain('Found 3 unique customers in Gumroad sales');
    }, TIMEOUT);

    test('a buyer with no name is created with their email as the name', async () => {
        gumroad({ products: [product('gum_ebook')], sales: [sale('s1', 'gum_ebook', { email: 'anon@example.com', full_name: null })] });

        await run('customers');

        expect(dodo.customers.map((c) => c.name)).toEqual(['anon@example.com']);
    }, TIMEOUT);

    test('a buyer who is already a Dodo customer (any case) is skipped', async () => {
        gumroad({ products: [product('gum_ebook')], sales: [sale('s1', 'gum_ebook', { email: 'Known@Example.com' }), sale('s2', 'gum_ebook', { email: 'new@example.com' })] });
        dodo.customers.push({ customer_id: 'cus_known', email: 'known@example.com', name: 'Known', phone_number: null, metadata: {}, created_at: dodo.timestamp() });

        const result = await run('customers');

        expect(dodo.customers.map((c) => c.email)).toEqual(['known@example.com', 'new@example.com']);
        expect(result.output).toContain('1 customer(s) already exist in Dodo Payments (matched by email)');
    }, TIMEOUT);

    test('every page of sales is read by following next_page_key / next_page_url', async () => {
        const sales = Array.from({ length: 7 }, (_, i) => sale(`s${i}`, 'gum_ebook'));
        const fake = gumroad({ products: [product('gum_ebook')], sales }, 3);

        const result = await run('customers');

        expect(dodo.customers).toHaveLength(7);
        expect(result.output).toContain('Found 7 sales in Gumroad');
        const salesCalls = fake.calls.filter((call) => call.path === '/v2/sales');
        expect(salesCalls.map((call) => call.query.page_key ?? null)).toEqual([null, '3', '6']);
    }, TIMEOUT);

    test('the next_page_url the fake answers points at the same page as next_page_key', async () => {
        gumroad({ products: [], sales: Array.from({ length: 3 }, (_, i) => sale(`s${i}`, 'x')) }, 2);

        const body: Obj = await (await fetch('https://api.gumroad.com/v2/sales')).json();

        expect(body.next_page_key).toBe('2');
        expect(new URL(body.next_page_url, 'https://api.gumroad.com').searchParams.get('page_key')).toBe(body.next_page_key);
    });
});

describe('gumroad: license keys', () => {
    const club = () => membership('gum_club', 'Club', [tier('Pro', { monthly: 2000, yearly: 20000 })]);

    test('a key is created on the sale\'s product for its buyer, and license keys are switched on for that product', async () => {
        gumroad({ products: [product('gum_app', { name: 'App' })], sales: [sale('s1', 'gum_app', { license_key: 'APP-KEY-0001' })] });

        const result = await run('products,customers,license_keys');

        expect(dodo.licenseKeys).toHaveLength(1);
        const [lk] = dodo.licenseKeys;
        expect(lk).toMatchObject({ key: 'APP-KEY-0001', product_id: byKey('gum_app::')!.product_id, customer_id: dodo.customers[0].customer_id, status: 'active', activations_limit: null, expires_at: null });
        expect(byKey('gum_app::')!.license_key_enabled).toBe(true);
        expect(result.output).toContain('Enabled license keys for product App');
    }, TIMEOUT);

    test('a membership key lands on the product for the purchased tier and billing period', async () => {
        gumroad({
            products: [club()],
            sales: [
                sale('s_month', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'monthly', license_key: 'KEY-MONTHLY' }),
                sale('s_year', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'yearly', license_key: 'KEY-YEARLY' })
            ]
        });

        await run('products,customers,license_keys');

        const keyProduct = Object.fromEntries(dodo.licenseKeys.map((lk) => [lk.key, lk.product_id]));
        expect(keyProduct).toEqual({ 'KEY-MONTHLY': byKey('gum_club:Pro:monthly')!.product_id, 'KEY-YEARLY': byKey('gum_club:Pro:yearly')!.product_id });
    }, TIMEOUT);

    test('a key on a variant product lands on that option\'s product', async () => {
        const options = ['Basic', 'Deluxe'].map((name) => ({ name, price_difference: 0, is_pay_what_you_want: false, recurrence_prices: null }));
        gumroad({
            products: [product('gum_kit', { name: 'Kit', variants: [{ title: 'Version', options }] })],
            sales: [sale('s1', 'gum_kit', { variants: { Version: 'Deluxe' }, license_key: 'KIT-DELUXE' })]
        });

        await run('products,customers,license_keys');

        expect(dodo.licenseKeys.map((lk) => lk.product_id)).toEqual([byKey('gum_kit:Deluxe:')!.product_id]);
    }, TIMEOUT);

    test('a yearly key is never attached to the monthly product when the yearly product failed to migrate (Greptile P1)', async () => {
        gumroad({
            products: [club()],
            sales: [
                sale('s_month', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'monthly', license_key: 'KEY-MONTHLY' }),
                sale('s_year', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'yearly', license_key: 'KEY-YEARLY' })
            ]
        });
        // The yearly product is rejected in this same run, so only the monthly product exists
        interceptDodo((request) => {
            const body = request.body as Obj;
            return request.method === 'POST' && request.url.pathname === '/products' && body?.price?.payment_frequency_interval === 'Year' ? dodoError(422) : undefined;
        });

        const result = await run('products,customers,license_keys');

        expect(dodo.products.map((p) => p.metadata.gumroad_key)).toEqual(['gum_club:Pro:monthly']);
        expect(dodo.licenseKeys.map((lk) => [lk.key, lk.product_id])).toEqual([['KEY-MONTHLY', byKey('gum_club:Pro:monthly')!.product_id]]);
        expect(result.output).toContain('1 license key(s) skipped - the exact product they were sold with');
    }, TIMEOUT);

    test('a key sold on a billing period that was never migrated is skipped, even when another period exists', async () => {
        gumroad({
            products: [club()],
            sales: [sale('s_q', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'quarterly', license_key: 'KEY-QUARTERLY' })]
        });

        const result = await run('products,customers,license_keys');

        expect(dodo.licenseKeys).toHaveLength(0);
        expect(result.output).toContain('1 license key(s) skipped - the exact product');
    }, TIMEOUT);

    test('a key on a legacy subscription product lands on its billing-period product', async () => {
        gumroad({
            products: [product('gum_legacy', { subscription_duration: 'yearly' })],
            sales: [sale('s1', 'gum_legacy', { subscription_duration: 'yearly', license_key: 'LEGACY-KEY' })]
        });

        await run('products,customers,license_keys');

        expect(dodo.licenseKeys.map((lk) => lk.product_id)).toEqual([byKey('gum_legacy::yearly')!.product_id]);
    }, TIMEOUT);

    test('a key whose buyer is not a Dodo customer is skipped with a warning', async () => {
        gumroad({ products: [product('gum_app')], sales: [sale('s1', 'gum_app', { license_key: 'APP-KEY-0001' })] });

        const result = await run('products,license_keys');

        expect(dodo.licenseKeys).toHaveLength(0);
        expect(result.output).toContain('1 license key(s) skipped - their buyer is not a Dodo Payments customer yet');
    }, TIMEOUT);

    test('a key disabled in Gumroad is disabled in Dodo', async () => {
        gumroad({
            products: [product('gum_app')],
            sales: [sale('s1', 'gum_app', { license_key: 'KEY-ON' }), sale('s2', 'gum_app', { license_key: 'KEY-OFF', license_disabled: true })]
        });

        await run('products,customers,license_keys');

        expect(Object.fromEntries(dodo.licenseKeys.map((lk) => [lk.key, lk.status]))).toEqual({ 'KEY-ON': 'active', 'KEY-OFF': 'disabled' });
    }, TIMEOUT);

    test('disabling a key survives a 429 from Dodo (retried with backoff)', async () => {
        gumroad({ products: [product('gum_app')], sales: [sale('s1', 'gum_app', { license_key: 'KEY-OFF', license_disabled: true })] });
        let rateLimited = 0;
        interceptDodo((request) => {
            if (request.method === 'PATCH' && request.url.pathname.startsWith('/license_keys/') && rateLimited === 0) {
                rateLimited++;
                return dodoError(429);
            }
            return undefined;
        });

        const result = await run('products,customers,license_keys');

        expect(rateLimited).toBe(1);
        expect(dodo.licenseKeys.map((lk) => lk.status)).toEqual(['disabled']);
        expect(result.output).toContain('Rate limited on disable license key');
        expect(result.output).not.toContain('could NOT be disabled');
    }, TIMEOUT);

    test('a key left active by an interrupted run is disabled on the next run', async () => {
        gumroad({ products: [product('gum_app')], sales: [sale('s1', 'gum_app', { license_key: 'KEY-OFF', license_disabled: true })] });
        // First run: the key is created but disabling it fails, leaving it active in Dodo
        interceptDodo((request) => (request.method === 'PATCH' && request.url.pathname.startsWith('/license_keys/') ? dodoError(500) : undefined));
        const first = await run('products,customers,license_keys');
        expect(dodo.licenseKeys.map((lk) => lk.status)).toEqual(['active']);
        expect(first.output).toContain('could NOT be disabled');

        // Next run against a healthy API: the 409 on create is followed by disabling the existing key
        interceptDodo(() => undefined);
        const second = await run('products,customers,license_keys');

        expect(dodo.licenseKeys).toHaveLength(1);
        expect(dodo.licenseKeys[0].status).toBe('disabled');
        expect(second.output).toContain('1 license key(s) already existed in Dodo Payments and were skipped');
    }, TIMEOUT);

    test('repairing an interrupted run survives a 429 on the disable call', async () => {
        gumroad({ products: [product('gum_app')], sales: [sale('s1', 'gum_app', { license_key: 'KEY-OFF', license_disabled: true })] });
        interceptDodo((request) => (request.method === 'PATCH' && request.url.pathname.startsWith('/license_keys/') ? dodoError(500) : undefined));
        await run('products,customers,license_keys');

        let rateLimited = 0;
        interceptDodo((request) => {
            if (request.method === 'PATCH' && request.url.pathname.startsWith('/license_keys/') && rateLimited === 0) {
                rateLimited++;
                return dodoError(429);
            }
            return undefined;
        });
        const second = await run('license_keys');

        expect(rateLimited).toBe(1);
        expect(dodo.licenseKeys[0].status).toBe('disabled');
        expect(second.output).not.toContain('could NOT be confirmed disabled');
    }, TIMEOUT);
});

describe('gumroad: re-run idempotency', () => {
    const data = (): Partial<GumroadFakeData> => ({
        products: [
            product('gum_app', { name: 'App', price: 2500 }),
            membership('gum_club', 'Club', [tier('Basic', { monthly: 500 }), tier('Pro', { monthly: 2000, yearly: 20000 })]),
            product('gum_legacy', { name: 'Legacy', subscription_duration: 'monthly', price: 900 })
        ],
        offerCodes: {
            gum_app: [offerCode('oc_all', 'ALL10', { universal: true }), offerCode('oc_app', 'APP25', { percent_off: 25, max_purchase_count: 10 })],
            gum_club: [offerCode('oc_all', 'ALL10', { universal: true })]
        },
        sales: [
            sale('s1', 'gum_app', { license_key: 'APP-KEY-1' }),
            sale('s2', 'gum_club', { variants: { Tier: 'Pro' }, subscription_duration: 'yearly', license_key: 'CLUB-KEY-1', license_disabled: true }),
            sale('s3', 'gum_legacy', { subscription_duration: 'monthly' })
        ]
    });

    test('a second run creates no products, discounts, customers or license keys', async () => {
        gumroad(data());
        const first = await run('products,discounts,customers,license_keys');
        const counts = [dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length];
        expect(counts).toEqual([5, 2, 3, 2]);
        expect(first.output).not.toContain('[ERROR]');
        const callsBefore = dodo.calls.length;

        const second = await run('products,discounts,customers,license_keys');

        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual(counts);
        const creates = dodo.calls.slice(callsBefore).filter((call) => call.method === 'POST' && ['/products', '/discounts', '/customers'].includes(call.path));
        expect(creates).toEqual([]);
        expect(second.output).toContain('5 product(s) were already migrated by an earlier run and will be skipped');
        expect(second.output).toContain('2 discount code(s) already exist');
        expect(second.output).toContain('3 customer(s) already exist');
        expect(second.output).toContain('2 license key(s) already existed');
        expect(dodo.licenseKeys.find((lk) => lk.key === 'CLUB-KEY-1')!.status).toBe('disabled');
        expect(second.output).not.toContain('[ERROR]');
    }, TIMEOUT);

    test('license keys attach to products and customers created by an earlier run', async () => {
        gumroad(data());
        await run('products,customers');
        const appProduct = byKey('gum_app::')!.product_id;
        const appBuyer = dodo.customers.find((c) => c.email === 's1@example.com')!.customer_id;

        await run('license_keys');

        expect(dodo.licenseKeys.find((lk) => lk.key === 'APP-KEY-1')).toMatchObject({ product_id: appProduct, customer_id: appBuyer });
    }, TIMEOUT);
});
