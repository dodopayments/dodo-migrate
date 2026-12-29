import { Polar } from '@polar-sh/sdk';
import DodoPayments from 'dodopayments';
import { select, checkbox, password } from '@inquirer/prompts';
import { logger } from '../../utils/logger';
import { getDodoCredentials, setupDodoClient, selectDodoBrand, mapMigratedProducts, listDiscountCodes, mapCustomersByEmail } from '../../utils/dodo';
import { delay, describeDiscountValue, flatDiscount, monthsToCycles, remainingUses, retryWithBackoff, trialPeriodDays, type FlatCurrencyOption, type LicenseKeyToMigrate, type PlanInterval } from '../../utils/common';
import { Product } from '@polar-sh/sdk/models/components/product.js';

export default {
    command: 'polar [arguments]',
    describe: 'Migrate from Polar.sh to Dodo Payments',
    builder: (yargs: any) => {
        return yargs
            .option('provider-api-key', {
                describe: 'Polar.sh Organization Access Token',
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
                describe: 'Types of data to migrate (comma-separated: products,discounts,customers,license_keys)',
                type: 'string',
                demandOption: false,
            })
            .option('polar-organization-id', {
                describe: 'Polar.sh Organization ID (if user has multiple orgs)',
                type: 'string',
                demandOption: false
            })
            .option('polar-server', {
                describe: 'Polar.sh API to read from (default: production, or sandbox when POLAR_SERVER=sandbox is set)',
                type: 'string',
                choices: ['production', 'sandbox'],
                demandOption: false
            });
    },
    handler: async (argv: any) => {
        logger.log('Starting Polar.sh to Dodo Payments migration...\n');

        // Detect if we're in non-interactive mode (CI/CD, automated scripts)
        const isInteractive = process.stdin.isTTY;

        // Get credentials - either from CLI arguments or interactive prompts
        let PROVIDER_API_KEY = argv['provider-api-key'];
        // Validate that all required credentials are provided in non-interactive mode
        if (!PROVIDER_API_KEY) {
            if (!isInteractive) {
                logger.error('--provider-api-key required in non-interactive mode');
                process.exit(1);
            }
            PROVIDER_API_KEY = (await password({
                message: 'Enter your Polar.sh Organization Access Token:',
                mask: '*',
                validate: (value: string) => {
                    if (value.length < 10) {
                        return 'Invalid Polar.sh Organization Access Token';
                    }
                    return true;
                },
            })).trim();
        }

        const { apiKey: DODO_API_KEY, mode: MODE } = await getDodoCredentials(argv);

        // Initialize Polar SDK with the access token, against production unless the sandbox is asked for
        const server: 'production' | 'sandbox' = argv['polar-server'] ?? (process.env.POLAR_SERVER === 'sandbox' ? 'sandbox' : 'production');
        const polar = new Polar({
            accessToken: PROVIDER_API_KEY,
            server
        });

        // Verify Polar.sh connection and fetch available organizations
        const organizations: any[] = [];
        try {
            let page = 1;
            let hasMore = true;
            while (hasMore) {
                await delay(200);
                const response = await retryWithBackoff(
                    () => polar.organizations.list({ page }),
                    { label: 'polar.organizations.list' }
                );
                if (response.result?.items?.length) {
                    organizations.push(...response.result.items);
                }
                const pagination = response.result?.pagination;
                hasMore = pagination ? page < pagination.maxPage : false;
                page++;
            }
            logger.log('Successfully connected to Polar.sh');

            if (organizations.length === 0) {
                logger.error('No organizations found for this access token');
                logger.error('Please check your Organization Access Token at https://polar.sh/settings/tokens');
                process.exit(1);
            }
        } catch (error: any) {
            logger.error('Failed to connect to Polar.sh');
            logger.error('Please check your Organization Access Token at https://polar.sh/settings/tokens');
            process.exit(1);
        }

        // Initialize Dodo Payments SDK
        const client = setupDodoClient(DODO_API_KEY, MODE);

        // Select the Polar.sh organization to migrate from
        let organization_id = argv['polar-organization-id'];
        if (!organization_id) {
            if (organizations.length === 1) {
                organization_id = organizations[0].id;
                logger.log(`Using organization: ${organizations[0].name}`);
            } else {
                if (!isInteractive) {
                    logger.error('Multiple Polar.sh organizations detected. Please provide --polar-organization-id flag.');
                    process.exit(1);
                }
                organization_id = await select({
                    message: 'Select your Polar.sh organization:',
                    choices: organizations.map((org: any) => ({
                        name: org.name || 'Unnamed Organization',
                        value: org.id,
                    })),
                });
            }
        }

        // Select the Dodo Payments brand to migrate to
        const brand_id = await selectDodoBrand(client, argv);

        // Determine which data types to migrate (products, discounts, customers)
        let migrateTypes: string[] = [];
        if (argv['migrate-types']) {
            migrateTypes = argv['migrate-types'].split(',').map((type: string) => type.trim());
        } else {
            if (!isInteractive) {
                // In non-interactive mode, default to products and discounts (safest option)

                migrateTypes = ['products', 'discounts'];
                logger.log(`Non-interactive mode: defaulting to migrate products and discounts`);
            } else {
                migrateTypes = await checkbox({
                    message: 'Select what you want to migrate:',
                    choices: [
                        { name: 'Products', value: 'products', checked: true },
                        { name: 'Discounts', value: 'discounts', checked: true },
                        { name: 'Customers', value: 'customers', checked: true },
                        { name: 'License Keys', value: 'license_keys', checked: true }
                    ],
                    required: true
                });
            }
        }

        logger.log(`Will migrate: ${migrateTypes.join(', ')}`);

        const completedMigrations: string[] = [];
        let productIdMap = new Map<string, string>();
        let benefitToProductMap = new Map<string, string>();
        let customerIdMap = new Map<string, string>();
        let polarProducts: Product[] | undefined;

        if (migrateTypes.includes('license_keys')) {
            if (!migrateTypes.includes('products') || !migrateTypes.includes('customers')) {
                logger.error('License key migration requires products and customers to be migrated in the same session.');
                logger.error('Please re-run with products, customers, and license keys selected.');
                process.exit(1);
            }
        }

        if (migrateTypes.includes('products')) {
            const result = await migrateProducts(polar, client, organization_id, brand_id);
            if (result.completed) completedMigrations.push('products');
            productIdMap = result.idMap;
            benefitToProductMap = result.benefitToProductMap;
            polarProducts = result.polarProducts;
        }

        if (migrateTypes.includes('discounts')) {
            const completed = await migrateDiscounts(polar, client, organization_id, brand_id, polarProducts);
            if (completed) completedMigrations.push('discounts');
        }

        if (migrateTypes.includes('customers')) {
            const result = await migrateCustomers(polar, client, organization_id, brand_id);
            if (result.completed) completedMigrations.push('customers');
            customerIdMap = result.idMap;
        }

        if (migrateTypes.includes('license_keys')) {
            if (productIdMap.size === 0 || customerIdMap.size === 0) {
                logger.error('License key migration requires products and customers to be migrated in the same session.');
                logger.error('Please re-run with products, customers, and license keys selected.');
                process.exit(1);
            } else {
                const completed = await migrateLicenseKeys(polar, client, organization_id, productIdMap, customerIdMap, benefitToProductMap);
                if (completed) completedMigrations.push('license_keys');
            }
        }

        if (completedMigrations.length > 0) {
            logger.success(`Migration completed for: ${completedMigrations.join(', ')}`);
        }

        // Exit with success code (important for CI/CD pipelines)
        process.exit(0);
    }
};

