/**
 * Replaces `@polar-sh/sdk` with an in-memory fake. Configure it per test with `polarFake.reset({...})`.
 * Every list call answers `{ result: { items, pagination: { totalCount, maxPage } } }` for the requested 1-based page,
 * `polarFake.pageSize` items at a time. `polarFake.clientOptions` records what `new Polar(options)` received
 * (accessToken, server, ...).
 *
 * Import this module in the provider's test file.
 */
import { mock } from 'bun:test';
// Evaluate the real module first so mock.module() patches it in place (see ../prompts.ts)
import '@polar-sh/sdk';

type PolarObject = Record<string, any> & { id: string };

export type PolarFakeData = {
    organizations: PolarObject[];
    products: PolarObject[];
    discounts: PolarObject[];
    customers: PolarObject[];
    licenseKeys: PolarObject[];
};

type ListResource = keyof PolarFakeData;

const emptyData = (): PolarFakeData => ({
    organizations: [{ id: 'org_fake', name: 'Fake org' }],
    products: [],
    discounts: [],
    customers: [],
    licenseKeys: []
});

export const polarFake = {
    data: emptyData(),
    pageSize: 100,
    clientOptions: [] as Record<string, unknown>[],
    listCalls: [] as { resource: ListResource; params: Record<string, unknown> }[],
    /** When set, list calls for this resource reject with this error */
    failures: {} as Partial<Record<ListResource, Error>>,
    reset(data: Partial<PolarFakeData> = {}): void {
        this.data = { ...emptyData(), ...data };
        this.pageSize = 100;
        this.clientOptions = [];
        this.listCalls = [];
        this.failures = {};
    }
};

async function list(resource: ListResource, params: Record<string, any> = {}) {
    polarFake.listCalls.push({ resource, params });
    const failure = polarFake.failures[resource];
    if (failure) throw failure;
    const items = polarFake.data[resource];
    const page = Number(params.page ?? 1);
    const size = polarFake.pageSize;
    return {
        result: {
            items: items.slice((page - 1) * size, page * size),
            pagination: { totalCount: items.length, maxPage: Math.max(1, Math.ceil(items.length / size)) }
        }
    };
}

const lister = (resource: ListResource) => ({ list: (params?: Record<string, unknown>) => list(resource, params) });

class FakePolar {
    readonly organizations = lister('organizations');
    readonly products = lister('products');
    readonly discounts = lister('discounts');
    readonly customers = lister('customers');
    readonly licenseKeys = lister('licenseKeys');

    constructor(options: Record<string, unknown> = {}) {
        polarFake.clientOptions.push(options);
    }
}

mock.module('@polar-sh/sdk', () => ({ Polar: FakePolar }));
