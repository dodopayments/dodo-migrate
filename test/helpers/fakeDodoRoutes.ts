/**
 * Discount, customer and license key routes of the fake Dodo Payments API (see ./fakeDodo.ts), plus the reply
 * helpers shared with the product and brand routes.
 */
import type { FakeDiscount, FakeCustomer, FakeDodo, FakeLicenseKey } from './fakeDodo';
import { validateCustomerCreate, validateDiscount, validateLicenseKeyFields } from './fakeDodoValidation';

export const BUSINESS_ID = 'bus_fake';
const DEFAULT_PAGE_SIZE = 10;

export type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
export type Body = Record<string, any>;

export const ok = (body: unknown): Reply => ({ status: 200, body });
export const invalid = (problems: string[]): Reply => ({ status: 422, body: { code: 'INVALID_REQUEST', message: problems.join('; ') }, headers: { 'x-should-retry': 'false' } });
export const notFound = (what: string): Reply => ({ status: 404, body: { code: 'NOT_FOUND', message: `${what} not found` }, headers: { 'x-should-retry': 'false' } });
const conflict = (message: string): Reply => ({ status: 409, body: { code: 'ALREADY_EXISTS', message }, headers: { 'x-should-retry': 'false' } });

export function paginate<T>(items: T[], query: URLSearchParams): Reply {
    const pageNumber = Number(query.get('page_number') ?? 0);
    const pageSize = Number(query.get('page_size') ?? DEFAULT_PAGE_SIZE);
    return ok({ items: items.slice(pageNumber * pageSize, (pageNumber + 1) * pageSize) });
}

export function routeDiscounts(dodo: FakeDodo, method: string, id: string | undefined, action: string | undefined, query: URLSearchParams, body: Body): Reply {
    const productExists = (productId: string) => dodo.products.some((p) => p.product_id === productId);
    if (!id) {
        if (method === 'GET') return paginate(dodo.discounts, query);
        if (method === 'POST') {
            const problems = validateDiscount(body, productExists);
            if (problems.length > 0) return invalid(problems);
            const code = body.code ?? dodo.nextId('AUTO').replace('_', '');
            if (dodo.discounts.some((d) => d.code.toLowerCase() === String(code).toLowerCase())) return conflict(`discount code ${code} already exists`);
            const discount: FakeDiscount = {
                discount_id: dodo.nextId('dsc'),
                business_id: BUSINESS_ID,
                code,
                name: body.name ?? null,
                type: body.type,
                amount: body.amount,
                usage_limit: body.usage_limit ?? null,
                expires_at: body.expires_at ?? null,
                starts_at: body.starts_at ?? null,
                restricted_to: body.restricted_to ?? [],
                subscription_cycles: body.subscription_cycles ?? null,
                // Same shape the live API returns: every row gets minimum_subtotal and is_default
                currency_options: (body.currency_options ?? []).map((o: any) => ({
                    currency: o.currency,
                    max_amount_possible: o.max_amount_possible ?? null,
                    minimum_subtotal: o.minimum_subtotal ?? 0,
                    is_default: o.is_default ?? false
                })),
                metadata: body.metadata ?? {},
                customer_eligibility: 'any',
                preserve_on_plan_change: false,
                times_used: 0,
                created_at: dodo.timestamp()
            };
            dodo.discounts.push(discount);
            return ok(discount);
        }
        return notFound(`${method} /discounts`);
    }
    if (method === 'GET' && id === 'code' && action) {
        const byCode = dodo.discounts.find((d) => d.code.toLowerCase() === action.toLowerCase());
        return byCode ? ok(byCode) : notFound(`discount code ${action}`);
    }
    const index = dodo.discounts.findIndex((d) => d.discount_id === id);
    if (index === -1) return notFound(`discount ${id}`);
    if (method === 'GET') return ok(dodo.discounts[index]);
    if (method === 'DELETE') {
        dodo.discounts.splice(index, 1);
        return { status: 204 };
    }
    if (method === 'PATCH') {
        const problems = validateDiscount(body, productExists, true);
        if (problems.length > 0) return invalid(problems);
        Object.assign(dodo.discounts[index], body);
        return ok(dodo.discounts[index]);
    }
    return notFound(`${method} /discounts/${id}`);
}

