import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createLemonSqueezyFake, type LemonSqueezyFakeData } from '../helpers/providers/lemonsqueezy';
import { type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';
import { catalog, discount, freshDodo, oneTimeProduct, subscriptionProduct, variantIdOf } from './lemonsqueezy.fixtures';

const { default: lemonSqueezyProvider } = await import('../../src/providers/lemonsqueezy/index');

// Lemon Squeezy requests are throttled (200ms each), so a run takes a few seconds
const LS_TIMEOUT = 30_000;

let dodo: FakeDodo;

beforeEach(() => {
    resetFetchRouter();
    resetPrompts();
    dodo = freshDodo();
    setTTY(false);
});

afterEach(() => restoreTTY());

function run(data: Partial<LemonSqueezyFakeData>, types = 'products,coupons') {
    const fake = createLemonSqueezyFake(data);
    const result = runHandler(lemonSqueezyProvider.handler, { 'provider-api-key': 'ls_fake', ...dodoArgv(dodo.brandId), types });
    return { fake, result };
}

const dodoProductIdOf = (lsProductId: number): string | undefined =>
    dodo.products.find((product) => product.metadata.ls_product_id === String(lsProductId))?.product_id;

describe('lemonsqueezy coupons: limited to products (PR #52)', () => {
    test('a coupon whose products cannot be read is skipped with a warning; the run goes on', async () => {
        const { result } = run({
            ...catalog(oneTimeProduct(10, 'Ebook'), oneTimeProduct(11, 'Course')),
            discounts: [
                discount(31, { name: 'Readable', code: 'READABLE', is_limited_to_products: true }),
                discount(32, { name: 'Unreadable', code: 'UNREADABLE', is_limited_to_products: true })
            ],
            discountVariants: { '31': [variantIdOf(10)], '32': [variantIdOf(11)] },
            failures: { '/v1/discounts/32': 500 }
        });
        const { exitCodes, output } = await result;

        expect(exitCodes).toEqual([]);
        expect(dodo.discounts.map((d) => [d.code, d.restricted_to])).toEqual([['READABLE', [dodoProductIdOf(10)]]]);
        expect(output).toContain('Skipping discount "Unreadable" (UNREADABLE) - could not read which products it is limited to');
    }, LS_TIMEOUT);

    test('restricted_to holds the Dodo products of every product the limited variants belong to', async () => {
        const { result } = run({
            ...catalog(oneTimeProduct(10), oneTimeProduct(11), oneTimeProduct(12)),
            discounts: [discount(31, { is_limited_to_products: true })],
            discountVariants: { '31': [variantIdOf(10), variantIdOf(12)] }
        });
        await result;

        expect([...dodo.discounts[0].restricted_to].sort()).toEqual([dodoProductIdOf(10), dodoProductIdOf(12)].sort());
    }, LS_TIMEOUT);

    test('a limited coupon none of whose products were migrated is skipped with a warning', async () => {
        const { result } = run({
            ...catalog(oneTimeProduct(10)),
            discounts: [discount(31, { name: 'Orphan', code: 'ORPHAN', is_limited_to_products: true })],
            discountVariants: { '31': [variantIdOf(10)] }
        }, 'coupons');
        const { exitCodes, output } = await result;

        expect([exitCodes, dodo.discounts.length]).toEqual([[], 0]);
        expect(output).toContain('Skipping discount "Orphan" (ORPHAN) - it is limited to specific products, none of which have been migrated');
    }, LS_TIMEOUT);
});

describe('lemonsqueezy coupons: amounts, durations and pagination', () => {
    test('percent coupons become basis points; fixed-amount coupons become flat discounts in the store currency', async () => {
        const { result } = run({
            discounts: [
                discount(1, { code: 'PCT25', amount: 25, duration: 'once', is_limited_redemptions: true, max_redemptions: 5 }),
                discount(2, { code: 'FOREVER', duration: 'forever' }),
                discount(3, { name: 'Five dollars', code: 'FIXED5', amount_type: 'fixed', amount: 500 }),
                discount(4, { code: 'DRAFT', status: 'draft' })
            ]
        }, 'coupons');
        const { output } = await result;

        expect(dodo.discounts.map((d) => [d.code, d.type, d.amount, d.subscription_cycles, d.usage_limit])).toEqual([
            ['PCT25', 'percentage', 2500, 1, 5],
            ['FOREVER', 'percentage', 1000, null, null],
            ['FIXED5', 'flat', 500, 1, null]
        ]);
        expect(dodo.discounts.find((d) => d.code === 'FIXED5')?.currency_options).toEqual([
            { currency: 'USD', max_amount_possible: 500, minimum_subtotal: 0, is_default: true }
        ]);
        expect(output).toContain('USD 5.00 off');
    }, LS_TIMEOUT);

    test('a fixed-amount coupon whose store currency cannot be read is skipped with a warning', async () => {
        const { result } = run({ discounts: [discount(5, { name: 'Unknown store', code: 'NOSTORE', amount_type: 'fixed', amount: 500, store_id: 999 })] }, 'coupons');
        const { output } = await result;

        expect(dodo.discounts).toHaveLength(0);
        expect(output).toContain(`Skipping fixed amount discount "Unknown store" (NOSTORE) - could not read its amount or its store's currency`);
    }, LS_TIMEOUT);

    test('discounts are read page by page until meta.page.lastPage', async () => {
        const drafts = Array.from({ length: 100 }, (_, i) => discount(100 + i, { status: 'draft' }));
        const { fake, result } = run({ discounts: [...drafts, discount(999, { code: 'LASTPAGE' })] }, 'coupons');
        const { output } = await result;

        const pages = fake.calls.filter((call) => call.path === '/v1/discounts').map((call) => call.query['page[number]']);
        expect(pages).toEqual(['1', '2']);
        expect(output).toContain('Found 101 discounts in Lemon Squeezy');
        expect(dodo.discounts.map((d) => d.code)).toEqual(['LASTPAGE']);
    }, LS_TIMEOUT);
});

describe('lemonsqueezy coupons: repeating months -> billing cycles by plan interval', () => {
    const repeating = (months: number, limited: boolean) =>
        discount(40, { code: 'REPEAT', duration: 'repeating', duration_in_months: months, is_limited_to_products: limited });

    test.each([
        { months: 3, interval: 'year' as const, cycles: 1 },
        { months: 14, interval: 'year' as const, cycles: 2 },
        { months: 3, interval: 'month' as const, cycles: 3 }
    ])('$months months limited to a $interval plan -> $cycles cycle(s)', async ({ months, interval, cycles }) => {
        const { result } = run({
            ...catalog(subscriptionProduct(20, interval), subscriptionProduct(21, interval === 'year' ? 'month' : 'year')),
            discounts: [repeating(months, true)],
            discountVariants: { '40': [variantIdOf(20)] }
        });
        const { output } = await result;

        expect(dodo.discounts.map((d) => d.subscription_cycles)).toEqual([cycles]);
        expect(output).not.toContain('⚠ repeats');
    }, LS_TIMEOUT);

    test('an unlimited coupon with monthly and yearly plans migrated keeps months and warns in the preview', async () => {
        const { result } = run({
            ...catalog(subscriptionProduct(20, 'month'), subscriptionProduct(21, 'year'), oneTimeProduct(22)),
            discounts: [repeating(3, false)]
        });
        const { output } = await result;

        expect(dodo.discounts.map((d) => d.subscription_cycles)).toEqual([3]);
        const preview = output.slice(output.indexOf('These are the coupons to be migrated'), output.indexOf('Migrating coupon'));
        expect(preview).toContain('⚠ repeats 3 months; on yearly plans this is 3 renewals');
    }, LS_TIMEOUT);

    test('an unlimited coupon with only yearly plans migrated counts started years', async () => {
        const { result } = run({ ...catalog(subscriptionProduct(21, 'year'), oneTimeProduct(22)), discounts: [repeating(13, false)] });
        await result;

        expect(dodo.discounts.map((d) => d.subscription_cycles)).toEqual([2]);
    }, LS_TIMEOUT);
});