// Product migration implementation
interface ProductToMigrate {
    type: 'one_time_product' | 'subscription_product';
    polar_id: string;
    polar_price_id: string;
    data: any; // Using any to match Stripe provider pattern
    benefits: Array<{ description: string, type: 'license_keys' | string }>;
}

async function fetchPolarProducts(polar: Polar, organization_id: string): Promise<Product[]> {
    const products: Product[] = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
        await delay(200);
        const response = await retryWithBackoff(
            () => polar.products.list({ organizationId: organization_id, page }),
            { label: 'polar.products.list' }
        );
        if (response.result?.items?.length) {
            products.push(...response.result.items);
        }
        const pagination = response.result?.pagination;
        hasMore = pagination ? page < pagination.maxPage : false;
        page++;
    }
    return products;
}

const toPlanInterval = (interval: string): PlanInterval => (interval === 'month' || interval === 'year' ? interval : 'other');

/** Billing intervals of a Polar product's active recurring prices (one-time prices have none) */
function planIntervals(product: Product): PlanInterval[] {
    const recurring = (product.prices || []).filter((price: any) => !price.isArchived && price.type === 'recurring').map((price: any) => price.recurringInterval);
    const intervals = recurring.length > 0 ? recurring : product.recurringInterval ? [product.recurringInterval] : [];
    return intervals.map(toPlanInterval);
}

type ProductsResult = { completed: boolean; idMap: Map<string, string>; benefitToProductMap: Map<string, string>; polarProducts?: Product[] };

