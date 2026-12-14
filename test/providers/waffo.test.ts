import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerPrompts, expectPrompt, resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import {
    coupon, createWaffoFake, onetimeProduct, promotionCode, subscriptionProduct,
    WAFFO_KEY_BASE64, WAFFO_KEY_PEM, WAFFO_KEY_PKCS1_PEM, WAFFO_MERCHANT, type WaffoFake, type WaffoFakeData
} from '../helpers/providers/waffo';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';
import { pickCurrency, toMinorUnits } from '../../src/providers/waffo/mapping';

const { default: waffoProvider } = await import('../../src/providers/waffo/index');

const ALL_TYPES = 'products,discounts,customers';
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2020-01-01T00:00:00.000Z';

const ebook = onetimeProduct({ id: 'PROD_ebook', name: 'Ebook', prices: [{ currency: 'USD', priceInfo: { amount: '5.00', taxCategory: 'ebook' } }] });
const course = onetimeProduct({ id: 'PROD_course', name: 'Course', prices: [{ currency: 'JPY', priceInfo: { amount: '800', taxCategory: 'online_course' } }] });
const weekly = subscriptionProduct({ id: 'PROD_weekly', name: 'Weekly', billingPeriod: 'weekly' });
const monthly = subscriptionProduct({ id: 'PROD_monthly', name: 'Monthly', billingPeriod: 'monthly', metadata: '{"trialDays":14}' });
const quarterly = subscriptionProduct({ id: 'PROD_quarterly', name: 'Quarterly', billingPeriod: 'quarterly' });
const yearly = subscriptionProduct({
    id: 'PROD_yearly', name: 'Yearly', billingPeriod: 'yearly',
    prices: [
        { currency: 'EUR', priceInfo: { amount: '80.00', taxCategory: 'software', trialAmount: null } },
        { currency: 'USD', priceInfo: { amount: '90.00', taxCategory: 'software', trialAmount: null } }
    ]
});
const inactive = onetimeProduct({ id: 'PROD_inactive', name: 'Inactive', status: 'inactive' });

const happyData = (): Partial<WaffoFakeData> => ({
    onetimeProducts: [ebook, course, inactive],
    subscriptionProducts: [weekly, monthly, quarterly, yearly],
    coupons: [
        coupon({ id: 'CPN_rep', code: 'REP3', percentOff: 25, duration: 'repeating', durationInPeriods: 3, maxRedemptions: 10, redeemBy: FUTURE, productIds: ['PROD_monthly'] }),
        coupon({ id: 'CPN_flat', code: 'FLAT5', discountType: 'fixed_amount', percentOff: null, amountOff: [{ amount: '800', currency: 'JPY' }, { amount: '500', currency: 'USD' }], duration: 'forever' }),
        coupon({ id: 'CPN_promo', code: 'PARENT', percentOff: 10, maxRedemptions: 50, promotionCodesCount: 2 })
    ],
    promotionCodes: {
        CPN_promo: [
            promotionCode({ id: 'PMC_plain', couponId: 'CPN_promo', code: 'PLAINCODE', restrictions: { customerEmails: [], perCustomerLimit: null, maxRedemptions: 5, expiresAt: FUTURE, minimumAmount: null } }),
            promotionCode({ id: 'PMC_vip', couponId: 'CPN_promo', code: 'VIPONLY', restrictions: { customerEmails: ['vip@example.com'], perCustomerLimit: null, maxRedemptions: null, expiresAt: null, minimumAmount: null } })
        ]
    },
    customers: [
        { id: 'cus_1', email: 'buyer@example.com', name: 'Buyer' },
        { id: 'cus_2', email: 'BUYER@example.com', name: 'Duplicate' },
        { id: 'cus_3', email: 'other@example.com', name: null }
    ]
});

const argv = (dodo: FakeDodo, types: string, extra: Record<string, unknown> = {}) => ({
    'provider-api-key': WAFFO_KEY_BASE64,
    'waffo-merchant-id': WAFFO_MERCHANT,
    ...dodoArgv(dodo.brandId),
    'migrate-types': types,
    ...extra
});

