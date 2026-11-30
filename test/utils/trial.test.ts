import { describe, expect, test } from 'bun:test';
import { trialPeriodDays } from '../../src/utils/common';

describe('trialPeriodDays', () => {
    test('is 0 when there is no trial', () => {
        expect(trialPeriodDays(null, null)).toBe(0);
        expect(trialPeriodDays(undefined, undefined)).toBe(0);
    });

    test('converts days, weeks, months and years like the Lemon Squeezy provider', () => {
        expect(trialPeriodDays('day', 14)).toBe(14);
        expect(trialPeriodDays('week', 2)).toBe(14);
        expect(trialPeriodDays('month', 1)).toBe(30);
        expect(trialPeriodDays('year', 1)).toBe(365);
    });

    test('is null when the trial cannot be converted', () => {
        expect(trialPeriodDays('fortnight', 1)).toBeNull();
        expect(trialPeriodDays('day', 0)).toBeNull();
        expect(trialPeriodDays('day', 1.5)).toBeNull();
        expect(trialPeriodDays('day', null)).toBeNull();
        expect(trialPeriodDays(null, 3)).toBeNull();
    });
});