async function migrateProducts(polar: Polar, client: any, organization_id: string, brand_id: string): Promise<ProductsResult> {
    logger.log('\n=== Starting Products Migration ===');
    const idMap = new Map<string, string>();
    const benefitToProductMap = new Map<string, string>();
    let polarProducts: Product[] | undefined;

    try {
        logger.log('Fetching products from Polar.sh...');
        const products = await fetchPolarProducts(polar, organization_id);
        polarProducts = products;

        if (products.length === 0) {
            logger.log('No products found in Polar.sh. Skipping products migration.');
            return { completed: false, idMap, benefitToProductMap, polarProducts };
        }

        logger.log(`Found ${products.length} products to migrate`);

        // Each Polar price becomes one Dodo product stamped with metadata.polar_price_id, so prices that an earlier run
        // already migrated are skipped instead of duplicated. Products from runs that only recorded polar_product_id
        // count as migrated for every price of their Polar product. Either way, the earlier Dodo product is used for
        // license keys, so they can be migrated on a later run.
        const dodoIdsByPolarProduct = await mapMigratedProducts(client, brand_id, 'polar_product_id');
        const dodoIdsByPolarPrice = await mapMigratedProducts(client, brand_id, 'polar_price_id');
        const dodoIdsWithPriceId = new Set([...dodoIdsByPolarPrice.values()].flat());
        for (const [polarProductId, dodoIds] of dodoIdsByPolarProduct) {
            idMap.set(polarProductId, dodoIds[0]);
        }
        let alreadyMigratedCount = 0;

        // Transform Polar products to Dodo format
        const productsToMigrate: ProductToMigrate[] = [];

        for (const product of products) {
            // Build benefit→product reverse map for license key resolution
            if (product.benefits && product.benefits.length > 0) {
                for (const benefit of product.benefits) {
                    benefitToProductMap.set(benefit.id, product.id);
                }
            }

            const manualBenefits = product.benefits.filter(e => e.type !== 'license_keys');
            if (manualBenefits.length > 0) {
                logger.warn(`Product "${product.name}" has ${manualBenefits.length} benefits that require manual setup.`);
            }

            // Enable licence key generation for Dodo Payments product if the product is configured with license generation on Polar
            const isLicenseKeyEnabled = product.benefits.some(e => e.type === 'license_keys');

            // Process each price variant in the product
            const prices = product.prices || [];

            if (prices.length === 0) {
                logger.warn(`Product "${product.name}" has no prices, skipping.`);
                continue;
            }

            // IMPORTANT: Polar products can have multiple price variants, but Dodo doesn't support
            // multiple prices per product. Solution: Create one Dodo product per Polar price variant.
            // Example: Polar product "Pro Plan" with $10 USD and €9 EUR → 2 Dodo products
            for (const price of prices) {
                // Skip archived prices
                if (price.isArchived) {
                    continue;
                }

                const migratedWithoutPriceId = (dodoIdsByPolarProduct.get(product.id) ?? []).some((dodoId) => !dodoIdsWithPriceId.has(dodoId));
                if (dodoIdsByPolarPrice.has(price.id) || migratedWithoutPriceId) {
                    alreadyMigratedCount++;
                    continue;
                }

                // Determine if this is a subscription or one-time purchase
                const isRecurring = price.type === 'recurring';
                const recurringInterval = isRecurring ? price.recurringInterval : null;

                // Filter: Only migrate fixed-amount prices (skip pay-what-you-want and metered)
                // Polar supports 'fixed', 'custom' (PWYW), 'free', 'metered_unit' pricing
                if (price.amountType !== 'fixed') {
                    logger.warn(`Skipping non-fixed price (${price.amountType}) for product "${product.name}"`);
                    continue;
                }

                // Type narrowing: Extract price amount and currency from Polar's discriminated union
                // TypeScript needs runtime checks to access properties of union types
                const priceAmount = typeof price.priceAmount === 'number' ? price.priceAmount : 0;
                const priceCurrency = price.priceCurrency || 'usd';

                // Create descriptive product names when splitting variants
                // Single price: "Pro Plan"
                // Multiple prices: "Pro Plan (USD 10.00)", "Pro Plan (EUR 9.00)"
                const variantName = prices.length > 1
                    ? `${product.name} (${priceCurrency.toUpperCase()} ${priceAmount / 100})`
                    : product.name;

                if (isRecurring && recurringInterval) {
                    // Transform recurring intervals: Polar uses 'month'/'year', Dodo uses 'monthly'/'yearly'
                    // Polar supports: month, year (and potentially week, day but not in scope)
                    // Dodo supports: monthly, yearly
                    // Unsupported intervals (week, day) are skipped with warning
                    let billingPeriod: 'monthly' | 'yearly';
                    if (recurringInterval === 'month') {
                        billingPeriod = 'monthly';
                    } else if (recurringInterval === 'year') {
                        billingPeriod = 'yearly';
                    } else {
                        logger.warn(`Unsupported recurring interval "${recurringInterval}" for product "${product.name}", skipping.`);
                        continue;
                    }

                    // Map billing period to payment/subscription intervals
                    // Dodo expects capitalized values: Day, Week, Month, Year
                    // The customer is charged once per interval; the subscription itself lasts 20 years (see below)
                    const intervalUnit = billingPeriod === 'monthly' ? 'Month' : 'Year';

                    // Keep the free trial. Without it, subscribers to a trial plan would be charged on the first day.
                    // Polar sets it on the product as an interval and a count; Dodo takes days.
                    const trialDays = trialPeriodDays(product.trialInterval, product.trialIntervalCount);
                    if (trialDays === null) {
                        logger.warn(`Skipping "${variantName}" - its free trial (${product.trialIntervalCount} ${product.trialInterval}) can't be converted to days, and migrating it without the trial would charge subscribers immediately.`);
                        continue;
                    }

                    productsToMigrate.push({
                        type: 'subscription_product',
                        polar_id: product.id,
                        polar_price_id: price.id,
                        data: {
                            name: variantName,
                            description: product.description || '',
                            tax_category: 'saas',
                            license_key_enabled: isLicenseKeyEnabled,
                            price: {
                                currency: priceCurrency.toUpperCase(),
                                price: priceAmount,
                                discount: 0,
                                purchasing_power_parity: false,
                                type: 'recurring_price',
                                billing_period: billingPeriod,
                                payment_frequency_count: 1,
                                payment_frequency_interval: intervalUnit,
                                // Renew until cancelled: Dodo's maximum subscription length of 20 years, always in years.
                                // 240 in the billing interval only works for monthly plans; yearly plans became 240 years
                                // and were rejected with "Subscription period cannot exceed 20 years".
                                subscription_period_count: 20,
                                subscription_period_interval: 'Year',
                                ...(trialDays > 0 ? { trial_period_days: trialDays } : {})
                            },
                            brand_id: brand_id
                        },
                        benefits: (product.benefits || []).map((b: any) => ({ description: b.description, type: b.type }))
                    });
                } else {
                    // One-time product
                    productsToMigrate.push({
                        type: 'one_time_product',
                        polar_id: product.id,
                        polar_price_id: price.id,
                        data: {
                            name: variantName,
                            description: product.description || '',
                            tax_category: 'saas',
                            license_key_enabled: isLicenseKeyEnabled,
                            price: {
                                currency: priceCurrency.toUpperCase(),
                                price: priceAmount,
                                discount: 0,
                                purchasing_power_parity: false,
                                type: 'one_time_price'
                            },
                            brand_id: brand_id
                        },
                        benefits: (product.benefits || []).map((b: any) => ({ description: b.description, type: b.type }))
                    });
                }
            }
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} price(s) were already migrated by an earlier run and will be skipped`);
        }

        if (productsToMigrate.length === 0) {
            logger.log('No compatible products found to migrate.');
            return { completed: false, idMap, benefitToProductMap, polarProducts };
        }

        // Show preview of products that will be migrated
        logger.log('\n[PREVIEW] Products to be migrated:');
        logger.log('=====================================');

        productsToMigrate.forEach((product, index) => {
            const price = product.data.price.price / 100;
            const type = product.type === 'one_time_product' ? 'One Time' : 'Subscription';
            const billing = product.type === 'subscription_product' ? ` (${product.data.price.billing_period})` : '';

            logger.log(`\n${index + 1}. ${product.data.name}`);
            logger.log(`   Type: ${type}${billing}`);
            logger.log(`   Price: ${product.data.price.currency} ${price.toFixed(2)}`);
            if (product.data.price.trial_period_days) logger.log(`   Free trial: ${product.data.price.trial_period_days} days`);
            logger.log(`   Polar ID: ${product.polar_id}`);

            // Filter the license key benefits since that's managed by us
            if (product.benefits.filter(e => e.type !== 'license_keys').length > 0) {
                logger.log(`   ⚠️  Benefits (${product.benefits.length}): Requires manual setup`);
                product.benefits.forEach((benefit, idx) => {
                    logger.log(`     ${idx + 1}. ${benefit.description}`);
                });
            }
        });

        logger.log('\n=====================================');

        // Ask for confirmation before creating products
        let shouldProceed = 'yes';
        if (process.stdin.isTTY) {
            const { select } = await import('@inquirer/prompts');
            shouldProceed = await select({
                message: `Proceed with migrating ${productsToMigrate.length} products to Dodo Payments?`,
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ]
            });
        } else {
            logger.log('Non-interactive mode: proceeding with products migration automatically');
        }

        if (shouldProceed !== 'yes') {
            logger.log('Products migration cancelled by user.');
            return { completed: false, idMap, benefitToProductMap, polarProducts };
        }

        logger.log('\n[LOG] Starting products migration...');
        let successCount = 0;
        let errorCount = 0;

        for (const product of productsToMigrate) {
            try {
                product.data.metadata = {
                    polar_product_id: product.polar_id,
                    polar_price_id: product.polar_price_id,
                    migrated_from: 'polar',
                    migrated_at: new Date().toISOString()
                };

                const createdProduct = await client.products.create(product.data);
                if (!idMap.has(product.polar_id)) {
                    idMap.set(product.polar_id, createdProduct.product_id);
                }
                logger.success(`Migrated: ${product.data.name} (Dodo ID: ${createdProduct.product_id})`);
                successCount++;
            } catch (error: any) {
                logger.error(`Failed to migrate product "${product.data.name}": ${error.message}`);
                errorCount++;
            }
        }

        logger.log('\n=== Products Migration Complete ===');
        logger.log(`Successfully migrated: ${successCount} products`);
        if (errorCount > 0) {
            logger.warn(`Errors encountered: ${errorCount}`);
        }
        return { completed: true, idMap, benefitToProductMap, polarProducts };
    } catch (error: any) {
        logger.error('Failed to migrate products!', error.message);
        return { completed: false, idMap, benefitToProductMap, polarProducts };
    }
}

// Discount migration implementation  
interface DiscountToMigrate {
    [key: string]: any; // Using any to match Stripe provider pattern
}

async function migrateDiscounts(polar: Polar, client: DodoPayments, organization_id: string, brand_id: string, polarProducts?: Product[]): Promise<boolean> {
    logger.log('\n[LOG] === Starting Discounts Migration ===');

    try {
        logger.log('Fetching discounts from Polar.sh...');
        const discounts: any[] = [];
        let page = 1;
        let hasMore = true;
        while (hasMore) {
            await delay(200);
            const response = await retryWithBackoff(
                () => polar.discounts.list({ organizationId: organization_id, page }),
                { label: 'polar.discounts.list' }
            );
            if (response.result?.items?.length) {
                discounts.push(...response.result.items);
            }
            const pagination = response.result?.pagination;
            hasMore = pagination ? page < pagination.maxPage : false;
            page++;
        }

        if (discounts.length === 0) {
            logger.log('No discounts found in Polar.sh. Skipping discounts migration.');
            return false;
        }

        logger.log(`Found ${discounts.length} discounts to process`);

        // Transform Polar discounts to Dodo format
        const discountsToMigrate: DiscountToMigrate[] = [];

        // Polar can restrict a discount to specific products. Look up the Dodo products migrated from them, so a
        // restricted discount stays restricted instead of applying to every product.
        const hasRestrictedDiscounts = discounts.some((d: any) => Array.isArray(d.products) && d.products.length > 0);
        const dodoIdsByPolarProduct = hasRestrictedDiscounts ? await mapMigratedProducts(client, brand_id, 'polar_product_id') : new Map<string, string[]>();

        // Discount codes are unique in Dodo Payments, so a code that already exists (from an earlier run or created by hand)
        // is skipped instead of failing on create
        const existingCodes = await listDiscountCodes(client);
        let alreadyMigratedCount = 0;

        // A repeating discount lasts a number of months, but Dodo counts billing periods. Converting needs the billing
        // intervals of the Polar products it applies to, so fetch them when products were not migrated in this run.
        const hasRepeatingDiscounts = discounts.some((d: any) => d.duration === 'repeating');
        const sourceProducts = hasRepeatingDiscounts ? polarProducts ?? await fetchPolarProducts(polar, organization_id) : [];
        const intervalsByPolarProduct = new Map(sourceProducts.map((p) => [p.id, planIntervals(p)]));
        // Shown in the preview for repeating discounts on a mix of monthly and yearly plans
        const cycleWarnings = new Map<string, string>();

        for (const discount of discounts) {
            // Skip discounts that have already expired
            if (discount.endsAt && new Date(discount.endsAt) < new Date()) {
                logger.log(`Skipping expired discount: ${discount.code}`);
                continue;
            }

            // Product restrictions: keep them, or skip the discount if none of its products have been migrated yet
            let restrictedTo: string[] | null = null;
            if (Array.isArray(discount.products) && discount.products.length > 0) {
                const ids = new Set<string>();
                for (const product of discount.products) {
                    for (const dodoId of dodoIdsByPolarProduct.get(product.id) ?? []) ids.add(dodoId);
                }
                if (ids.size === 0) {
                    logger.warn(`Skipping discount "${discount.code}" - it is restricted to specific products, none of which have been migrated to Dodo Payments yet. Migrate products first so the restriction can be kept.`);
                    continue;
                }
                restrictedTo = [...ids];
            }

            // Duration on subscriptions: Dodo applies a discount to every renewal unless subscription_cycles is set.
            // once -> 1 cycle, forever -> no limit, repeating -> months converted to billing periods of the plans it applies to
            // (yearly-only plans: one per started year; monthly or mixed: one per month, mixed with a preview warning).
            let subscriptionCycles: number | null = null;
            let cycleWarning: string | undefined;
            if (discount.duration === 'once') {
                subscriptionCycles = 1;
            } else if (discount.duration === 'repeating') {
                const durationInMonths = discount.durationInMonths;
                if (typeof durationInMonths !== 'number' || durationInMonths <= 0) {
                    logger.warn(`Skipping discount "${discount.code}" - invalid durationInMonths (${durationInMonths})`);
                    continue;
                }
                // Restricted: the intervals of those products (falling back to the interval Polar lists on the discount's
                // product); unrestricted: the intervals of every Polar product
                const intervals: PlanInterval[] = Array.isArray(discount.products) && discount.products.length > 0
                    ? discount.products.flatMap((p: any) => intervalsByPolarProduct.get(p.id) ?? (p.recurringInterval ? [toPlanInterval(p.recurringInterval)] : []))
                    : [...intervalsByPolarProduct.values()].flat();
                const converted = monthsToCycles(durationInMonths, intervals);
                subscriptionCycles = converted.cycles;
                cycleWarning = converted.warning;
            }

            // Skip discounts without code
            if (!discount.code) {
                logger.warn(`Skipping discount without code`);
                continue;
            }

            if (existingCodes.has(discount.code.toLowerCase())) {
                alreadyMigratedCount++;
                continue;
            }

            // Determine discount type and value
            let discountType: 'percentage' | 'flat';
            let discountValue: number;
            let currencyOptions: FlatCurrencyOption[] | undefined;

            if (discount.type === 'percentage') {
                discountType = 'percentage';
                // Both Polar and Dodo use basis points (e.g., 2000 basis points = 20%)
                const basisPoints = 'basisPoints' in discount ? discount.basisPoints : 0;
                discountValue = basisPoints; // Keep as basis points
            } else if (discount.type === 'fixed') {
                // A fixed amount off becomes a Dodo flat discount: the deduction (in the currency's smallest unit, like
                // Polar's amount) goes in currency_options, with the discount's currency as the default row
                const flat = flatDiscount(discount.amount, discount.currency);
                if (!flat) {
                    logger.warn(`Skipping fixed-amount discount "${discount.code}" - missing amount or currency`);
                    continue;
                }
                discountType = flat.type;
                discountValue = flat.amount;
                currencyOptions = flat.currency_options;
            } else {
                logger.warn(`Skipping discount "${discount.code}" - unsupported type: ${discount.type}`);
                continue;
            }

            // Handle expiration date conversion
            let expiresAt: string | null = null;
            if (discount.endsAt) {
                expiresAt = discount.endsAt instanceof Date ? discount.endsAt.toISOString() : String(discount.endsAt);
            }

            const usageLimit = remainingUses(discount.maxRedemptions || null, discount.redemptionsCount);
            if (usageLimit !== null && usageLimit <= 0) {
                logger.warn(`Skipping discount "${discount.code}" - all ${discount.maxRedemptions} of its uses have been redeemed`);
                continue;
            }

            const transformedDiscount: DiscountToMigrate = {
                code: discount.code,
                name: discount.name || discount.code,
                type: discountType,
                amount: discountValue,
                usage_limit: usageLimit,
                expires_at: expiresAt,
                restricted_to: restrictedTo,
                subscription_cycles: subscriptionCycles,
                brand_id: brand_id,
                ...(currencyOptions ? { currency_options: currencyOptions } : {})
            };
            if (cycleWarning) cycleWarnings.set(discount.code, cycleWarning);

            discountsToMigrate.push(transformedDiscount);
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} discount(s) already exist in Dodo Payments and will be skipped`);
        }

        if (discountsToMigrate.length === 0) {
            logger.log('No compatible discounts found to migrate.');
            return false;
        }

        // Show preview of discounts that will be migrated
        logger.log('\n[PREVIEW] Discounts to be migrated:');
        logger.log('=====================================');

        discountsToMigrate.forEach((discount, index) => {
            // Percentage amounts are basis points; flat amounts are in the currency's smallest unit
            const value = describeDiscountValue(discount);

            const usageLimit = discount.usage_limit
                ? `${discount.usage_limit} uses`
                : 'Unlimited';

            const expiration = discount.expires_at
                ? new Date(discount.expires_at).toLocaleDateString()
                : 'No expiration';

            logger.log(`\n${index + 1}. ${discount.name} (${discount.code})`);
            logger.log(`   Type: ${discount.type}`);
            logger.log(`   Value: ${value}`);
            logger.log(`   Usage Limit: ${usageLimit}`);
            logger.log(`   Expires: ${expiration}`);
            logger.log(`   Applies to: ${discount.restricted_to ? `${discount.restricted_to.length} product(s)` : 'All products'}`);
            logger.log(`   Subscription duration: ${discount.subscription_cycles ? `${discount.subscription_cycles} billing period(s)` : 'Every renewal'}`);
            const cycleWarning = cycleWarnings.get(discount.code);
            if (cycleWarning) {
                logger.log(`   ${cycleWarning}`);
            }
        });

        logger.log('\n=====================================');

        // Ask for confirmation before creating discounts
        let shouldProceed = 'yes';
        if (process.stdin.isTTY) {
            const { select } = await import('@inquirer/prompts');
            shouldProceed = await select({
                message: `Proceed with migrating ${discountsToMigrate.length} discounts to Dodo Payments?`,
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ]
            });
        } else {
            logger.log('Non-interactive mode: proceeding with discounts migration automatically');
        }

        if (shouldProceed !== 'yes') {
            logger.log('Discounts migration cancelled by user.');
            return false;
        }

        // Create discounts in Dodo Payments
        logger.log('\n[LOG] Starting discounts migration...');
        let successCount = 0;
        let errorCount = 0;

        for (const discount of discountsToMigrate) {
            try {
                const createdDiscount = await client.discounts.create(discount as any);
                logger.success(`Migrated: ${discount.name} (${discount.code}) (Dodo ID: ${createdDiscount.discount_id})`);
                successCount++;
            } catch (error: any) {
                // Continue migrating other discounts even if one fails
                logger.error(`Failed to migrate discount "${discount.name}" (${discount.code}): ${error.message}`);
                errorCount++;
            }
        }

        // Display migration summary
        logger.log('\n[LOG] === Discounts Migration Complete ===');
        logger.log(`Successfully migrated: ${successCount} discounts`);
        if (errorCount > 0) {
            logger.warn(`Errors encountered: ${errorCount}`);
        }
        return true;
    } catch (error: any) {
        logger.error('Failed to migrate discounts!', error.message);
        return false;
    }
}

