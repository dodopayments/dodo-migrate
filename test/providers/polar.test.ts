import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import yargs from 'yargs';
import { answerPrompts, expectPrompt, pendingAnswers, resetPrompts, restoreTTY, setTTY } from '../helpers/prompts';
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

const product = (id: string, prices: Record<string, unknown>[], benefits: Record<string, unknown>[] = []) => ({
    id, name: `Product ${id}`, description: '', benefits, prices
});

const monthlyProduct = (id: string) => product(id, [recurringPrice(`${id}_m`, 'month', 900)]);
const yearlyProduct = (id: string) => product(id, [recurringPrice(`${id}_y`, 'year', 9000)]);
const mixedProduct = (id: string) => product(id, [recurringPrice(`${id}_m`, 'month', 900), recurringPrice(`${id}_y`, 'year', 9000)]);

const discount = (code: string, fields: Record<string, unknown> = {}) => ({
    id: `pd_${code}`, code, name: code, type: 'percentage', basisPoints: 1000, duration: 'once', products: [], endsAt: null, maxRedemptions: null, ...fields
});
const repeating = (code: string, months: number, restrictedTo: string[] = []) =>
    discount(code, { duration: 'repeating', durationInMonths: months, products: restrictedTo.map((id) => ({ id })) });

const polarData = (): Partial<PolarFakeData> => ({
    products: [{
        id: 'polar_prod_1',
        name: 'Pro',
        description: 'Pro plan',
        benefits: [{ id: 'ben_keys', type: 'license_keys', description: 'License key' }],
        prices: [recurringPrice('polar_price_month', 'month', 900), recurringPrice('polar_price_year', 'year', 9000)]
    }],
    discounts: [discount('POLAR10', { name: 'Ten off' })],
    customers: [{ id: 'polar_cus_1', email: 'buyer@example.com', name: 'Buyer' }],
    licenseKeys: [{
        id: 'polar_lk_1', key: 'POLAR-KEY-0001-ABCDEF', status: 'granted', benefitId: 'ben_keys', customerId: 'polar_cus_1',
        limitActivations: 5, expiresAt: null, customer: { email: 'buyer@example.com' }
    }]
});

let dodo: FakeDodo;
const originalPolarServer = process.env.POLAR_SERVER;

beforeEach(() => {
    resetFetchRouter();
    resetPrompts();
    dodo = createFakeDodo();
    setTTY(false);
    polarFake.reset(polarData());
    delete process.env.POLAR_SERVER;
});

afterEach(() => {
    restoreTTY();
    if (originalPolarServer === undefined) delete process.env.POLAR_SERVER;
    else process.env.POLAR_SERVER = originalPolarServer;
});

const argv = (types: string, extra: Record<string, unknown> = {}) => ({
    'provider-api-key': 'polar_oat_fake',
    ...dodoArgv(dodo.brandId),
    'migrate-types': types,
    ...extra
});

const discountByCode = (code: string) => dodo.discounts.find((d) => d.code === code);

describe('polar: re-run idempotency', () => {
    test('a second run creates no products, discounts, customers or license keys that already exist', async () => {
        const first = await runHandler(polarProvider.handler, argv('products,discounts,customers,license_keys'));
        const second = await runHandler(polarProvider.handler, argv('products,discounts,customers,license_keys'));

        expect([first.exitCodes, second.exitCodes]).toEqual([[0], [0]]);
        expect([dodo.products.length, dodo.discounts.length, dodo.customers.length, dodo.licenseKeys.length]).toEqual([2, 1, 1, 1]);
    }, POLAR_TIMEOUT);

    test('license keys attach to the products and customers an earlier run created', async () => {
        await runHandler(polarProvider.handler, argv('products,customers'));
        const [earlierProduct] = dodo.products;
        const [earlierCustomer] = dodo.customers;

        const rerun = await runHandler(polarProvider.handler, argv('products,customers,license_keys'));

        expect(rerun.exitCodes).toEqual([0]);
        expect(dodo.licenseKeys.map((lk) => [lk.product_id, lk.customer_id])).toEqual([[earlierProduct.product_id, earlierCustomer.customer_id]]);
    }, POLAR_TIMEOUT);
});

