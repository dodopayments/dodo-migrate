/**
 * A fake Waffo Pancake GraphQL API (POST https://api.waffo.ai/v1/graphql) that checks request signatures the way the
 * real gateway does: X-Merchant-Id must match, X-Timestamp must be within 5 minutes behind / 1 minute ahead, and
 * X-Signature must verify against the canonical request (method, path, timestamp, base64 SHA-256 of the body).
 *
 * The key pair is generated per test run; the real Waffo key is never used in tests.
 */
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { jsonResponse, registerHost } from '../http';

export const WAFFO_ORIGIN = 'https://api.waffo.ai';
export const WAFFO_MERCHANT = 'MER_FakeMerchant0001';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const WAFFO_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
/** The bare base64 form the Waffo dashboard hands out */
export const WAFFO_KEY_BASE64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
export const WAFFO_KEY_PKCS1_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

type Obj = Record<string, any> & { id: string };

export type WaffoFakeData = {
    stores: { id: string; name: string }[];
    onetimeProducts: Obj[];
    subscriptionProducts: Obj[];
    coupons: Obj[];
    /** Promotion codes per coupon ID */
    promotionCodes: Record<string, Obj[]>;
    customers: Obj[];
};

export type WaffoCall = { field: string; variables: Record<string, any>; timestamp: string; signature: string; status: number };

export type WaffoFake = {
    data: WaffoFakeData;
    calls: WaffoCall[];
    /** Answer the next N GraphQL calls with 429 + Retry-After: 0 */
    rateLimitNext: number;
    /** Seconds the fake server's clock runs ahead of the client's (to test the timestamp window) */
    clockOffset: number;
};

function verifySignature(method: string, path: string, headers: Headers, body: string, clockOffset: number): string | null {
    if (headers.get('x-merchant-id') !== WAFFO_MERCHANT) return 'Invalid merchant';
    const timestamp = headers.get('x-timestamp') ?? '';
    const skew = Number(timestamp) - (Math.floor(Date.now() / 1000) + clockOffset);
    if (!/^\d+$/.test(timestamp) || skew < -300 || skew > 60) return 'Timestamp out of range';
    const bodyHash = createHash('sha256').update(body).digest('base64');
    const ok = verify('sha256', Buffer.from(`${method}\n${path}\n${timestamp}\n${bodyHash}`), publicKey, Buffer.from(headers.get('x-signature') ?? '', 'base64'));
    return ok ? null : 'Invalid signature';
}

export function createWaffoFake(data: Partial<WaffoFakeData> = {}): WaffoFake {
    const full: WaffoFakeData = {
        stores: [{ id: 'STO_main', name: 'Main store' }],
        onetimeProducts: [],
        subscriptionProducts: [],
        coupons: [],
        promotionCodes: {},
        customers: [],
        ...data
    };
    const fake: WaffoFake = { data: full, calls: [], rateLimitNext: 0, clockOffset: 0 };

    registerHost(WAFFO_ORIGIN, ({ method, url, headers, body }) => {
        if (method !== 'POST' || url.pathname !== '/v1/graphql') return jsonResponse(404, { errors: [{ message: 'Not found' }] });
        // The router hands over the parsed body; the client sends JSON.stringify output, which round-trips byte for byte
        const raw = typeof body === 'string' ? body : JSON.stringify(body);
        const { query = '', variables = {} } = (body ?? {}) as { query?: string; variables?: Record<string, any> };
        const field = /\{\s*(\w+)\s*[({]/.exec(query.replace(/^query[^{]*/, ''))?.[1] ?? '';
        const call: WaffoCall = { field, variables, timestamp: headers.get('x-timestamp') ?? '', signature: headers.get('x-signature') ?? '', status: 200 };
        fake.calls.push(call);

        const problem = verifySignature(method, url.pathname, headers, raw, fake.clockOffset);
        if (problem) {
            call.status = 401;
            return jsonResponse(401, { data: null, errors: [{ message: problem, layer: 'gateway' }] });
        }
        if (fake.rateLimitNext > 0) {
            fake.rateLimitNext--;
            call.status = 429;
            return jsonResponse(429, { data: null, errors: [{ message: 'Rate limit exceeded' }] }, { 'retry-after': '0' });
        }

        const lists: Record<string, Obj[]> = {
            stores: full.stores,
            onetimeProducts: full.onetimeProducts,
            subscriptionProducts: full.subscriptionProducts,
            coupons: full.coupons,
            promotionCodes: full.promotionCodes[variables.couponId] ?? [],
            customers: full.customers
        };
        const items = lists[field];
        if (!items) return jsonResponse(200, { data: null, errors: [{ message: `Cannot query field "${field}"` }] });
        if (['onetimeProducts', 'subscriptionProducts', 'coupons', 'customers'].includes(field) && !full.stores.some((s) => s.id === variables.storeId)) {
            return jsonResponse(200, { data: null, errors: [{ message: 'Store not found' }] });
        }
        const offset = Number(variables.offset ?? 0);
        const limit = variables.limit === undefined ? items.length : Number(variables.limit);
        return jsonResponse(200, { data: { [field]: items.slice(offset, offset + limit) } });
    });
    return fake;
}

export function onetimeProduct(overrides: Partial<Obj> & { id: string }): Obj {
    return {
        name: overrides.id, description: 'desc', status: 'active', metadata: '{}',
        prices: [{ currency: 'USD', priceInfo: { amount: '10.00', taxCategory: 'digital_goods' } }],
        ...overrides
    };
}

export function subscriptionProduct(overrides: Partial<Obj> & { id: string }): Obj {
    return {
        name: overrides.id, description: 'desc', status: 'active', metadata: '{}', billingPeriod: 'monthly',
        prices: [{ currency: 'USD', priceInfo: { amount: '9.00', taxCategory: 'saas', trialAmount: null } }],
        ...overrides
    };
}

export function coupon(overrides: Partial<Obj> & { id: string; code: string }): Obj {
    return {
        name: overrides.code, status: 'active', discountType: 'percentage', percentOff: 10, amountOff: null,
        duration: 'once', durationInPeriods: null, productIds: [], maxRedemptions: null, timesRedeemed: 0, redeemBy: null,
        promotionCodesCount: 0, ...overrides
    };
}

export function promotionCode(overrides: Partial<Obj> & { id: string; couponId: string; code: string }): Obj {
    return {
        status: 'active',
        timesRedeemed: 0,
        restrictions: { customerEmails: [], perCustomerLimit: null, maxRedemptions: null, expiresAt: null, minimumAmount: null },
        ...overrides
    };
}