// Customer migration implementation
interface CustomerToMigrate {
    email: string;
    name?: string;
    phone?: string;
    address?: {
        line1?: string;
        line2?: string;
        city?: string;
        state?: string;
        postal_code?: string;
        country?: string;
    };
    brand_id: string;
    metadata: {
        polar_customer_id: string;
        polar_external_id?: string;
        polar_metadata?: Record<string, any>;
        migrated_from: string;
        migrated_at: string;
    };
}

async function migrateCustomers(polar: Polar, client: DodoPayments, organization_id: string, brand_id: string): Promise<{ completed: boolean; idMap: Map<string, string> }> {
    logger.log('\n[LOG] === Starting Customers Migration ===');
    const idMap = new Map<string, string>();

    try {
        logger.log('Fetching customers from Polar.sh...');
        const customers: any[] = [];
        let page = 1;
        let hasMore = true;
        while (hasMore) {
            await delay(200);
            const response = await retryWithBackoff(
                () => polar.customers.list({ organizationId: organization_id, page }),
                { label: 'polar.customers.list' }
            );
            if (response.result?.items?.length) {
                customers.push(...response.result.items);
            }
            const pagination = response.result?.pagination;
            hasMore = pagination ? page < pagination.maxPage : false;
            page++;
        }

        if (customers.length === 0) {
            logger.log('No customers found in Polar.sh. Skipping customers migration.');
            return { completed: false, idMap };
        }

        logger.log(`Found ${customers.length} customers to process`);

        // Customers are matched by email, so customers that already exist in Dodo Payments are not created again.
        // They are still mapped, so license keys can be attached to them.
        const existingCustomers = await mapCustomersByEmail(client);
        let alreadyMigratedCount = 0;

        // Transform Polar customers to Dodo format
        const customersToMigrate: CustomerToMigrate[] = [];

        for (const customer of customers) {
            // Skip customers without email (required field in Dodo)
            if (!customer.email) {
                logger.log(`Skipping customer ${customer.id} - no email address`);
                continue;
            }

            // Skip customers that have been deleted in Polar
            if (customer.deletedAt) {
                logger.log(`Skipping deleted customer: ${customer.id}`);
                continue;
            }

            const existingCustomerId = existingCustomers.get(customer.email.trim().toLowerCase());
            if (existingCustomerId) {
                idMap.set(customer.id, existingCustomerId);
                alreadyMigratedCount++;
                continue;
            }

            const transformedCustomer: CustomerToMigrate = {
                email: customer.email,
                ...(customer.name ? { name: customer.name } : {}),
                ...(customer.phone ? { phone: customer.phone } : {}),
                ...((customer.billingAddress && (
                    customer.billingAddress.line1 ||
                    customer.billingAddress.line2 ||
                    customer.billingAddress.city ||
                    customer.billingAddress.state ||
                    customer.billingAddress.postalCode ||
                    customer.billingAddress.country
                )) ? {
                    address: {
                        ...(customer.billingAddress.line1 ? { line1: customer.billingAddress.line1 } : {}),
                        ...(customer.billingAddress.line2 ? { line2: customer.billingAddress.line2 } : {}),
                        ...(customer.billingAddress.city ? { city: customer.billingAddress.city } : {}),
                        ...(customer.billingAddress.state ? { state: customer.billingAddress.state } : {}),
                        ...(customer.billingAddress.postalCode ? { postal_code: customer.billingAddress.postalCode } : {}),
                        ...(customer.billingAddress.country ? { country: customer.billingAddress.country } : {})
                    }
                } : {}),
                brand_id: brand_id,
                // Metadata structure for data reconciliation and audit trail
                // This enables linking migrated Dodo customers back to Polar records
                // Example query: dodoClient.customers.list({ metadata: { polar_customer_id: "cus_xyz" }})
                metadata: {
                    polar_customer_id: customer.id,              // Original Polar customer ID for reconciliation
                    polar_external_id: customer.externalId || undefined, // Merchant's own system ID (if set in Polar)
                    migrated_from: 'polar',                      // Source system identifier
                    migrated_at: new Date().toISOString()        // Migration timestamp in ISO 8601 format
                }
            };

            customersToMigrate.push(transformedCustomer);
        }

        if (alreadyMigratedCount > 0) {
            logger.log(`${alreadyMigratedCount} customer(s) already exist in Dodo Payments (matched by email) and will be skipped`);
        }

        if (customersToMigrate.length === 0) {
            logger.log('No valid customers found to migrate.');
            return { completed: false, idMap };
        }

        // Show preview of customers that will be migrated
        logger.log('\n[PREVIEW] Customers to be migrated:');
        logger.log('=====================================');

        customersToMigrate.forEach((customer, index) => {
            logger.log(`\n${index + 1}. ${customer.name || 'Unnamed'}`);
            logger.log(`   Email: ${customer.email}`);
            if (customer.address && customer.address.country) {
                logger.log(`   Location: ${customer.address.city || ''}${customer.address.city && customer.address.country ? ', ' : ''}${customer.address.country || ''}`);
            }
        });

        logger.log('\n=====================================');

        // Ask for confirmation before creating customers
        let shouldProceed = 'yes';
        if (process.stdin.isTTY) {
            const { select } = await import('@inquirer/prompts');
            shouldProceed = await select({
                message: `Proceed with migrating ${customersToMigrate.length} customers to Dodo Payments?`,
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ]
            });
        } else {
            logger.log('Non-interactive mode: proceeding with customers migration automatically');
        }

        if (shouldProceed !== 'yes') {
            logger.log('Customers migration cancelled by user.');
            return { completed: false, idMap };
        }

        logger.log('\nStarting customers migration...');
        let successCount = 0;
        let errorCount = 0;

        for (const customer of customersToMigrate) {
            try {
                const createdCustomer = await client.customers.create(customer as any);
                idMap.set(customer.metadata.polar_customer_id, createdCustomer.customer_id);
                logger.success(`Migrated: ${customer.name || customer.email} (Dodo ID: ${createdCustomer.customer_id})`);
                successCount++;
            } catch (error: any) {
                logger.error(`Failed to migrate customer "${customer.name || customer.email}": ${error.message}`);
                errorCount++;
            }
        }

        logger.log('\n[LOG] === Customers Migration Complete ===');
        logger.log(`Successfully migrated: ${successCount} customers`);
        if (errorCount > 0) {
            logger.warn(`Errors encountered: ${errorCount}`);
        }
        return { completed: true, idMap };
    } catch (error: any) {
        logger.error('Failed to migrate customers!', error.message);
        return { completed: false, idMap };
    }
}

