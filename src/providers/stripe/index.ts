import Stripe from 'stripe';
import DodoPayments from 'dodopayments';
import { input, select, checkbox } from '@inquirer/prompts';
import { logger } from '../../utils/logger';
import { delay, monthsToCycles, retryWithBackoff, type PlanInterval } from '../../utils/common';
import { getDodoCredentials, setupDodoClient, selectDodoBrand } from '../../utils/dodo';
import type { CustomerCreateParams } from 'dodopayments/resources/customers';
import type { Price, ProductListResponse } from 'dodopayments/resources/products';

// Largest page size Stripe allows. Every Stripe list call must paginate: a single call returns at most this many items,
// and prices.list returns only 10 per page when no limit is passed.
const STRIPE_PAGE_SIZE = 100;
const DODO_PAGE_SIZE = 100;

/**
 * Collects every item of a Stripe list call by following Stripe's auto-pagination.
 */
async function listAllStripe<T>(list: Stripe.ApiListPromise<T>): Promise<T[]> {
    const items: T[] = [];
    for await (const item of list) {
        items.push(item);
    }
    return items;
}

/**
 * Collects every item of a Dodo Payments list call.
 *
 * The first request must pass page_number: 0. The Dodo API is zero-based, but the SDK's pagination assumes the first
 * page is 1 when page_number is absent and then requests page_number + 1, which would skip page 1 entirely.
 */
async function listAllDodo<T>(firstPage: Promise<{ items: T[]; hasNextPage(): boolean; getNextPage(): Promise<any> }>): Promise<T[]> {
    const items: T[] = [];
    let page = await firstPage;
    while (true) {
        items.push(...page.items);
        if (!page.hasNextPage()) break;
        // 10 req/s = 100ms delay
        await delay(100);
        page = await page.getNextPage();
    }
    return items;
}

// Billing frequency that earlier versions of this migrator set on every subscription (meant as a 20-year period in months)
const LEGACY_FREQUENCY_COUNT = 240;

type RecurringPrice = Extract<Price, { type: 'recurring_price' }>;
type PlanToRepair = { productId: string; name: string; price: RecurringPrice };

/**
 * Fixes subscriptions that an earlier version of this migrator created with a billing frequency of 240 intervals,
 * after showing them and asking for confirmation. Their price is updated to bill at the Stripe price's interval
 * with a 20-year subscription period.
 */
async function repairLegacySubscriptionBilling(client: DodoPayments, plans: PlanToRepair[]): Promise<void> {
    logger.warn(`\n${plans.length} subscription product(s) were created by an earlier version of this migrator with a wrong billing frequency (charged once every ${LEGACY_FREQUENCY_COUNT} intervals):`);
    plans.forEach((plan, index) => {
        logger.log(`${index + 1}. ${plan.name} (${plan.productId}) -> charge every ${plan.price.payment_frequency_count} ${plan.price.payment_frequency_interval.toLowerCase()}(s)`);
    });

    // Repairing changes existing products, so it is never done without an explicit answer
    if (!process.stdin.isTTY) {
        logger.warn('Non-interactive mode: billing repair skipped. Run the migrator again in a terminal to fix these products.');
        return;
    }

    const repair = await select({
        message: 'Fix the billing frequency of these products in Dodo Payments?',
        choices: [
            { name: 'Yes', value: 'yes' },
            { name: 'No', value: 'no' }
        ],
    });

    if (repair !== 'yes') {
        logger.warn('Billing repair skipped. These products still charge once every 240 intervals until they are fixed.');
        return;
    }

    let repaired = 0;
    for (const plan of plans) {
        try {
            await retryWithBackoff(() => client.products.update(plan.productId, { price: plan.price }), { label: `repair product ${plan.name}` });
            logger.success(`Fixed billing for: ${plan.name} (${plan.productId})`);
            repaired++;
        } catch (error: any) {
            logger.error(`Failed to fix billing for: ${plan.name} (${plan.productId}) - ${error.message}`);
        }
    }
    logger.log(`Billing repaired for ${repaired} of ${plans.length} product(s)`);
}

/**
 * Stripe stores customer phone numbers as free text. Only numbers that are clearly in international (E.164) format,
 * once spaces, dashes, dots and brackets are removed, are migrated, so a badly formatted phone number can never cause
 * the whole customer to be rejected.
 */
