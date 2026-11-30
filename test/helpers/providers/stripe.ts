/**
 * Replaces the `stripe` package with an in-memory fake. Configure it per test with `stripeFake.reset({...})`.
 * List calls return async iterables (like Stripe's auto-pagination) over the configured objects, filtered by the
 * `active` and `product` params the way Stripe filters them; `stripeFake.listCalls` records each call's params.
 *
 * Like Stripe, the objects are served in pages of `limit` (10 when no limit is passed): iterating a list call fetches
 * each next page with `starting_after` set to the last ID of the page before, and awaiting a list call gives only its
 * first page. `stripeFake.pageRequests` records the params of every page fetched.
 *
 * Import this module in the provider's test file.
 */
import { mock } from 'bun:test';
// Evaluate the real module first so mock.module() patches it in place (see ../prompts.ts)
import 'stripe';

type StripeObject = Record<string, any> & { id: string };

export type StripeFakeData = {
    /** What accounts.retrieve() returns; an Error is thrown instead */
    account: StripeObject | Error;
    products: StripeObject[];
    prices: StripeObject[];
    coupons: StripeObject[];
    customers: StripeObject[];
};

type ListResource = 'products' | 'prices' | 'coupons' | 'customers';
type ListParams = Record<string, any>;

/** One page of a Stripe list response */
export type StripePage = { object: 'list'; data: StripeObject[]; has_more: boolean; url: string };

/** Page size Stripe uses when a list call passes no `limit` */
const STRIPE_DEFAULT_LIMIT = 10;

const emptyData = (): StripeFakeData => ({ account: { id: 'acct_fake' }, products: [], prices: [], coupons: [], customers: [] });

export const stripeFake = {
    data: emptyData(),
    /** API keys passed to `new Stripe(key)` */
    apiKeys: [] as string[],
    listCalls: [] as { resource: ListResource; params: Record<string, unknown> }[],
    /** Params of every page fetched, in order (pages after the first carry `starting_after`) */
    pageRequests: [] as { resource: ListResource; params: Record<string, unknown> }[],
    reset(data: Partial<StripeFakeData> = {}): void {
        this.data = { ...emptyData(), ...data };
        this.apiKeys = [];
        this.listCalls = [];
        this.pageRequests = [];
    }
};

function fetchPage(resource: ListResource, params: ListParams): StripePage {
    stripeFake.pageRequests.push({ resource, params });
    const items = stripeFake.data[resource].filter((item) =>
        (params.active === undefined || item.active === params.active) &&
        (params.product === undefined || item.product === params.product)
    );
    let start = 0;
    if (params.starting_after !== undefined) {
        start = items.findIndex((item) => item.id === params.starting_after) + 1;
        if (start === 0) throw new Error(`No such ${resource}: '${params.starting_after}'`);
    }
    const limit = params.limit ?? STRIPE_DEFAULT_LIMIT;
    return { object: 'list', data: items.slice(start, start + limit), has_more: start + limit < items.length, url: `/v1/${resource}` };
}

function list(resource: ListResource, params: ListParams = {}): AsyncIterable<StripeObject> & PromiseLike<StripePage> {
    stripeFake.listCalls.push({ resource, params });
    const firstPage = fetchPage(resource, params);
    return {
        then: (onFulfilled, onRejected) => Promise.resolve(firstPage).then(onFulfilled, onRejected),
        async *[Symbol.asyncIterator]() {
            let page = firstPage;
            yield* page.data;
            while (page.has_more) {
                page = fetchPage(resource, { ...params, starting_after: page.data[page.data.length - 1].id });
                yield* page.data;
            }
        }
    };
}

class FakeStripe {
    readonly accounts = {
        retrieve: async () => {
            if (stripeFake.data.account instanceof Error) throw stripeFake.data.account;
            return stripeFake.data.account;
        }
    };
    readonly products = { list: (params?: Record<string, unknown>) => list('products', params) };
    readonly prices = { list: (params?: Record<string, unknown>) => list('prices', params) };
    readonly coupons = { list: (params?: Record<string, unknown>) => list('coupons', params) };
    readonly customers = { list: (params?: Record<string, unknown>) => list('customers', params) };

    constructor(apiKey: string) {
        stripeFake.apiKeys.push(apiKey);
    }
}

mock.module('stripe', () => ({ default: FakeStripe, Stripe: FakeStripe }));
