/**
 * Dodo Payments side of the E2E: a test_mode client, the dedicated "dodo-migrate-e2e" brand, RUN-filtered snapshots of
 * what the CLI created, and cleanup. Every list call pages from page_number 0 (see src/utils/dodo.ts).
 */
import DodoPayments from 'dodopayments';
import type { ProductListResponse } from 'dodopayments/resources/products/products';
import type { Discount } from 'dodopayments/resources/discounts';
import type { Customer } from 'dodopayments/resources/customers/customers';
import type { LicenseKey } from 'dodopayments/resources/license-keys';
import { envKey } from './env';

export const E2E_BRAND_NAME = 'dodo-migrate-e2e';

let cached: DodoPayments | undefined;
/** Always test_mode: the E2E never talks to live Dodo. */
export function dodo(): DodoPayments {
    cached ??= new DodoPayments({ bearerToken: envKey('DODO_KEY'), environment: 'test_mode' });
    return cached;
}

type Page<T> = { items: T[]; hasNextPage(): boolean; getNextPage(): Promise<Page<T>> };

async function collect<T>(first: Promise<Page<T>>): Promise<T[]> {
    const items: T[] = [];
    let page = await first;
    while (true) {
        items.push(...page.items);
        if (!page.hasNextPage()) return items;
        page = await page.getNextPage();
    }
}

const brandState = globalThis as typeof globalThis & { __e2eBrand?: Promise<string> };

async function findOrCreateBrand(): Promise<string> {
    const brands = await dodo().brands.list();
    const existing = brands.items.find((brand) => brand.name === E2E_BRAND_NAME);
    if (existing) return existing.brand_id;
    try {
        const created = await dodo().brands.create({
            name: E2E_BRAND_NAME,
            description: 'dodo-migrate live sandbox E2E (safe to archive)',
            statement_descriptor: 'DODOMIGRATE',
            url: 'https://github.com/dodopayments/dodo-migrate',
        });
        return created.brand_id;
    } catch (error: any) {
        console.error(`E2E ABORT: could not create the Dodo brand "${E2E_BRAND_NAME}" (${error?.status} ${error?.message}); refusing to write into another brand`);
        process.exit(1);
    }
}

/** The brand id of "dodo-migrate-e2e" (created once if missing; the run aborts if that fails). */
export function e2eBrandId(): Promise<string> {
    brandState.__e2eBrand ??= findOrCreateBrand();
    return brandState.__e2eBrand;
}

export const listProducts = (brandId: string): Promise<ProductListResponse[]> =>
    collect(dodo().products.list({ brand_id: brandId, page_number: 0, page_size: 100 }) as unknown as Promise<Page<ProductListResponse>>);
export const listDiscounts = (): Promise<Discount[]> =>
    collect(dodo().discounts.list({ page_number: 0, page_size: 100 }) as unknown as Promise<Page<Discount>>);
export const listCustomers = (): Promise<Customer[]> =>
    collect(dodo().customers.list({ page_number: 0, page_size: 100 }) as unknown as Promise<Page<Customer>>);
export const listLicenseKeys = (productId: string): Promise<LicenseKey[]> =>
    collect(dodo().licenseKeys.list({ product_id: productId, page_number: 0, page_size: 100 }) as unknown as Promise<Page<LicenseKey>>);

/** Which Dodo records belong to one provider's E2E run. */
export type RunFilter = {
    /** metadata.migrated_from of the provider */
    migratedFrom: string;
    product: (product: ProductListResponse) => boolean;
    discount: (discount: Discount) => boolean;
    customer: (customer: Customer) => boolean;
};

export type Snapshot = {
    products: ProductListResponse[];
    discounts: Discount[];
    customers: Customer[];
    licenseKeys: LicenseKey[];
    /** Totals across the brand / business, to prove a re-run creates nothing anywhere */
    totals: { brandProducts: number; discounts: number; customers: number; licenseKeys: number };
};

export async function snapshot(brandId: string, filter: RunFilter): Promise<Snapshot> {
    const [brandProducts, discounts, customers] = await Promise.all([listProducts(brandId), listDiscounts(), listCustomers()]);
    const providerProducts = brandProducts.filter((p) => p.metadata?.migrated_from === filter.migratedFrom);
    const keysPerProduct = await Promise.all(providerProducts.map((p) => listLicenseKeys(p.product_id)));
    const products = providerProducts.filter(filter.product);
    const runProductIds = new Set(products.map((p) => p.product_id));
    return {
        products,
        discounts: discounts.filter(filter.discount),
        customers: customers.filter(filter.customer),
        licenseKeys: keysPerProduct.flat().filter((key) => runProductIds.has(key.product_id)),
        totals: {
            brandProducts: brandProducts.length,
            discounts: discounts.length,
            customers: customers.length,
            licenseKeys: keysPerProduct.flat().length,
        },
    };
}

export function counts(snap: Snapshot): Record<string, number> {
    return {
        products: snap.products.length,
        discounts: snap.discounts.length,
        customers: snap.customers.length,
        licenseKeys: snap.licenseKeys.length,
        ...Object.fromEntries(Object.entries(snap.totals).map(([name, value]) => [`total_${name}`, value])),
    };
}

/**
 * Archives every product this provider migrated into the E2E brand (the brand is dedicated to the E2E, so a later run
 * starts from a clean brand) and deletes the run's discounts. Dodo customers and license keys cannot be deleted.
 */
export async function cleanupDodo(brandId: string, filter: RunFilter): Promise<{ archivedProducts: number; deletedDiscounts: number; errors: string[] }> {
    const errors: string[] = [];
    const products = (await listProducts(brandId)).filter((p) => p.metadata?.migrated_from === filter.migratedFrom);
    let archivedProducts = 0;
    for (const product of products) {
        try {
            await dodo().products.archive(product.product_id);
            archivedProducts++;
        } catch (error: any) {
            errors.push(`archive ${product.product_id}: ${error?.message}`);
        }
    }
    let deletedDiscounts = 0;
    for (const discount of (await listDiscounts()).filter(filter.discount)) {
        try {
            await dodo().discounts.delete(discount.discount_id);
            deletedDiscounts++;
        } catch (error: any) {
            errors.push(`delete discount ${discount.code}: ${error?.message}`);
        }
    }
    return { archivedProducts, deletedDiscounts, errors };
}
