/**
 * Paddle sandbox -> Dodo. Seeds one RUN-tagged product with a monthly price (14-day trial), a yearly price and a one-time
 * price, a discount restricted to the yearly price that recurs for 3 billing periods, a one-payment discount and a
 * customer. Paddle's maximum_recurring_intervals already counts billing periods, so it maps 1:1 to subscription_cycles.
 */
import { RUN, providerKey, runEmail } from './env';
import { providerE2E } from './suite';
import { checkDiscount, checkOneTime, checkRecurring } from './checks';

const PADDLE_API = 'https://sandbox-api.paddle.com';

async function paddle(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${PADDLE_API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${providerKey('paddle')}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
    });
    const json: any = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Paddle ${method} ${path} -> ${response.status} ${JSON.stringify(json.error ?? json).slice(0, 300)}`);
    return json.data;
}

type Seed = {
    productId: string;
    prices: { monthly: string; yearly: string; once: string };
    discountRestricted: string;
    discountOnce: string;
    discountIds: string[];
    customerId: string;
    customerEmail: string;
};

async function seed(into: Partial<Seed>): Promise<void> {
    into.productId = (await paddle('POST', '/products', { name: `${RUN} Paddle plan`, tax_category: 'standard', description: `dodo-migrate E2E ${RUN}` })).id;
    const price = async (description: string, amount: string, extra: object): Promise<string> =>
        (await paddle('POST', '/prices', { product_id: into.productId, description, unit_price: { amount, currency_code: 'USD' }, ...extra })).id;
    into.prices = {} as Seed['prices'];
    into.prices.monthly = await price('monthly', '900', { billing_cycle: { interval: 'month', frequency: 1 }, trial_period: { interval: 'day', frequency: 14 } });
    into.prices.yearly = await price('yearly', '9000', { billing_cycle: { interval: 'year', frequency: 1 } });
    into.prices.once = await price('one-time', '500', {});
    into.discountIds = [];
    into.discountRestricted = `${RUN}P15R3`;
    into.discountIds.push((await paddle('POST', '/discounts', {
        description: `${RUN} 15% 3 periods yearly`,
        type: 'percentage',
        amount: '15',
        enabled_for_checkout: true,
        code: into.discountRestricted,
        recur: true,
        maximum_recurring_intervals: 3,
        usage_limit: 10,
        restrict_to: [into.prices.yearly],
    })).id);
    into.discountOnce = `${RUN}P20`;
    into.discountIds.push((await paddle('POST', '/discounts', {
        description: `${RUN} 20% first payment`,
        type: 'percentage',
        amount: '20',
        enabled_for_checkout: true,
        code: into.discountOnce,
        recur: false,
    })).id);
    into.customerEmail = runEmail('paddle');
    into.customerId = (await paddle('POST', '/customers', { email: into.customerEmail, name: `${RUN} Paddle Customer` })).id;
}

/** Paddle has no deletes: archive everything the run created. */
async function cleanupPaddle(seed: Partial<Seed>): Promise<string[]> {
    const errors: string[] = [];
    const archive = async (path: string) => {
        try {
            await paddle('PATCH', path, { status: 'archived' });
        } catch (error: any) {
            errors.push(error?.message);
        }
    };
    for (const id of seed.discountIds ?? []) await archive(`/discounts/${id}`);
    for (const id of Object.values(seed.prices ?? {})) await archive(`/prices/${id}`);
    if (seed.productId) await archive(`/products/${seed.productId}`);
    if (seed.customerId) await archive(`/customers/${seed.customerId}`);
    return errors;
}

providerE2E<Seed>({
    provider: 'paddle',
    requiredFlags: ['provider-api-key', 'paddle-environment', 'migrate-types'],
    seed,
    argv: () => ['--provider-api-key', providerKey('paddle'), '--paddle-environment', 'sandbox', '--migrate-types', 'products,discounts,customers'],
    filter: (s) => ({
        migratedFrom: 'paddle',
        product: (p) => p.metadata?.paddle_product_id === s.productId,
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        customer: (c) => c.email.toLowerCase() === s.customerEmail,
    }),
    verify: (s, snap, checks) => {
        const byPrice = (id: string) => snap.products.find((p) => p.metadata?.paddle_price_id === id);
        const byCode = (code: string) => snap.discounts.find((d) => d.code.toUpperCase() === code);
        checks.equal('products migrated (one per price)', snap.products.length, 3);
        checkRecurring(checks, 'monthly', byPrice(s.prices.monthly), { price: 900, currency: 'USD', interval: 'Month', trialDays: 14 });
        checkRecurring(checks, 'yearly', byPrice(s.prices.yearly), { price: 9000, currency: 'USD', interval: 'Year', trialDays: 0 });
        checkOneTime(checks, 'one-time', byPrice(s.prices.once), { price: 500, currency: 'USD' });
        const yearlyId = byPrice(s.prices.yearly)?.product_id ?? 'missing';
        checkDiscount(checks, 'restricted discount', byCode(s.discountRestricted), { amount: 1500, cycles: 3, restrictedTo: [yearlyId], usageLimit: 10 });
        checkDiscount(checks, 'first-payment discount', byCode(s.discountOnce), { amount: 2000, cycles: 1, restrictedTo: [], usageLimit: null });
        checks.equal('customer', snap.customers.map((c) => [c.email.toLowerCase(), c.name]), [[s.customerEmail, `${RUN} Paddle Customer`]]);
    },
    cleanupProvider: cleanupPaddle,
});
