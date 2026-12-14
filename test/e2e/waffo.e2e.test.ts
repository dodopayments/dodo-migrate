/**
 * Waffo Pancake test mode -> Dodo. Seeds, in the dedicated store WAFFO_E2E_STORE_ID only, RUN-tagged products (one-time
 * ebook; monthly with a 7-day trial; yearly priced in USD and EUR) and coupons (15% repeating 3 periods on the monthly
 * plan; a USD/EUR fixed amount; a 10% coupon with a plain and an email-restricted promotion code).
 *
 * The CLI gets the key and merchant ID from the inherited environment, never from argv.
 */
import { RUN, envKey } from './env';
import { providerE2E } from './suite';
import { checkDiscount, checkOneTime, checkRecurring } from './checks';
import { waffoAction } from './waffo-api';

type Seed = {
    storeId: string;
    products: { once: string; monthly: string; yearly: string };
    codes: { restricted: string; flat: string; parent: string; promo: string; vip: string };
    couponIds: string[];
};

const price = (amount: string, extra: object = {}) => ({ amount, taxIncluded: false, taxCategory: 'saas', ...extra });

async function seed(into: Partial<Seed>): Promise<void> {
    const storeId = envKey('WAFFO_E2E_STORE_ID');
    into.storeId = storeId;
    into.products = {} as Seed['products'];
    const description = `dodo-migrate E2E ${RUN}`;
    into.products.once = (await waffoAction('onetime-product/create-product', {
        storeId, name: `${RUN} Waffo ebook`, description, prices: { USD: price('5.00', { taxCategory: 'ebook' }) }
    })).product.id;
    into.products.monthly = (await waffoAction('subscription-product/create-product', {
        storeId, name: `${RUN} Waffo monthly`, description, billingPeriod: 'monthly', prices: { USD: price('9.00') }, metadata: { trialDays: 7 }
    })).product.id;
    into.products.yearly = (await waffoAction('subscription-product/create-product', {
        storeId, name: `${RUN} Waffo yearly`, description, billingPeriod: 'yearly', prices: { USD: price('90.00'), EUR: price('80.00') }
    })).product.id;

    into.codes = { restricted: `${RUN}W15R3`, flat: `${RUN}WF5`, parent: `${RUN}WPAR`, promo: `${RUN}WP10`, vip: `${RUN}WVIP` };
    into.couponIds = [];
    const coupon = async (body: object) => into.couponIds!.push((await waffoAction('coupon/create-coupon', { storeId, ...body })).coupon.id);
    await coupon({
        name: into.codes.restricted, code: into.codes.restricted, discount: { type: 'percentage', percentOff: 15 },
        duration: 'repeating', durationInPeriods: 3, productIds: [into.products.monthly], maxRedemptions: 50
    });
    await coupon({ name: into.codes.flat, code: into.codes.flat, discount: { type: 'fixed_amount', amountOff: { USD: '5.00', EUR: '4.50' } }, duration: 'once' });
    await coupon({
        name: into.codes.parent, code: into.codes.parent, discount: { type: 'percentage', percentOff: 10 }, duration: 'forever',
        promotionCodes: [
            { code: into.codes.promo, restrictions: { maxRedemptions: 5 } },
            { code: into.codes.vip, restrictions: { customerEmails: ['vip@dodopayments.com'] } }
        ]
    });
}

async function cleanupWaffo(seed: Partial<Seed>): Promise<string[]> {
    const errors: string[] = [];
    const attempt = async (path: string, body: object) => {
        try {
            await waffoAction(path, body);
        } catch (error: any) {
            errors.push(error?.message);
        }
    };
    for (const id of seed.couponIds ?? []) await attempt('coupon/deactivate-coupon', { id });
    if (seed.products?.once) await attempt('onetime-product/update-status', { id: seed.products.once, status: 'inactive' });
    for (const id of [seed.products?.monthly, seed.products?.yearly].filter(Boolean)) {
        await attempt('subscription-product/update-status', { id, status: 'inactive' });
    }
    return errors;
}

providerE2E<Seed>({
    provider: 'waffo',
    requiredFlags: ['provider-api-key', 'waffo-merchant-id', 'waffo-store-id', 'migrate-types'],
    skipReason: async () => {
        if (!envKey('WAFFO_MERCHANT_ID')) return 'WAFFO_MERCHANT_ID is not set';
        if (!envKey('WAFFO_E2E_STORE_ID')) return 'WAFFO_E2E_STORE_ID is not set';
        return null;
    },
    seed,
    argv: (s) => ['--waffo-store-id', s.storeId, '--migrate-types', 'products,discounts,customers'],
    filter: (s) => ({
        migratedFrom: 'waffo',
        product: (p) => Object.values(s.products).includes(String(p.metadata?.waffo_product_id)),
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        // The E2E store has no buyers (customers only appear after a checkout), so no customer is expected
        customer: () => false,
    }),
    verify: (s, snap, checks) => {
        const byWaffo = (id: string) => snap.products.find((p) => p.metadata?.waffo_product_id === id);
        const byCode = (code: string) => snap.discounts.find((d) => d.code.toUpperCase() === code);
        checks.equal('products migrated', snap.products.length, 3);
        checkOneTime(checks, 'ebook', byWaffo(s.products.once), { price: 500, currency: 'USD' });
        checkRecurring(checks, 'monthly', byWaffo(s.products.monthly), { price: 900, currency: 'USD', interval: 'Month', trialDays: 7 });
        checkRecurring(checks, 'yearly (USD of USD/EUR)', byWaffo(s.products.yearly), { price: 9000, currency: 'USD', interval: 'Year', trialDays: 0 });
        const monthlyId = byWaffo(s.products.monthly)?.product_id ?? 'missing';
        checkDiscount(checks, '15% repeating 3 periods, monthly only', byCode(s.codes.restricted), { amount: 1500, cycles: 3, restrictedTo: [monthlyId], usageLimit: 50 });
        checkDiscount(checks, 'USD/EUR fixed amount', byCode(s.codes.flat), {
            type: 'flat', amount: 500, currencyOptions: [['EUR', 450, false], ['USD', 500, true]] /* Dodo returns rows by currency */, cycles: 1, restrictedTo: [], usageLimit: null
        });
        checkDiscount(checks, 'coupon with promotion codes', byCode(s.codes.parent), { amount: 1000, cycles: null, restrictedTo: [], usageLimit: null });
        checkDiscount(checks, 'plain promotion code', byCode(s.codes.promo), { amount: 1000, cycles: null, restrictedTo: [], usageLimit: 5 });
        checks.equal('email-restricted promotion code is skipped', byCode(s.codes.vip), undefined);
        checks.equal('discounts migrated', snap.discounts.length, 4);
    },
    cleanupProvider: cleanupWaffo,
});
