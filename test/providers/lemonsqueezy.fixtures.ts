/**
 * Builders for Lemon Squeezy fake data (see ../helpers/providers/lemonsqueezy.ts). A product here is one LS product
 * with a single variant (ID = product ID * 10) and a single price (ID = product ID * 100).
 */
import type { LemonSqueezyFakeData, LsResource } from '../helpers/providers/lemonsqueezy';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';

type ProductFixture = Pick<LemonSqueezyFakeData, 'products' | 'variants' | 'prices'>;

export const variantIdOf = (productId: number): string => String(productId * 10);

export function oneTimeProduct(id: number, name = `One-time ${id}`, price = 500): ProductFixture {
    return {
        products: [{ id: String(id), attributes: { name, store_id: 1, price } }],
        variants: [{ id: variantIdOf(id), attributes: { product_id: id, name: 'Default', status: 'published', is_subscription: false, interval: null, interval_count: null } }],
        prices: [{ id: String(id * 100), attributes: { variant_id: id * 10, category: 'one_time', scheme: 'standard', unit_price: price } }]
    };
}

export function subscriptionProduct(
    id: number,
    interval: 'month' | 'year',
    price: Partial<Record<string, unknown>> = {}
): ProductFixture {
    return {
        products: [{ id: String(id), attributes: { name: `${interval}ly ${id}`, store_id: 1, price: 900 } }],
        variants: [{ id: variantIdOf(id), attributes: { product_id: id, name: 'Default', status: 'published', is_subscription: true, interval, interval_count: 1 } }],
        prices: [{
            id: String(id * 100),
            attributes: {
                variant_id: id * 10, category: 'subscription', scheme: 'standard', unit_price: 900, usage_aggregation: null,
                renewal_interval_unit: interval, renewal_interval_quantity: 1, trial_interval_unit: null, trial_interval_quantity: null,
                ...price
            }
        }]
    };
}

/** Merges product fixtures into one fake data object. */
export function catalog(...fixtures: ProductFixture[]): ProductFixture {
    return {
        products: fixtures.flatMap((f) => f.products),
        variants: fixtures.flatMap((f) => f.variants),
        prices: fixtures.flatMap((f) => f.prices)
    };
}

export function discount(id: number, attributes: Record<string, unknown> = {}): LsResource {
    return {
        id: String(id),
        attributes: {
            store_id: 1, name: `Discount ${id}`, code: `LS${id}`, status: 'published', amount_type: 'percent', amount: 10, duration: 'once',
            duration_in_months: 1, is_limited_to_products: false, is_limited_redemptions: false, max_redemptions: 0, expires_at: null,
            ...attributes
        }
    };
}

export function licenseKey(id: number, productId: number, attributes: Record<string, unknown> = {}): LsResource {
    return {
        id: String(id),
        attributes: {
            key: `LS-KEY-${String(id).padStart(4, '0')}-ABCDEF`, status: 'active', disabled: 0, product_id: productId,
            user_email: 'buyer@example.com', activation_limit: 3, expires_at: null,
            ...attributes
        }
    };
}

let dodoInstances = 0;

/**
 * A fake Dodo whose IDs do not repeat those of fake Dodos made earlier in this process. The provider caches Dodo
 * products by ID in module state (fine for a CLI run, where IDs are unique), so reused IDs would leak between tests.
 */
export function freshDodo(): FakeDodo {
    const dodo = createFakeDodo();
    dodoInstances++;
    for (let i = 0; i < dodoInstances * 1000; i++) dodo.nextId('skip');
    return dodo;
}
