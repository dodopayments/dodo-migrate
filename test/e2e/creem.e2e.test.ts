/**
 * Creem test mode -> Dodo. Seeds RUN-tagged monthly, yearly (license key feature) and one-time products, a 15% discount
 * repeating 3 months on the yearly product, a 20% once discount (Creem requires at least one product: the monthly one),
 * a customer, and a license key minted by a headless test-card checkout of the yearly product.
 */
import { RUN, providerKey, runEmail } from './env';
import { providerE2E } from './suite';
import { checkDiscount, checkOneTime, checkRecurring } from './checks';
import { browserUnavailable, creemCheckout, waitFor } from './checkout';

const CREEM_API = 'https://test-api.creem.io/v1';

async function creem(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(`${CREEM_API}${path}`, {
        method,
        headers: { 'x-api-key': providerKey('creem'), 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Creem ${method} ${path} -> ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
}

type Seed = {
    products: { monthly: string; yearly: string; once: string };
    codes: { restricted: string; once: string };
    discountIds: string[];
    customerEmail: string;
    buyerEmail: string;
    /** Absent when no browser was available: the license-key assertions are then skipped */
    licenseKey?: string;
    licenseSkip?: string;
};

const LICENSE_FEATURE = [{ type: 'licenseKey', description: 'License key', license_key: { activation_limit: 3, expiry: null } }];

async function seed(into: Partial<Seed>): Promise<void> {
    const product = async (name: string, price: number, billing: 'every-month' | 'every-year' | null, licensed = false): Promise<string> =>
        (await creem('POST', '/products', {
            name,
            description: `dodo-migrate E2E ${RUN}`,
            price,
            currency: 'USD',
            billing_type: billing ? 'recurring' : 'onetime',
            ...(billing ? { billing_period: billing } : {}),
            tax_category: 'saas',
            external_id: `${RUN}-${name.split(' ').pop()}`,
            ...(licensed ? { features: LICENSE_FEATURE } : {}),
        })).id;
    into.products = {} as Seed['products'];
    into.products.monthly = await product(`${RUN} Creem monthly`, 900, 'every-month');
    into.products.yearly = await product(`${RUN} Creem yearly`, 9000, 'every-year', true);
    into.products.once = await product(`${RUN} Creem ebook`, 500, null);
    into.codes = { restricted: `${RUN}C15R3`, once: `${RUN}C20` };
    into.discountIds = [];
    const discount = async (code: string, percentage: number, extra: object) =>
        into.discountIds!.push((await creem('POST', '/discounts', { name: code, code, type: 'percentage', percentage, ...extra })).id);
    await discount(into.codes.restricted, 15, { duration: 'repeating', duration_in_months: 3, applies_to_products: [into.products.yearly], max_redemptions: 50 });
    await discount(into.codes.once, 20, { duration: 'once', applies_to_products: [into.products.monthly] });
    into.customerEmail = runEmail('creem');
    await creem('POST', '/customers', { email: into.customerEmail, name: `${RUN} Creem Customer` });
    into.buyerEmail = runEmail('creembuyer');
    const browserProblem = await browserUnavailable();
    if (browserProblem) {
        into.licenseSkip = browserProblem;
        return;
    }
    const checkout = await creem('POST', '/checkouts', { product_id: into.products.yearly, customer: { email: into.buyerEmail } });
    await creemCheckout(checkout.checkout_url, into.buyerEmail);
    into.licenseKey = await waitFor('Creem license key', async () => {
        const customers = await creem('GET', '/customers/list?page_size=100');
        const buyer = (customers.items ?? []).find((c: any) => c.email?.toLowerCase() === into.buyerEmail);
        if (!buyer) return undefined;
        const licenses = await creem('GET', `/customers/${buyer.id}/licenses`);
        const items: any[] = Array.isArray(licenses) ? licenses : licenses.items ?? [];
        return items.find((l) => l.product_id === into.products!.yearly || l.product?.id === into.products!.yearly)?.key;
    });
}

async function cleanupCreem(seed: Partial<Seed>): Promise<string[]> {
    const errors: string[] = [];
    const attempt = async (path: string) => {
        try {
            await creem('DELETE', path);
        } catch (error: any) {
            errors.push(error?.message);
        }
    };
    for (const id of seed.discountIds ?? []) await attempt(`/discounts/${id}/delete`);
    for (const id of Object.values(seed.products ?? {})) await attempt(`/products/${id}`);
    return errors;
}

providerE2E<Seed>({
    provider: 'creem',
    requiredFlags: ['provider-api-key', 'creem-environment', 'migrate-types'],
    seed,
    argv: () => ['--provider-api-key', providerKey('creem'), '--migrate-types', 'products,discounts,customers,license_keys'],
    filter: (s) => ({
        migratedFrom: 'creem',
        product: (p) => Object.values(s.products).includes(String(p.metadata?.creem_product_id)),
        discount: (d) => d.code.toUpperCase().startsWith(RUN),
        customer: (c) => [s.customerEmail, s.buyerEmail].includes(c.email.toLowerCase()),
    }),
    verify: (s, snap, checks) => {
        const byCreem = (id: string) => snap.products.find((p) => p.metadata?.creem_product_id === id);
        const byCode = (code: string) => snap.discounts.find((d) => d.code.toUpperCase() === code);
        checks.equal('products migrated', snap.products.length, 3);
        checkRecurring(checks, 'monthly', byCreem(s.products.monthly), { price: 900, currency: 'USD', interval: 'Month' });
        checkRecurring(checks, 'yearly', byCreem(s.products.yearly), { price: 9000, currency: 'USD', interval: 'Year' });
        checkOneTime(checks, 'ebook', byCreem(s.products.once), { price: 500, currency: 'USD' });
        const yearlyId = byCreem(s.products.yearly)?.product_id ?? 'missing';
        const monthlyId = byCreem(s.products.monthly)?.product_id ?? 'missing';
        checkDiscount(checks, 'repeating 3 months, yearly only', byCode(s.codes.restricted), { amount: 1500, cycles: 1, restrictedTo: [yearlyId], usageLimit: 50 });
        checkDiscount(checks, 'once discount', byCode(s.codes.once), { amount: 2000, cycles: 1, restrictedTo: [monthlyId], usageLimit: null });
        if (!s.licenseKey) {
            checks.equal('customer', snap.customers.map((c) => c.email.toLowerCase()), [s.customerEmail]);
            checks.skip('license key', s.licenseSkip ?? 'no license key was minted');
            return;
        }
        checks.equal('customers', snap.customers.map((c) => c.email.toLowerCase()).sort(), [s.buyerEmail, s.customerEmail].sort());
        const buyer = snap.customers.find((c) => c.email.toLowerCase() === s.buyerEmail);
        checks.with('license key', snap.licenseKeys.find((k) => k.key === s.licenseKey), (key) => {
            checks.equal('license key: product', key.product_id, yearlyId);
            checks.equal('license key: customer', key.customer_id, buyer?.customer_id);
            checks.equal('license key: activations_limit', key.activations_limit ?? null, 3);
        });
    },
    cleanupProvider: cleanupCreem,
});
