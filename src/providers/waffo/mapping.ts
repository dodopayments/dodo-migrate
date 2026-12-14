/**
 * Pure mappings from Waffo Pancake objects to Dodo Payments create parameters. Anything that can't be carried over
 * exactly is skipped with a reason rather than migrated in a looser form (a coupon must never end up wider than it was).
 */
import type { ProductCreateParams } from 'dodopayments/resources/products';
import type { DiscountCreateParams } from 'dodopayments/resources/discounts';
import type { TaxCategory } from 'dodopayments/resources/misc';
import { flatDiscount } from '../../utils/common';
import type { Money, WaffoBillingPeriod, WaffoCoupon, WaffoOnetimeProduct, WaffoPromotionCode, WaffoSubscriptionProduct, WaffoTaxCategory } from './api';

type TimeInterval = 'Day' | 'Week' | 'Month' | 'Year';
type DodoCurrency = ProductCreateParams['price']['currency'];

/** Longest discount code Dodo Payments accepts */
export const MAX_DODO_CODE_LENGTH = 16;

const BILLING_PERIODS: Record<WaffoBillingPeriod, { count: number; interval: TimeInterval }> = {
    weekly: { count: 1, interval: 'Week' },
    monthly: { count: 1, interval: 'Month' },
    quarterly: { count: 3, interval: 'Month' },
    yearly: { count: 1, interval: 'Year' }
};

/** Waffo tax categories Dodo has an equivalent for; consulting and professional_service have none */
const TAX_CATEGORIES: Partial<Record<WaffoTaxCategory, TaxCategory>> = {
    digital_goods: 'digital_products',
    saas: 'saas',
    software: 'saas',
    ebook: 'e_book',
    online_course: 'edtech'
};

// ISO 4217 minor units for currencies that don't use 2 decimals
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

export function currencyDecimals(currency: string): number {
    const code = currency.toUpperCase();
    if (ZERO_DECIMAL.has(code)) return 0;
    if (THREE_DECIMAL.has(code)) return 3;
    return 2;
}

/**
 * A Waffo display amount ("29.00", "800") in the currency's smallest unit (2900, 800), parsed without floating point.
 * Returns null for anything that isn't a plain non-negative decimal with at most the currency's decimals.
 */
