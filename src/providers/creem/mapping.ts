/**
 * Pure mappings from Creem objects to Dodo Payments create parameters.
 */
import type { ProductCreateParams } from 'dodopayments/resources/products';
import type { DiscountCreateParams } from 'dodopayments/resources/discounts';
import type { TaxCategory } from 'dodopayments/resources/misc';
import { monthsToCycles, remainingUses, type PlanInterval } from '../../utils/common';
import type { CreemDiscount, CreemLicenseFeature, CreemProduct } from './api';

type TimeInterval = 'Day' | 'Week' | 'Month' | 'Year';
type Frequency = { count: number; interval: TimeInterval };

// Fallback for products that only report billing_period
const BILLING_PERIODS: Record<string, Frequency> = {
    'every-month': { count: 1, interval: 'Month' },
    'every-three-months': { count: 3, interval: 'Month' },
    'every-six-months': { count: 6, interval: 'Month' },
    'every-year': { count: 1, interval: 'Year' }
};

const TAX_CATEGORIES: Record<string, TaxCategory> = {
    saas: 'saas',
    ebooks: 'e_book',
    ebook: 'e_book',
    'e-book': 'e_book',
    e_book: 'e_book',
    edtech: 'edtech',
    education: 'edtech'
};

/** `month`, `months`, `Month` -> `Month`; anything Dodo has no interval for -> null */
function toTimeInterval(value: string | null | undefined): TimeInterval | null {
    const singular = (value ?? '').toLowerCase().replace(/s$/, '');
    switch (singular) {
        case 'day':
            return 'Day';
        case 'week':
            return 'Week';
        case 'month':
            return 'Month';
        case 'year':
            return 'Year';
        default:
            return null;
    }
}

export function frequencyOf(product: CreemProduct): Frequency | null {
    const interval = toTimeInterval(product.recurring_interval);
    if (interval) return { count: product.recurring_interval_count || 1, interval };
    return BILLING_PERIODS[product.billing_period] ?? null;
}

/** The plan interval of a Creem product, as far as converting repeating discounts is concerned. */
export function planIntervalOf(product: CreemProduct): PlanInterval {
    const frequency = product.billing_type === 'recurring' ? frequencyOf(product) : null;
    if (frequency?.count === 1 && frequency.interval === 'Month') return 'month';
    if (frequency?.count === 1 && frequency.interval === 'Year') return 'year';
    return 'other';
}

export function licenseFeatureOf(product: CreemProduct): CreemLicenseFeature | undefined {
    return (product.features ?? []).find((feature): feature is CreemLicenseFeature => feature.type === 'licenseKey');
}

export type PlannedProduct = { creemId: string; data: ProductCreateParams; label: string; warnings: string[] };

export function planProduct(product: CreemProduct, brandId: string): PlannedProduct | { skip: string } {
    const warnings: string[] = [];
    const currency = product.currency.toUpperCase() as ProductCreateParams['price']['currency'];
    const amount = `${currency} ${(product.price / 100).toFixed(2)}`;
    const licenseFeature = licenseFeatureOf(product);
    const licenseKey = licenseFeature?.license_key;
    const licenseDurationInterval = toTimeInterval(licenseKey?.expiry?.interval);
    if (licenseKey?.expiry && !licenseDurationInterval) {
        warnings.push(`License keys of "${product.name}" expire after ${licenseKey.expiry.interval_count} ${licenseKey.expiry.interval}, which Dodo Payments cannot express; they are migrated without an expiry period`);
    }

    let price: ProductCreateParams['price'];
    let label: string;
    if (product.billing_type === 'recurring') {
        const frequency = frequencyOf(product);
        if (!frequency) return { skip: `Skipping "${product.name}" - unsupported billing period "${product.billing_period}"` };
        if (product.pay_what_you_want) {
            warnings.push(`"${product.name}" is pay-what-you-want, which Dodo Payments only supports on one-time products; it is migrated at ${amount}`);
        }
        price = {
            type: 'recurring_price',
            currency,
            price: product.price,
            discount: 0,
            purchasing_power_parity: false,
            payment_frequency_count: frequency.count,
            payment_frequency_interval: frequency.interval,
            // Renew until cancelled: Dodo's maximum subscription length of 20 years
            subscription_period_count: 20,
            subscription_period_interval: 'Year',
            ...(product.trial_period_days ? { trial_period_days: product.trial_period_days } : {})
        };
        label = `${product.name} - ${amount} every ${frequency.count} ${frequency.interval.toLowerCase()}(s)${product.trial_period_days ? `, ${product.trial_period_days}-day trial` : ''}`;
    } else {
        price = {
            type: 'one_time_price',
            currency,
            // For pay-what-you-want products Creem's price is the minimum the buyer must pay
            price: product.price,
            discount: 0,
            purchasing_power_parity: false,
            pay_what_you_want: Boolean(product.pay_what_you_want),
            ...(product.pay_what_you_want && product.suggested_price ? { suggested_price: product.suggested_price } : {})
        };
        label = `${product.name} - ${amount} one-time${product.pay_what_you_want ? ' (pay what you want)' : ''}`;
    }

    return {
        creemId: product.id,
        label: licenseFeature ? `${label}, license keys` : label,
        warnings,
        data: {
            name: product.name,
            description: product.description ?? '',
            tax_category: TAX_CATEGORIES[(product.tax_category ?? '').toLowerCase()] ?? 'digital_products',
            brand_id: brandId,
            price,
            license_key_enabled: Boolean(licenseFeature),
            ...(licenseFeature ? { license_key_activations_limit: licenseKey?.activation_limit ?? null } : {}),
            ...(licenseKey?.expiry && licenseDurationInterval ? { license_key_duration: { count: licenseKey.expiry.interval_count, interval: licenseDurationInterval } } : {}),
            metadata: { migrated_from: 'creem', creem_product_id: product.id }
        }
    };
}

