/**
 * Lemon Squeezy test mode -> Dodo. Products cannot be created through the API, so the run uses the persistent dashboard
 * fixtures "E2E LS monthly" ($9/mo), "E2E LS yearly" ($90/yr, license keys) and "E2E LS ebook" ($5) in store "Test 2"
 * (never deleted). Per run it creates a 15% coupon repeating 3 months limited to the yearly variant and an unlimited 20%
 * once coupon through the API, and mints a customer + license key with a headless test-card checkout of the yearly
 * product. The account also has another store, so only records tied to the E2E products / RUN codes are asserted.
 *
 * The CLI's discount type is "coupons" (src/providers/lemonsqueezy: migrationTypes.includes('coupons')).
 */
import { RUN, assertLemonSqueezyTestMode, providerKey, runEmail } from './env';
import { providerE2E } from './suite';
import { checkDiscount, checkOneTime, checkRecurring } from './checks';
import { browserUnavailable, lemonSqueezyCheckout, waitFor } from './checkout';

const LS_API = 'https://api.lemonsqueezy.com/v1';
const FIXTURE_NAMES = { monthly: 'E2E LS monthly', yearly: 'E2E LS yearly', ebook: 'E2E LS ebook' } as const;
type FixtureName = keyof typeof FIXTURE_NAMES;

async function ls(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${LS_API}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${providerKey('lemonsqueezy')}`,
            Accept: 'application/vnd.api+json',
            'Content-Type': 'application/vnd.api+json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Lemon Squeezy ${method} ${path} -> ${response.status} ${text.slice(0, 300)}`);
    const json = text ? JSON.parse(text) : {};
    assertLemonSqueezyTestMode(json, `${method} ${path}`);
    return json;
}

type Fixture = { productId: string; variantId: string; storeId: string; buyUrl: string };

type Seed = {
    fixtures: Record<FixtureName, Fixture>;
    codes: { restricted: string; once: string };
    discountIds: string[];
    buyerEmail: string;
    licenseKey?: string;
    activationLimit?: number | null;
    licenseSkip?: string;
};

async function findFixtures(): Promise<Record<FixtureName, Fixture> | string> {
    const products: any[] = (await ls('GET', '/products?page[size]=100')).data;
    const fixtures = {} as Record<FixtureName, Fixture>;
    for (const [key, name] of Object.entries(FIXTURE_NAMES) as [FixtureName, string][]) {
        const product = products.find((p) => p.attributes.name === name && p.attributes.status === 'published');
        if (!product) return `Lemon Squeezy fixture product "${name}" not found (create it in the test-mode dashboard)`;
        const variants: any[] = (await ls('GET', `/variants?filter[product_id]=${product.id}`)).data;
        const variant = variants.find((v) => v.attributes.status !== 'pending') ?? variants[0];
        if (!variant) return `Lemon Squeezy fixture "${name}" has no variant`;
        fixtures[key] = { productId: String(product.id), variantId: String(variant.id), storeId: String(product.attributes.store_id), buyUrl: product.attributes.buy_now_url };
    }
    return fixtures;
}

const discountBody = (storeId: string, attributes: object, variantIds: string[]) => ({
    data: {
        type: 'discounts',
        attributes: { amount_type: 'percent', ...attributes },
        relationships: {
            store: { data: { type: 'stores', id: storeId } },
            ...(variantIds.length ? { variants: { data: variantIds.map((id) => ({ type: 'variants', id })) } } : {}),
        },
    },
});

