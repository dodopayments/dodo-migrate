/**
 * Body validation for the fake Dodo Payments API, mirroring the rules the real API enforces on the fields the
 * migrator sends. Each validator returns a list of problems; an empty list means the body is accepted.
 */

const TIME_INTERVALS = ['Day', 'Week', 'Month', 'Year'] as const;
const YEARS_PER_INTERVAL: Record<(typeof TIME_INTERVALS)[number], number> = { Day: 1 / 365, Week: 7 / 365, Month: 1 / 12, Year: 1 };
const TAX_CATEGORIES = ['digital_products', 'saas', 'e_book', 'edtech', 'live_tutoring'];
const PRICE_TYPES = ['one_time_price', 'recurring_price', 'usage_based_price'];
const MAX_SUBSCRIPTION_YEARS = 20;
const MAX_DISCOUNT_CODE_LENGTH = 16;
const MAX_BASIS_POINTS = 10000;

type Body = Record<string, any>;

const isPositiveInteger = (value: unknown): boolean => Number.isInteger(value) && (value as number) > 0;
const isNullablePositiveInteger = (value: unknown): boolean => value === undefined || value === null || isPositiveInteger(value);
const isIsoDate = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isNullableIsoDate = (value: unknown): boolean => value === undefined || value === null || isIsoDate(value);
const isTimeInterval = (value: unknown): value is (typeof TIME_INTERVALS)[number] => TIME_INTERVALS.some((interval) => interval === value);

export function validatePrice(price: unknown): string[] {
    if (typeof price !== 'object' || price === null) return ['price is required'];
    const p = price as Body;
    const problems: string[] = [];
    if (!PRICE_TYPES.includes(p.type)) problems.push(`price.type must be one of ${PRICE_TYPES.join(', ')}`);
    if (typeof p.currency !== 'string' || !/^[A-Z]{3}$/.test(p.currency)) problems.push(`price.currency must be a 3-letter uppercase ISO code (got ${JSON.stringify(p.currency)})`);
    if (p.type !== 'usage_based_price') {
        const minimum = p.pay_what_you_want ? 0 : 1;
        if (!Number.isInteger(p.price) || p.price < minimum) problems.push(`price.price must be an integer >= ${minimum} in the smallest currency unit (got ${JSON.stringify(p.price)})`);
    }
    if (!Number.isInteger(p.discount ?? 0)) problems.push('price.discount must be an integer');
    if (p.trial_period_days !== undefined && p.trial_period_days !== null && (!Number.isInteger(p.trial_period_days) || p.trial_period_days < 0)) {
        problems.push('price.trial_period_days must be a non-negative integer');
    }
    if (p.type === 'recurring_price') {
        if (!isPositiveInteger(p.payment_frequency_count)) problems.push('price.payment_frequency_count must be a positive integer');
        if (!isTimeInterval(p.payment_frequency_interval)) problems.push(`price.payment_frequency_interval must be one of ${TIME_INTERVALS.join(', ')}`);
        if (!isPositiveInteger(p.subscription_period_count)) problems.push('price.subscription_period_count must be a positive integer');
        if (!isTimeInterval(p.subscription_period_interval)) {
            problems.push(`price.subscription_period_interval must be one of ${TIME_INTERVALS.join(', ')}`);
        } else if (isPositiveInteger(p.subscription_period_count)) {
            const years = p.subscription_period_count * YEARS_PER_INTERVAL[p.subscription_period_interval];
            if (years > MAX_SUBSCRIPTION_YEARS + 1e-9) problems.push(`Subscription period cannot exceed ${MAX_SUBSCRIPTION_YEARS} years`);
        }
    }
    return problems;
}

export function validateProductCreate(body: Body, brandExists: (id: string) => boolean): string[] {
    const problems: string[] = [];
    if (typeof body.name !== 'string' || body.name.trim() === '') problems.push('name is required');
    if (!TAX_CATEGORIES.includes(body.tax_category)) problems.push(`tax_category must be one of ${TAX_CATEGORIES.join(', ')}`);
    if (body.brand_id !== undefined && body.brand_id !== null && !brandExists(body.brand_id)) problems.push(`brand ${body.brand_id} does not exist`);
    return [...problems, ...validatePrice(body.price)];
}