function toInternationalPhoneNumber(phone: string | null | undefined): string | null {
    if (!phone) return null;
    const compact = phone.replace(/[\s\-.()]/g, '');
    return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
}

export default {
    command: 'stripe [arguments]',
    describe: 'Migrate from Stripe to Dodo Payments',
    builder: (yargs: any) => {
        return yargs
            .option('provider-api-key', {
                describe: 'Stripe Secret API Key',
                type: 'string',
                demandOption: false
            })
            .option('dodo-api-key', {
                describe: 'Dodo Payments API Key',
                type: 'string',
                demandOption: false
            })
            .option('dodo-brand-id', {
                describe: 'Dodo Payments Brand ID',
                type: 'string',
                demandOption: false
            })
            .option('mode', {
                describe: 'Dodo Payments environment',
                type: 'string',
                choices: ['test_mode', 'live_mode'],
                demandOption: false
            })
            .option('migrate-types', {
                describe: 'Types of data to migrate (comma-separated: products,coupons,customers)',
                type: 'string',
                demandOption: false
            });
    },
    handler: async (argv: any) => {
        const PROVIDER_API_KEY = argv['provider-api-key'] || await input({
            message: 'Enter your Stripe Secret API Key (sk_...):',
            required: true
        });

        const { apiKey: DODO_API_KEY, mode: MODE } = await getDodoCredentials(argv);

        const stripe = new Stripe(PROVIDER_API_KEY);

        try {
            await stripe.accounts.retrieve();
            logger.log('Successfully connected to Stripe');
        } catch (error: any) {
            logger.error("Failed to connect to Stripe!", error.message);
            process.exit(1);
        }

        const client = setupDodoClient(DODO_API_KEY, MODE);
        const brand_id = await selectDodoBrand(client, argv);

        let migrateTypes: string[] = [];
        if (argv['migrate-types']) {
            migrateTypes = argv['migrate-types'].split(',').map((type: string) => type.trim());
        } else {
            migrateTypes = await checkbox({
                message: 'Select what you want to migrate:',
                choices: [
                    { name: 'Products', value: 'products', checked: true },
                    { name: 'Coupons', value: 'coupons', checked: true },
                    { name: 'Customers', value: 'customers', checked: false }
                ],
                required: true
            });
        }

        logger.log(`Will migrate: ${migrateTypes.join(', ')}`);

        const completedMigrations: string[] = [];

        if (migrateTypes.includes('products')) {
            const completed = await migrateProducts(stripe, client, brand_id);
            if (completed) completedMigrations.push('products');
        }

        if (migrateTypes.includes('coupons')) {
            const completed = await migrateCoupons(stripe, client, brand_id);
            if (completed) completedMigrations.push('coupons');
        }

        if (migrateTypes.includes('customers')) {
            const completed = await migrateCustomers(stripe, client, brand_id);
            if (completed) completedMigrations.push('customers');
        }

        if (completedMigrations.length > 0) {
            logger.success(`Migration completed for: ${completedMigrations.join(', ')}`);
        }
    }
};