async function seed(into: Partial<Seed>): Promise<void> {
    const fixtures = await findFixtures();
    if (typeof fixtures === 'string') throw new Error(fixtures);
    into.fixtures = fixtures;
    const store = fixtures.yearly.storeId;
    into.codes = { restricted: `${RUN}L15R3`, once: `${RUN}L20` };
    into.discountIds = [];
    const create = async (attributes: object, variantIds: string[]) =>
        into.discountIds!.push((await ls('POST', '/discounts', discountBody(store, attributes, variantIds))).data.id);
    await create({
        name: `${RUN} 15% 3 months yearly`, code: into.codes.restricted, amount: 15, duration: 'repeating', duration_in_months: 3,
        is_limited_to_products: true, is_limited_redemptions: true, max_redemptions: 25,
    }, [fixtures.yearly.variantId]);
    await create({ name: `${RUN} 20% once`, code: into.codes.once, amount: 20, duration: 'once' }, []);
    into.buyerEmail = `ayush+ls${RUN.toLowerCase()}@dodopayments.com`;
    const browserProblem = await browserUnavailable();
    if (browserProblem) {
        into.licenseSkip = browserProblem;
        return;
    }
    await lemonSqueezyCheckout(fixtures.yearly.buyUrl, into.buyerEmail);
    const key = await waitFor('Lemon Squeezy license key', async () => {
        const keys: any[] = (await ls('GET', `/license-keys?filter[product_id]=${fixtures.yearly.productId}&page[size]=100`)).data;
        return keys.find((k) => k.attributes.user_email?.toLowerCase() === into.buyerEmail);
    });
    into.licenseKey = key.attributes.key;
    into.activationLimit = key.attributes.activation_limit ?? null;
}

async function cleanupLemonSqueezy(seed: Partial<Seed>): Promise<string[]> {
    const errors: string[] = [];
    for (const id of seed.discountIds ?? []) {
        try {
            await ls('DELETE', `/discounts/${id}`);
        } catch (error: any) {
            errors.push(error?.message);
        }
    }
    return errors;
}

providerE2E<Seed>({
    provider: 'lemonsqueezy',
    requiredFlags: ['provider-api-key', 'types', 'include-inactive-licenses'],
    skipReason: async () => {
        const fixtures = await findFixtures();
        return typeof fixtures === 'string' ? fixtures : null;
    },
    seed,
    argv: () => ['--provider-api-key', providerKey('lemonsqueezy'), '--types', 'products,coupons,customers,license_keys', '--include-inactive-licenses'],
    filter: (s) => ({
        migratedFrom: 'lemonsqueezy',
        product: (p) => Object.values(s.fixtures).some((f) => f.productId === String(p.metadata?.ls_product_id)),
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        customer: (c) => c.email.toLowerCase() === s.buyerEmail,
    }),
    verify: (s, snap, checks) => {
        const byLs = (key: FixtureName) => snap.products.find((p) => String(p.metadata?.ls_product_id) === s.fixtures[key].productId);
        const byCode = (code: string) => snap.discounts.find((d) => d.code.toUpperCase() === code);
        checks.equal('E2E LS products migrated', snap.products.length, 3);
        checkRecurring(checks, 'monthly', byLs('monthly'), { price: 900, currency: 'USD', interval: 'Month' });
        checkRecurring(checks, 'yearly', byLs('yearly'), { price: 9000, currency: 'USD', interval: 'Year' });
        checkOneTime(checks, 'ebook', byLs('ebook'), { price: 500, currency: 'USD' });
        const yearlyId = byLs('yearly')?.product_id ?? 'missing';
        checkDiscount(checks, 'repeating 3 months, yearly only', byCode(s.codes.restricted), { amount: 1500, cycles: 1, restrictedTo: [yearlyId], usageLimit: 25 });
        checkDiscount(checks, 'once, unlimited', byCode(s.codes.once), { amount: 2000, cycles: 1, restrictedTo: [], usageLimit: null });
        if (!s.licenseKey) {
            checks.skip('customer + license key', s.licenseSkip ?? 'no license key was minted');
            return;
        }
        checks.equal('customer', snap.customers.map((c) => c.email.toLowerCase()), [s.buyerEmail]);
        checks.with('license key', snap.licenseKeys.find((k) => k.key === s.licenseKey), (key) => {
            checks.equal('license key: product', key.product_id, yearlyId);
            checks.equal('license key: customer', key.customer_id, snap.customers[0]?.customer_id);
            checks.equal('license key: activations_limit', key.activations_limit ?? null, s.activationLimit ?? null);
        });
    },
    cleanupProvider: cleanupLemonSqueezy,
});
