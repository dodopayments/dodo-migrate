import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
import { polarFake, type PolarFakeData } from '../helpers/providers/polar';
import { createFakeDodo, type FakeDodo } from '../helpers/fakeDodo';
import { resetFetchRouter } from '../helpers/http';
import { dodoArgv, runHandler } from '../helpers/run';

const { default: polarProvider } = await import('../../src/providers/polar/index');

// Polar list calls are throttled (200ms each), so two full runs take a few seconds
const POLAR_TIMEOUT = 20_000;

const recurringPrice = (id: string, interval: 'month' | 'year', amount: number) => ({
    id, type: 'recurring', recurringInterval: interval, amountType: 'fixed', priceAmount: amount, priceCurrency: 'usd', isArchived: false
});

const polarData = (): Partial<PolarFakeData> => ({
    products: [{
        id: 'polar_prod_1',
        name: 'Pro',
        description: 'Pro plan',
        benefits: [{ id: 'ben_keys', type: 'license_keys', description: 'License key' }],
        prices: [recurringPrice('polar_price_month', 'month', 900), recurringPrice('polar_price_year', 'year', 9000)]
    }],
    discounts: [{ id: 'pd_1', code: 'POLAR10', name: 'Ten off', type: 'percentage', basisPoints: 1000, duration: 'once', products: [], endsAt: null, maxRedemptions: null }],
    customers: [{ id: 'polar_cus_1', email: 'buyer@example.com', name: 'Buyer' }],
    licenseKeys: [{
        id: 'polar_lk_1', key: 'POLAR-KEY-0001-ABCDEF', status: 'granted', benefitId: 'ben_keys', customerId: 'polar_cus_1',
        limitActivations: 5, expiresAt: null, customer: { email: 'buyer@example.com' }
    }]
});

describe('polar: re-run idempotency', () => {
    let dodo: FakeDodo;

    beforeEach(() => {
        resetFetchRouter();
        resetPrompts();
        dodo = createFakeDodo();
        setTTY(false);
        polarFake.reset(polarData());
    });

    afterEach(() => restoreTTY());

    const argv = (dodoBrandId: string, types: string) => ({
        'provider-api-key': 'polar_oat_fake',
        ...dodoArgv(dodoBrandId),
        'migrate-types': types
    });

    test('a second run creates no products, discounts, customers or license keys that already exist', async () => {
        const first = await runHandler(polarProvider.handler, argv(dodo.brandId, 'products,discounts,customers,license_keys'));
        const second = await runHandler(polarProvider.handler, argv(dodo.brandId, 'products,discounts,customers,license_keys'));

        expect([first.exitCodes, second.exitCodes]).toEqual([[0], [0]]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([2, 1, 1, 1]);
    }, POLAR_TIMEOUT);

    test('license keys attach to the products and customers an earlier run created', async () => {
        await runHandler(polarProvider.handler, argv(dodo.brandId, 'products,customers'));
        const [earlierProduct] = dodo.products;
        const [earlierCustomer] = dodo.customers;

        const rerun = await runHandler(polarProvider.handler, argv(dodo.brandId, 'products,customers,license_keys'));

        expect(rerun.exitCodes).toEqual([0]);
        expect(dodo.licenseKeys.map((lk) => [lk.product_id, lk.customer_id])).toEqual([[earlierProduct.product_id, earlierCustomer.customer_id]]);
    }, POLAR_TIMEOUT);
});
