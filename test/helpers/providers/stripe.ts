/**
 * Replaces the `stripe` package with an in-memory fake. Configure it per test with `stripeFake.reset({...})`.
 * List calls return async iterables (like Stripe's auto-pagination) over the configured objects, filtered by the
 * `active` and `product` params the way Stripe filters them; `stripeFake.listCalls` records each call's params.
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

const emptyData = (): StripeFakeData => ({ account: { id: 'acct_fake' }, products: [], prices: [], coupons: [], customers: [] });

export const stripeFake = {
    data: emptyData(),
    /** API keys passed to `new Stripe(key)` */
    apiKeys: [] as string[],
    listCalls: [] as { resource: ListResource; params: Record<string, unknown> }[],
    reset(data: Partial<StripeFakeData> = {}): void {
        this.data = { ...emptyData(), ...data };
        this.apiKeys = [];
        this.listCalls = [];
    }
};

function list(resource: ListResource, params: Record<string, any> = {}): AsyncIterable<StripeObject> {
    stripeFake.listCalls.push({ resource, params });
    const items = stripeFake.data[resource].filter((item) =>
        (params.active === undefined || item.active === params.active) &&
        (params.product === undefined || item.product === params.product)
    );
    return {
        async *[Symbol.asyncIterator]() {
            yield* items;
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