describe('polar: --polar-server', () => {
    test('the flag accepts production and sandbox and has no default', () => {
        const parse = (args: string[]) => polarProvider.builder(yargs(args).exitProcess(false).fail((msg: string) => { throw new Error(msg); })).parseSync();

        expect([parse([])['polar-server'], parse(['--polar-server', 'sandbox'])['polar-server']]).toEqual([undefined, 'sandbox']);
        expect(() => parse(['--polar-server', 'staging'])).toThrow();
    });

    test('the client talks to production when neither the flag nor POLAR_SERVER is set', async () => {
        await runHandler(polarProvider.handler, argv('customers'));

        expect(polarFake.clientOptions).toEqual([{ accessToken: 'polar_oat_fake', server: 'production' }]);
    }, POLAR_TIMEOUT);

    test('the client talks to the sandbox when --polar-server sandbox is passed', async () => {
        await runHandler(polarProvider.handler, argv('customers', { 'polar-server': 'sandbox' }));

        expect(polarFake.clientOptions.map((o) => o.server)).toEqual(['sandbox']);
    }, POLAR_TIMEOUT);

    test('the client talks to the sandbox when POLAR_SERVER=sandbox and no flag is passed', async () => {
        process.env.POLAR_SERVER = 'sandbox';

        await runHandler(polarProvider.handler, argv('customers'));

        expect(polarFake.clientOptions.map((o) => o.server)).toEqual(['sandbox']);
    }, POLAR_TIMEOUT);

    test('the flag wins over POLAR_SERVER', async () => {
        process.env.POLAR_SERVER = 'sandbox';

        await runHandler(polarProvider.handler, argv('customers', { 'polar-server': 'production' }));

        expect(polarFake.clientOptions.map((o) => o.server)).toEqual(['production']);
    }, POLAR_TIMEOUT);
});

describe('polar: products (#49 subscription period)', () => {
    test('monthly and yearly prices renew for 20 years, charged once per month or year', async () => {
        polarFake.reset({ products: [mixedProduct('p_mixed')] });

        const result = await runHandler(polarProvider.handler, argv('products'));

        expect(result.exitCodes).toEqual([0]);
        expect(dodo.products.map((p) => [p.price.payment_frequency_interval, p.price.subscription_period_count, p.price.subscription_period_interval]))
            .toEqual([['Month', 20, 'Year'], ['Year', 20, 'Year']]);
    }, POLAR_TIMEOUT);
});

describe('polar: discounts (#51 duration and restrictions)', () => {
    test('once maps to 1 billing period and forever to every renewal', async () => {
        polarFake.reset({ discounts: [discount('ONCE'), discount('FOREVER', { duration: 'forever' })] });

        await runHandler(polarProvider.handler, argv('discounts'));

        expect([discountByCode('ONCE')?.subscription_cycles, discountByCode('FOREVER')?.subscription_cycles]).toEqual([1, null]);
    }, POLAR_TIMEOUT);

    test('a restricted discount keeps its restriction to the migrated Dodo products', async () => {
        polarFake.reset({ products: [monthlyProduct('p_month'), yearlyProduct('p_year')], discounts: [discount('ONLYYEAR', { products: [{ id: 'p_year' }] })] });

        await runHandler(polarProvider.handler, argv('products,discounts'));

        const yearlyDodo = dodo.products.find((p) => p.metadata.polar_product_id === 'p_year');
        expect(discountByCode('ONLYYEAR')?.restricted_to).toEqual([yearlyDodo?.product_id]);
    }, POLAR_TIMEOUT);

    test('a discount restricted to a product that has not been migrated is skipped', async () => {
        polarFake.reset({ discounts: [discount('NOTYET', { products: [{ id: 'p_unmigrated' }] })] });

        const result = await runHandler(polarProvider.handler, argv('discounts'));

        expect(dodo.discounts).toEqual([]);
        expect(result.output).toContain('Skipping discount "NOTYET"');
    }, POLAR_TIMEOUT);

    test('a limited discount counts only the uses left, and one with none left is skipped', async () => {
        polarFake.reset({
            discounts: [
                discount('MOSTLYUSED', { maxRedemptions: 100, redemptionsCount: 95 }),
                discount('USEDUP', { maxRedemptions: 10, redemptionsCount: 10 }),
                discount('OVERUSED', { maxRedemptions: 10, redemptionsCount: 12 }),
                discount('OPENUSED', { maxRedemptions: null, redemptionsCount: 40 })
            ]
        });

        const result = await runHandler(polarProvider.handler, argv('discounts'));

        expect(dodo.discounts.map(({ code, usage_limit }) => ({ code, usage_limit }))).toEqual([
            { code: 'MOSTLYUSED', usage_limit: 5 },
            { code: 'OPENUSED', usage_limit: null }
        ]);
        expect(result.output).toContain('Skipping discount "USEDUP" - all 10 of its uses have been redeemed');
        expect(result.output).toContain('Skipping discount "OVERUSED" - all 10 of its uses have been redeemed');
    }, POLAR_TIMEOUT);

    test('repeating 3 months on a yearly-only product is 1 billing period', async () => {
        polarFake.reset({ products: [yearlyProduct('p_year')], discounts: [repeating('R3YEAR', 3, ['p_year'])] });

        await runHandler(polarProvider.handler, argv('products,discounts'));

        expect(discountByCode('R3YEAR')?.subscription_cycles).toBe(1);
    }, POLAR_TIMEOUT);

    test('repeating 13 months on a yearly-only product is 2 billing periods', async () => {
        polarFake.reset({ products: [yearlyProduct('p_year')], discounts: [repeating('R13YEAR', 13, ['p_year'])] });

        await runHandler(polarProvider.handler, argv('products,discounts'));

        expect(discountByCode('R13YEAR')?.subscription_cycles).toBe(2);
    }, POLAR_TIMEOUT);

    test('repeating 3 months on a monthly product is 3 billing periods', async () => {
        polarFake.reset({ products: [monthlyProduct('p_month'), yearlyProduct('p_year')], discounts: [repeating('R3MONTH', 3, ['p_month'])] });

        const result = await runHandler(polarProvider.handler, argv('products,discounts'));

        expect(discountByCode('R3MONTH')?.subscription_cycles).toBe(3);
        expect(result.output).not.toContain('⚠ repeats');
    }, POLAR_TIMEOUT);

    test('repeating 3 months on monthly and yearly prices is 3 billing periods, with a warning in the preview', async () => {
        polarFake.reset({ products: [mixedProduct('p_mixed')], discounts: [repeating('R3MIXED', 3, ['p_mixed'])] });

        const result = await runHandler(polarProvider.handler, argv('products,discounts'));

        expect(discountByCode('R3MIXED')?.subscription_cycles).toBe(3);
        expect(result.output).toContain('⚠ repeats 3 months; on yearly plans this is 3 renewals');
    }, POLAR_TIMEOUT);

    test('an unrestricted repeating discount uses the intervals of every Polar product, even when products are not migrated this run', async () => {
        polarFake.reset({ products: [yearlyProduct('p_year')], discounts: [repeating('R13ALL', 13)] });

        await runHandler(polarProvider.handler, argv('discounts'));

        expect(discountByCode('R13ALL')?.subscription_cycles).toBe(2);
    }, POLAR_TIMEOUT);
});

