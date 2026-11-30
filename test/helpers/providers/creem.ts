/**
 * A fake Creem API (fetch-based, `x-api-key` header). Only the origins are fixed here; the Creem provider's tests
 * add the routes they need with RouteTable.on() / .json().
 */
import { RouteTable } from '../http';

export const CREEM_ORIGINS = { test: 'https://test-api.creem.io', live: 'https://api.creem.io' } as const;

export function createCreemFake(environment: keyof typeof CREEM_ORIGINS = 'test'): RouteTable {
    return new RouteTable(CREEM_ORIGINS[environment]).install();
}
