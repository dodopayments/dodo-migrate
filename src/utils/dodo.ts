import DodoPayments from 'dodopayments';
import { select, password } from '@inquirer/prompts';
import { logger } from './logger';

export async function getDodoCredentials(argv: any) {
    const DODO_API_KEY = argv['dodo-api-key'] || await password({
        message: 'Enter your Dodo Payments API Key:',
        mask: '*',
        validate: (value) => value ? true : 'API Key is required'
    });

    const MODE = argv['mode'] || await select({
        message: 'Select Dodo Payments environment:',
        choices: [
            { name: 'Test Mode', value: 'test_mode' },
            { name: 'Live Mode', value: 'live_mode' }
        ],
        default: 'test_mode'
    });

    return { apiKey: DODO_API_KEY, mode: MODE };
}

export function setupDodoClient(apiKey: string, mode: 'test_mode' | 'live_mode') {
    return new DodoPayments({
        bearerToken: apiKey,
        environment: mode,
    });
}

export async function selectDodoBrand(client: DodoPayments, argv: any) {
    let brand_id = argv['dodo-brand-id'];
    if (!brand_id) {
        try {
            const brands = await client.brands.list();

            brand_id = await select({
                message: 'Select your Dodo Payments brand:',
                choices: brands.items.map((brand) => ({
                    name: brand.name || 'Unnamed Brand',
                    value: brand.brand_id,
                })),
            });
        } catch (e: any) {
            logger.error("Failed to fetch brands from Dodo Payments!", e);
            process.exit(1);
        }
    }
    return brand_id;
}

/**
 * Maps a source-provider ID stored in product metadata (for example `paddle_price_id`) to the Dodo Payments products
 * that were migrated from it, for every active product of the brand. Used to keep a discount's product restrictions.
 *
 * page_number must start at 0: the Dodo API is zero-based, but the SDK's pagination assumes the first page is 1 when
 * page_number is absent and then requests page_number + 1, which would skip page 1 entirely.
 */
export async function mapMigratedProducts(client: DodoPayments, brandId: string, metadataKey: string): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    let page = await client.products.list({ brand_id: brandId, page_number: 0, page_size: 100 });
    while (true) {
        for (const product of page.items) {
            const sourceId = product.metadata?.[metadataKey];
            if (sourceId === undefined || sourceId === null || sourceId === '') continue;
            const ids = map.get(String(sourceId)) ?? [];
            ids.push(product.product_id);
            map.set(String(sourceId), ids);
        }
        if (!page.hasNextPage()) break;
        page = await page.getNextPage();
    }
    return map;
}

/**
 * The lowercased codes of every discount in Dodo Payments. Codes are unique there and compared case-insensitively,
 * so a code in this set must not be created again. Paginated from page_number 0 (see mapMigratedProducts).
 */
export async function listDiscountCodes(client: DodoPayments): Promise<Set<string>> {
    const codes = new Set<string>();
    let page = await client.discounts.list({ page_number: 0, page_size: 100 });
    while (true) {
        for (const discount of page.items) codes.add(discount.code.toLowerCase());
        if (!page.hasNextPage()) break;
        page = await page.getNextPage();
    }
    return codes;
}

/**
 * Every Dodo Payments customer ID, keyed by lowercased email (the first customer with each email wins), so customers
 * that already exist are not created again. Paginated from page_number 0 (see mapMigratedProducts).
 */
export async function mapCustomersByEmail(client: DodoPayments): Promise<Map<string, string>> {
    const customers = new Map<string, string>();
    let page = await client.customers.list({ page_number: 0, page_size: 100 });
    while (true) {
        for (const customer of page.items) {
            const email = customer.email?.trim().toLowerCase();
            if (email && !customers.has(email)) customers.set(email, customer.customer_id);
        }
        if (!page.hasNextPage()) break;
        page = await page.getNextPage();
    }
    return customers;
}