export function validateDiscount(body: Body, productExists: (id: string) => boolean, partial = false): string[] {
    const problems: string[] = [];
    if (!partial || body.type !== undefined) {
        if (body.type !== 'percentage' && body.type !== 'flat') problems.push('type must be "percentage" or "flat"');
    }
    if (!partial || body.amount !== undefined) {
        // Percentage amounts are basis points (max 100%); flat amounts only need to be at least 1, the deduction itself
        // is in currency_options (checked against the live API: amount 0 is rejected as "value out of range").
        const max = body.type === 'flat' ? Number.MAX_SAFE_INTEGER : MAX_BASIS_POINTS;
        if (!Number.isInteger(body.amount) || body.amount < 1 || body.amount > max) {
            problems.push(`amount must be an integer between 1 and ${max} (got ${JSON.stringify(body.amount)})`);
        }
    }
    if (body.type === 'flat' || body.currency_options !== undefined) {
        const options = body.currency_options;
        if (body.type === 'flat' && (!Array.isArray(options) || options.length === 0)) {
            problems.push('currency_options is required for flat discounts');
        } else if (options !== undefined && options !== null) {
            if (!Array.isArray(options)) {
                problems.push('currency_options must be an array');
            } else {
                if (options.filter((o: any) => o?.is_default).length > 1) problems.push('at most one currency_options row may be default');
                if (body.type === 'flat' && !options.some((o: any) => o?.is_default)) problems.push('flat discounts need a default currency_options row');
                for (const o of options) {
                    if (typeof o?.currency !== 'string' || !/^[A-Z]{3}$/.test(o.currency)) problems.push(`currency_options currency must be a 3-letter uppercase ISO code (got ${JSON.stringify(o?.currency)})`);
                    if (o?.max_amount_possible !== undefined && o?.max_amount_possible !== null && (!Number.isInteger(o.max_amount_possible) || o.max_amount_possible <= 0)) {
                        problems.push('currency_options max_amount_possible must be a positive integer');
                    }
                }
            }
        }
    }
    if (body.code !== undefined && body.code !== null) {
        if (typeof body.code !== 'string' || body.code.length < 1 || body.code.length > MAX_DISCOUNT_CODE_LENGTH) {
            problems.push(`code must be 1-${MAX_DISCOUNT_CODE_LENGTH} characters (got ${JSON.stringify(body.code)})`);
        }
    }
    if (!isNullablePositiveInteger(body.usage_limit)) problems.push('usage_limit must be a positive integer or null');
    if (!isNullablePositiveInteger(body.subscription_cycles)) problems.push('subscription_cycles must be a positive integer or null');
    if (!isNullableIsoDate(body.expires_at)) problems.push('expires_at must be an ISO 8601 date or null');
    if (!isNullableIsoDate(body.starts_at)) problems.push('starts_at must be an ISO 8601 date or null');
    if (body.restricted_to !== undefined && body.restricted_to !== null) {
        if (!Array.isArray(body.restricted_to)) {
            problems.push('restricted_to must be an array of product IDs or null');
        } else {
            const missing = body.restricted_to.filter((id: unknown) => typeof id !== 'string' || !productExists(id));
            if (missing.length > 0) problems.push(`restricted_to contains unknown product IDs: ${missing.join(', ')}`);
        }
    }
    return problems;
}

export function validateCustomerCreate(body: Body): string[] {
    const problems: string[] = [];
    if (typeof body.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) problems.push(`email must be a valid email address (got ${JSON.stringify(body.email)})`);
    if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') problems.push('name must be a string');
    if (body.phone_number !== undefined && body.phone_number !== null && !/^\+[1-9]\d{6,14}$/.test(body.phone_number)) problems.push('phone_number must be in E.164 format');
    return problems;
}

export function validateLicenseKeyFields(body: Body): string[] {
    const problems: string[] = [];
    if (body.activations_limit !== undefined && body.activations_limit !== null && (!Number.isInteger(body.activations_limit) || body.activations_limit < 0)) {
        problems.push('activations_limit must be a non-negative integer or null');
    }
    if (!isNullableIsoDate(body.expires_at)) problems.push('expires_at must be an ISO 8601 date or null');
    return problems;
}
