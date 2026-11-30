import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createLemonSqueezyFake } from '../helpers/providers/lemonsqueezy';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: lemonSqueezyProvider } = await import('../../src/providers/lemonsqueezy/index');

// Lemon Squeezy requests are throttled (200ms each), so a full run takes a few seconds
const LS_TIMEOUT = 20_000;

describe('lemonsqueezy: non-interactive mode (no TTY)', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('migrates products, coupons, customers and license keys without asking anything', async () => {
        createLemonSqueezyFake({
            products: [{ id: '10', attributes: { name: 'Ebook', store_id: 1, price: 500 } }],
            variants: [{ id: '100', attributes: { product_id: 10, name: 'Default', status: 'published' } }],
            prices: [{ id: '1000', attributes: { variant_id: 100, category: 'one_time', scheme: 'standard', unit_price: 500 } }],
            discounts: [{
                id: '5',
                attributes: {
                    name: 'Ten off', code: 'LS10', status: 'published', amount_type: 'percent', amount: 10, duration: 'once',
                    duration_in_months: 1, is_limited_to_products: false, is_limited_redemptions: false, max_redemptions: 0, expires_at: null
                }
            }],
            customers: [{ id: '7', attributes: { name: 'Buyer', email: 'buyer@example.com' } }],
            licenseKeys: [{
                id: '9',
                attributes: { key: 'LS-KEY-0001-ABCDEF', status: 'active', disabled: 0, product_id: 10, user_email: 'buyer@example.com', activation_limit: 3, expires_at: null }
            }]
        });

        const result = await runHandler(lemonSqueezyProvider.handler, {
            'provider-api-key': 'ls_fake',
            ...dodoArgv(dodo.brandId),
            types: 'products,coupons,customers,license_keys'
        });

        expect(result.unexpectedPrompts).toEqual([]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([1, 1, 1, 1]);
        expect(result.output).toContain('Non-interactive mode');
    }, LS_TIMEOUT);
});
