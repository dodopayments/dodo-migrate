/**
 * A fake Gumroad API v2 (fetch-based). Answers `{ success: true, ... }` like Gumroad; products and sales paginate
 * with `next_page_key` when `pageSize` is set.
 */
import { RouteTable } from '../http';

type GumroadObject = Record<string, any> & { id: string };

export type GumroadFakeData = {
    user: Record<string, unknown>;
    products: GumroadObject[];
    /** Offer codes per Gumroad product ID, as returned by /products/:id/offer_codes */
    offerCodes: Record<string, GumroadObject[]>;
    sales: GumroadObject[];
};

export const GUMROAD_ORIGIN = 'https://api.gumroad.com';

function page<T>(items: T[], pageKey: string | null, pageSize: number | undefined): { items: T[]; next_page_key?: string } {
    if (!pageSize) return { items };
    const start = pageKey ? Number(pageKey) : 0;
    const end = start + pageSize;
    return end < items.length ? { items: items.slice(start, end), next_page_key: String(end) } : { items: items.slice(start) };
}

/** Gumroad answers both `next_page_key` and a path-relative `next_page_url` when another page follows. */
function nextPage(path: string, key: string | undefined): { next_page_key?: string; next_page_url?: string } {
    return key ? { next_page_key: key, next_page_url: `${path}?page_key=${encodeURIComponent(key)}` } : {};
}

export function createGumroadFake(data: Partial<GumroadFakeData> = {}, pageSize?: number): RouteTable & { data: GumroadFakeData } {
    const full: GumroadFakeData = { user: { name: 'Fake seller', email: 'seller@example.com' }, products: [], offerCodes: {}, sales: [], ...data };
    const table = new RouteTable(GUMROAD_ORIGIN)
        .on('GET', '/v2/user', () => ({ body: { success: true, user: full.user } }))
        .on('GET', '/v2/products', ({ url }) => {
            const { items, next_page_key } = page(full.products, url.searchParams.get('page_key'), pageSize);
            return { body: { success: true, products: items, ...nextPage('/v2/products', next_page_key) } };
        })
        .on('GET', '/v2/products/:id/offer_codes', ({ params }) => ({ body: { success: true, offer_codes: full.offerCodes[params.id] ?? [] } }))
        .on('GET', '/v2/sales', ({ url }) => {
            const { items, next_page_key } = page(full.sales, url.searchParams.get('page_key'), pageSize);
            return { body: { success: true, sales: items, ...nextPage('/v2/sales', next_page_key) } };
        });
    return Object.assign(table.install(), { data: full });
}
