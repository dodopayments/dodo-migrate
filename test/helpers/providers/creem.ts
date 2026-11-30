/**
 * A fake Creem API (fetch-based, `x-api-key` header). Lists are 1-based `page_number` + `page_size` and answer
 * `{ items, pagination: { total_records, total_pages, current_page, next_page, prev_page } }`, like the real API.
 * Requests without an `x-api-key` header get a 403.
 */
import { RouteTable, type FakeRequest, type FakeReply } from '../http';

type CreemObject = Record<string, any> & { id: string };

export type CreemFakeData = {
    products: CreemObject[];
    discounts: CreemObject[];
    customers: CreemObject[];
    /** Licenses per Creem customer ID, as returned by /v1/customers/:id/licenses */
    licenses: Record<string, CreemObject[]>;
};

export const CREEM_ORIGINS = { test: 'https://test-api.creem.io', live: 'https://api.creem.io' } as const;

function paginated(items: CreemObject[], url: URL): FakeReply {
    const pageNumber = Number(url.searchParams.get('page_number') ?? 1);
    const pageSize = Number(url.searchParams.get('page_size') ?? 10);
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    return {
        body: {
            items: items.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
            pagination: {
                total_records: items.length,
                total_pages: totalPages,
                current_page: pageNumber,
                next_page: pageNumber < totalPages ? pageNumber + 1 : null,
                prev_page: pageNumber > 1 ? pageNumber - 1 : null
            }
        }
    };
}

function authorized(handler: (request: FakeRequest) => FakeReply): (request: FakeRequest) => FakeReply {
    return (request) => (request.headers.get('x-api-key') ? handler(request) : { status: 403, body: { message: 'Forbidden' } });
}

export function createCreemFake(data: Partial<CreemFakeData> = {}, environment: keyof typeof CREEM_ORIGINS = 'test'): RouteTable & { data: CreemFakeData } {
    const full: CreemFakeData = { products: [], discounts: [], customers: [], licenses: {}, ...data };
    const table = new RouteTable(CREEM_ORIGINS[environment])
        .on('GET', '/v1/products/search', authorized(({ url }) => paginated(full.products, url)))
        .on('GET', '/v1/discounts/search', authorized(({ url }) => paginated(full.discounts, url)))
        .on('GET', '/v1/customers/list', authorized(({ url }) => paginated(full.customers, url)))
        .on('GET', '/v1/customers/:id/licenses', authorized(({ url, params }) => paginated(full.licenses[params.id] ?? [], url)));
    return Object.assign(table.install(), { data: full });
}

/** A Creem product shaped like the sandbox response (overrides win). */
export function creemProduct(overrides: Partial<CreemObject> & { id: string }): CreemObject {
    return {
        object: 'product',
        name: overrides.id,
        description: 'desc',
        price: 1000,
        currency: 'USD',
        billing_type: 'onetime',
        billing_period: 'once',
        recurring_interval: null,
        recurring_interval_count: null,
        trial_period_days: null,
        pay_what_you_want: false,
        suggested_price: null,
        status: 'active',
        tax_category: 'saas',
        features: [],
        external_id: null,
        mode: 'test',
        ...overrides
    };
}

/** A Creem discount shaped like the sandbox response (overrides win). */
export function creemDiscount(overrides: Partial<CreemObject> & { id: string; code: string; applies_to_products: string[] }): CreemObject {
    return {
        object: 'discount',
        status: 'active',
        name: overrides.code,
        type: 'percentage',
        percentage: 10,
        max_redemptions: null,
        duration: 'once',
        duration_in_months: null,
        expiry_date: null,
        redeem_count: 0,
        mode: 'test',
        ...overrides
    };
}

/** A Creem license shaped like the sandbox response (overrides win). */
export function creemLicense(overrides: Partial<CreemObject> & { id: string; key: string; product_id: string }): CreemObject {
    return { object: 'license', status: 'inactive', activation: 0, activation_limit: null, expires_at: null, instance: null, mode: 'test', ...overrides };
}

export const licenseKeyFeature = (activationLimit: number | null) => ({
    id: 'feat_lk', type: 'licenseKey', description: 'License key', license_key: { activation_limit: activationLimit, expiry: null }
});