export function toMinorUnits(amount: string, currency: string): number | null {
    const match = /^(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
    if (!match) return null;
    const decimals = currencyDecimals(currency);
    const fraction = match[2] ?? '';
    if (fraction.length > decimals) return null;
    const value = Number(match[1] + fraction.padEnd(decimals, '0'));
    return Number.isSafeInteger(value) ? value : null;
}

/**
 * The currency to migrate from a multi-currency price list: the preferred one, else USD, else the alphabetically first.
 * Returns null when the preferred currency isn't priced.
 */
export function pickCurrency(currencies: string[], preferred?: string): { currency: string; dropped: string[] } | null {
    const codes = [...new Set(currencies.map((c) => c.toUpperCase()))].sort();
    if (codes.length === 0) return null;
    const wanted = preferred?.toUpperCase();
    let currency: string | undefined;
    if (wanted) currency = codes.find((c) => c === wanted);
    else currency = codes.includes('USD') ? 'USD' : codes[0];
    if (!currency) return null;
    return { currency, dropped: codes.filter((c) => c !== currency) };
}

function parseMetadata(raw: string | null | undefined): { value: Record<string, unknown>; invalid: boolean } {
    if (!raw) return { value: {}, invalid: false };
    try {
        const value = JSON.parse(raw);
        return value && typeof value === 'object' && !Array.isArray(value) ? { value, invalid: false } : { value: {}, invalid: true };
    } catch {
        return { value: {}, invalid: true };
    }
}

export type ProductOptions = { brandId: string; currency?: string; defaultTaxCategory?: TaxCategory };
export type PlannedProduct = { waffoId: string; data: ProductCreateParams; label: string; warnings: string[] };

type AnyProduct = ({ kind: 'onetime' } & WaffoOnetimeProduct) | ({ kind: 'subscription' } & WaffoSubscriptionProduct);

export function planProduct(product: AnyProduct, options: ProductOptions): PlannedProduct | { skip: string } {
    const warnings: string[] = [];
    const picked = pickCurrency(product.prices.map((p) => p.currency), options.currency);
    if (!picked) {
        return { skip: options.currency ? `Skipping "${product.name}" - it has no ${options.currency.toUpperCase()} price` : `Skipping "${product.name}" - it has no price` };
    }
    const price = product.prices.find((p) => p.currency.toUpperCase() === picked.currency)!;
    if (picked.dropped.length > 0) {
        warnings.push(`"${product.name}" is priced in ${[picked.currency, ...picked.dropped].join(', ')}; only ${picked.currency} is migrated (Dodo Payments converts prices for buyers in other currencies)`);
    }

    const minor = toMinorUnits(price.priceInfo.amount, picked.currency);
    if (minor === null) return { skip: `Skipping "${product.name}" - invalid ${picked.currency} amount "${price.priceInfo.amount}"` };

    const waffoTax = price.priceInfo.taxCategory;
    const taxCategory = TAX_CATEGORIES[waffoTax] ?? options.defaultTaxCategory;
    if (!taxCategory) {
        return { skip: `Skipping "${product.name}" - Dodo Payments has no "${waffoTax}" tax category; pass --waffo-default-tax-category to migrate it under another category` };
    }
    if (!TAX_CATEGORIES[waffoTax]) warnings.push(`"${product.name}" has the Waffo tax category "${waffoTax}"; it is migrated as "${taxCategory}"`);

    const currency = picked.currency as DodoCurrency;
    const display = `${picked.currency} ${price.priceInfo.amount}`;
    let dodoPrice: ProductCreateParams['price'];
    let label: string;
    if (product.kind === 'subscription') {
        const frequency = BILLING_PERIODS[product.billingPeriod];
        if (!frequency) return { skip: `Skipping "${product.name}" - unsupported billing period "${product.billingPeriod}"` };

        const metadata = parseMetadata(product.metadata);
        if (metadata.invalid) warnings.push(`"${product.name}" has unreadable metadata; it is migrated without a trial`);
        const rawTrial = metadata.value.trialDays;
        let trialDays = typeof rawTrial === 'number' && Number.isInteger(rawTrial) && rawTrial > 0 ? rawTrial : 0;
        const trialAmount = (price.priceInfo as WaffoSubscriptionProduct['prices'][number]['priceInfo']).trialAmount;
        if (trialDays > 0 && trialAmount && (toMinorUnits(trialAmount, picked.currency) ?? 1) > 0) {
            warnings.push(`"${product.name}" has a paid ${trialDays}-day trial (${picked.currency} ${trialAmount}), which Dodo Payments doesn't support; it is migrated without a trial`);
            trialDays = 0;
        }

        dodoPrice = {
            type: 'recurring_price',
            currency,
            price: minor,
            discount: 0,
            purchasing_power_parity: false,
            payment_frequency_count: frequency.count,
            payment_frequency_interval: frequency.interval,
            // Renew until cancelled: Dodo's maximum subscription length of 20 years
            subscription_period_count: 20,
            subscription_period_interval: 'Year',
            ...(trialDays ? { trial_period_days: trialDays } : {})
        };
        label = `${product.name} - ${display} ${product.billingPeriod}${trialDays ? `, ${trialDays}-day trial` : ''}`;
    } else {
        dodoPrice = { type: 'one_time_price', currency, price: minor, discount: 0, purchasing_power_parity: false };
        label = `${product.name} - ${display} one-time`;
    }

    return {
        waffoId: product.id,
        label,
        warnings,
        data: {
            name: product.name,
            description: product.description ?? '',
            tax_category: taxCategory,
            brand_id: options.brandId,
            price: dodoPrice,
            metadata: { migrated_from: 'waffo', waffo_product_id: product.id, waffo_product_type: product.kind }
        }
    };
}

export type DiscountContext = {
    brandId: string;
    /** Dodo product IDs per Waffo product ID */
    dodoIdsByWaffoProduct: Map<string, string[]>;
    currency?: string;
};

export type PlannedDiscount = { data: DiscountCreateParams; source: string };

function pickMoney(amounts: Money[], preferred?: string): { main: Money; others: Money[] } | null {
    const picked = pickCurrency(amounts.map((a) => a.currency), preferred);
    if (!picked) return null;
    const byCurrency = new Map(amounts.map((a) => [a.currency.toUpperCase(), a]));
    return { main: byCurrency.get(picked.currency)!, others: picked.dropped.map((c) => byCurrency.get(c)!) };
}

/** The Dodo fields shared by a coupon and its promotion codes, or why the coupon can't be migrated. */
function couponTerms(coupon: WaffoCoupon, context: DiscountContext): Omit<DiscountCreateParams, 'code' | 'name'> | { skip: string } {
    let value: Pick<DiscountCreateParams, 'type' | 'amount'> & { currency_options?: NonNullable<ReturnType<typeof flatDiscount>>['currency_options'] };
    if (coupon.discountType === 'percentage') {
        const basisPoints = Math.round((coupon.percentOff ?? 0) * 100);
        if (basisPoints <= 0) return { skip: `Skipping coupon "${coupon.code}" - it gives a 0% discount` };
        value = { type: 'percentage', amount: basisPoints };
    } else {
        // Waffo reports fixed amounts in the smallest unit already ("500" = USD 5.00); every currency is kept
        const money = pickMoney(coupon.amountOff ?? [], context.currency) ?? pickMoney(coupon.amountOff ?? []);
        const flat = money && flatDiscount(Number(money.main.amount), money.main.currency, money.others.map((o) => ({ currency: o.currency, amount: Number(o.amount) })));
        if (!flat) return { skip: `Skipping coupon "${coupon.code}" - invalid fixed amount` };
        value = flat;
    }

    let restrictedTo: string[] | null = null;
    if (coupon.productIds.length > 0) {
        const missing = coupon.productIds.filter((id) => !context.dodoIdsByWaffoProduct.has(id));
        if (missing.length > 0) {
            return { skip: `Skipping coupon "${coupon.code}" - it is limited to ${missing.length} product(s) that haven't been migrated to Dodo Payments. Migrate products first so the restriction can be kept.` };
        }
        restrictedTo = [...new Set(coupon.productIds.flatMap((id) => context.dodoIdsByWaffoProduct.get(id)!))];
    }

    let subscriptionCycles: number | null;
    if (coupon.duration === 'once') subscriptionCycles = 1;
    else if (coupon.duration === 'forever') subscriptionCycles = null;
    else if (coupon.duration === 'repeating' && Number.isInteger(coupon.durationInPeriods) && coupon.durationInPeriods! > 0) {
        // Waffo counts billing periods, the same unit as Dodo's subscription_cycles
        subscriptionCycles = coupon.durationInPeriods;
    } else {
        return { skip: `Skipping coupon "${coupon.code}" - unsupported duration "${coupon.duration}"` };
    }

    return {
        ...value,
        usage_limit: remainingUses(coupon.maxRedemptions, coupon.timesRedeemed),
        expires_at: coupon.redeemBy ?? null,
        restricted_to: restrictedTo,
        subscription_cycles: subscriptionCycles,
        brand_id: context.brandId
    } as Omit<DiscountCreateParams, 'code' | 'name'>;
}

/** Uses left under a cap (Dodo counts from 0 after migration); null when uncapped */
function remainingUses(max: number | null | undefined, used: number | null | undefined): number | null {
    return max == null ? null : max - (used ?? 0);
}

function codeProblem(code: string): string | null {
    return code.length > MAX_DODO_CODE_LENGTH ? `it is longer than the ${MAX_DODO_CODE_LENGTH} characters Dodo Payments allows` : null;
}

/** The coupon's own code and each usable promotion code, as Dodo discounts; skipped codes come back as reasons. */
export function planCoupon(coupon: WaffoCoupon, promotionCodes: WaffoPromotionCode[], context: DiscountContext): { planned: PlannedDiscount[]; skipped: string[]; warnings: string[] } {
    const terms = couponTerms(coupon, context);
    if ('skip' in terms) return { planned: [], skipped: [terms.skip], warnings: [] };
    const couponRemaining = terms.usage_limit ?? null;
    if (couponRemaining !== null && couponRemaining <= 0) {
        return { planned: [], skipped: [`Skipping coupon "${coupon.code}" - all ${coupon.maxRedemptions} of its uses have been redeemed`], warnings: [] };
    }

    const planned: PlannedDiscount[] = [];
    const skipped: string[] = [];
    const warnings: string[] = [];
    const couponProblem = codeProblem(coupon.code);
    if (couponProblem) skipped.push(`Skipping coupon code "${coupon.code}" - ${couponProblem}`);
    else {
        planned.push({
            source: `coupon ${coupon.id}`,
            data: { ...terms, code: coupon.code, name: coupon.name || coupon.code, metadata: { migrated_from: 'waffo', waffo_coupon_id: coupon.id } } as DiscountCreateParams
        });
    }

    for (const promo of promotionCodes) {
        if (promo.status !== 'active') continue;
        const r = promo.restrictions;
        const limits = [
            r.customerEmails.length > 0 ? 'specific customer emails' : null,
            r.perCustomerLimit != null ? 'a per-customer limit' : null,
            r.minimumAmount && r.minimumAmount.length > 0 ? 'a minimum order amount' : null
        ].filter(Boolean);
        if (limits.length > 0) {
            skipped.push(`Skipping promotion code "${promo.code}" - it is limited to ${limits.join(' and ')}, which Dodo Payments discount codes can't express`);
            continue;
        }
        if (r.expiresAt && new Date(r.expiresAt) < new Date()) {
            skipped.push(`Skipping expired promotion code "${promo.code}"`);
            continue;
        }
        const problem = codeProblem(promo.code);
        if (problem) {
            skipped.push(`Skipping promotion code "${promo.code}" - ${problem}`);
            continue;
        }
        // A promotion code is limited by its own remaining uses and by the coupon's shared pool
        const caps = [remainingUses(r.maxRedemptions, promo.timesRedeemed), couponRemaining].filter((n): n is number => n !== null);
        const usageLimit = caps.length > 0 ? Math.min(...caps) : null;
        if (usageLimit !== null && usageLimit <= 0) {
            skipped.push(`Skipping promotion code "${promo.code}" - all of its uses have been redeemed`);
            continue;
        }
        planned.push({
            source: `promotion code ${promo.id}`,
            data: {
                ...terms,
                code: promo.code,
                name: `${coupon.name || coupon.code} (${promo.code})`,
                usage_limit: usageLimit,
                expires_at: r.expiresAt ?? terms.expires_at ?? null,
                metadata: { migrated_from: 'waffo', waffo_coupon_id: coupon.id, waffo_promotion_code_id: promo.id }
            } as DiscountCreateParams
        });
    }
    if (couponRemaining !== null && planned.length > 1) {
        warnings.push(`Coupon "${coupon.code}" shares ${couponRemaining} remaining use(s) across ${planned.length} codes in Waffo; Dodo Payments limits each code separately, so together they can be redeemed up to ${planned.reduce((sum, item) => sum + (item.data.usage_limit ?? 0), 0)} times`);
    }
    return { planned, skipped, warnings };
}
