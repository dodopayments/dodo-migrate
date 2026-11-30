/**
 * A globalThis.fetch router for tests. Every request is dispatched by host to a registered fake; any other host
 * (npm registry, a real provider, live.dodopayments.com, ...) gets a 404 and never reaches the network.
 *
 * Provider fakes are built from RouteTable (method + path pattern -> handler). See ./providers/* for ready-made
 * Paddle, Lemon Squeezy, Gumroad and Creem tables.
 */

export type FakeRequest = {
    method: string;
    url: URL;
    headers: Headers;
    /** Parsed JSON body, raw text when it is not JSON, or null when there is no body */
    body: unknown;
    /** Values of `:name` segments in the matched path pattern */
    params: Record<string, string>;
};

export type FakeReply = { status?: number; body?: unknown; headers?: Record<string, string> };
export type RouteHandler = (request: FakeRequest) => FakeReply | Promise<FakeReply>;
export type HostHandler = (request: Omit<FakeRequest, 'params'>) => Response | Promise<Response>;

export type LoggedRequest = { method: string; url: string; handled: boolean };

const hosts = new Map<string, HostHandler>();

/** Every request that went through the router, in order (including those to unknown hosts). */
export const requestLog: LoggedRequest[] = [];

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    const hasBody = body !== undefined && status !== 204;
    return new Response(hasBody ? JSON.stringify(body) : null, {
        status,
        headers: { ...(hasBody ? { 'content-type': 'application/json' } : {}), ...headers }
    });
}

function parseBody(text: string): unknown {
    if (text === '') return null;
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function routerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const handler = hosts.get(url.host);
    requestLog.push({ method: request.method, url: url.href, handled: Boolean(handler) });
    if (!handler) {
        return jsonResponse(404, { error: `fake fetch router: no fake registered for host ${url.host}` });
    }
    const body = parseBody(await request.text());
    return handler({ method: request.method, url, headers: request.headers, body });
}

/** Routes requests for `origin`'s host to `handler`, replacing any earlier registration for that host. */
export function registerHost(origin: string, handler: HostHandler): void {
    hosts.set(new URL(origin).host, handler);
}

/** Forgets every registered host and clears the request log. */
export function resetFetchRouter(): void {
    hosts.clear();
    requestLog.length = 0;
}

globalThis.fetch = Object.assign(routerFetch, { preconnect: () => {} });

type Route = { method: string; pattern: RegExp; keys: string[]; handler: RouteHandler };

function compilePath(path: string): { pattern: RegExp; keys: string[] } {
    const keys: string[] = [];
    const source = path
        .split('/')
        .map((segment) => {
            if (!segment.startsWith(':')) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            keys.push(segment.slice(1));
            return '([^/]+)';
        })
        .join('/');
    return { pattern: new RegExp(`^${source}$`), keys };
}

/**
 * A fake HTTP API for one origin. Routes match on method and URL path; the query string is available on
 * `request.url.searchParams`. Unmatched requests get a 404 and are recorded in `unmatched`.
 */
export class RouteTable {
    readonly calls: { method: string; path: string; query: Record<string, string>; body: unknown }[] = [];
    readonly unmatched: string[] = [];
    private readonly routes: Route[] = [];

    constructor(readonly origin: string) {}

    on(method: string, path: string, handler: RouteHandler): this {
        this.routes.push({ method: method.toUpperCase(), ...compilePath(path), handler });
        return this;
    }

    /** Shorthand for a route that always answers with the same JSON body. */
    json(method: string, path: string, body: unknown, status = 200): this {
        return this.on(method, path, () => ({ status, body }));
    }

    /** Registers this table with the fetch router. */
    install(): this {
        registerHost(this.origin, (request) => this.handle(request));
        return this;
    }

    private async handle(request: Omit<FakeRequest, 'params'>): Promise<Response> {
        const path = request.url.pathname;
        this.calls.push({ method: request.method, path, query: Object.fromEntries(request.url.searchParams), body: request.body });
        for (const route of this.routes) {
            if (route.method !== request.method) continue;
            const match = route.pattern.exec(path);
            if (!match) continue;
            const params = Object.fromEntries(route.keys.map((key, index) => [key, decodeURIComponent(match[index + 1])]));
            const reply = await route.handler({ ...request, params });
            return jsonResponse(reply.status ?? 200, reply.body, reply.headers);
        }
        this.unmatched.push(`${request.method} ${path}${request.url.search}`);
        return jsonResponse(404, { error: `no fake route for ${request.method} ${path}` });
    }
}
