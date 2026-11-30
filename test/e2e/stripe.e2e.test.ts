/**
 * Stripe (test mode) -> Dodo. Seeds RUN-tagged products (monthly, monthly with a 14-day trial, yearly, one-time), two
 * percentage coupons (once, and repeating for 3 months on the yearly product only), a fixed-amount coupon and a customer.
 */
import Stripe from 'stripe';
import { RUN, providerKey, runEmail } from './env';
import { providerE2E } from './suite';
import { byText, checkDiscount, checkOneTime, checkRecurring } from './checks';

type Seed = {
    productIds: string[];
    priceIds: string[];
    yearlyProductId: string;
    couponOnce: string;
    couponRepeating: string;
    couponFlat: string;
    customerId: string;
    customerEmail: string;
};

const stripe = () => new Stripe(providerKey('stripe'));

async function seed(into: Partial<Seed>): Promise<void> {
    const s = stripe();
    into.productIds = [];
    into.priceIds = [];
    const make = async (name: string, amount: number, interval?: 'month' | 'year', trialDays?: number) => {
        const product = await s.products.create({ name, description: `dodo-migrate E2E ${RUN}` });
        into.productIds!.push(product.id);
        const price = await s.prices.create({
            product: product.id,
            currency: 'usd',
            unit_amount: amount,
            ...(interval ? { recurring: { interval, ...(trialDays ? { trial_period_days: trialDays } : {}) } } : {}),
        });
        into.priceIds!.push(price.id);
        return product.id;
    };
    await make(`${RUN} Stripe monthly`, 900, 'month');
    await make(`${RUN} Stripe trial`, 1200, 'month', 14);
    into.yearlyProductId = await make(`${RUN} Stripe yearly`, 9000, 'year');
    await make(`${RUN} Stripe ebook`, 500);
    into.couponOnce = (await s.coupons.create({ id: `${RUN}S20`, name: `${RUN} 20% once`, percent_off: 20, duration: 'once' })).id;
    into.couponRepeating = (await s.coupons.create({
        id: `${RUN}S15R3`,
        name: `${RUN} 15% 3 months yearly`,
        percent_off: 15,
        duration: 'repeating',
        duration_in_months: 3,
        max_redemptions: 10,
        applies_to: { products: [into.yearlyProductId] },
    })).id;
    into.couponFlat = (await s.coupons.create({ id: `${RUN}S5USD`, name: `${RUN} 5 USD off`, amount_off: 500, currency: 'usd', duration: 'forever' })).id;
    into.customerEmail = runEmail('stripe');
    into.customerId = (await s.customers.create({ email: into.customerEmail, name: `${RUN} Stripe Customer` })).id;
}

async function cleanupStripe(seed: Partial<Seed>): Promise<string[]> {
    const s = stripe();
    const errors: string[] = [];
    const attempt = async (label: string, fn: () => Promise<unknown>) => {
        try {
            await fn();
        } catch (error: any) {
            errors.push(`${label}: ${error?.message}`);
        }
    };
    for (const id of seed.priceIds ?? []) await attempt(`deactivate price ${id}`, () => s.prices.update(id, { active: false }));
    for (const id of seed.productIds ?? []) await attempt(`deactivate product ${id}`, () => s.products.update(id, { active: false }));
    for (const id of [seed.couponOnce, seed.couponRepeating, seed.couponFlat]) if (id) await attempt(`delete coupon ${id}`, () => s.coupons.del(id));
    if (seed.customerId) await attempt(`delete customer ${seed.customerId}`, () => s.customers.del(seed.customerId));
    return errors;
}

providerE2E<Seed>({
    provider: 'stripe',
    requiredFlags: ['provider-api-key', 'migrate-types'],
    seed,
    argv: () => ['--provider-api-key', providerKey('stripe'), '--migrate-types', 'products,coupons,customers'],
    filter: (s) => ({
        migratedFrom: 'stripe',
        product: (p) => s.productIds.includes(String(p.metadata?.stripe_product_id)),
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        customer: (c) => c.email.toLowerCase() === s.customerEmail,
    }),
    verify: (s, snap, checks) => {
        const name = (p: { name?: string | null }) => p.name;
        checks.equal('products migrated', snap.products.length, 4);
        checkRecurring(checks, 'monthly', byText(snap.products, name, 'Stripe monthly'), { price: 900, currency: 'USD', interval: 'Month', trialDays: 0 });
        checkRecurring(checks, 'monthly with trial', byText(snap.products, name, 'Stripe trial'), { price: 1200, currency: 'USD', interval: 'Month', trialDays: 14 });
        checkRecurring(checks, 'yearly', byText(snap.products, name, 'Stripe yearly'), { price: 9000, currency: 'USD', interval: 'Year' });
        checkOneTime(checks, 'ebook', byText(snap.products, name, 'Stripe ebook'), { price: 500, currency: 'USD' });
        const yearlyId = byText(snap.products, name, 'Stripe yearly')?.product_id ?? 'missing';
        const code = (d: { code: string }) => d.code;
        checkDiscount(checks, 'once coupon', byText(snap.discounts, code, s.couponOnce), {
            amount: 2000, cycles: 1, restrictedTo: [], usageLimit: null,
        });
        checkDiscount(checks, 'repeating coupon', byText(snap.discounts, code, s.couponRepeating), {
            amount: 1500, cycles: 1, restrictedTo: [yearlyId], usageLimit: 10,
        });
        checkDiscount(checks, 'fixed-amount coupon', byText(snap.discounts, code, s.couponFlat), {
            type: 'flat', amount: 500, currencyOptions: [['USD', 500, true]], cycles: null, restrictedTo: [], usageLimit: null,
        });
        checks.equal('customer', snap.customers.map((c) => [c.email.toLowerCase(), c.name]), [[s.customerEmail, `${RUN} Stripe Customer`]]);
    },
    cleanupProvider: cleanupStripe,
});
