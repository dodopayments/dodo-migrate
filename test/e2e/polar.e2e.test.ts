/**
 * Polar sandbox -> Dodo. Seeds RUN-tagged monthly, yearly (with a license-key benefit) and one-time products, a 15%
 * discount repeating 3 months restricted to the yearly product, a 20% once discount, a customer, and a license key minted
 * without a card: a 100%-forever discount checkout on the yearly product, confirmed through the client API.
 */
import { RUN, providerKey, runEmail } from './env';
import { providerE2E } from './suite';
import { checkDiscount, checkOneTime, checkRecurring } from './checks';
import { waitFor } from './checkout';

const POLAR_API = 'https://sandbox-api.polar.sh/v1';

async function polar(method: string, path: string, body?: unknown, auth = true): Promise<any> {
    const response = await fetch(`${POLAR_API}${path}`, {
        method,
        headers: { ...(auth ? { Authorization: `Bearer ${providerKey('polar')}` } : {}), 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Polar ${method} ${path} -> ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
}

type Seed = {
    orgId: string;
    benefitId: string;
    products: { monthly: string; yearly: string; once: string };
    codes: { restricted: string; once: string; full: string };
    discountIds: string[];
    customerIds: string[];
    customerEmail: string;
    buyerEmail: string;
    licenseKey: string;
    /** limit_activations of the minted Polar key (the benefit asks for 3) */
    activationLimit: number | null;
};

async function seed(into: Partial<Seed>): Promise<void> {
    into.orgId = (await polar('GET', '/organizations/')).items[0].id as string;
    into.benefitId = (await polar('POST', '/benefits/', { type: 'license_keys', description: `${RUN} license`, properties: { activations: { limit: 3, enable_customer_admin: false } } })).id;
    const product = async (name: string, amount: number, interval?: 'month' | 'year'): Promise<string> =>
        (await polar('POST', '/products/', {
            name,
            ...(interval ? { recurring_interval: interval } : {}),
            prices: [{ amount_type: 'fixed', price_amount: amount, price_currency: 'usd' }],
        })).id;
    into.products = {} as Seed['products'];
    into.products.monthly = await product(`${RUN} Polar monthly`, 900, 'month');
    into.products.yearly = await product(`${RUN} Polar yearly`, 9000, 'year');
    into.products.once = await product(`${RUN} Polar ebook`, 500);
    await polar('POST', `/products/${into.products.yearly}/benefits`, { benefits: [into.benefitId] });
    into.codes = { restricted: `${RUN}PL15R3`, once: `${RUN}PL20`, full: `${RUN}PL100` };
    into.discountIds = [];
    const discount = async (code: string, basisPoints: number, extra: object): Promise<string> => {
        const id = (await polar('POST', '/discounts/', { name: code, code, type: 'percentage', basis_points: basisPoints, ...extra })).id;
        into.discountIds!.push(id);
        return id;
    };
    await discount(into.codes.restricted, 1500, { duration: 'repeating', duration_in_months: 3, products: [into.products.yearly], max_redemptions: 50 });
    await discount(into.codes.once, 2000, { duration: 'once' });
    const fullId = await discount(into.codes.full, 10000, { duration: 'forever', products: [into.products.yearly] });
    into.customerIds = [];
    into.customerEmail = runEmail('polar');
    into.customerIds.push((await polar('POST', '/customers/', { email: into.customerEmail, name: `${RUN} Polar Customer` })).id);
    const buyerEmail = runEmail('polarbuyer');
    into.buyerEmail = buyerEmail;
    const checkout = await polar('POST', '/checkouts/', { products: [into.products.yearly], discount_id: fullId, customer_email: buyerEmail });
    await polar('POST', `/checkouts/client/${checkout.client_secret}/confirm`, {
        customer_email: buyerEmail,
        customer_name: `${RUN} Polar Buyer`,
        customer_billing_address: { country: 'US', postal_code: '10001', state: 'US-NY' },
    }, false);
    const benefitId = into.benefitId;
    const key = await waitFor('Polar license key', async () => {
        const keys = await polar('GET', `/license-keys/?organization_id=${into.orgId}&limit=100`);
        return keys.items.find((k: any) => k.customer?.email === buyerEmail && k.benefit_id === benefitId);
    });
    into.customerIds.push(key.customer_id);
    into.licenseKey = key.key;
    into.activationLimit = key.limit_activations ?? null;
}

async function cleanupPolar(seed: Partial<Seed>): Promise<string[]> {
    const errors: string[] = [];
    const attempt = async (method: string, path: string, body?: unknown) => {
        try {
            await polar(method, path, body);
        } catch (error: any) {
            errors.push(error?.message);
        }
    };
    for (const id of seed.discountIds ?? []) await attempt('DELETE', `/discounts/${id}`);
    for (const id of Object.values(seed.products ?? {})) await attempt('PATCH', `/products/${id}`, { is_archived: true });
    for (const id of seed.customerIds ?? []) await attempt('DELETE', `/customers/${id}`);
    if (seed.benefitId) await attempt('DELETE', `/benefits/${seed.benefitId}`);
    return errors;
}

providerE2E<Seed>({
    provider: 'polar',
    requiredFlags: ['provider-api-key', 'polar-server', 'polar-organization-id', 'migrate-types'],
    seed,
    argv: (s) => [
        '--provider-api-key', providerKey('polar'),
        '--polar-server', 'sandbox',
        '--polar-organization-id', s.orgId,
        '--migrate-types', 'products,discounts,customers,license_keys',
    ],
    filter: (s) => ({
        migratedFrom: 'polar',
        product: (p) => Object.values(s.products).includes(String(p.metadata?.polar_product_id)),
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        customer: (c) => [s.customerEmail, s.buyerEmail].includes(c.email.toLowerCase()),
    }),
    verify: (s, snap, checks) => {
        const byPolar = (id: string) => snap.products.find((p) => p.metadata?.polar_product_id === id);
        const byCode = (code: string) => snap.discounts.find((d) => d.code.toUpperCase() === code);
        checks.equal('products migrated', snap.products.length, 3);
        checkRecurring(checks, 'monthly', byPolar(s.products.monthly), { price: 900, currency: 'USD', interval: 'Month' });
        checkRecurring(checks, 'yearly', byPolar(s.products.yearly), { price: 9000, currency: 'USD', interval: 'Year' });
        checkOneTime(checks, 'ebook', byPolar(s.products.once), { price: 500, currency: 'USD' });
        const yearlyId = byPolar(s.products.yearly)?.product_id ?? 'missing';
        checkDiscount(checks, 'repeating 3 months, yearly only', byCode(s.codes.restricted), { amount: 1500, cycles: 1, restrictedTo: [yearlyId], usageLimit: 50 });
        checkDiscount(checks, 'once discount', byCode(s.codes.once), { amount: 2000, cycles: 1, restrictedTo: [], usageLimit: null });
        checkDiscount(checks, '100% forever discount', byCode(s.codes.full), { amount: 10000, cycles: null, restrictedTo: [yearlyId], usageLimit: null });
        checks.equal('customers', snap.customers.map((c) => c.email.toLowerCase()).sort(), [s.buyerEmail, s.customerEmail].sort());
        const buyer = snap.customers.find((c) => c.email.toLowerCase() === s.buyerEmail);
        checks.equal('seeded Polar key limit_activations', s.activationLimit, 3);
        checks.with('license key', snap.licenseKeys.find((k) => k.key === s.licenseKey), (key) => {
            checks.equal('license key: product', key.product_id, yearlyId);
            checks.equal('license key: customer', key.customer_id, buyer?.customer_id);
            checks.equal('license key: activations_limit', key.activations_limit ?? null, s.activationLimit);
        });
    },
    cleanupProvider: cleanupPolar,
});
