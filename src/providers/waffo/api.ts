/**
 * Read-only access to the Waffo Pancake API: RSA-SHA256 request signing, the GraphQL endpoint (Waffo's only read API),
 * 429 backoff, a client-side rate limit and limit/offset pagination.
 */
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { delay, retryWithBackoff } from '../../utils/common';

export const WAFFO_BASE_URL = 'https://api.waffo.ai';
const GRAPHQL_PATH = '/v1/graphql';
const PAGE_SIZE = 100;
// Waffo allows 100 requests per 60 seconds per merchant and path, and every read goes to the same path
const RATE_LIMIT = { requests: 90, windowMs: 60_000 };

export type Money = { amount: string; currency: string };
export type WaffoTaxCategory = 'digital_goods' | 'saas' | 'software' | 'ebook' | 'online_course' | 'consulting' | 'professional_service';
export type WaffoBillingPeriod = 'weekly' | 'monthly' | 'quarterly' | 'yearly';

export type WaffoStore = { id: string; name: string };

type BaseProduct = {
    id: string;
    name: string;
    description: string | null;
    status: string;
    /** A JSON object, as a string */
    metadata: string;
};
export type WaffoOnetimeProduct = BaseProduct & {
    prices: { currency: string; priceInfo: { amount: string; taxCategory: WaffoTaxCategory } }[];
};
export type WaffoSubscriptionProduct = BaseProduct & {
    billingPeriod: WaffoBillingPeriod;
    prices: { currency: string; priceInfo: { amount: string; taxCategory: WaffoTaxCategory; trialAmount: string | null } }[];
};

export type WaffoCoupon = {
    id: string;
    name: string;
    code: string;
    status: 'active' | 'inactive' | 'failed';
    discountType: 'percentage' | 'fixed_amount';
    percentOff: number | null;
    /** Amounts in the currency's smallest unit ("500" = USD 5.00) */
    amountOff: Money[] | null;
    duration: 'once' | 'repeating' | 'forever';
    durationInPeriods: number | null;
    productIds: string[];
    /** Total uses across the coupon's own code and all its promotion codes */
    maxRedemptions: number | null;
    timesRedeemed: number;
    redeemBy: string | null;
    promotionCodesCount: number;
};

export type WaffoPromotionCode = {
    id: string;
    couponId: string;
    code: string;
    status: 'active' | 'inactive';
    timesRedeemed: number;
    restrictions: {
        customerEmails: string[];
        perCustomerLimit: number | null;
        maxRedemptions: number | null;
        expiresAt: string | null;
        minimumAmount: Money[] | null;
    };
};

export type WaffoCustomer = { id: string; email: string; name: string | null };

const PRODUCT_FIELDS = 'id name description status metadata';

/**
 * A Waffo API private key from PEM text (PKCS#8 or PKCS#1), the bare base64 key as the dashboard shows it, or a path
 * to a .pem file. The error message never contains the input.
 */
export function parsePrivateKey(input: string): KeyObject {
    let text = input.trim();
    if (!text.includes('-----BEGIN') && existsSync(text)) text = readFileSync(text, 'utf8').trim();
    try {
        if (text.includes('-----BEGIN')) return createPrivateKey(text);
        const der = Buffer.from(text.replace(/\s+/g, ''), 'base64');
        try {
            return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
        } catch {
            return createPrivateKey({ key: der, format: 'der', type: 'pkcs1' });
        }
    } catch {
        throw new Error('The Waffo API key is not a valid RSA private key (expected PEM, the base64 key or a path to a .pem file)');
    }
}

/** X-Signature: base64(RSA-SHA256(METHOD \n PATH \n TIMESTAMP \n base64(SHA-256(body)))) */
export function signRequest(key: KeyObject, method: string, path: string, timestamp: string, body: string): string {
    const bodyHash = createHash('sha256').update(body).digest('base64');
    return sign('sha256', Buffer.from(`${method}\n${path}\n${timestamp}\n${bodyHash}`), key).toString('base64');
}

export class WaffoClient {
    private readonly sent: number[] = [];

    constructor(
        private readonly merchantId: string,
        private readonly key: KeyObject,
        readonly baseUrl: string = WAFFO_BASE_URL
    ) {}