describe('polar: license keys', () => {
    const keyed = (status: string, fields: Record<string, unknown> = {}) => ({
        products: [product('p_keys', [recurringPrice('p_keys_m', 'month', 900)], [{ id: 'ben_keys', type: 'license_keys', description: 'Key' }])],
        customers: [{ id: 'polar_cus_1', email: 'buyer@example.com', name: 'Buyer' }],
        licenseKeys: [{
            id: 'lk_1', key: 'POLAR-KEY-0001-ABCDEF', status, benefitId: 'ben_keys', customerId: 'polar_cus_1',
            limitActivations: 3, expiresAt: '2030-01-01T00:00:00.000Z', customer: { email: 'buyer@example.com' }, ...fields
        }]
    });

    test('a granted key is created active with its activation limit and expiry', async () => {
        polarFake.reset(keyed('granted'));

        await runHandler(polarProvider.handler, argv('products,customers,license_keys'));

        expect(dodo.licenseKeys.map((lk) => [lk.key, lk.status, lk.activations_limit, lk.expires_at]))
            .toEqual([['POLAR-KEY-0001-ABCDEF', 'active', 3, '2030-01-01T00:00:00.000Z']]);
    }, POLAR_TIMEOUT);

    test('a key without activation limit or expiry stays unlimited and perpetual', async () => {
        polarFake.reset(keyed('granted', { limitActivations: null, expiresAt: null }));

        await runHandler(polarProvider.handler, argv('products,customers,license_keys'));

        expect(dodo.licenseKeys.map((lk) => [lk.activations_limit, lk.expires_at])).toEqual([[null, null]]);
    }, POLAR_TIMEOUT);

    test('a disabled key is created and then disabled', async () => {
        polarFake.reset(keyed('disabled'));

        await runHandler(polarProvider.handler, argv('products,customers,license_keys'));

        expect(dodo.licenseKeys.map((lk) => lk.status)).toEqual(['disabled']);
    }, POLAR_TIMEOUT);

    test('a revoked key is not migrated', async () => {
        polarFake.reset(keyed('revoked'));

        const result = await runHandler(polarProvider.handler, argv('products,customers,license_keys'));

        expect(dodo.licenseKeys).toEqual([]);
        expect(result.output).toContain('Skipping revoked license key: lk_1');
    }, POLAR_TIMEOUT);
});

