import { describe, expect, test } from 'bun:test';
import { monthsToCycles } from '../../src/utils/common';

describe('monthsToCycles', () => {
    test('keeps the months as cycles when every plan is monthly', () => {
        expect(monthsToCycles(3, ['month'])).toEqual({ cycles: 3 });
    });

    test('turns 12 months into 1 cycle when every plan is yearly', () => {
        expect(monthsToCycles(12, ['year'])).toEqual({ cycles: 1 });
    });

    test('rounds a partial year up on yearly plans', () => {
        expect(monthsToCycles(13, ['year'])).toEqual({ cycles: 2 });
    });

    test('keeps the months and warns when monthly and yearly plans are mixed', () => {
        const result = monthsToCycles(3, ['month', 'year']);

        expect(result.cycles).toBe(3);
        expect(result.warning).toContain('repeats 3 months; on yearly plans this is 3 renewals');
    });

    test('keeps the months when the discount applies to no known plans', () => {
        expect(monthsToCycles(3, [])).toEqual({ cycles: 3 });
    });
});