async function migrateProducts(stripe: Stripe, client: DodoPayments, brand_id: string): Promise<boolean> {
    logger.log('\nStarting products migration...');

    try {
        const products = await listAllStripe(stripe.products.list({
            limit: STRIPE_PAGE_SIZE,
            active: true
        }));

        if (products.length === 0) {
            logger.log('No active products found in Stripe');
            return false;
        }

        logger.log(`Found ${products.length} active products in Stripe`);

        // Each Stripe price becomes one Dodo product stamped with metadata.stripe_price_id,
        // so prices that an earlier run already migrated can be skipped instead of duplicated.
        const alreadyMigrated = new Map<string, ProductListResponse>();
        const dodoProducts = await listAllDodo(client.products.list({ brand_id, page_number: 0, page_size: DODO_PAGE_SIZE }));
        for (const dodoProduct of dodoProducts) {
            const stripePriceId = dodoProduct.metadata?.stripe_price_id;
            if (stripePriceId && !alreadyMigrated.has(String(stripePriceId))) {
                alreadyMigrated.set(String(stripePriceId), dodoProduct);
            }
        }
        let alreadyMigratedCount = 0;
        const PlansToRepair: PlanToRepair[] = [];
        const UnrepairablePlans: string[] = [];

        const ProductsToMigrate: { type: 'one_time_product' | 'subscription_product', data: any }[] = [];

        for (const product of products) {
            const prices = await listAllStripe(stripe.prices.list({
                product: product.id,
                active: true,
                limit: STRIPE_PAGE_SIZE
            }));

            if (prices.length === 0) {
                logger.log(`Skipping product ${product.name} - no active prices found`);
                continue;
            }

            for (const price of prices) {
                const existingDodoProduct = alreadyMigrated.get(price.id);
                if (existingDodoProduct) {
                    logger.log(`Skipping price ${price.id} of product ${product.name} - already migrated (Dodo Payments product ID: ${existingDodoProduct.product_id})`);
                    alreadyMigratedCount++;

                    // Earlier versions of this migrator created every subscription with a billing frequency of 240
                    // intervals (a monthly plan charged once every 240 months). Queue those for an explicit repair.
                    const existingPrice = existingDodoProduct.price_detail;
                    if (existingPrice?.type === 'recurring_price' && existingPrice.payment_frequency_count === LEGACY_FREQUENCY_COUNT) {
                        // Earlier versions also created metered and tiered prices as fixed subscriptions (at the per-unit
                        // amount or at 0). Fixing only their billing frequency would turn them into a flat recurring fee,
                        // so they are reported for manual recreation instead of being repaired.
                        if (price.recurring?.usage_type === 'metered' || price.unit_amount === null) {
                            UnrepairablePlans.push(`${existingDodoProduct.name || product.name} (${existingDodoProduct.product_id})`);
                            continue;
                        }
                        PlansToRepair.push({
                            productId: existingDodoProduct.product_id,
                            name: existingDodoProduct.name || product.name,
                            price: {
                                ...existingPrice,
                                payment_frequency_count: price.recurring?.interval_count ?? 1,
                                subscription_period_interval: 'Year',
                                subscription_period_count: 20
                            }
                        });
                    }
                    continue;
                }

                // Tiered and customer-chosen prices have no unit_amount. Migrating them as a fixed price of 0
                // would create a free product, so they are skipped and must be recreated manually.
                if (price.unit_amount === null) {
                    logger.warn(`Skipping price ${price.id} of product ${product.name} - it has no fixed amount (billing scheme "${price.billing_scheme}"${price.custom_unit_amount ? ', customer chooses the amount' : ''}). Recreate it manually in Dodo Payments.`);
                    continue;
                }

                // Metered (usage-based) prices charge per unit used and can have a unit_amount. Creating them as a fixed
                // recurring price would charge that per-unit amount as a flat fee, so they are skipped too.
                if (price.recurring?.usage_type === 'metered') {
                    logger.warn(`Skipping price ${price.id} of product ${product.name} - it is usage-based (metered). Recreate it manually in Dodo Payments with usage-based billing.`);
                    continue;
                }

                const isRecurring = price.type === 'recurring';

                if (isRecurring) {
                    const interval = price.recurring?.interval;
                    // How many intervals pass between charges (Stripe allows e.g. "every 3 months")
                    const paymentFrequencyCount = price.recurring?.interval_count ?? 1;

                    if (interval !== 'month' && interval !== 'year') {
                        logger.error(`Unsupported billing interval "${interval}" for product ${product.id}; skipping to avoid creating a wrong plan`);
                        continue;
                    }

                    // Map interval to Dodo format
                    const intervalMap: Record<string, string> = {
                        'day': 'Day',
                        'week': 'Week',
                        'month': 'Month',
                        'year': 'Year'
                    };
                    const paymentFrequencyInterval = intervalMap[interval];

                    // Keep the free trial. Without it, subscribers to a trial plan would be charged on the first day.
                    // Stripe stores it on the price in days, which is what Dodo takes.
                    const trialPeriodDays = price.recurring?.trial_period_days ?? 0;

                    ProductsToMigrate.push({
                        type: 'subscription_product',
                        data: {
                            name: product.name || 'Unnamed Product',
                            description: product.description || '',
                            tax_category: 'saas',
                            type: 'subscription',
                            price: {
                                currency: price.currency.toUpperCase(),
                                price: price.unit_amount,
                                discount: 0,
                                purchasing_power_parity: false,
                                type: 'recurring_price',
                                billing_period: interval === 'month' ? 'monthly' : 'yearly',
                                // Charge every N months/years, as configured in Stripe
                                payment_frequency_interval: paymentFrequencyInterval,
                                payment_frequency_count: paymentFrequencyCount,
                                // Renew until cancelled: Dodo's recommended maximum subscription length of 20 years.
                                // (Previously both counts were 240 with the billing interval, which charged monthly plans
                                // once every 240 months and made yearly plans fail with "cannot exceed 20 years".)
                                subscription_period_interval: 'Year',
                                subscription_period_count: 20,
                                ...(trialPeriodDays > 0 ? { trial_period_days: trialPeriodDays } : {})
                            },
                            brand_id: brand_id,
                            metadata: {
                                stripe_price_id: price.id,
                                stripe_product_id: product.id,
                                migrated_from: 'stripe'
                            }
                        }
                    });
                } else {
                    ProductsToMigrate.push({
                        type: 'one_time_product',
                        data: {
                            name: product.name || 'Unnamed Product',
                            description: product.description || '',
                            tax_category: 'saas',
                            type: 'one_time',
                            price: {
                                currency: price.currency.toUpperCase(),
                                price: price.unit_amount,
                                discount: 0,
                                purchasing_power_parity: false,
                                type: 'one_time_price'
                            },
                            brand_id: brand_id,
                            metadata: {
                                stripe_price_id: price.id,
                                stripe_product_id: product.id,
                                migrated_from: 'stripe'
                            }
                        }
                    });
                }
            }
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} price(s) were already migrated by an earlier run and will be skipped`);
        }

        if (PlansToRepair.length > 0) {
            await repairLegacySubscriptionBilling(client, PlansToRepair);
        }

        if (UnrepairablePlans.length > 0) {
            logger.warn(`\n${UnrepairablePlans.length} product(s) were created by an earlier version of this migrator from usage-based (metered) or tiered Stripe prices, as fixed subscriptions charged once every ${LEGACY_FREQUENCY_COUNT} intervals. They cannot be repaired automatically. Archive them and recreate them manually in Dodo Payments:`);
            UnrepairablePlans.forEach((plan, index) => logger.log(`${index + 1}. ${plan}`));
        }

        if (ProductsToMigrate.length === 0) {
            logger.log('No products to migrate');
            return false;
        }

        logger.log('\nThese are the products to be migrated:');
        ProductsToMigrate.forEach((product, index) => {
            const price = product.data.price.price / 100;
            const type = product.type === 'one_time_product' ? 'One Time' : 'Subscription';
            const billing = product.type === 'subscription_product' ? ` (${product.data.price.billing_period})` : '';
            const trial = product.data.price.trial_period_days ? `, ${product.data.price.trial_period_days}-day free trial` : '';
            logger.log(`${index + 1}. ${product.data.name} - ${product.data.price.currency} ${price.toFixed(2)} (${type}${billing}${trial})`);
        });

        let migrateProducts = 'yes';
        if (process.stdin.isTTY) {
            migrateProducts = await select({
                message: 'Proceed to create these products in Dodo Payments?',
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ],
            });
        } else {
            logger.log('Non-interactive mode: proceeding with products migration automatically');
        }

        if (migrateProducts === 'yes') {
            for (const product of ProductsToMigrate) {
                logger.log(`Migrating product: ${product.data.name}`);
                try {
                    const createdProduct = await retryWithBackoff(() => client.products.create(product.data), { label: `create product ${product.data.name}` });
                    logger.success(`Migration for product: ${createdProduct.name} completed (Dodo Payments product ID: ${createdProduct.product_id})`);
                } catch (error: any) {
                    logger.error(`Failed to migrate product: ${product.data.name} - ${error.message}`);
                }
            }
            logger.success('Products migration completed!');
            return true;
        } else {
            logger.log('Products migration skipped by user');
            return false;
        }

    } catch (error: any) {
        logger.error("Failed to migrate products!", error.message);
        return false;
    }
}

async function migrateCoupons(stripe: Stripe, client: DodoPayments, brand_id: string): Promise<boolean> {
    logger.log('\nStarting coupons migration...');

    try {
        // applies_to and currency_options are only returned when expanded
        const coupons = await listAllStripe(stripe.coupons.list({
            limit: STRIPE_PAGE_SIZE,
            expand: ['data.applies_to', 'data.currency_options']
        }));

        if (coupons.length === 0) {
            logger.log('No coupons found in Stripe');
            return false;
        }

        logger.log(`Found ${coupons.length} coupons in Stripe`);

        // Discount codes are unique in Dodo Payments, so a code that already exists (from an earlier run or created by hand)
        // is skipped instead of failing on create. Codes are compared case-insensitively.
        const existingCodes = new Set(
            (await listAllDodo(client.discounts.list({ page_number: 0, page_size: DODO_PAGE_SIZE })))
                .map((discount) => discount.code.toLowerCase())
        );
        let alreadyMigratedCount = 0;

        // Stripe coupons can be limited to products and to a number of months. Look up the Dodo products migrated from
        // Stripe (stamped with stripe_product_id) and their billing intervals, so the coupon keeps both limits instead of
        // applying to every product, on every renewal.
        const dodoIdsByStripeProduct = new Map<string, string[]>();
        const intervalsByStripeProduct = new Map<string, PlanInterval[]>();
        const needsProducts = coupons.some((c) => (c.applies_to?.products?.length ?? 0) > 0 || c.duration === 'repeating');
        if (needsProducts) {
            const dodoProducts = await listAllDodo(client.products.list({ brand_id, page_number: 0, page_size: DODO_PAGE_SIZE }));
            for (const product of dodoProducts) {
                const stripeProductId = product.metadata?.stripe_product_id;
                if (!stripeProductId) continue;
                const key = String(stripeProductId);
                dodoIdsByStripeProduct.set(key, [...(dodoIdsByStripeProduct.get(key) ?? []), product.product_id]);
                const price = product.price_detail as { type?: string; payment_frequency_interval?: string } | undefined;
                if (price?.type === 'recurring_price') {
                    const interval: PlanInterval = price.payment_frequency_interval === 'Month' ? 'month' : price.payment_frequency_interval === 'Year' ? 'year' : 'other';
                    intervalsByStripeProduct.set(key, [...(intervalsByStripeProduct.get(key) ?? []), interval]);
                }
            }
        }
        // Shown in the preview for repeating coupons on a mix of monthly and yearly plans
        const cycleWarnings = new Map<string, string>();

        const CouponsToMigrate: any[] = [];

        for (const coupon of coupons) {
            if (!coupon.valid) {
                logger.log(`Skipping invalid coupon: ${coupon.id}`);
                continue;
            }

            if (existingCodes.has(coupon.id.toLowerCase())) {
                logger.log(`Skipping coupon ${coupon.id} - a discount with this code already exists in Dodo Payments`);
                alreadyMigratedCount++;
                continue;
            }

            // Product restrictions: keep them, or skip the coupon if none of its products have been migrated yet
            const restrictedProducts = coupon.applies_to?.products ?? [];
            let restrictedTo: string[] | null = null;
            if (restrictedProducts.length > 0) {
                const ids = new Set(restrictedProducts.flatMap((id) => dodoIdsByStripeProduct.get(id) ?? []));
                if (ids.size === 0) {
                    logger.warn(`Skipping coupon ${coupon.id} - it is restricted to specific products, none of which have been migrated to Dodo Payments yet. Migrate products first so the restriction can be kept.`);
                    continue;
                }
                restrictedTo = [...ids];
            }

            // Duration on subscriptions: Dodo applies a discount to every renewal unless subscription_cycles is set.
            // once -> 1 cycle, forever -> no limit, repeating -> months converted to billing periods of the plans it applies to.
            let subscriptionCycles: number | null = null;
            if (coupon.duration === 'once') {
                subscriptionCycles = 1;
            } else if (coupon.duration === 'repeating') {
                const months = coupon.duration_in_months;
                if (typeof months !== 'number' || months <= 0) {
                    logger.warn(`Skipping coupon ${coupon.id} - invalid duration_in_months (${months})`);
                    continue;
                }
                const intervals = restrictedProducts.length > 0
                    ? restrictedProducts.flatMap((id) => intervalsByStripeProduct.get(id) ?? [])
                    : [...intervalsByStripeProduct.values()].flat();
                const converted = monthsToCycles(months, intervals);
                subscriptionCycles = converted.cycles;
                if (converted.warning) cycleWarnings.set(coupon.id, converted.warning);
            }

            const common = {
                code: coupon.id,
                name: coupon.name || coupon.id,
                usage_limit: coupon.max_redemptions || null,
                expires_at: coupon.redeem_by ? new Date(coupon.redeem_by * 1000).toISOString() : null,
                restricted_to: restrictedTo,
                subscription_cycles: subscriptionCycles,
                brand_id: brand_id,
                metadata: {
                    stripe_coupon_id: coupon.id,
                    migrated_from: 'stripe'
                }
            };

            if (coupon.percent_off) {
                // Stripe stores percent_off as a percentage (15 for 15%); Dodo Payments takes basis points (1500)
                CouponsToMigrate.push({
                    ...common,
                    type: 'percentage',
                    amount: Math.round(coupon.percent_off * 100) // 15 -> 1500; rounded so 19.9 -> 1990, not 1989.999...
                });
            } else if (coupon.amount_off && coupon.currency) {
                // A fixed amount off becomes a Dodo flat discount. The deduction goes in currency_options (in the
                // currency's smallest unit, like Stripe's amount_off): the coupon's currency is the default row, and any
                // other currencies the coupon defines get their own row.
                const currencyOptions = [
                    { currency: coupon.currency.toUpperCase(), is_default: true, max_amount_possible: coupon.amount_off },
                    ...Object.entries(coupon.currency_options ?? {})
                        .filter(([currency, option]) => currency !== coupon.currency && option?.amount_off)
                        .map(([currency, option]) => ({ currency: currency.toUpperCase(), max_amount_possible: option.amount_off }))
                ];
                CouponsToMigrate.push({
                    ...common,
                    type: 'flat',
                    amount: coupon.amount_off,
                    currency_options: currencyOptions
                });
            } else {
                logger.warn(`Skipping coupon ${coupon.id} - no discount value found`);
                continue;
            }
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} coupon(s) already exist in Dodo Payments and will be skipped`);
        }

        if (CouponsToMigrate.length === 0) {
            logger.log('No valid coupons to migrate');
            return false;
        }

        logger.log('\nThese are the coupons to be migrated:');
        CouponsToMigrate.forEach((coupon, index) => {
            const value = coupon.type === 'flat'
                ? coupon.currency_options.map((o: any) => `${o.currency} ${(o.max_amount_possible / 100).toFixed(2)}`).join(' / ') + ' off'
                : `${coupon.amount / 100}% discount`;
            const appliesTo = coupon.restricted_to ? `${coupon.restricted_to.length} product(s)` : 'all products';
            const duration = coupon.subscription_cycles ? `${coupon.subscription_cycles} billing period(s)` : 'every renewal';
            const warning = cycleWarnings.get(coupon.code);
            logger.log(`${index + 1}. ${coupon.name} (${coupon.code}) - ${value}, applies to ${appliesTo}, ${duration}${warning ? ` ${warning}` : ''}`);
        });

        let migrateCoupons = 'yes';
        if (process.stdin.isTTY) {
            migrateCoupons = await select({
                message: 'Proceed to create these coupons in Dodo Payments?',
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ],
            });
        } else {
            logger.log('Non-interactive mode: proceeding with coupons migration automatically');
        }

        if (migrateCoupons === 'yes') {
            for (const coupon of CouponsToMigrate) {
                logger.log(`Migrating coupon: ${coupon.name} (${coupon.code})`);
                try {
                    const createdCoupon = await retryWithBackoff(() => client.discounts.create(coupon), { label: `create coupon ${coupon.code}` });
                    logger.success(`Migration for coupon: ${createdCoupon.name} completed (Dodo Payments discount ID: ${createdCoupon.discount_id})`);
                } catch (error: any) {
                    logger.error(`Failed to migrate coupon: ${coupon.name} - ${error.message}`);
                }
            }
            logger.success('Coupons migration completed!');
            return true;
        } else {
            logger.log('Coupons migration skipped by user');
            return false;
        }

    } catch (error: any) {
        logger.error("Failed to migrate coupons!", error.message);
        return false;
    }
}

