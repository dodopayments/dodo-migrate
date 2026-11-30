/**
 * Headless test-card checkouts for providers whose license keys can only be minted by a purchase (Creem, Lemon Squeezy).
 * Uses playwright-core with a locally installed Chromium: PLAYWRIGHT_CHROMIUM, else Playwright's own cache
 * (~/Library/Caches/ms-playwright), else the installed Google Chrome. No browser -> the caller skips with a reason.
 */
import { chromium, type Browser, type Page } from 'playwright-core';
import { join } from 'node:path';
import { EVIDENCE_DIR, trace } from './env';

async function launch(): Promise<Browser> {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM;
    if (executablePath) return chromium.launch({ executablePath, headless: true });
    try {
        return await chromium.launch({ headless: true });
    } catch {
        return chromium.launch({ channel: 'chrome', headless: true });
    }
}

const availability = globalThis as typeof globalThis & { __e2eBrowser?: Promise<string | null> };

/** null when a browser can be launched, otherwise the reason it cannot. */
export function browserUnavailable(): Promise<string | null> {
    availability.__e2eBrowser ??= launch()
        .then(async (browser) => {
            await browser.close();
            return null;
        })
        .catch((error: Error) => `no Chromium/Chrome available for headless checkout (${error.message.split('\n')[0]}); set PLAYWRIGHT_CHROMIUM`);
    return availability.__e2eBrowser;
}

const CHECKOUT_TIMEOUT_MS = 4 * 60_000;

async function withPage(name: string, body: (page: Page) => Promise<void>): Promise<void> {
    trace(name, 'checkout: launching browser');
    const browser = await launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
    page.setDefaultTimeout(60_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            body(page),
            new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${name} checkout took longer than ${CHECKOUT_TIMEOUT_MS / 1000}s`)), CHECKOUT_TIMEOUT_MS))),
        ]);
        trace(name, `checkout: done at ${page.url()}`);
    } catch (error) {
        trace(name, `checkout: failed at ${page.url()}: ${(error as Error).message.split('\n')[0]}`);
        await page.screenshot({ path: join(EVIDENCE_DIR, `${name}-checkout-fail.png`), fullPage: true }).catch(() => undefined);
        throw error;
    } finally {
        clearTimeout(timer);
        await browser.close();
    }
}

/** Completes a Creem test checkout (card 4111…, US address). */
export function creemCheckout(checkoutUrl: string, email: string): Promise<void> {
    return withPage('creem', async (page) => {
        await page.goto(checkoutUrl, { waitUntil: 'networkidle', timeout: 60_000 });
        const emailInput = page.locator('#email');
        if (!(await emailInput.inputValue())) await emailInput.fill(email);
        await page.locator('#name').fill('E2E Buyer');
        await page.locator('button#_r_0_-form-item').click();
        await page.getByRole('option', { name: 'United States', exact: true }).click();
        await page.locator('input[name=addressLine1]').fill('1 Test St');
        await page.locator('input[name=city]').fill('New York');
        await page.locator('input[name=postalCode]').fill('10001');
        const state = page.locator('button').filter({ hasText: /^State$/ });
        if (await state.count()) {
            await state.first().click();
            await page.getByRole('option', { name: 'New York', exact: true }).click();
        }
        await page.getByRole('button', { name: 'Continue to payment' }).click();
        const inputs = page.frameLocator("iframe[src*='card-form']").locator('input');
        await inputs.first().waitFor({ timeout: 30_000 });
        const values = ['4111111111111111', '12/30', '123'];
        const count = Math.min(await inputs.count(), values.length);
        for (let i = 0; i < count; i++) {
            await inputs.nth(i).click();
            await inputs.nth(i).pressSequentially(values[i], { delay: 30 });
        }
        await page.locator('input[name=cardHolderName]').fill('E2E Buyer');
        await page.getByRole('button', { name: /^Pay \$/ }).click();
        await page.waitForURL((url) => url.pathname.endsWith('/return') || !url.pathname.includes('/checkout/'), { timeout: 90_000 });
    });
}

/** Completes a Lemon Squeezy test-mode checkout on a buy URL (card 4242…, US address). */
export function lemonSqueezyCheckout(buyUrl: string, email: string): Promise<void> {
    const url = new URL(buyUrl);
    url.searchParams.set('checkout[email]', email);
    url.searchParams.set('checkout[name]', 'E2E Buyer');
    url.searchParams.set('checkout[billing_address][country]', 'US');
    url.searchParams.set('checkout[billing_address][zip]', '10001');
    return withPage('lemonsqueezy', async (page) => {
        await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForTimeout(6_000);
        let frame = undefined as ReturnType<Page['frames']>[number] | undefined;
        for (let i = 0; i < 30 && !frame; i++) {
            for (const f of page.frames()) {
                if (await f.locator('input[name=number]').count().catch(() => 0)) frame = f;
            }
            if (!frame) await page.waitForTimeout(1_000);
        }
        if (!frame) throw new Error('Lemon Squeezy card frame not found');
        const fillIfVisible = async (placeholder: string | RegExp, value: string) => {
            const input = page.getByPlaceholder(placeholder);
            if ((await input.isVisible()) && !(await input.inputValue())) await input.fill(value);
        };
        await fillIfVisible(/john@example.com/, email);
        await frame.locator('input[name=number]').pressSequentially('4242424242424242', { delay: 25 });
        await frame.locator('input[name=expiry]').pressSequentially('1230', { delay: 25 });
        await frame.locator('input[name=cvc]').pressSequentially('123', { delay: 25 });
        await fillIfVisible('John More Doe', 'E2E Buyer');
        await fillIfVisible('Address line 1', '1 Test St');
        await fillIfVisible('City', 'New York');
        await fillIfVisible('ZIP', '10001');
        const state = page.getByPlaceholder(/select a state/i);
        if (await state.isVisible()) {
            await state.click();
            await state.pressSequentially('New York', { delay: 30 });
            await page.waitForTimeout(500);
            await page.keyboard.press('Enter');
            await page.waitForTimeout(800);
        }
        await page.getByRole('button', { name: /^Pay / }).click();
        await page.waitForTimeout(20_000);
    });
}

/** Polls `probe` until it returns a value (or the timeout passes). */
export async function waitFor<T>(label: string, probe: () => Promise<T | undefined>, timeoutMs = 120_000): Promise<T> {
    trace('wait', `waiting for ${label}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await probe();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 4_000));
    }
    throw new Error(`timed out waiting for ${label}`);
}
