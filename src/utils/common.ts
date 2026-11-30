import { logger } from './logger';

export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Retry async fn with exponential backoff on 429 (rate limit).
 * Reads retry-after header when available, otherwise exponential delay.
 */
export async function retryWithBackoff<T>(
    fn: () => Promise<T>,
    options: { maxRetries?: number; baseDelay?: number; label?: string } = {}
): Promise<T> {
    const { maxRetries = 3, baseDelay = 1000, label = 'API call' } = options;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error: any) {
            const status = error.statusCode ?? error.status ?? error?.response?.status;
            if (status === 429 && attempt < maxRetries) {
                const retryAfter = error.headers?.['retry-after']
                    ?? error.response?.headers?.['retry-after'];
                let waitMs = baseDelay * Math.pow(2, attempt);
                if (retryAfter) {
                    const parsed = parseInt(retryAfter, 10);
                    if (!isNaN(parsed)) {
                        waitMs = parsed * 1000;
                    } else {
                        const dateMs = Date.parse(retryAfter);
                        if (!isNaN(dateMs)) {
                            waitMs = Math.max(0, dateMs - Date.now());
                        }
                    }
                }

                logger.warn(`Rate limited on ${label} (attempt ${attempt + 1}/${maxRetries}). Retrying in ${Math.round(waitMs / 1000)}s...`);
                await delay(waitMs);
                continue;
            }
            throw error;
        }
    }

    throw new Error(`${label}: max retries exceeded`);
}

const DAYS_PER_TRIAL_INTERVAL: Record<string, number> = {
    day: 1,
    week: 7,
    month: 30,
    year: 365
};

/**
 * Converts a trial given as an interval and a count (Paddle, Polar) to the days Dodo Payments takes in
 * trial_period_days, the same way the Lemon Squeezy provider does: day 1, week 7, month 30, year 365.
 * Returns 0 when there is no trial, and null when the trial can't be converted, so callers can skip the plan
 * instead of migrating it without its trial.
 */
export function trialPeriodDays(interval: string | null | undefined, count: number | null | undefined): number | null {
    if (!interval && !count) return 0;
    const daysPerInterval = interval ? DAYS_PER_TRIAL_INTERVAL[interval] : undefined;
    if (!daysPerInterval || typeof count !== 'number' || !Number.isInteger(count) || count <= 0) return null;
    return count * daysPerInterval;
}

/** Billing interval of a source plan, as far as converting discount durations is concerned */
export type PlanInterval = 'month' | 'year' | 'other';

/**
 * Converts a discount that repeats for a number of months into Dodo Payments subscription_cycles (billing periods).
 *
 * `intervals` are the billing intervals of the source plans the discount applies to: the plans it is restricted to,
 * or every migrated plan when it is unrestricted.
 * - Only yearly plans: one cycle per started year (13 months -> 2 renewals).
 * - Only monthly plans, or no known plans: one cycle per month.
 * - Monthly and yearly plans mixed: one cycle per month, with a warning, because on the yearly plans every cycle is a year.
 */
export function monthsToCycles(months: number, intervals: PlanInterval[]): { cycles: number; warning?: string } {
    const hasYearly = intervals.includes('year');
    if (hasYearly && intervals.every((interval) => interval === 'year')) {
        return { cycles: Math.ceil(months / 12) };
    }
    if (hasYearly) {
        return { cycles: months, warning: `⚠ repeats ${months} months; on yearly plans this is ${months} renewals` };
    }
    return { cycles: months };
}

export interface LicenseKeyToMigrate {
    key: string;
    /** Dodo customer ID (mapped from source) */
    dodo_customer_id: string;
    /** Dodo product ID (mapped from source) */
    dodo_product_id: string;
    activations_limit: number | null;
    expires_at: string | null;
    /** Disable the key in Dodo right after creating it (used for source keys that were disabled) */
    disabled?: boolean;
    source_key_id: string;
    display_key: string;
    product_name: string;
    customer_email: string;
}