async function migrateLicenseKeys(
    polar: Polar,
    client: any,
    organization_id: string,
    productIdMap: Map<string, string>,
    customerIdMap: Map<string, string>,
    benefitToProductMap: Map<string, string>
): Promise<boolean> {
    logger.log('\n=== Starting License Keys Migration ===');

    try {
        logger.log('Fetching license keys from Polar.sh...');
        const allKeys: any[] = [];
        let page = 1;
        let hasMore = true;
        while (hasMore) {
            await delay(200);
            const response = await retryWithBackoff(
                () => polar.licenseKeys.list({ organizationId: organization_id, page, limit: 100 }),
                { label: 'polar.licenseKeys.list' }
            );
            if (response.result?.items?.length) {
                allKeys.push(...response.result.items);
            }
            const pagination = response.result?.pagination;
            hasMore = pagination ? page < pagination.maxPage : false;
            page++;
        }

        if (allKeys.length === 0) {
            logger.log('No license keys found in Polar.sh. Skipping license keys migration.');
            return false;
        }

        logger.log(`Found ${allKeys.length} license keys to process`);

        const licenseKeysToMigrate: LicenseKeyToMigrate[] = [];
        let skippedCount = 0;

        for (const key of allKeys) {
            if (key.status === 'revoked') {
                logger.log(`Skipping ${key.status} license key: ${key.id}`);
                skippedCount++;
                continue;
            }

            const polarProductId = benefitToProductMap.get(key.benefitId);
            if (!polarProductId) {
                logger.warn(`License key ${key.id}: cannot resolve benefit ${key.benefitId} to a product. Skipping.`);
                skippedCount++;
                continue;
            }

            const dodoProductId = productIdMap.get(polarProductId);
            if (!dodoProductId) {
                logger.warn(`License key ${key.id}: no matching Dodo product for Polar product ${polarProductId}. Skipping.`);
                skippedCount++;
                continue;
            }

            const dodoCustomerId = customerIdMap.get(key.customerId);
            if (!dodoCustomerId) {
                logger.warn(`License key ${key.id}: no matching Dodo customer for Polar customer ${key.customerId}. Skipping.`);
                skippedCount++;
                continue;
            }

            licenseKeysToMigrate.push({
                key: key.key,
                dodo_customer_id: dodoCustomerId,
                dodo_product_id: dodoProductId,
                activations_limit: key.limitActivations ?? null,
                expires_at: key.expiresAt ?? null,
                disabled: key.status === 'disabled',
                source_key_id: key.id,
                display_key: `****${key.key.slice(-6)}`,
                product_name: 'Product ' + polarProductId,
                customer_email: key.customer?.email || 'Unknown'
            });
        }

        if (licenseKeysToMigrate.length === 0) {
            logger.log('No valid license keys found to migrate.');
            return false;
        }

        logger.log('\n[PREVIEW] License keys to be migrated:');
        logger.log('=====================================');
        licenseKeysToMigrate.forEach((lk, index) => {
            const limit = lk.activations_limit !== null ? `${lk.activations_limit} activations` : 'Unlimited';
            const expiry = lk.expires_at ? new Date(lk.expires_at).toLocaleDateString() : 'Never';
            logger.log(`${index + 1}. ${lk.display_key} - ${lk.customer_email} - ${limit} - Expires: ${expiry}`);
        });
        if (skippedCount > 0) {
            logger.warn(`${skippedCount} license keys were skipped (revoked/unmapped)`);
        }
        logger.log('=====================================');

        let shouldProceed = 'yes';
        if (process.stdin.isTTY) {
            const { select } = await import('@inquirer/prompts');
            shouldProceed = await select({
                message: `Proceed with migrating ${licenseKeysToMigrate.length} license keys to Dodo Payments?`,
                choices: [
                    { name: 'Yes', value: 'yes' },
                    { name: 'No', value: 'no' }
                ]
            });
        } else {
            logger.log('Non-interactive mode: proceeding with license keys migration automatically');
        }

        if (shouldProceed !== 'yes') {
            logger.log('License keys migration cancelled by user.');
            return false;
        }

        let successCount = 0;
        let errorCount = 0;
        let duplicateCount = 0;

        for (const lk of licenseKeysToMigrate) {
            try {
                const created = await client.licenseKeys.create({
                    key: lk.key,
                    customer_id: lk.dodo_customer_id,
                    product_id: lk.dodo_product_id,
                    activations_limit: lk.activations_limit,
                    expires_at: lk.expires_at,
                });
                if (lk.disabled) {
                    try {
                        await retryWithBackoff(() => client.licenseKeys.update(created.id, { disabled: true }), { label: 'disable license key' });
                    } catch (disableError: any) {
                        logger.error(`License key ${lk.display_key} was created (Dodo ID: ${created.id}) but could NOT be disabled: ${disableError.message}. It is currently active - disable it manually.`);
                        errorCount++;
                        continue;
                    }
                }
                logger.success(`Migrated license key: ${lk.display_key}${lk.disabled ? ' (disabled)' : ''} (Dodo ID: ${created.id})`);
                successCount++;
            } catch (error: any) {
                if (error.status === 409) {
                    // An earlier run may have created a disabled key and stopped before disabling it, so make sure it is disabled
                    if (lk.disabled) {
                        try {
                            await ensureLicenseKeyDisabled(client, lk.key, lk.dodo_product_id);
                        } catch (disableError: any) {
                            logger.error(`License key ${lk.display_key} already exists in Dodo but could NOT be confirmed disabled: ${disableError.message}. It may be active - disable it manually.`);
                            errorCount++;
                            continue;
                        }
                    }
                    logger.warn(`License key ${lk.display_key} already exists in Dodo. Skipping.`);
                    duplicateCount++;
                } else {
                    logger.error(`Failed to migrate license key ${lk.display_key}: ${error.message}`);
                    errorCount++;
                }
            }
        }

        logger.log('\n=== License Keys Migration Complete ===');
        logger.log(`Successfully migrated: ${successCount} license keys`);
        if (duplicateCount > 0) {
            logger.log(`Duplicates skipped: ${duplicateCount}`);
        }
        if (errorCount > 0) {
            logger.warn(`Errors encountered: ${errorCount}`);
        }
        return successCount > 0 || duplicateCount > 0;
    } catch (error: any) {
        logger.error('Failed to migrate license keys!', error.message);
        return false;
    }
}

/**
 * Finds an existing Dodo license key by its key string within a product and disables it if it is still active.
 * Throws if the key cannot be found, so the caller never reports it as done.
 */
async function ensureLicenseKeyDisabled(client: DodoPayments, key: string, productId: string): Promise<void> {
    let page = await client.licenseKeys.list({ product_id: productId, page_number: 0, page_size: 100 });
    while (true) {
        const existing = page.items.find((candidate) => candidate.key === key);
        if (existing) {
            if (existing.status !== 'disabled') {
                await retryWithBackoff(() => client.licenseKeys.update(existing.id, { disabled: true }), { label: 'disable license key' });
            }
            return;
        }
        if (!page.hasNextPage()) break;
        page = await page.getNextPage();
    }
    throw new Error('the existing key could not be found in Dodo Payments');
}
