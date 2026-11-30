/**
 * License keys step of the Creem migration. Creem lists licenses per customer; each becomes a Dodo license key with
 * the same key string, attached to the Dodo customer (by email) and the Dodo product migrated from its Creem product.
 */
import DodoPayments from 'dodopayments';
import { logger } from '../../utils/logger';
import { retryWithBackoff } from '../../utils/common';
import { mapCustomersByEmail, mapMigratedProducts } from '../../utils/dodo';
import type { CreemClient, CreemCustomer, CreemLicense } from './api';
import { confirm, createCustomer } from './migrate';

type PlannedKey = {
    license: CreemLicense;
    productId: string;
    customer: { email: string; name: string; creemId: string; dodoId: string | null };
    /** Disabled and expired Creem licenses are created and then disabled */
    disabled: boolean;
    label: string;
};

const DODO_PAGE_SIZE = 100;

/** Finds an existing Dodo license key by key string within a product and disables it if it is still active. */
async function ensureDisabled(client: DodoPayments, key: string, productId: string): Promise<void> {
    let page = await client.licenseKeys.list({ product_id: productId, page_number: 0, page_size: DODO_PAGE_SIZE });
    while (true) {
        const existing = page.items.find((candidate) => candidate.key === key);
        if (existing) {
            if (existing.status !== 'disabled') await retryWithBackoff(() => client.licenseKeys.update(existing.id, { disabled: true }), { label: 'disable license key' });
            return;
        }
        if (!page.hasNextPage()) throw new Error('the existing key could not be found in Dodo Payments');
        page = await page.getNextPage();
    }
}

/** Dodo only accepts keys for products with license keys enabled; products migrated without the feature get it switched on. */
async function ensureLicenseKeysEnabled(client: DodoPayments, productId: string, enabled: Set<string>): Promise<void> {
    if (enabled.has(productId)) return;
    const product = await client.products.retrieve(productId);
    if (!product.license_key_enabled) {
        await client.products.update(productId, { license_key_enabled: true });
        logger.log(`Enabled license keys for product ${product.name}`);
    }
    enabled.add(productId);
}

async function planKeys(creem: CreemClient, client: DodoPayments, brandId: string, creemCustomers: CreemCustomer[], createMissingCustomers: boolean): Promise<PlannedKey[]> {
    const dodoProducts = await mapMigratedProducts(client, brandId, 'creem_product_id');
    const dodoCustomers = await mapCustomersByEmail(client);
    const planned: PlannedKey[] = [];
    let missingCustomer = 0;
    let missingProduct = 0;

    for (const customer of creemCustomers) {
        const licenses = await creem.licenses(customer.id);
        if (licenses.length === 0) continue;
        const email = customer.email?.trim();
        const dodoId = email ? dodoCustomers.get(email.toLowerCase()) ?? null : null;
        if (!email || (!dodoId && !createMissingCustomers)) {
            missingCustomer += licenses.length;
            continue;
        }
        for (const license of licenses) {
            const productId = dodoProducts.get(license.product_id)?.[0];
            if (!productId) {
                missingProduct++;
                continue;
            }
            const disabled = license.status === 'disabled' || license.status === 'expired';
            planned.push({
                license,
                productId,
                customer: { email, name: customer.name?.trim() || email, creemId: customer.id, dodoId },
                disabled,
                label: `****${license.key.slice(-6)} for ${email}${disabled ? ` - ${license.status}, will be disabled` : ''}`
            });
        }
    }

    if (missingCustomer > 0) logger.warn(`${missingCustomer} license key(s) skipped - their customer is not in Dodo Payments yet. Re-run with customers selected.`);
    if (missingProduct > 0) logger.warn(`${missingProduct} license key(s) skipped - their product has not been migrated to Dodo Payments. Migrate products first.`);
    return planned;
}

export async function migrateLicenseKeys(creem: CreemClient, client: DodoPayments, brandId: string, creemCustomers: CreemCustomer[], createMissingCustomers: boolean): Promise<void> {
    logger.info('=== Starting License Keys Migration ===');
    const toCreate = await planKeys(creem, client, brandId, creemCustomers, createMissingCustomers);
    if (toCreate.length === 0) {
        logger.log('No license keys to migrate');
        return;
    }

    logger.log('\n[PREVIEW] License keys to be migrated:');
    toCreate.forEach(({ license, label }, index) => {
        const limit = license.activation_limit !== null ? `${license.activation_limit} activations` : 'unlimited activations';
        logger.log(`${index + 1}. ${label} - ${limit} - expires: ${license.expires_at ? new Date(license.expires_at).toLocaleDateString() : 'never'}`);
    });
    if (!await confirm(`Proceed with migrating ${toCreate.length} license keys to Dodo Payments?`)) {
        logger.log('License keys migration cancelled by user.');
        return;
    }

    let created = 0;
    let alreadyExisted = 0;
    const licenseEnabled = new Set<string>();
    const createdCustomers = new Map<string, string>();
    for (const item of toCreate) {
        try {
            const customerKey = item.customer.email.toLowerCase();
            let customerId = item.customer.dodoId ?? createdCustomers.get(customerKey);
            if (!customerId) {
                customerId = await createCustomer(client, item.customer);
                createdCustomers.set(customerKey, customerId);
            }
            await ensureLicenseKeysEnabled(client, item.productId, licenseEnabled);
            const result = await retryWithBackoff(() => client.licenseKeys.create({
                key: item.license.key,
                customer_id: customerId!,
                product_id: item.productId,
                activations_limit: item.license.activation_limit ?? null,
                expires_at: item.license.expires_at ?? null
            }), { label: 'create license key' });
            if (item.disabled) {
                try {
                    await retryWithBackoff(() => client.licenseKeys.update(result.id, { disabled: true }), { label: 'disable license key' });
                } catch (error: any) {
                    logger.error(`License key ${item.label} was created (ID: ${result.id}) but could NOT be disabled: ${error.message}. It is currently active - disable it manually.`);
                    continue;
                }
            }
            logger.success(`Migrated license key: ${item.label} (Dodo ID: ${result.id})`);
            created++;
        } catch (error: any) {
            if (error.status !== 409) {
                logger.error(`Failed to migrate license key ${item.label}: ${error.message}`);
                continue;
            }
            // Already created by an earlier run, which may have been interrupted before disabling it
            if (item.disabled) {
                try {
                    await ensureDisabled(client, item.license.key, item.productId);
                } catch (disableError: any) {
                    logger.error(`License key ${item.label} already exists in Dodo but could NOT be confirmed disabled: ${disableError.message}. It may be active - disable it manually.`);
                    continue;
                }
            }
            alreadyExisted++;
        }
    }
    if (alreadyExisted > 0) logger.log(`${alreadyExisted} license key(s) already existed in Dodo Payments and were skipped`);
    logger.success(`License keys migration completed: ${created} of ${toCreate.length} created`);
}