export function routeCustomers(dodo: FakeDodo, method: string, id: string | undefined, query: URLSearchParams, body: Body): Reply {
    if (!id) {
        if (method === 'GET') {
            const email = query.get('email')?.toLowerCase();
            return paginate(dodo.customers.filter((c) => !email || c.email.toLowerCase() === email), query);
        }
        if (method === 'POST') {
            const problems = validateCustomerCreate(body);
            if (problems.length > 0) return invalid(problems);
            const customer: FakeCustomer = {
                customer_id: dodo.nextId('cus'),
                email: body.email,
                name: body.name ?? '',
                phone_number: body.phone_number ?? null,
                metadata: body.metadata ?? {},
                created_at: dodo.timestamp()
            };
            dodo.customers.push(customer);
            return ok({ ...customer, business_id: BUSINESS_ID });
        }
        return notFound(`${method} /customers`);
    }
    const customer = dodo.customers.find((c) => c.customer_id === id);
    if (!customer) return notFound(`customer ${id}`);
    if (method === 'GET') return ok({ ...customer, business_id: BUSINESS_ID });
    return notFound(`${method} /customers/${id}`);
}

function licenseKeyView(dodo: FakeDodo, lk: FakeLicenseKey) {
    return { ...lk, business_id: BUSINESS_ID, instances_count: 0, source: 'import' };
}

export function routeLicenseKeys(dodo: FakeDodo, method: string, id: string | undefined, query: URLSearchParams, body: Body): Reply {
    if (!id) {
        if (method === 'GET') {
            const filters = ['customer_id', 'product_id', 'status'] as const;
            const matching = dodo.licenseKeys.filter((lk) => filters.every((field) => !query.get(field) || lk[field] === query.get(field)));
            return paginate(matching.map((lk) => licenseKeyView(dodo, lk)), query);
        }
        if (method === 'POST') return createLicenseKey(dodo, body);
        return notFound(`${method} /license_keys`);
    }
    const lk = dodo.licenseKeys.find((candidate) => candidate.id === id);
    if (!lk) return notFound(`license key ${id}`);
    if (method === 'GET') return ok(licenseKeyView(dodo, lk));
    if (method === 'PATCH') {
        const problems = validateLicenseKeyFields(body);
        if (problems.length > 0) return invalid(problems);
        if (body.disabled === true) lk.status = 'disabled';
        if (body.disabled === false && lk.status === 'disabled') lk.status = 'active';
        if (body.activations_limit !== undefined) lk.activations_limit = body.activations_limit;
        if (body.expires_at !== undefined) lk.expires_at = body.expires_at;
        return ok(licenseKeyView(dodo, lk));
    }
    return notFound(`${method} /license_keys/${id}`);
}

export function createLicenseKey(dodo: FakeDodo, body: Body): Reply {
    const problems = validateLicenseKeyFields(body);
    if (typeof body.key !== 'string' || body.key === '') problems.push('key is required');
    const customer = dodo.customers.find((c) => c.customer_id === body.customer_id);
    if (!customer) problems.push(`customer ${body.customer_id} does not exist`);
    const product = dodo.products.find((p) => p.product_id === body.product_id);
    if (!product) problems.push(`product ${body.product_id} does not exist`);
    else if (!product.license_key_enabled) problems.push(`product ${body.product_id} does not have license keys enabled`);
    if (problems.length > 0 || !product) return invalid(problems);
    if (dodo.licenseKeys.some((lk) => lk.key === body.key)) return conflict('license key already exists');
    const lk: FakeLicenseKey = {
        id: dodo.nextId('lic'),
        key: body.key,
        customer_id: body.customer_id,
        product_id: body.product_id,
        brand_id: product.brand_id,
        activations_limit: body.activations_limit ?? null,
        expires_at: body.expires_at ?? null,
        status: 'active',
        created_at: dodo.timestamp()
    };
    dodo.licenseKeys.push(lk);
    return ok(licenseKeyView(dodo, lk));
}