async function migrateCustomers(stripe: Stripe, client: DodoPayments, brand_id: string): Promise<boolean> {
    logger.log('\nStarting customers migration...');

    try {
        const customers = await listAllStripe(stripe.customers.list({
            limit: STRIPE_PAGE_SIZE
        }));

        if (customers.length === 0) {
            logger.log('No customers found in Stripe');
            return false;
        }

        logger.log(`Found ${customers.length} customers in Stripe`);

        // Customers are matched by lowercased email, the same way the Lemon Squeezy provider does it, so customers that
        // already exist in Dodo Payments are not created again. Stripe allows several customers with the same email,
        // so queued emails are tracked too, to avoid creating duplicates within a single run.
        const dodoEmails = new Set<string>();
        for (const dodoCustomer of await listAllDodo(client.customers.list({ page_number: 0, page_size: DODO_PAGE_SIZE }))) {
            const email = dodoCustomer.email?.trim().toLowerCase();
            if (email) dodoEmails.add(email);
        }
        const queuedEmails = new Set<string>();
        let alreadyMigratedCount = 0;
        let duplicateEmailCount = 0;
        let missingEmailCount = 0;
        let droppedPhoneCount = 0;

        const CustomersToMigrate: CustomerCreateParams[] = [];

        for (const customer of customers) {
            // Stripe's list endpoint omits deleted customers, but the type allows them, so keep the guard
            if ((customer as Stripe.Customer | Stripe.DeletedCustomer).deleted) {
                logger.log(`Skipping deleted customer: ${customer.id}`);
                continue;
            }

            const email = customer.email?.trim().toLowerCase();
            if (!email) {
                // Dodo Payments requires an email for every customer
                missingEmailCount++;
                continue;
            }

            if (dodoEmails.has(email)) {
                alreadyMigratedCount++;
                continue;
            }
            if (queuedEmails.has(email)) {
                duplicateEmailCount++;
                continue;
            }
            queuedEmails.add(email);

            const phoneNumber = toInternationalPhoneNumber(customer.phone);
            if (customer.phone && !phoneNumber) droppedPhoneCount++;

            CustomersToMigrate.push({
                email: customer.email!.trim(),
                // Dodo Payments requires a name, so a customer without one falls back to their email
                name: customer.name || customer.email!.trim(),
                phone_number: phoneNumber,
                metadata: {
                    stripe_customer_id: customer.id,
                    migrated_from: 'stripe'
                }
            });
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} customer(s) already exist in Dodo Payments (matched by email) and will be skipped`);
        }
        if (duplicateEmailCount > 0) {
            logger.warn(`${duplicateEmailCount} Stripe customer(s) share an email with another Stripe customer. Only the first one with each email is migrated.`);
        }
        if (missingEmailCount > 0) {
            logger.warn(`${missingEmailCount} Stripe customer(s) have no email and will be skipped, because Dodo Payments requires one`);
        }
        if (droppedPhoneCount > 0) {
            logger.warn(`${droppedPhoneCount} customer phone number(s) are not in international format (for example +14155550123) and will not be migrated. The customers themselves are still migrated.`);
        }

        if (CustomersToMigrate.length === 0) {
            logger.log('No valid customers to migrate');
            return false;
        }

        logger.log('\nThese are the customers to be migrated:');
        CustomersToMigrate.forEach((customer, index) => {
            logger.log(`${index + 1}. ${customer.name || 'Unnamed'} (${customer.email || 'No email'})`);
        });

        let migrateCustomers = 'yes';
        if (process.stdin.isTTY) {
            migrateCustomers = await select({
                message: 'Proceed to create these customers in Dodo Payments?',
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ],
            });
        } else {
            logger.log('Non-interactive mode: proceeding with customers migration automatically');
        }

        if (migrateCustomers === 'yes') {
            for (const customer of CustomersToMigrate) {
                logger.log(`Migrating customer: ${customer.name || customer.email} (Stripe customer ID: ${customer.metadata?.stripe_customer_id})`);
                try {
                    const createdCustomer = await retryWithBackoff(() => client.customers.create(customer), { label: `create customer ${customer.email}` });
                    logger.success(`Migration for customer: ${createdCustomer.name || createdCustomer.email} completed (Dodo Payments customer ID: ${createdCustomer.customer_id})`);
                } catch (error: any) {
                    logger.error(`Failed to migrate customer: ${customer.name || customer.email} - ${error.message}`);
                }
            }
            logger.success('Customers migration completed!');
            return true;
        } else {
            logger.log('Customers migration skipped by user');
            return false;
        }

    } catch (error: any) {
        logger.error("Failed to migrate customers!", error.message);
        return false;
    }
}