export type DiscountContext = {
    brandId: string;
    /** Dodo product IDs per Creem product ID */
    dodoIdsByCreemProduct: Map<string, string[]>;
    creemProductsById: Map<string, CreemProduct>;
};

export type PlannedDiscount = { data: DiscountCreateParams; warning?: string };

/** Maps one Creem discount, or explains why it is skipped. Expects an active, unexpired discount. */
export function planDiscount(discount: CreemDiscount, context: DiscountContext): PlannedDiscount | { skip: string } {
    if (discount.type !== 'percentage') {
        return { skip: `Skipping fixed-amount discount "${discount.code}" - Dodo Payments only supports percentage discounts` };
    }
    const basisPoints = Math.round((discount.percentage ?? 0) * 100);
    if (basisPoints <= 0) return { skip: `Skipping discount "${discount.code}" - it gives a 0% discount` };

    const creemProductIds = discount.applies_to_products ?? [];
    let restrictedTo: string[] | null = null;
    if (creemProductIds.length > 0) {
        restrictedTo = [...new Set(creemProductIds.flatMap((id) => context.dodoIdsByCreemProduct.get(id) ?? []))];
        if (restrictedTo.length === 0) {
            return { skip: `Skipping discount "${discount.code}" - none of the products it applies to have been migrated to Dodo Payments yet. Migrate products first so the restriction can be kept.` };
        }
    }

    const usageLimit = remainingUses(discount.max_redemptions || null, discount.redeem_count);
    if (usageLimit !== null && usageLimit <= 0) {
        return { skip: `Skipping discount "${discount.code}" - all ${discount.max_redemptions} of its uses have been redeemed` };
    }

    let subscriptionCycles: number | null = null;
    let warning: string | undefined;
    if (discount.duration === 'once') {
        subscriptionCycles = 1;
    } else if (discount.duration === 'repeating') {
        const months = discount.duration_in_months;
        if (typeof months !== 'number' || months <= 0) {
            return { skip: `Skipping discount "${discount.code}" - invalid duration_in_months (${months})` };
        }
        // Billing intervals of the subscription plans the discount applies to (one-time products have no renewals)
        const intervals = creemProductIds
            .map((id) => context.creemProductsById.get(id))
            .filter((p): p is CreemProduct => p?.billing_type === 'recurring')
            .map(planIntervalOf);
        ({ cycles: subscriptionCycles, warning } = monthsToCycles(months, intervals));
        if (!warning && intervals.includes('other')) {
            warning = `⚠ repeats ${months} months; plans billed every few months get ${months} discounted renewals`;
        }
    }

    return {
        warning,
        data: {
            code: discount.code,
            name: discount.name || discount.code,
            type: 'percentage',
            amount: basisPoints,
            usage_limit: usageLimit,
            expires_at: discount.expiry_date ?? null,
            restricted_to: restrictedTo,
            subscription_cycles: subscriptionCycles,
            brand_id: context.brandId,
            metadata: { migrated_from: 'creem', creem_discount_id: discount.id }
        } as DiscountCreateParams
    };
}
