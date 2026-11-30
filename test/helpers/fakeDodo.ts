/**
 * An in-memory Dodo Payments REST API (test mode, https://test.dodopayments.com) served through the fetch router.
 * The dodopayments SDK talks to it unchanged, so provider code runs against it exactly as against the real API.
 *
 * Covered: brands, products (create / list / retrieve / update / archive), discounts (create / list / retrieve /
 * update / delete), customers (create / list / retrieve) and license_keys (create / list / retrieve / update).
 * Lists are zero-based page_number + page_size, answer `{ items }`, and an out-of-range page is empty (which is how
 * the SDK's pagination stops). Invalid bodies get 422; duplicates (discount code, license key) get 409 with
 * `x-should-retry: false` so the SDK does not spend seconds retrying them.
 */
import { jsonResponse, registerHost, type FakeRequest } from './http';
import { validatePrice, validateProductCreate } from './fakeDodoValidation';
import { BUSINESS_ID, invalid, notFound, ok, paginate, routeCustomers, routeDiscounts, routeLicenseKeys, type Body, type Reply } from './fakeDodoRoutes';

export const DODO_TEST_ORIGIN = 'https://test.dodopayments.com';

type Metadata = Record<string, string>;
export type FakeBrand = { brand_id: string; name: string };
export type FakeProduct = {
    product_id: string;
    brand_id: string;
    name: string;
    description: string | null;
    tax_category: string;
    price: Record<string, any>;
    license_key_enabled: boolean;
    metadata: Metadata;
    archived: boolean;
    created_at: string;
};
export type FakeDiscount = Record<string, any> & { discount_id: string; code: string; created_at: string };
export type FakeCustomer = { customer_id: string; email: string; name: string; phone_number: string | null; metadata: Metadata; created_at: string };
export type FakeLicenseKey = {
    id: string;
    key: string;
    customer_id: string;
    product_id: string;
    brand_id: string;
    activations_limit: number | null;
    expires_at: string | null;
    status: 'active' | 'disabled' | 'expired';
    created_at: string;
};

export class FakeDodo {
    brands: FakeBrand[] = [{ brand_id: 'brd_fake', name: 'Fake brand' }];
    products: FakeProduct[] = [];
    discounts: FakeDiscount[] = [];
    customers: FakeCustomer[] = [];
    licenseKeys: FakeLicenseKey[] = [];
    /** Every request received, for assertions on what the migrator called */
    readonly calls: { method: string; path: string; query: Record<string, string>; body: unknown }[] = [];
    private sequence = 0;

    get brandId(): string {
        return this.brands[0].brand_id;
    }

    /** Products that are not archived. */
    get activeProducts(): FakeProduct[] {
        return this.products.filter((product) => !product.archived);
    }

    nextId(prefix: string): string {
        this.sequence++;
        return `${prefix}_${String(this.sequence).padStart(4, '0')}`;
    }

    timestamp(): string {
        // Strictly increasing, so "oldest first" logic in providers is deterministic
        return new Date(Date.UTC(2026, 0, 1) + this.sequence * 1000).toISOString();
    }

    /** Seeds a product as if it had been created earlier (validation is skipped). */
    seedProduct(product: Partial<FakeProduct> & { price: Record<string, any> }): FakeProduct {
        const created: FakeProduct = {
            product_id: this.nextId('pdt'),
            brand_id: this.brandId,
            name: 'Seeded product',
            description: null,
            tax_category: 'saas',
            license_key_enabled: false,
            metadata: {},
            archived: false,
            created_at: this.timestamp(),
            ...product
        };
        this.products.push(created);
        return created;
    }

    handle(request: Omit<FakeRequest, 'params'>): Response {
        const path = request.url.pathname;
        this.calls.push({ method: request.method, path, query: Object.fromEntries(request.url.searchParams), body: request.body });
        if (!request.headers.get('authorization')?.startsWith('Bearer ')) {
            return jsonResponse(401, { code: 'UNAUTHORIZED', message: 'missing bearer token' });
        }
        const reply = this.route(request.method, path.split('/').filter(Boolean), request.url.searchParams, (request.body ?? {}) as Body);
        return jsonResponse(reply.status, reply.body, reply.headers);
    }

