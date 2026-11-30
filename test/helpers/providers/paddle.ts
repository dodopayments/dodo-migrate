/**
 * A fake Paddle Billing API (fetch-based). List endpoints answer `{ data, meta: { pagination: { next } } }` with
 * cursor pagination via `after` + `per_page`, like the real API.
 */
import { RouteTable } from '../http';

type PaddleObject = Record<string, any> & { id: string };

export type PaddleFakeData = {
    products: PaddleObject[];
    prices: PaddleObject[];
    discounts: PaddleObject[];
    customers: PaddleObject[];
    addresses: PaddleObject[];
};

export const PADDLE_ORIGINS = { production: 'https://api.paddle.com', sandbox: 'https://sandbox-api.paddle.com' } as const;

export type PaddleFakeOptions = {
    /** Caps per_page like the real API (which returns at most its maximum, whatever was requested) */
    maxPerPage?: number;
    /** Like the real API: `next` is returned on every page, even the last one (has_more is then false) */
    alwaysReturnNext?: boolean;
};

export function createPaddleFake(
    data: Partial<PaddleFakeData> = {},
    environment: keyof typeof PADDLE_ORIGINS = 'sandbox',
    options: PaddleFakeOptions = {}
): RouteTable & { data: PaddleFakeData } {
    const full: PaddleFakeData = { products: [], prices: [], discounts: [], customers: [], addresses: [], ...data };
    const table = new RouteTable(PADDLE_ORIGINS[environment]);
    for (const resource of Object.keys(full) as (keyof PaddleFakeData)[]) {
        table.on('GET', `/${resource}`, ({ url }) => {
            const items = full[resource];
            const requested = Number(url.searchParams.get('per_page') ?? 50);
            const perPage = options.maxPerPage ? Math.min(requested, options.maxPerPage) : requested;
            const after = url.searchParams.get('after');
            const start = after ? items.findIndex((item) => item.id === after) + 1 : 0;
            const page = items.slice(start, start + perPage);
            const hasMore = start + perPage < items.length;
            const cursor = page.length > 0 ? page[page.length - 1].id : after;
            const next = hasMore || (options.alwaysReturnNext && cursor) ? `${table.origin}/${resource}?after=${cursor}&per_page=${perPage}` : null;
            return { body: { data: page, meta: { pagination: { per_page: perPage, next, has_more: hasMore } } } };
        });
    }
    return Object.assign(table.install(), { data: full });
}
