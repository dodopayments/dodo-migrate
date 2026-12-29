import DodoPayments from 'dodopayments';
import { password, select, checkbox } from '@inquirer/prompts';
import type { ProductCreateParams, ProductListResponse } from 'dodopayments/resources/products';
import type { DiscountCreateParams } from 'dodopayments/resources/discounts';
import { logger } from '../../utils/logger';
import { delay, describeDiscountValue, flatDiscount, remainingUses, retryWithBackoff, type FlatCurrencyOption } from '../../utils/common';
import { getDodoCredentials, setupDodoClient, selectDodoBrand } from '../../utils/dodo';

const GUMROAD_API = 'https://api.gumroad.com/v2';
const DODO_PAGE_SIZE = 100;

// Gumroad membership billing periods (BasePrice::Recurrence in Gumroad) mapped to Dodo Payments billing frequencies
const RECURRENCES: Record<string, { count: number; interval: 'Month' | 'Year'; label: string }> = {
    monthly: { count: 1, interval: 'Month', label: 'Monthly' },
    quarterly: { count: 3, interval: 'Month', label: 'Quarterly' },
    biannually: { count: 6, interval: 'Month', label: 'Every 6 months' },
    yearly: { count: 1, interval: 'Year', label: 'Yearly' },
    every_two_years: { count: 2, interval: 'Year', label: 'Every 2 years' }
};

// The API does not return variant option IDs, so options are identified by name (unique within their category)
type GumroadVariantOption = {
    name: string;
    price_difference: number | null;
    is_pay_what_you_want: boolean;
    recurrence_prices: Record<string, { price_cents: number }> | null;
};

type GumroadProduct = {
    id: string;
    name: string;
    description: string | null;
    price: number;
    currency: string;
    customizable_price: boolean | null;
    published: boolean;
    deleted: boolean;
    is_tiered_membership: boolean;
    recurrences: string[] | null;
    subscription_duration: string | null;
    variants: { title: string; options: GumroadVariantOption[] }[];
};

type GumroadOfferCode = {
    id: string;
    name: string;
    percent_off?: number;
    amount_cents?: number;
    max_purchase_count: number | null;
    /** Uses already redeemed */
    times_used?: number;
    universal: boolean;
    valid_at: string | null;
    expires_at: string | null;
};

type GumroadSale = {
    id: string;
    email: string | null;
    purchase_email?: string | null;
    full_name: string | null;
    product_id: string;
    product_name: string;
    variants?: Record<string, string> | null;
    subscription_duration?: string | null;
    license_key?: string;
    license_disabled?: boolean;
};

// One Dodo product to create, plus the key that identifies it across runs
type PlannedProduct = { gumroadKey: string; gumroadProductId: string; data: ProductCreateParams; label: string };

/**
 * Calls the Gumroad API and returns the parsed body. Gumroad answers with `{ success: false, message }` on errors.
 */