describe('polar: organization selection', () => {
    const twoOrgs = [{ id: 'org_a', name: 'A' }, { id: 'org_b', name: 'B' }];
    const customerListOrgs = () => polarFake.listCalls.filter((c) => c.resource === 'customers').map((c) => c.params.organizationId);

    test('a single organization is used without asking', async () => {
        await runHandler(polarProvider.handler, argv('customers'));

        expect(customerListOrgs()).toEqual(['org_fake']);
    }, POLAR_TIMEOUT);

    test('several organizations without --polar-organization-id stop a non-interactive run', async () => {
        polarFake.reset({ organizations: twoOrgs });

        const result = await runHandler(polarProvider.handler, argv('customers'));

        expect(result.exitCodes).toEqual([1]);
        expect(result.output).toContain('--polar-organization-id');
    }, POLAR_TIMEOUT);

    test('--polar-organization-id picks the organization', async () => {
        polarFake.reset({ organizations: twoOrgs });

        await runHandler(polarProvider.handler, argv('customers', { 'polar-organization-id': 'org_b' }));

        expect(customerListOrgs()).toEqual(['org_b']);
    }, POLAR_TIMEOUT);

    test('an interactive run asks which organization to use', async () => {
        polarFake.reset({ organizations: twoOrgs, customers: [{ id: 'c1', email: 'a@example.com' }] });
        setTTY(true);
        answerPrompts(expectPrompt(/organization/i, 'org_a'), expectPrompt(/Proceed/, 'yes'));

        const result = await runHandler(polarProvider.handler, argv('customers'));

        expect([customerListOrgs(), pendingAnswers(), result.unexpectedPrompts]).toEqual([['org_a'], 0, []]);
    }, POLAR_TIMEOUT);
});

describe('polar: pagination', () => {
    test('every page of customers is fetched and migrated', async () => {
        const customers = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, email: `c${i}@example.com`, name: `C${i}` }));
        polarFake.reset({ customers });
        polarFake.pageSize = 2;

        await runHandler(polarProvider.handler, argv('customers'));

        expect(polarFake.listCalls.filter((c) => c.resource === 'customers').map((c) => c.params.page)).toEqual([1, 2, 3]);
        expect(dodo.customers.map((c) => c.email).sort()).toEqual(customers.map((c) => c.email));
    }, POLAR_TIMEOUT);

    test('every page of products is fetched and migrated', async () => {
        polarFake.reset({ products: [monthlyProduct('p1'), monthlyProduct('p2'), monthlyProduct('p3')] });
        polarFake.pageSize = 2;

        await runHandler(polarProvider.handler, argv('products'));

        expect(dodo.products.map((p) => p.metadata.polar_product_id)).toEqual(['p1', 'p2', 'p3']);
    }, POLAR_TIMEOUT);
});

describe('polar: free trials', () => {
    test('converts the product trial to days on its subscription prices', async () => {
        polarFake.reset({
            products: [
                { ...monthlyProduct('trial_weeks'), trialInterval: 'week', trialIntervalCount: 2 },
                { ...yearlyProduct('trial_month'), trialInterval: 'month', trialIntervalCount: 1 },
                { ...monthlyProduct('no_trial'), trialInterval: null, trialIntervalCount: null }
            ]
        });

        const result = await runHandler(polarProvider.handler, argv('products'));

        const trialOf = (name: string) => (dodo.products.find((p) => p.name === name)?.price as any)?.trial_period_days ?? 0;
        expect(trialOf('Product trial_weeks')).toBe(14);
        expect(trialOf('Product trial_month')).toBe(30);
        expect(trialOf('Product no_trial')).toBe(0);
        expect(result.output).toContain('Free trial: 14 days');
    }, POLAR_TIMEOUT);

    test('skips a plan whose trial cannot be converted instead of dropping the trial', async () => {
        polarFake.reset({ products: [{ ...monthlyProduct('odd_trial'), trialInterval: 'fortnight', trialIntervalCount: 1 }] });

        const result = await runHandler(polarProvider.handler, argv('products'));

        expect(dodo.products.find((p) => p.name === 'Product odd_trial')).toBeUndefined();
        expect(result.output).toContain("can't be converted to days");
    }, POLAR_TIMEOUT);
});

describe('polar: fixed-amount discounts', () => {
    test('migrates a fixed-amount discount as a Dodo flat discount in its currency', async () => {
        polarFake.reset({ products: [], discounts: [discount('FIVEOFF', { type: 'fixed', basisPoints: undefined, amount: 500, currency: 'usd', duration: 'forever' })] });

        const result = await runHandler(polarProvider.handler, argv('discounts'));

        const d = discountByCode('FIVEOFF') as any;
        expect([d?.type, d?.amount, d?.currency_options]).toEqual(['flat', 500, [{ currency: 'USD', max_amount_possible: 500, minimum_subtotal: 0, is_default: true }]]);
        expect(result.output).toContain('USD 5.00 off');
    }, POLAR_TIMEOUT);
});