    /** Waits until another request fits in the rate limit window. */
    private async throttle(): Promise<void> {
        const now = Date.now();
        while (this.sent.length > 0 && now - this.sent[0] >= RATE_LIMIT.windowMs) this.sent.shift();
        if (this.sent.length >= RATE_LIMIT.requests) await delay(RATE_LIMIT.windowMs - (now - this.sent[0]));
        this.sent.push(Date.now());
    }

    /** A signed POST; signed again on every attempt, because a retried request needs a fresh timestamp. */
    async post<T>(path: string, payload: unknown, label: string): Promise<T> {
        const body = JSON.stringify(payload);
        return retryWithBackoff(async () => {
            await this.throttle();
            const timestamp = Math.floor(Date.now() / 1000).toString();
            const response = await fetch(`${this.baseUrl}${path}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Merchant-Id': this.merchantId,
                    'X-Timestamp': timestamp,
                    'X-Signature': signRequest(this.key, 'POST', path, timestamp, body)
                },
                body
            });
            const json: any = await response.json().catch(() => null);
            const messages = (json?.errors ?? []).map((error: any) => error?.message).filter(Boolean).join('; ');
            if (!response.ok || messages) {
                const reason = response.status === 401
                    ? 'signature rejected: check the merchant ID, the API key and that the system clock is correct'
                    : messages || response.statusText;
                const error: any = new Error(`Waffo ${label} failed (${response.status}): ${reason}`);
                error.status = response.status;
                error.headers = Object.fromEntries(response.headers.entries());
                throw error;
            }
            return json?.data as T;
        }, { label: `Waffo ${label}` });
    }

    graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
        return this.post<T>(GRAPHQL_PATH, { query, variables }, 'GraphQL query');
    }

    /** Every item of a list query (`field(args..., limit, offset)`), page by page until a short page. */
    async listAll<T>(field: string, argDefs: string, args: Record<string, unknown>, selection: string): Promise<T[]> {
        const params = argDefs ? `${argDefs}, $limit: Int, $offset: Int` : '$limit: Int, $offset: Int';
        const callArgs = [...Object.keys(args).map((name) => `${name}: $${name}`), 'limit: $limit', 'offset: $offset'].join(', ');
        const query = `query(${params}) { ${field}(${callArgs}) { ${selection} } }`;
        const items: T[] = [];
        for (let offset = 0; ; offset += PAGE_SIZE) {
            const data = await this.graphql<Record<string, T[]>>(query, { ...args, limit: PAGE_SIZE, offset });
            const page = data?.[field] ?? [];
            items.push(...page);
            if (page.length < PAGE_SIZE) return items;
        }
    }

    async stores(): Promise<WaffoStore[]> {
        return this.listAll<WaffoStore>('stores', '', {}, 'id name');
    }

    onetimeProducts(storeId: string): Promise<WaffoOnetimeProduct[]> {
        return this.listAll('onetimeProducts', '$storeId: String', { storeId }, `${PRODUCT_FIELDS} prices { currency priceInfo { amount taxCategory } }`);
    }

    subscriptionProducts(storeId: string): Promise<WaffoSubscriptionProduct[]> {
        return this.listAll('subscriptionProducts', '$storeId: String', { storeId }, `${PRODUCT_FIELDS} billingPeriod prices { currency priceInfo { amount taxCategory trialAmount } }`);
    }

    coupons(storeId: string): Promise<WaffoCoupon[]> {
        return this.listAll('coupons', '$storeId: String!', { storeId },
            'id name code status discountType percentOff amountOff { amount currency } duration durationInPeriods productIds maxRedemptions timesRedeemed redeemBy promotionCodesCount');
    }

    promotionCodes(couponId: string): Promise<WaffoPromotionCode[]> {
        return this.listAll('promotionCodes', '$couponId: String!', { couponId },
            'id couponId code status timesRedeemed restrictions { customerEmails perCustomerLimit maxRedemptions expiresAt minimumAmount { amount currency } }');
    }

    customers(storeId: string): Promise<WaffoCustomer[]> {
        return this.listAll('customers', '$storeId: String!', { storeId }, 'id email name');
    }
}