    private route(method: string, segments: string[], query: URLSearchParams, body: Body): Reply {
        const [resource, id, action] = segments;
        switch (resource) {
            case 'brands':
                return this.routeBrands(method, id, body);
            case 'products':
                return this.routeProducts(method, id, action, query, body);
            case 'discounts':
                return routeDiscounts(this, method, id, action, query, body);
            case 'customers':
                return routeCustomers(this, method, id, query, body);
            case 'license_keys':
                return routeLicenseKeys(this, method, id, query, body);
            default:
                return notFound(`route /${segments.join('/')}`);
        }
    }

    private routeBrands(method: string, id: string | undefined, body: Body): Reply {
        if (method === 'GET' && !id) return ok({ items: this.brands });
        if (method === 'GET' && id) {
            const brand = this.brands.find((b) => b.brand_id === id);
            return brand ? ok(brand) : notFound(`brand ${id}`);
        }
        if (method === 'POST' && !id) {
            const brand = { brand_id: this.nextId('brd'), name: String(body.name ?? 'Unnamed') };
            this.brands.push(brand);
            return ok(brand);
        }
        return notFound(`${method} /brands`);
    }

    private productView(product: FakeProduct) {
        return {
            product_id: product.product_id,
            brand_id: product.brand_id,
            business_id: BUSINESS_ID,
            name: product.name,
            description: product.description,
            tax_category: product.tax_category,
            price: product.price,
            license_key_enabled: product.license_key_enabled,
            metadata: product.metadata,
            is_recurring: product.price.type === 'recurring_price',
            created_at: product.created_at,
            updated_at: product.created_at,
            entitlements: [],
            credit_entitlements: []
        };
    }

    private productListView(product: FakeProduct) {
        const view = this.productView(product);
        return { ...view, price: product.price.price ?? null, currency: product.price.currency ?? null, price_detail: product.price };
    }

    private routeProducts(method: string, id: string | undefined, action: string | undefined, query: URLSearchParams, body: Body): Reply {
        if (!id) {
            if (method === 'GET') {
                const archived = query.get('archived') === 'true';
                const brandId = query.get('brand_id');
                const matching = this.products.filter((p) => p.archived === archived && (!brandId || p.brand_id === brandId));
                return paginate(matching.map((p) => this.productListView(p)), query);
            }
            if (method === 'POST') {
                const problems = validateProductCreate(body, (brandId) => this.brands.some((b) => b.brand_id === brandId));
                if (problems.length > 0) return invalid(problems);
                const product = this.seedProduct({
                    brand_id: body.brand_id ?? this.brandId,
                    name: body.name,
                    description: body.description ?? null,
                    tax_category: body.tax_category,
                    price: body.price,
                    license_key_enabled: Boolean(body.license_key_enabled),
                    metadata: body.metadata ?? {}
                });
                return ok(this.productView(product));
            }
            return notFound(`${method} /products`);
        }

        const product = this.products.find((p) => p.product_id === id);
        if (!product) return notFound(`product ${id}`);
        if (method === 'GET' && !action) return ok(this.productView(product));
        if (method === 'DELETE' && !action) {
            product.archived = true;
            return { status: 204 };
        }
        if (method === 'POST' && action === 'unarchive') {
            product.archived = false;
            return { status: 204 };
        }
        if (method === 'PATCH' && !action) {
            if (body.price !== undefined) {
                const problems = validatePrice(body.price);
                if (problems.length > 0) return invalid(problems);
                product.price = body.price;
            }
            if (body.name !== undefined) product.name = body.name;
            if (body.description !== undefined) product.description = body.description;
            if (body.license_key_enabled !== undefined && body.license_key_enabled !== null) product.license_key_enabled = Boolean(body.license_key_enabled);
            if (body.metadata !== undefined) product.metadata = body.metadata;
            return { status: 204 };
        }
        return notFound(`${method} /products/${id}/${action ?? ''}`);
    }
}

/** Creates a fresh fake Dodo API and routes https://test.dodopayments.com to it (replacing any earlier one). */
export function createFakeDodo(): FakeDodo {
    const dodo = new FakeDodo();
    registerHost(DODO_TEST_ORIGIN, (request) => dodo.handle(request));
    return dodo;
}
