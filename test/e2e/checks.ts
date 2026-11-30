/**
 * Collects every expectation of one provider run instead of stopping at the first mismatch, so a single E2E run reports
 * the full picture. `finding` records a known gap of a provider (documented, not failing); `skip` records an assertion
 * that could not be made (printed as SKIPPED with its reason, never faked).
 */
import { expect } from 'bun:test';
import { writeEvidence, type Provider } from './env';

type Entry = { label: string; actual: unknown; expected: unknown };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export class Checks {
    readonly passed: Entry[] = [];
    readonly failed: Entry[] = [];
    readonly findings: Entry[] = [];
    readonly skipped: { label: string; reason: string }[] = [];

    constructor(private readonly provider: Provider) {}

    equal(label: string, actual: unknown, expected: unknown): void {
        (same(actual, expected) ? this.passed : this.failed).push({ label, actual, expected });
    }

    /** A value the provider is known not to carry over; recorded for the report, does not fail the run. */
    finding(label: string, actual: unknown, expected: unknown): void {
        if (same(actual, expected)) this.passed.push({ label, actual, expected });
        else {
            this.findings.push({ label, actual, expected });
            console.warn(`FINDING: ${this.provider}: ${label}: got ${JSON.stringify(actual)}, ideal ${JSON.stringify(expected)}`);
        }
    }

    skip(label: string, reason: string): void {
        this.skipped.push({ label, reason });
        console.log(`SKIPPED: ${this.provider}: ${label}: ${reason}`);
    }

    /** Runs `body` with a record that must exist; a missing record is one failure and its field checks are not made. */
    with<T>(label: string, record: T | undefined, body: (record: T) => void): void {
        if (record === undefined) {
            this.failed.push({ label, actual: 'missing', expected: 'present' });
            return;
        }
        body(record);
    }

    finish(fileName: string): void {
        writeEvidence(fileName, { passed: this.passed, failed: this.failed, findings: this.findings, skipped: this.skipped });
        for (const entry of this.failed) console.error(`FAIL: ${this.provider}: ${entry.label}: got ${JSON.stringify(entry.actual)}, expected ${JSON.stringify(entry.expected)}`);
        if (this.failed.length > 0) {
            throw new Error(`${this.failed.length} check(s) failed: ${this.failed.map((entry) => `${entry.label}: got ${JSON.stringify(entry.actual)}, expected ${JSON.stringify(entry.expected)}`).join('; ')}`);
        }
        expect(this.passed.length).toBeGreaterThan(0);
    }
}

type ProductLike = { name?: string | null; product_id: string; price_detail?: unknown };
type DiscountLike = { code: string; amount: number; type: string; subscription_cycles?: number | null; restricted_to: string[]; usage_limit?: number | null };

export type RecurringExpectation = { price: number; currency: string; interval: 'Month' | 'Year'; trialDays?: number };

export function checkRecurring(checks: Checks, label: string, product: ProductLike | undefined, want: RecurringExpectation): void {
    checks.with(label, product, (p) => {
        const d = (p.price_detail ?? {}) as Record<string, unknown>;
        checks.equal(`${label}: price type`, d.type, 'recurring_price');
        checks.equal(`${label}: price`, d.price, want.price);
        checks.equal(`${label}: currency`, d.currency, want.currency);
        checks.equal(`${label}: billing interval`, [d.payment_frequency_interval, d.payment_frequency_count], [want.interval, 1]);
        checks.equal(`${label}: subscription period`, [d.subscription_period_interval, d.subscription_period_count], ['Year', 20]);
        if (want.trialDays !== undefined) checks.equal(`${label}: trial days`, d.trial_period_days ?? 0, want.trialDays);
    });
}

export function checkOneTime(checks: Checks, label: string, product: ProductLike | undefined, want: { price: number; currency: string }): void {
    checks.with(label, product, (p) => {
        const d = (p.price_detail ?? {}) as Record<string, unknown>;
        checks.equal(`${label}: price type`, d.type, 'one_time_price');
        checks.equal(`${label}: price`, d.price, want.price);
        checks.equal(`${label}: currency`, d.currency, want.currency);
    });
}

export type DiscountExpectation = {
    /** Defaults to 'percentage' */
    type?: 'percentage' | 'flat';
    /** basis points for percentage discounts; at least 1 for flat ones (the deduction is in currencyOptions) */
    amount: number;
    /** flat discounts: [currency, deduction in the smallest unit, is default] */
    currencyOptions?: [string, number, boolean][];
    cycles: number | null;
    restrictedTo: string[];
    usageLimit: number | null;
    /** Fields the provider is known not to carry over: reported as findings instead of failures */
    knownGaps?: ('cycles' | 'restrictedTo')[];
};

export function checkDiscount(checks: Checks, label: string, discount: DiscountLike | undefined, want: DiscountExpectation): void {
    checks.with(label, discount, (d) => {
        const gap = (field: 'cycles' | 'restrictedTo') => (want.knownGaps?.includes(field) ? checks.finding.bind(checks) : checks.equal.bind(checks));
        checks.equal(`${label}: type`, d.type, want.type ?? 'percentage');
        checks.equal(`${label}: amount`, d.amount, want.amount);
        if (want.currencyOptions) {
            const rows = ((d as { currency_options?: { currency: string; max_amount_possible: number | null; is_default: boolean }[] }).currency_options ?? [])
                .map((o) => [o.currency, o.max_amount_possible, o.is_default]);
            checks.equal(`${label}: currency_options`, rows, want.currencyOptions);
        }
        gap('cycles')(`${label}: subscription_cycles`, d.subscription_cycles ?? null, want.cycles);
        gap('restrictedTo')(`${label}: restricted_to`, [...d.restricted_to].sort(), [...want.restrictedTo].sort());
        checks.equal(`${label}: usage_limit`, d.usage_limit ?? null, want.usageLimit);
    });
}

/** Finds a record whose field contains the given text (case-insensitive). */
export function byText<T>(items: T[], field: (item: NoInfer<T>) => string | null | undefined, text: string): T | undefined {
    return items.find((item) => (field(item) ?? '').toLowerCase().includes(text.toLowerCase()));
}