async function gumroadGet(path: string, token: string, params: Record<string, string> = {}): Promise<any> {
    const url = new URL(`${GUMROAD_API}${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    return retryWithBackoff(async () => {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const body: any = await response.json().catch(() => null);
        if (!response.ok || !body?.success) {
            const error: any = new Error(`Gumroad API ${path} failed (${response.status}): ${body?.message ?? response.statusText}`);
            error.status = response.status;
            error.headers = Object.fromEntries(response.headers.entries());
            throw error;
        }
        return body;
    }, { label: `Gumroad ${path}` });
}

/**
 * Collects every page of a Gumroad list endpoint. Gumroad paginates with `next_page_key`
 * (products come back only 10 per page, sales 100 per page).
 */
async function listAllGumroad<T>(path: string, key: string, token: string, params: Record<string, string> = {}): Promise<T[]> {
    const items: T[] = [];
    let pageKey: string | undefined;
    do {
        const body = await gumroadGet(path, token, pageKey ? { ...params, page_key: pageKey } : params);
        items.push(...(body[key] ?? []));
        pageKey = body.next_page_key;
        if (pageKey) await delay(100);
    } while (pageKey);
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

/**
 * Finds the Dodo products that this migrator already created, keyed by `metadata.gumroad_key`.
 */
async function fetchMigratedDodoProducts(client: DodoPayments, brandId: string): Promise<Map<string, ProductListResponse>> {
    const migrated = new Map<string, ProductListResponse>();
    for (const product of await listAllDodo(client.products.list({ brand_id: brandId, page_number: 0, page_size: DODO_PAGE_SIZE }))) {
        const key = product.metadata?.gumroad_key;
        if (key && !migrated.has(String(key))) migrated.set(String(key), product);
    }
    return migrated;
}

/** Gumroad descriptions are HTML; Dodo descriptions are plain text. */
function toPlainText(html: string | null): string {
    if (!html) return '';
    let text = html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n');
    // Strip tags until none are left, so nested fragments such as "<scr<script>ipt>" cannot leave a tag behind
    let previous;
    do {
        previous = text;
        text = text.replace(/<[^>]*>/g, '');
    } while (text !== previous);
    return text
        .replace(/[<>]/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        // &amp; last, so "&amp;lt;" becomes the literal "&lt;" instead of being decoded twice
        .replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** A key that identifies one Dodo product built from a Gumroad product, variant option (by name), and billing period. */
function gumroadKey(productId: string, variantName?: string, recurrence?: string): string {
    return [productId, variantName ?? '', recurrence ?? ''].join(':');
}

function recurringPrice(currency: string, priceCents: number, recurrence: string): ProductCreateParams['price'] {
    const r = RECURRENCES[recurrence];
    return {
        type: 'recurring_price',
        currency: currency.toUpperCase() as any,
        price: priceCents,
        discount: 0,
        purchasing_power_parity: false,
        // Charge once per Gumroad billing period
        payment_frequency_count: r.count,
        payment_frequency_interval: r.interval,
        // Renew until cancelled: Dodo's recommended maximum subscription length of 20 years
        subscription_period_count: 20,
        subscription_period_interval: 'Year'
    };
}

function oneTimePrice(currency: string, priceCents: number, payWhatYouWant: boolean): ProductCreateParams['price'] {
    return {
        type: 'one_time_price',
        currency: currency.toUpperCase() as any,
        // For pay-what-you-want products Gumroad's price is the minimum the buyer must pay
        price: priceCents,
        discount: 0,
        purchasing_power_parity: false,
        pay_what_you_want: payWhatYouWant
    };
}

/**
 * Turns one Gumroad product into the Dodo products it needs:
 * - Membership: one subscription product per tier and billing period (e.g. "Pro - Yearly")
 * - Legacy recurring product: one subscription product at its billing period
 * - Product with variants: one product per variant option, priced at base price + price difference
 * - Otherwise: a single one-time product
 */
function planProducts(product: GumroadProduct, brandId: string): { planned: PlannedProduct[]; warnings: string[] } {
    const planned: PlannedProduct[] = [];
    const warnings: string[] = [];
    const description = toPlainText(product.description);
    const base = {
        description,
        tax_category: 'digital_products' as const,
        brand_id: brandId
    };
    const metadata = (key: string) => ({ gumroad_product_id: product.id, gumroad_key: key, migrated_from: 'gumroad' });
    const options = product.variants?.[0]?.options ?? [];

    if (product.is_tiered_membership) {
        // Tiers are the options of the product's first variant category
        for (const tier of options) {
            for (const [recurrence, value] of Object.entries(tier.recurrence_prices ?? {})) {
                if (!RECURRENCES[recurrence]) {
                    warnings.push(`Skipping tier "${tier.name}" of "${product.name}" - unsupported billing period "${recurrence}"`);
                    continue;
                }
                if (tier.is_pay_what_you_want) {
                    warnings.push(`Tier "${tier.name}" of "${product.name}" is pay-what-you-want; migrated at its minimum price`);
                }
                const key = gumroadKey(product.id, tier.name, recurrence);
                const name = options.length > 1 ? `${product.name} - ${tier.name} (${RECURRENCES[recurrence].label})` : `${product.name} (${RECURRENCES[recurrence].label})`;
                planned.push({
                    gumroadKey: key,
                    gumroadProductId: product.id,
                    label: `${name} - ${product.currency.toUpperCase()} ${(value.price_cents / 100).toFixed(2)}`,
                    data: { ...base, name, price: recurringPrice(product.currency, value.price_cents, recurrence), metadata: metadata(key) }
                });
            }
        }
        if (planned.length === 0 && warnings.length === 0) {
            warnings.push(`Skipping membership "${product.name}" - it has no tiers with prices`);
        }
        return { planned, warnings };
    }

    if (product.subscription_duration) {
        // Older Gumroad subscription products are not tiered; their billing period is subscription_duration
        if (!RECURRENCES[product.subscription_duration]) {
            warnings.push(`Skipping "${product.name}" - unsupported billing period "${product.subscription_duration}"`);
            return { planned, warnings };
        }
        const key = gumroadKey(product.id, undefined, product.subscription_duration);
        const name = `${product.name} (${RECURRENCES[product.subscription_duration].label})`;
        planned.push({
            gumroadKey: key,
            gumroadProductId: product.id,
            label: `${name} - ${product.currency.toUpperCase()} ${(product.price / 100).toFixed(2)}`,
            data: { ...base, name, price: recurringPrice(product.currency, product.price, product.subscription_duration), metadata: metadata(key) }
        });
        return { planned, warnings };
    }

    if (product.variants?.length > 1) {
        warnings.push(`"${product.name}" has ${product.variants.length} variant categories; only the first ("${product.variants[0].title}") is migrated`);
    }

    const variantsToCreate = options.length > 0 ? options : [null];
    for (const option of variantsToCreate) {
        const priceCents = product.price + (option?.price_difference ?? 0);
        const payWhatYouWant = Boolean(product.customizable_price || option?.is_pay_what_you_want);
        const key = gumroadKey(product.id, option?.name);
        const name = option ? `${product.name} - ${option.name}` : product.name;
        planned.push({
            gumroadKey: key,
            gumroadProductId: product.id,
            label: `${name} - ${product.currency.toUpperCase()} ${(priceCents / 100).toFixed(2)}${payWhatYouWant ? ' (pay what you want)' : ''}`,
            data: { ...base, name, price: oneTimePrice(product.currency, priceCents, payWhatYouWant), metadata: metadata(key) }
        });
    }
    return { planned, warnings };
}

async function confirm(message: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        logger.log('Non-interactive mode: proceeding automatically');
        return true;
    }
    const answer = await select({
        message,
        choices: [
            { name: 'Yes', value: 'yes' },
            { name: 'No', value: 'no' }
        ]
    });
    return answer === 'yes';
}

export default {
    command: 'gumroad [arguments]',
    describe: 'Migrate from Gumroad to Dodo Payments',
    builder: (yargs: any) => {
        return yargs
            .option('provider-api-key', {
                describe: 'Gumroad access token',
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
                demandOption: false
            });
    },
    handler: async (argv: any) => {
        const GUMROAD_TOKEN = argv['provider-api-key'] || (await password({
            message: 'Enter your Gumroad access token:',
            mask: '*',
            validate: (value: string) => value ? true : 'Access token is required'
        })).trim();

        const { apiKey: DODO_API_KEY, mode: MODE } = await getDodoCredentials(argv);

        try {
            const { user } = await gumroadGet('/user', GUMROAD_TOKEN);
            logger.log(`Successfully connected to Gumroad as ${user?.name || user?.email || 'your account'}`);
        } catch (error: any) {
            logger.error('Failed to connect to Gumroad!', error.message);
            process.exit(1);
        }

        const client = setupDodoClient(DODO_API_KEY, MODE);
        const brand_id = await selectDodoBrand(client, argv);

        let migrateTypes: string[];
        if (argv['migrate-types']) {
            migrateTypes = argv['migrate-types'].split(',').map((type: string) => type.trim());
        } else {
            migrateTypes = await checkbox({
                message: 'Select what you want to migrate:',
                choices: [
                    { name: 'Products', value: 'products', checked: true },
                    { name: 'Discount codes', value: 'discounts', checked: true },
                    { name: 'Customers', value: 'customers', checked: true },
                    { name: 'License keys', value: 'license_keys', checked: true }
                ],
                required: true
            });
        }
        logger.log(`Will migrate: ${migrateTypes.join(', ')}`);

        // Products are needed by every other step (discount restrictions, license keys), so they are always listed
        const gumroadProducts = (await listAllGumroad<GumroadProduct>('/products', 'products', GUMROAD_TOKEN)).filter((p) => !p.deleted);
        logger.log(`Found ${gumroadProducts.length} products in Gumroad`);

        if (migrateTypes.includes('products')) {
            await migrateProducts(client, brand_id, gumroadProducts);
        }

        // Re-read after creating products, so later steps see this run's products as well as earlier runs'
        const migratedProducts = await fetchMigratedDodoProducts(client, brand_id);

        if (migrateTypes.includes('discounts')) {
            await migrateDiscounts(client, GUMROAD_TOKEN, gumroadProducts, migratedProducts);
        }

        let sales: GumroadSale[] = [];
        if (migrateTypes.includes('customers') || migrateTypes.includes('license_keys')) {
            sales = await listAllGumroad<GumroadSale>('/sales', 'sales', GUMROAD_TOKEN);
            logger.log(`\nFound ${sales.length} sales in Gumroad`);
        }

        if (migrateTypes.includes('customers')) {
            await migrateCustomers(client, sales);
        }

        if (migrateTypes.includes('license_keys')) {
            await migrateLicenseKeys(client, sales, gumroadProducts, migratedProducts);
        }

        logger.success('\nGumroad migration finished.');
    }
};

async function migrateProducts(client: DodoPayments, brandId: string, gumroadProducts: GumroadProduct[]): Promise<void> {
    logger.log('\nStarting products migration...');

    const alreadyMigrated = await fetchMigratedDodoProducts(client, brandId);
    const toCreate: PlannedProduct[] = [];
    let alreadyMigratedCount = 0;

    for (const product of gumroadProducts) {
        const { planned, warnings } = planProducts(product, brandId);
        warnings.forEach((warning) => logger.warn(warning));
        for (const item of planned) {
            if (alreadyMigrated.has(item.gumroadKey)) {
                alreadyMigratedCount++;
                continue;
            }
            toCreate.push(item);
        }
    }

    if (alreadyMigratedCount > 0) {
        logger.log(`${alreadyMigratedCount} product(s) were already migrated by an earlier run and will be skipped`);
    }
    if (toCreate.length === 0) {
        logger.log('No products to migrate');
        return;
    }

    logger.log('\nThese are the products to be migrated:');
    toCreate.forEach((item, index) => logger.log(`${index + 1}. ${item.label}`));

    if (!await confirm('Proceed to create these products in Dodo Payments?')) {
        logger.log('Products migration skipped by user');
        return;
    }

    let created = 0;
    for (const item of toCreate) {
        try {
            const product = await retryWithBackoff(() => client.products.create(item.data), { label: `create product ${item.data.name}` });
            logger.success(`Migration for product: ${product.name} completed (Dodo Payments product ID: ${product.product_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate product: ${item.data.name} - ${error.message}`);
        }
    }
    logger.success(`Products migration completed: ${created} of ${toCreate.length} created`);
}

async function migrateDiscounts(
    client: DodoPayments,
    token: string,
    gumroadProducts: GumroadProduct[],
    migratedProducts: Map<string, ProductListResponse>
): Promise<void> {
    logger.log('\nStarting discount codes migration...');

    // Gumroad only reports which products a code applies to when codes are listed per product.
    // The per-product list also includes universal codes, so codes are merged by ID.
    const codes = new Map<string, { code: GumroadOfferCode; productIds: Set<string> }>();
    for (const product of gumroadProducts) {
        const { offer_codes } = await gumroadGet(`/products/${product.id}/offer_codes`, token);
        for (const code of (offer_codes ?? []) as GumroadOfferCode[]) {
            const entry = codes.get(code.id) ?? { code, productIds: new Set<string>() };
            entry.productIds.add(product.id);
            codes.set(code.id, entry);
        }
        await delay(100);
    }
    logger.log(`Found ${codes.size} discount codes in Gumroad`);

    const existingCodes = new Set(
        (await listAllDodo(client.discounts.list({ page_number: 0, page_size: DODO_PAGE_SIZE })))
            .map((discount) => discount.code.toLowerCase())
    );

    const dodoIdsForGumroadProduct = (gumroadProductId: string) =>
        [...migratedProducts.values()]
            .filter((product) => product.metadata?.gumroad_product_id === gumroadProductId)
            .map((product) => product.product_id);

    const toCreate: DiscountCreateParams[] = [];
    let alreadyMigratedCount = 0;

    for (const { code, productIds } of codes.values()) {
        if (existingCodes.has(code.name.toLowerCase())) {
            alreadyMigratedCount++;
            continue;
        }
        if (code.expires_at && new Date(code.expires_at) < new Date()) {
            logger.log(`Skipping expired discount code: ${code.name}`);
            continue;
        }
        // Percentage codes become basis points. A fixed amount (amount_cents) becomes a Dodo flat discount in the currency
        // of the products the code belongs to.
        let value: { type: 'percentage' | 'flat'; amount: number; currency_options?: FlatCurrencyOption[] };
        if (code.percent_off !== undefined) {
            if (code.percent_off <= 0) {
                // Dodo requires a discount of at least 1 basis point
                logger.warn(`Skipping discount code ${code.name} - it gives a 0% discount`);
                continue;
            }
            // Dodo expects basis points: 15% -> 1500
            value = { type: 'percentage', amount: Math.round(code.percent_off * 100) };
        } else {
            const currencies = [...new Set(gumroadProducts.filter((p) => productIds.has(p.id)).map((p) => p.currency.toUpperCase()))];
            if (currencies.length > 1) {
                logger.warn(`Skipping discount code ${code.name} - it is a fixed amount on products in different currencies (${currencies.join(', ')}); recreate it manually in Dodo Payments`);
                continue;
            }
            const flat = flatDiscount(code.amount_cents, currencies[0]);
            if (!flat) {
                logger.warn(`Skipping discount code ${code.name} - it gives no discount (${code.amount_cents ?? 0} cents off)`);
                continue;
            }
            value = flat;
        }

        // Universal codes apply to every product; others are restricted to the Dodo products made from their Gumroad products
        let restrictedTo: string[] | null = null;
        if (!code.universal) {
            restrictedTo = [...productIds].flatMap(dodoIdsForGumroadProduct);
            if (restrictedTo.length === 0) {
                logger.warn(`Skipping discount code ${code.name} - none of its products have been migrated to Dodo Payments yet. Migrate products first.`);
                continue;
            }
        }

        const usageLimit = remainingUses(code.max_purchase_count || null, code.times_used);
        if (usageLimit !== null && usageLimit <= 0) {
            logger.warn(`Skipping discount code ${code.name} - all ${code.max_purchase_count} of its uses have been redeemed`);
            continue;
        }

        toCreate.push({
            code: code.name,
            name: code.name,
            ...value,
            usage_limit: usageLimit,
            starts_at: code.valid_at,
            expires_at: code.expires_at,
            restricted_to: restrictedTo,
            metadata: { gumroad_offer_code_id: code.id, migrated_from: 'gumroad' }
        });
    }

    if (alreadyMigratedCount > 0) {
        logger.log(`${alreadyMigratedCount} discount code(s) already exist in Dodo Payments and will be skipped`);
    }
    if (toCreate.length === 0) {
        logger.log('No discount codes to migrate');
        return;
    }

    logger.log('\nThese are the discount codes to be migrated:');
    toCreate.forEach((discount, index) => {
        const scope = discount.restricted_to ? `${discount.restricted_to.length} product(s)` : 'all products';
        logger.log(`${index + 1}. ${discount.code} - ${describeDiscountValue(discount)}${discount.type === 'flat' ? '' : ' off'} (${scope})`);
    });

    if (!await confirm('Proceed to create these discount codes in Dodo Payments?')) {
        logger.log('Discount codes migration skipped by user');
        return;
    }

    let created = 0;
    for (const discount of toCreate) {
        try {
            const result = await retryWithBackoff(() => client.discounts.create(discount), { label: `create discount ${discount.code}` });
            logger.success(`Migration for discount code: ${result.code} completed (Dodo Payments discount ID: ${result.discount_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate discount code: ${discount.code} - ${error.message}`);
        }
    }
    logger.success(`Discount codes migration completed: ${created} of ${toCreate.length} created`);
}

/** The buyer's email on a sale (`purchase_email` is the address used at checkout). */
function saleEmail(sale: GumroadSale): string | null {
    return (sale.email || sale.purchase_email || '').trim() || null;
}

async function migrateCustomers(client: DodoPayments, sales: GumroadSale[]): Promise<void> {
    logger.log('\nStarting customers migration...');

    // Gumroad has no customer objects; every buyer email on a sale is a customer
    const buyers = new Map<string, { email: string; name: string }>();
    for (const sale of sales) {
        const email = saleEmail(sale);
        if (!email) continue;
        const key = email.toLowerCase();
        const existing = buyers.get(key);
        if (!existing || (!existing.name && sale.full_name)) {
            buyers.set(key, { email, name: sale.full_name?.trim() || '' });
        }
    }
    logger.log(`Found ${buyers.size} unique customers in Gumroad sales`);

    const dodoEmails = new Set<string>();
    for (const customer of await listAllDodo(client.customers.list({ page_number: 0, page_size: DODO_PAGE_SIZE }))) {
        const email = customer.email?.trim().toLowerCase();
        if (email) dodoEmails.add(email);
    }

    const toCreate = [...buyers.entries()].filter(([key]) => !dodoEmails.has(key)).map(([, buyer]) => buyer);
    const alreadyMigratedCount = buyers.size - toCreate.length;
    if (alreadyMigratedCount > 0) {
        logger.log(`${alreadyMigratedCount} customer(s) already exist in Dodo Payments (matched by email) and will be skipped`);
    }
    if (toCreate.length === 0) {
        logger.log('No customers to migrate');
        return;
    }

    logger.log('\nThese are the customers to be migrated:');
    toCreate.forEach((buyer, index) => logger.log(`${index + 1}. ${buyer.name || 'Unnamed'} (${buyer.email})`));

    if (!await confirm('Proceed to create these customers in Dodo Payments?')) {
        logger.log('Customers migration skipped by user');
        return;
    }

    let created = 0;
    for (const buyer of toCreate) {
        try {
            const customer = await retryWithBackoff(
                () => client.customers.create({ email: buyer.email, name: buyer.name || buyer.email, metadata: { migrated_from: 'gumroad' } }),
                { label: `create customer ${buyer.email}` }
            );
            logger.success(`Migration for customer: ${customer.email} completed (Dodo Payments customer ID: ${customer.customer_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate customer: ${buyer.email} - ${error.message}`);
        }
    }
    logger.success(`Customers migration completed: ${created} of ${toCreate.length} created`);
}

/**
 * Finds the exact Dodo product a sale's license key belongs to: the one made from the sale's Gumroad product,
 * purchased variant option, and billing period. Returns null when that exact product was not migrated, rather than
 * falling back to another product of the same Gumroad product (e.g. a yearly key must never land on the monthly plan).
 */
function dodoProductForSale(sale: GumroadSale, gumroadProduct: GumroadProduct | undefined, migratedProducts: Map<string, ProductListResponse>): ProductListResponse | null {
    if (!gumroadProduct) return null;

    // Sale variants come back as { "Category title": "Option name" }
    const category = gumroadProduct.variants?.[0];
    const chosenOptionName = category && sale.variants && typeof sale.variants === 'object' ? sale.variants[category.title] : undefined;
    const option = category?.options.find((o) => o.name === chosenOptionName);
    const recurrence = gumroadProduct.is_tiered_membership || gumroadProduct.subscription_duration
        ? (sale.subscription_duration ?? gumroadProduct.subscription_duration ?? undefined)
        : undefined;

    const key = gumroadKey(sale.product_id, option?.name, recurrence ?? undefined);
    return migratedProducts.get(key) ?? null;
}

/**
 * Finds an existing Dodo license key by its key string within a product and disables it if it is still active.
 * Throws if the key cannot be found, so the caller never reports it as done.
 */
async function ensureLicenseKeyDisabled(client: DodoPayments, key: string, productId: string): Promise<void> {
    const keys = await listAllDodo(client.licenseKeys.list({ product_id: productId, page_number: 0, page_size: DODO_PAGE_SIZE }));
    const existing = keys.find((candidate) => candidate.key === key);
    if (!existing) throw new Error('the existing key could not be found in Dodo Payments');
    if (existing.status !== 'disabled') {
        await retryWithBackoff(() => client.licenseKeys.update(existing.id, { disabled: true }), { label: 'disable license key' });
    }
}

async function migrateLicenseKeys(
    client: DodoPayments,
    sales: GumroadSale[],
    gumroadProducts: GumroadProduct[],
    migratedProducts: Map<string, ProductListResponse>
): Promise<void> {
    logger.log('\nStarting license keys migration...');

    const salesWithKeys = sales.filter((sale) => sale.license_key);
    logger.log(`Found ${salesWithKeys.length} license keys in Gumroad sales`);
    if (salesWithKeys.length === 0) return;

    const customerIdByEmail = new Map<string, string>();
    for (const customer of await listAllDodo(client.customers.list({ page_number: 0, page_size: DODO_PAGE_SIZE }))) {
        const email = customer.email?.trim().toLowerCase();
        if (email && !customerIdByEmail.has(email)) customerIdByEmail.set(email, customer.customer_id);
    }
    const productsById = new Map(gumroadProducts.map((p) => [p.id, p]));

    const toCreate: { key: string; disabled: boolean; customerId: string; product: ProductListResponse; label: string }[] = [];
    let missingCustomer = 0;
    let missingProduct = 0;
    for (const sale of salesWithKeys) {
        const email = saleEmail(sale)?.toLowerCase();
        const customerId = email ? customerIdByEmail.get(email) : undefined;
        if (!customerId) {
            missingCustomer++;
            continue;
        }
        const product = dodoProductForSale(sale, productsById.get(sale.product_id), migratedProducts);
        if (!product) {
            missingProduct++;
            continue;
        }
        toCreate.push({
            key: sale.license_key!,
            disabled: Boolean(sale.license_disabled),
            customerId,
            product,
            label: `${sale.license_key!.slice(0, 8)}... for ${email} (${product.name})${sale.license_disabled ? ' - disabled' : ''}`
        });
    }

    if (missingCustomer > 0) {
        logger.warn(`${missingCustomer} license key(s) skipped - their buyer is not a Dodo Payments customer yet. Migrate customers first.`);
    }
    if (missingProduct > 0) {
        logger.warn(`${missingProduct} license key(s) skipped - the exact product they were sold with (variant and billing period) has not been migrated to Dodo Payments. Migrate products first.`);
    }
    if (toCreate.length === 0) {
        logger.log('No license keys to migrate');
        return;
    }

    logger.log('\nThese are the license keys to be migrated:');
    toCreate.forEach((lk, index) => logger.log(`${index + 1}. ${lk.label}`));

    if (!await confirm('Proceed to create these license keys in Dodo Payments?')) {
        logger.log('License keys migration skipped by user');
        return;
    }

    let created = 0;
    let alreadyExisted = 0;
    const licenseEnabled = new Set<string>();
    for (const lk of toCreate) {
        try {
            // Dodo only accepts license keys for products that have license keys enabled.
            // Gumroad's API does not say whether a product is licensed, so this is switched on when its first key arrives.
            if (!licenseEnabled.has(lk.product.product_id)) {
                const full = await client.products.retrieve(lk.product.product_id);
                if (!full.license_key_enabled) {
                    await client.products.update(lk.product.product_id, { license_key_enabled: true });
                    logger.log(`Enabled license keys for product ${lk.product.name}`);
                }
                licenseEnabled.add(lk.product.product_id);
            }

            const result = await retryWithBackoff(() => client.licenseKeys.create({
                key: lk.key,
                customer_id: lk.customerId,
                product_id: lk.product.product_id,
                // Gumroad licenses have no activation limit or expiry of their own
                activations_limit: null,
                expires_at: null
            }), { label: 'create license key' });

            if (lk.disabled) {
                try {
                    await retryWithBackoff(() => client.licenseKeys.update(result.id, { disabled: true }), { label: 'disable license key' });
                } catch (error: any) {
                    // The key now exists and is active in Dodo, so make this impossible to miss
                    logger.error(`License key ${lk.label} was created (ID: ${result.id}) but could NOT be disabled: ${error.message}. It is currently active - disable it manually.`);
                    continue;
                }
            }
            logger.success(`Migrated license key: ${lk.label}`);
            created++;
        } catch (error: any) {
            if (error.status === 409) {
                // Already created by an earlier run. If that run was interrupted before disabling the key, it is still
                // active, so a key that is disabled in Gumroad is never counted as done until it is confirmed disabled.
                if (lk.disabled) {
                    try {
                        await ensureLicenseKeyDisabled(client, lk.key, lk.product.product_id);
                    } catch (disableError: any) {
                        logger.error(`License key ${lk.label} already exists in Dodo but could NOT be confirmed disabled: ${disableError.message}. It may be active - disable it manually.`);
                        continue;
                    }
                }
                alreadyExisted++;
                continue;
            }
            logger.error(`Failed to migrate license key: ${lk.label} - ${error.message}`);
        }
    }
    if (alreadyExisted > 0) {
        logger.log(`${alreadyExisted} license key(s) already existed in Dodo Payments and were skipped`);
    }
    logger.success(`License keys migration completed: ${created} of ${toCreate.length} created`);
}
