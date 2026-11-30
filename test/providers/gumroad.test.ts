import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { createGumroadFake } from '../helpers/providers/gumroad';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: gumroadProvider } = await import('../../src/providers/gumroad/index');

const course = {
    id: 'gum_course',
    name: 'Course',
    description: '<p>Learn things</p>',
    price: 1500,
    currency: 'usd',
    customizable_price: null,
    published: true,
    deleted: false,
    is_tiered_membership: false,
    recurrences: null,
    subscription_duration: null,
    variants: []
};

describe('gumroad: non-interactive mode (no TTY)', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
    });

    afterEach(() => restoreTTY());

    test('migrates products, discounts, customers and license keys without asking anything', async () => {
        createGumroadFake({
            products: [course],
            offerCodes: { gum_course: [{ id: 'oc_1', name: 'GUM10', percent_off: 10, max_purchase_count: null, universal: true, valid_at: null, expires_at: null }] },
            sales: [{ id: 'sale_1', email: 'fan@example.com', full_name: 'Fan', product_id: 'gum_course', product_name: 'Course', license_key: 'GUMKEY-0001' }]
        });

        const result = await runHandler(gumroadProvider.handler, {
            'provider-api-key': 'gumroad_fake',
            ...dodoArgv(dodo.brandId),
            'migrate-types': 'products,discounts,customers,license_keys'
        });

        expect(result.unexpectedPrompts).toEqual([]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([1, 1, 1, 1]);
        expect(result.output).toContain('Non-interactive mode');
    });
});
