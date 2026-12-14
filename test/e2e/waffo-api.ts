/**
 * Signed calls to the real Waffo Pancake API for the E2E guard, seeder and cleanup, using the CLI's own signer.
 * Keys come from the environment (WAFFO_PRIVATE_KEY, WAFFO_MERCHANT_ID).
 */
import { WaffoClient, parsePrivateKey } from '../../src/providers/waffo/api';
import { envKey } from './env';

let client: WaffoClient | undefined;

function waffo(): WaffoClient {
    client ??= new WaffoClient(envKey('WAFFO_MERCHANT_ID'), parsePrivateKey(envKey('WAFFO_PRIVATE_KEY')));
    return client;
}

export const waffoGraphql = <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => waffo().graphql<T>(query, variables);

/** A REST write action (`/v1/actions/...`); returns the response `data`. */
export const waffoAction = <T = any>(path: string, body: unknown): Promise<T> => waffo().post<T>(`/v1/actions/${path}`, body, path);