const productByWaffoId = (dodo: FakeDodo, id: string) => dodo.products.find((p) => p.metadata.waffo_product_id === id);
const discountByCode = (dodo: FakeDodo, code: string) => dodo.discounts.find((d) => d.code === code);

describe('waffo', () => {
    let dodo: FakeDodo;
    let waffo: WaffoFake;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
        delete process.env.WAFFO_PRIVATE_KEY;
        delete process.env.WAFFO_MERCHANT_ID;
    });

    afterEach(() => restoreTTY());

    describe('authentication', () => {
        test('signed requests are accepted and every type migrates', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, ALL_TYPES));
            expect(result.exitCodes).toEqual([0]);
            expect(waffo.calls.every((call) => call.status === 200)).toBe(true);
            expect(result.output).toContain('Migration completed for: products, discounts, customers');
        });

        test('a stale timestamp is rejected and the run exits 1', async () => {
            waffo = createWaffoFake(happyData());
            waffo.clockOffset = 600;
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(result.exitCodes).toEqual([1]);
            expect(result.output).toContain('signature rejected');
            expect(dodo.products).toHaveLength(0);
        });

        test('a wrong merchant ID is rejected and the run exits 1', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'waffo-merchant-id': 'MER_someoneElse' }));
            expect(result.exitCodes).toEqual([1]);
            expect(waffo.calls[0].status).toBe(401);
        });

        test.each([
            ['bare base64 (PKCS#8 DER)', WAFFO_KEY_BASE64],
            ['PKCS#8 PEM', WAFFO_KEY_PEM],
            ['PKCS#1 PEM', WAFFO_KEY_PKCS1_PEM]
        ])('accepts the key as %s', async (_label, key) => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'provider-api-key': key }));
            expect(result.exitCodes).toEqual([0]);
        });

        test('accepts a path to a .pem file', async () => {
            waffo = createWaffoFake(happyData());
            const dir = mkdtempSync(join(tmpdir(), 'waffo-'));
            const file = join(dir, 'key.pem');
            writeFileSync(file, WAFFO_KEY_PEM);
            try {
                const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'provider-api-key': file }));
                expect(result.exitCodes).toEqual([0]);
            } finally {
                rmSync(dir, { recursive: true });
            }
        });

        test('reads the key and merchant ID from WAFFO_PRIVATE_KEY and WAFFO_MERCHANT_ID', async () => {
            waffo = createWaffoFake(happyData());
            process.env.WAFFO_PRIVATE_KEY = WAFFO_KEY_BASE64;
            process.env.WAFFO_MERCHANT_ID = WAFFO_MERCHANT;
            const { 'provider-api-key': _k, 'waffo-merchant-id': _m, ...rest } = argv(dodo, 'products');
            const result = await runHandler(waffoProvider.handler, rest);
            expect(result.exitCodes).toEqual([0]);
            expect(dodo.products.length).toBeGreaterThan(0);
        });

        test('an invalid key exits 1 without echoing it', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'provider-api-key': 'not-a-key-SECRETVALUE' }));
            expect(result.exitCodes).toEqual([1]);
            expect(result.output).toContain('not a valid RSA private key');
            expect(result.output).not.toContain('SECRETVALUE');
        });

        test('error output never contains the key or the signature', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'waffo-merchant-id': 'MER_someoneElse' }));
            expect(result.output).not.toContain(WAFFO_KEY_BASE64.slice(40, 80));
            expect(result.output).not.toContain(waffo.calls[0].signature);
        });

        test('a 429 is retried with a freshly signed request', async () => {
            waffo = createWaffoFake(happyData());
            waffo.rateLimitNext = 1;
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(result.exitCodes).toEqual([0]);
            expect(waffo.calls.slice(0, 2).map((call) => call.status)).toEqual([429, 200]);
            expect(dodo.products.length).toBeGreaterThan(0);
        });
    });

    describe('stores', () => {
        test('several stores without --waffo-store-id and no terminal exits 1', async () => {
            waffo = createWaffoFake({ ...happyData(), stores: [{ id: 'STO_main', name: 'Main' }, { id: 'STO_b', name: 'B' }] });
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(result.exitCodes).toEqual([1]);
            expect(result.output).toContain('pass --waffo-store-id');
        });

        test('several stores with a terminal prompts for the store', async () => {
            waffo = createWaffoFake({ ...happyData(), stores: [{ id: 'STO_b', name: 'B' }, { id: 'STO_main', name: 'Main' }] });
            setTTY(true);
            answerPrompts(expectPrompt(/Waffo store/, 'STO_main'), expectPrompt(/Proceed/, 'yes'));
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(result.unexpectedPrompts).toEqual([]);
            expect(productByWaffoId(dodo, 'PROD_ebook')).toBeDefined();
        });

        test('an unknown --waffo-store-id exits 1', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'waffo-store-id': 'STO_nope' }));
            expect(result.exitCodes).toEqual([1]);
        });
    });

    describe('products', () => {
        test('migrates active products only', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(dodo.products.map((p) => p.metadata.waffo_product_id).sort()).toEqual(
                ['PROD_course', 'PROD_ebook', 'PROD_monthly', 'PROD_quarterly', 'PROD_weekly', 'PROD_yearly']
            );
        });

        test('converts display amounts to the smallest unit per currency (USD, JPY)', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(productByWaffoId(dodo, 'PROD_ebook')!.price).toMatchObject({ type: 'one_time_price', price: 500, currency: 'USD' });
            expect(productByWaffoId(dodo, 'PROD_course')!.price).toMatchObject({ price: 800, currency: 'JPY' });
        });

        test('maps weekly, monthly, quarterly and yearly with a 20-year subscription period', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            const frequency = (id: string) => {
                const price = productByWaffoId(dodo, id)!.price;
                return [price.payment_frequency_count, price.payment_frequency_interval, price.subscription_period_count, price.subscription_period_interval];
            };
            expect(['PROD_weekly', 'PROD_monthly', 'PROD_quarterly', 'PROD_yearly'].map(frequency)).toEqual([
                [1, 'Week', 20, 'Year'], [1, 'Month', 20, 'Year'], [3, 'Month', 20, 'Year'], [1, 'Year', 20, 'Year']
            ]);
        });

        test('maps tax categories', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(['PROD_ebook', 'PROD_course', 'PROD_monthly', 'PROD_yearly'].map((id) => productByWaffoId(dodo, id)!.tax_category))
                .toEqual(['e_book', 'edtech', 'saas', 'saas']);
        });

        test('keeps a free trial from metadata.trialDays', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(productByWaffoId(dodo, 'PROD_monthly')!.price.trial_period_days).toBe(14);
            expect(productByWaffoId(dodo, 'PROD_weekly')!.price.trial_period_days).toBeUndefined();
        });

        test('drops a paid trial with a warning', async () => {
            const paid = subscriptionProduct({
                id: 'PROD_paid', name: 'Paid trial', metadata: '{"trialDays":7}',
                prices: [{ currency: 'USD', priceInfo: { amount: '20.00', taxCategory: 'saas', trialAmount: '1.00' } }]
            });
            waffo = createWaffoFake({ subscriptionProducts: [paid] });
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(productByWaffoId(dodo, 'PROD_paid')!.price.trial_period_days).toBeUndefined();
            expect(result.output).toContain('paid 7-day trial');
        });

        test('picks USD from a multi-currency price and warns about the others', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(productByWaffoId(dodo, 'PROD_yearly')!.price).toMatchObject({ price: 9000, currency: 'USD' });
            expect(result.output).toContain('only USD is migrated');
        });

        test('--waffo-currency picks another currency and skips products without it', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'waffo-currency': 'eur' }));
            expect(productByWaffoId(dodo, 'PROD_yearly')!.price).toMatchObject({ price: 8000, currency: 'EUR' });
            expect(productByWaffoId(dodo, 'PROD_ebook')).toBeUndefined();
            expect(result.output).toContain('has no EUR price');
        });

        test('skips consulting products unless --waffo-default-tax-category is given', async () => {
            const consulting = onetimeProduct({ id: 'PROD_consult', name: 'Consulting', prices: [{ currency: 'USD', priceInfo: { amount: '100.00', taxCategory: 'consulting' } }] });
            waffo = createWaffoFake({ onetimeProducts: [consulting] });
            const skipped = await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(productByWaffoId(dodo, 'PROD_consult')).toBeUndefined();
            expect(skipped.output).toContain('--waffo-default-tax-category');

            await runHandler(waffoProvider.handler, argv(dodo, 'products', { 'waffo-default-tax-category': 'saas' }));
            expect(productByWaffoId(dodo, 'PROD_consult')!.tax_category).toBe('saas');
        });

        test('pages through more than 100 products', async () => {
            const many = Array.from({ length: 205 }, (_, i) => onetimeProduct({ id: `PROD_${i}`, name: `P${i}` }));
            waffo = createWaffoFake({ onetimeProducts: many });
            await runHandler(waffoProvider.handler, argv(dodo, 'products'));
            expect(dodo.products).toHaveLength(205);
            expect(waffo.calls.filter((call) => call.field === 'onetimeProducts').map((call) => call.variables.offset)).toEqual([0, 100, 200]);
        });
    });

    describe('discounts', () => {
        test('migrates a percentage coupon with its periods, limits, expiry and product restriction', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products,discounts'));
            expect(discountByCode(dodo, 'REP3')).toMatchObject({
                type: 'percentage', amount: 2500, subscription_cycles: 3, usage_limit: 10, expires_at: FUTURE,
                restricted_to: [productByWaffoId(dodo, 'PROD_monthly')!.product_id]
            });
        });

        test('migrates a fixed-amount coupon as a flat discount keeping every currency', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'products,discounts'));
            const flat = discountByCode(dodo, 'FLAT5')!;
            expect(flat).toMatchObject({ type: 'flat', amount: 500, subscription_cycles: null, restricted_to: [] });
            expect(flat.currency_options).toMatchObject([
                { currency: 'USD', is_default: true, max_amount_possible: 500 },
                { currency: 'JPY', is_default: false, max_amount_possible: 800 }
            ]);
        });

        test('skips a restricted coupon whose products were not migrated', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect(discountByCode(dodo, 'REP3')).toBeUndefined();
            expect(result.output).toContain("haven't been migrated");
        });

        test('skips codes longer than 16 characters', async () => {
            waffo = createWaffoFake({ coupons: [coupon({ id: 'CPN_long', code: 'A'.repeat(17) })] });
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect(dodo.discounts).toHaveLength(0);
            expect(result.output).toContain('longer than the 16 characters');
        });

        test('migrates a plain promotion code with its own limits and skips a restricted one', async () => {
            waffo = createWaffoFake(happyData());
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect(discountByCode(dodo, 'PARENT')).toMatchObject({ amount: 1000, usage_limit: 50 });
            expect(discountByCode(dodo, 'PLAINCODE')).toMatchObject({
                amount: 1000, usage_limit: 5, expires_at: FUTURE, metadata: { waffo_promotion_code_id: 'PMC_plain' }
            });
            expect(discountByCode(dodo, 'VIPONLY')).toBeUndefined();
            expect(result.output).toContain('specific customer emails');
        });

        test('carries over only the remaining uses of a capped coupon and skips a used-up one', async () => {
            waffo = createWaffoFake({
                coupons: [
                    coupon({ id: 'CPN_part', code: 'PARTUSED', maxRedemptions: 10, timesRedeemed: 4 }),
                    coupon({ id: 'CPN_done', code: 'USEDUP', maxRedemptions: 3, timesRedeemed: 3 })
                ]
            });
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect(discountByCode(dodo, 'PARTUSED')!.usage_limit).toBe(6);
            expect(discountByCode(dodo, 'USEDUP')).toBeUndefined();
            expect(result.output).toContain('all 3 of its uses have been redeemed');
        });

        test("caps promotion codes by the coupon's shared pool and warns that Dodo limits each code separately", async () => {
            waffo = createWaffoFake({
                coupons: [coupon({ id: 'CPN_pool', code: 'POOL', maxRedemptions: 20, timesRedeemed: 12, promotionCodesCount: 2 })],
                promotionCodes: {
                    CPN_pool: [
                        promotionCode({ id: 'PMC_big', couponId: 'CPN_pool', code: 'BIGCODE', restrictions: { customerEmails: [], perCustomerLimit: null, maxRedemptions: 15, expiresAt: null, minimumAmount: null } }),
                        promotionCode({ id: 'PMC_small', couponId: 'CPN_pool', code: 'SMALLCODE', timesRedeemed: 1, restrictions: { customerEmails: [], perCustomerLimit: null, maxRedemptions: 3, expiresAt: null, minimumAmount: null } }),
                        promotionCode({ id: 'PMC_gone', couponId: 'CPN_pool', code: 'GONECODE', timesRedeemed: 2, restrictions: { customerEmails: [], perCustomerLimit: null, maxRedemptions: 2, expiresAt: null, minimumAmount: null } })
                    ]
                }
            });
            const result = await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect([discountByCode(dodo, 'POOL')!.usage_limit, discountByCode(dodo, 'BIGCODE')!.usage_limit, discountByCode(dodo, 'SMALLCODE')!.usage_limit]).toEqual([8, 8, 2]);
            expect(discountByCode(dodo, 'GONECODE')).toBeUndefined();
            expect(result.output).toContain('shares 8 remaining use(s) across 3 codes');
        });

        test('skips inactive and expired coupons', async () => {
            waffo = createWaffoFake({
                coupons: [coupon({ id: 'CPN_off', code: 'OFFCODE', status: 'inactive' }), coupon({ id: 'CPN_old', code: 'OLDCODE', redeemBy: PAST })]
            });
            await runHandler(waffoProvider.handler, argv(dodo, 'discounts'));
            expect(dodo.discounts).toHaveLength(0);
        });
    });

    describe('customers', () => {
        test('migrates customers de-duplicated by email', async () => {
            waffo = createWaffoFake(happyData());
            await runHandler(waffoProvider.handler, argv(dodo, 'customers'));
            expect(dodo.customers.map((c) => [c.email, c.name])).toEqual([['buyer@example.com', 'Buyer'], ['other@example.com', 'other@example.com']]);
        });
    });

    test('a second run creates nothing new', async () => {
        waffo = createWaffoFake(happyData());
        await runHandler(waffoProvider.handler, argv(dodo, ALL_TYPES));
        const counts = () => [dodo.products.length, dodo.discounts.length, dodo.customers.length];
        const first = counts();
        const second = await runHandler(waffoProvider.handler, argv(dodo, ALL_TYPES));
        expect(second.exitCodes).toEqual([0]);
        expect(counts()).toEqual(first);
        expect(second.output).toContain('already migrated by an earlier run');
    });

    test('without --migrate-types and no terminal, migrates products and discounts only', async () => {
        waffo = createWaffoFake(happyData());
        const { 'migrate-types': _t, ...rest } = argv(dodo, '');
        await runHandler(waffoProvider.handler, rest);
        expect(dodo.products.length).toBeGreaterThan(0);
        expect(dodo.discounts.length).toBeGreaterThan(0);
        expect(dodo.customers).toHaveLength(0);
    });
});

describe('waffo amounts and currencies', () => {
    test.each([
        ['29.00', 'USD', 2900], ['29', 'USD', 2900], ['0.5', 'EUR', 50], ['800', 'JPY', 800],
        ['1.234', 'BHD', 1234], ['1.5', 'JPY', null], ['1.001', 'USD', null], ['abc', 'USD', null], ['-1', 'USD', null]
    ])('toMinorUnits(%p, %p) = %p', (amount, currency, expected) => {
        expect(toMinorUnits(amount, currency)).toBe(expected);
    });

    test('pickCurrency prefers the requested currency, then USD, then the first alphabetically', () => {
        expect(pickCurrency(['EUR', 'USD'])).toEqual({ currency: 'USD', dropped: ['EUR'] });
        expect(pickCurrency(['GBP', 'EUR'])).toEqual({ currency: 'EUR', dropped: ['GBP'] });
        expect(pickCurrency(['EUR', 'USD'], 'eur')).toEqual({ currency: 'EUR', dropped: ['USD'] });
        expect(pickCurrency(['USD'], 'EUR')).toBeNull();
    });
});
