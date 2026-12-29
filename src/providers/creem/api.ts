/**
 * Read-only access to the Creem API: base URL selection, `x-api-key` auth, 429 backoff and 1-based pagination.
 */
import { delay, retryWithBackoff } from '../../utils/common';

export const CREEM_BASE_URLS = { test: 'https://test-api.creem.io', live: 'https://api.creem.io' } as const;
export type CreemEnvironment = keyof typeof CREEM_BASE_URLS;

// Creem does not document a maximum page size; 50 keeps every page well below any plausible limit
const PAGE_SIZE = 50;

export type CreemLicenseFeature = {
    type: 'licenseKey';
    license_key?: { activation_limit: number | null; expiry: { interval: string; interval_count: number } | null } | null;
};

export type CreemProduct = {
    id: string;
    name: string;
    description: string | null;
    price: number;
    currency: string;
    billing_type: 'onetime' | 'recurring';
    billing_period: string;
    recurring_interval: string | null;
    recurring_interval_count: number | null;
    trial_period_days: number | null;
    pay_what_you_want: boolean;
    suggested_price: number | null;
    status: string;
    tax_category: string | null;
    features: ({ type: string } | CreemLicenseFeature)[] | null;
};

export type CreemDiscount = {
    id: string;
    status: string;
    name: string | null;
    code: string;
    type: 'percentage' | 'fixed';
    percentage: number | null;
    amount: number | null;
    max_redemptions: number | null;
    /** Uses already redeemed */
    redeem_count?: number | null;
    duration: 'once' | 'forever' | 'repeating';
    duration_in_months: number | null;
    applies_to_products: string[] | null;
    expiry_date: string | null;
};

export type CreemCustomer = { id: string; email: string | null; name: string | null };

export type CreemLicense = {
    id: string;
    product_id: string;
    status: 'inactive' | 'active' | 'disabled' | 'expired';
    key: string;
    activation_limit: number | null;
    expires_at: string | null;
};

type CreemPage<T> = { items: T[]; pagination: { next_page: number | null } };

/** `test` for `creem_test_` keys, otherwise `live`; an explicit `--creem-environment` wins. */
export function resolveCreemEnvironment(apiKey: string, override?: string): CreemEnvironment {
    if (override === 'test' || override === 'live') return override;
    return apiKey.startsWith('creem_test_') ? 'test' : 'live';
}

export class CreemClient {
    readonly baseUrl: string;

    constructor(private readonly apiKey: string, readonly environment: CreemEnvironment) {
        this.baseUrl = CREEM_BASE_URLS[environment];
    }

    private async get<T>(path: string, params: Record<string, string>): Promise<T> {
        const url = new URL(`${this.baseUrl}${path}`);
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
        return retryWithBackoff(async () => {
            const response = await fetch(url, { headers: { 'x-api-key': this.apiKey, accept: 'application/json' } });
            const body: any = await response.json().catch(() => null);
            if (!response.ok) {
                const error: any = new Error(`Creem API ${path} failed (${response.status}): ${body?.message ?? response.statusText}`);
                error.status = response.status;
                error.headers = Object.fromEntries(response.headers.entries());
                throw error;
            }
            return body as T;
        }, { label: `Creem ${path}` });
    }

    /** Every item of a paginated Creem list, following `pagination.next_page` from page 1. */
    async listAll<T>(path: string): Promise<T[]> {
        const items: T[] = [];
        let pageNumber: number | null = 1;
        while (pageNumber !== null) {
            const page: CreemPage<T> = await this.get<CreemPage<T>>(path, { page_number: String(pageNumber), page_size: String(PAGE_SIZE) });
            items.push(...(page.items ?? []));
            pageNumber = page.pagination?.next_page ?? null;
            if (pageNumber !== null) await delay(100);
        }
        return items;
    }

    products(): Promise<CreemProduct[]> {
        return this.listAll<CreemProduct>('/v1/products/search');
    }

    discounts(): Promise<CreemDiscount[]> {
        return this.listAll<CreemDiscount>('/v1/discounts/search');
    }

    customers(): Promise<CreemCustomer[]> {
        return this.listAll<CreemCustomer>('/v1/customers/list');
    }

    licenses(customerId: string): Promise<CreemLicense[]> {
        return this.listAll<CreemLicense>(`/v1/customers/${encodeURIComponent(customerId)}/licenses`);
    }
}
