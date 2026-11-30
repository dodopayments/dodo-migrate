/**
 * A fake Lemon Squeezy API (JSON:API, https://api.lemonsqueezy.com/v1), which @lemonsqueezy/lemonsqueezy.js reaches
 * through fetch. Lists honour `page[number]` / `page[size]` and answer `meta.page.{currentPage,lastPage,total}`;
 * variants filter by `filter[product_id]`, prices by `filter[variant_id]`; `GET /v1/discounts/:id?include=variants`
 * includes the variants listed in `discountVariants`. Any path listed in `failures` (e.g. `/v1/discounts/6`) answers
 * that HTTP status instead.
 */
import { RouteTable } from '../http';

export type LsResource = { id: string; attributes: Record<string, any> };

export type LemonSqueezyFakeData = {
    stores: LsResource[];
    products: LsResource[];
    variants: LsResource[];
    prices: LsResource[];
    discounts: LsResource[];
    customers: LsResource[];
    licenseKeys: LsResource[];
    /** Variant IDs each discount is limited to, keyed by discount ID */
    discountVariants: Record<string, string[]>;
    /** HTTP status to answer instead, keyed by request path (e.g. `/v1/products` or `/v1/discounts/6`) */
    failures: Record<string, number>;
};

export const LEMONSQUEEZY_ORIGIN = 'https://api.lemonsqueezy.com';

const TYPES: Record<Exclude<keyof LemonSqueezyFakeData, 'discountVariants' | 'failures'>, string> = {
    stores: 'stores',
    products: 'products',
    variants: 'variants',
    prices: 'prices',
    discounts: 'discounts',
    customers: 'customers',
    licenseKeys: 'license-keys'
};

const FILTERS: Partial<Record<keyof typeof TYPES, string>> = { variants: 'product_id', prices: 'variant_id' };

const toJsonApi = (type: string, resource: LsResource) => ({ type, id: resource.id, attributes: resource.attributes });

function failureReply(data: LemonSqueezyFakeData, url: URL): { status: number; body: unknown } | null {
    const status = data.failures[url.pathname];
    return status === undefined ? null : { status, body: { errors: [{ status: String(status), detail: `fake failure for ${url.pathname}` }] } };
}

export function createLemonSqueezyFake(data: Partial<LemonSqueezyFakeData> = {}): RouteTable & { data: LemonSqueezyFakeData } {
    const full: LemonSqueezyFakeData = {
        stores: [{ id: '1', attributes: { name: 'Fake store', currency: 'USD' } }],
        products: [],
        variants: [],
        prices: [],
        discounts: [],
        customers: [],
        licenseKeys: [],
        discountVariants: {},
        failures: {},
        ...data
    };
    const table = new RouteTable(LEMONSQUEEZY_ORIGIN);
    for (const key of Object.keys(TYPES) as (keyof typeof TYPES)[]) {
        const type = TYPES[key];
        table.on('GET', `/v1/${type}`, ({ url }) => {
            const failure = failureReply(full, url);
            if (failure) return failure;
            const filterField = FILTERS[key];
            const filterValue = filterField ? url.searchParams.get(`filter[${filterField}]`) : null;
            const items = full[key].filter((r) => !filterField || filterValue === null || String(r.attributes[filterField]) === filterValue);
            const number = Number(url.searchParams.get('page[number]') ?? 1);
            const size = Number(url.searchParams.get('page[size]') ?? 10);
            const lastPage = Math.max(1, Math.ceil(items.length / size));
            return {
                body: {
                    meta: { page: { currentPage: number, perPage: size, lastPage, total: items.length } },
                    data: items.slice((number - 1) * size, number * size).map((r) => toJsonApi(type, r))
                }
            };
        });
        table.on('GET', `/v1/${type}/:id`, ({ params, url }) => {
            const failure = failureReply(full, url);
            if (failure) return failure;
            const resource = full[key].find((r) => r.id === params.id);
            if (!resource) return { status: 404, body: { errors: [{ detail: `${type} ${params.id} not found` }] } };
            const includeVariants = key === 'discounts' && (url.searchParams.get('include') ?? '').includes('variants');
            const included = includeVariants
                ? (full.discountVariants[resource.id] ?? []).flatMap((id) => full.variants.filter((v) => v.id === id)).map((v) => toJsonApi('variants', v))
                : undefined;
            return { body: { data: toJsonApi(type, resource), ...(included ? { included } : {}) } };
        });
    }
    return Object.assign(table.install(), { data: full });
}
