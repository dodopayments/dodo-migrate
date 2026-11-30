/**
 * Products, discounts and customers steps of the Creem migration. Each step previews what it will create, asks for
 * confirmation (skipped without a terminal) and skips anything an earlier run already created.
 */
import DodoPayments from 'dodopayments';
import { select } from '@inquirer/prompts';
import { logger } from '../../utils/logger';
import { retryWithBackoff } from '../../utils/common';
import { listDiscountCodes, mapCustomersByEmail, mapMigratedProducts } from '../../utils/dodo';
import type { CreemClient, CreemCustomer, CreemProduct } from './api';
import { planDiscount, planProduct, type PlannedDiscount, type PlannedProduct } from './mapping';

export async function confirm(message: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        logger.log('Non-interactive mode: proceeding automatically');
        return true;
    }
    const answer = await select({ message, choices: [{ name: 'Yes', value: 'yes' }, { name: 'No', value: 'no' }] });
    return answer === 'yes';
}

export async function migrateProducts(client: DodoPayments, brandId: string, creemProducts: CreemProduct[]): Promise<void> {
    logger.info('=== Starting Products Migration ===');
    const alreadyMigrated = await mapMigratedProducts(client, brandId, 'creem_product_id');
    const toCreate: PlannedProduct[] = [];
    let alreadyMigratedCount = 0;

    for (const product of creemProducts) {
        if (product.status !== 'active') {
            logger.log(`Skipping ${product.status} product: ${product.name}`);
            continue;
        }
        if (alreadyMigrated.has(product.id)) {
            alreadyMigratedCount++;
            continue;
        }
        const planned = planProduct(product, brandId);
        if ('skip' in planned) {
            logger.warn(planned.skip);
            continue;
        }
        planned.warnings.forEach((warning) => logger.warn(warning));
        toCreate.push(planned);
    }

    if (alreadyMigratedCount > 0) logger.log(`${alreadyMigratedCount} product(s) were already migrated by an earlier run and will be skipped`);
    if (toCreate.length === 0) {
        logger.log('No products to migrate');
        return;
    }

    logger.log('\n[PREVIEW] Products to be migrated:');
    toCreate.forEach((item, index) => logger.log(`${index + 1}. ${item.label} (Creem ID: ${item.creemId})`));
    if (!await confirm(`Proceed with migrating ${toCreate.length} products to Dodo Payments?`)) {
        logger.log('Products migration cancelled by user.');
        return;
    }

    let created = 0;
    for (const item of toCreate) {
        try {
            const product = await retryWithBackoff(() => client.products.create(item.data), { label: `create product ${item.data.name}` });
            logger.success(`Migrated: ${item.data.name} (Dodo ID: ${product.product_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate product "${item.data.name}": ${error.message}`);
        }
    }
    logger.success(`Products migration completed: ${created} of ${toCreate.length} created`);
}

export async function migrateDiscounts(creem: CreemClient, client: DodoPayments, brandId: string, creemProducts: CreemProduct[]): Promise<void> {
    logger.info('=== Starting Discounts Migration ===');
    const discounts = await creem.discounts();
    logger.log(`Found ${discounts.length} discounts in Creem`);
    if (discounts.length === 0) return;

    const existingCodes = await listDiscountCodes(client);
    const context = {
        brandId,
        dodoIdsByCreemProduct: await mapMigratedProducts(client, brandId, 'creem_product_id'),
        creemProductsById: new Map(creemProducts.map((product) => [product.id, product]))
    };
    const toCreate: PlannedDiscount[] = [];
    let alreadyMigratedCount = 0;

    for (const discount of discounts) {
        if (discount.status !== 'active') {
            logger.log(`Skipping ${discount.status} discount: ${discount.code}`);
            continue;
        }
        if (discount.expiry_date && new Date(discount.expiry_date) < new Date()) {
            logger.log(`Skipping expired discount: ${discount.code}`);
            continue;
        }
        if (existingCodes.has(discount.code.toLowerCase())) {
            alreadyMigratedCount++;
            continue;
        }
        const planned = planDiscount(discount, context);
        if ('skip' in planned) {
            logger.warn(planned.skip);
            continue;
        }
        toCreate.push(planned);
    }

    if (alreadyMigratedCount > 0) logger.log(`${alreadyMigratedCount} discount(s) already exist in Dodo Payments and will be skipped`);
    if (toCreate.length === 0) {
        logger.log('No discounts to migrate');
        return;
    }

    logger.log('\n[PREVIEW] Discounts to be migrated:');
    toCreate.forEach(({ data, warning }, index) => {
        const scope = data.restricted_to ? `${data.restricted_to.length} product(s)` : 'all products';
        const cycles = data.subscription_cycles ? `${data.subscription_cycles} billing period(s)` : 'every renewal';
        logger.log(`${index + 1}. ${data.code} - ${data.amount / 100}% off (${scope}), ${cycles}, ${data.usage_limit ? `${data.usage_limit} uses` : 'unlimited uses'}`);
        if (warning) logger.log(`   ${warning}`);
    });
    if (!await confirm(`Proceed with migrating ${toCreate.length} discounts to Dodo Payments?`)) {
        logger.log('Discounts migration cancelled by user.');
        return;
    }

    let created = 0;
    for (const { data } of toCreate) {
        try {
            const discount = await retryWithBackoff(() => client.discounts.create(data), { label: `create discount ${data.code}` });
            logger.success(`Migrated: ${data.code} (Dodo ID: ${discount.discount_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate discount "${data.code}": ${error.message}`);
        }
    }
    logger.success(`Discounts migration completed: ${created} of ${toCreate.length} created`);
}

export async function migrateCustomers(client: DodoPayments, creemCustomers: CreemCustomer[]): Promise<void> {
    logger.info('=== Starting Customers Migration ===');
    const existing = await mapCustomersByEmail(client);
    const toCreate: { email: string; name: string; creemId: string }[] = [];
    const planned = new Set<string>();
    let alreadyMigratedCount = 0;

    for (const customer of creemCustomers) {
        const email = customer.email?.trim();
        if (!email) {
            logger.log(`Skipping customer ${customer.id} - no email address`);
            continue;
        }
        const key = email.toLowerCase();
        if (existing.has(key) || planned.has(key)) {
            alreadyMigratedCount++;
            continue;
        }
        planned.add(key);
        toCreate.push({ email, name: customer.name?.trim() || email, creemId: customer.id });
    }

    if (alreadyMigratedCount > 0) logger.log(`${alreadyMigratedCount} customer(s) already exist in Dodo Payments (matched by email) and will be skipped`);
    if (toCreate.length === 0) {
        logger.log('No customers to migrate');
        return;
    }

    logger.log('\n[PREVIEW] Customers to be migrated:');
    toCreate.forEach((customer, index) => logger.log(`${index + 1}. ${customer.name} (${customer.email})`));
    if (!await confirm(`Proceed with migrating ${toCreate.length} customers to Dodo Payments?`)) {
        logger.log('Customers migration cancelled by user.');
        return;
    }

    let created = 0;
    for (const customer of toCreate) {
        try {
            const result = await createCustomer(client, customer);
            logger.success(`Migrated: ${customer.email} (Dodo ID: ${result})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate customer "${customer.email}": ${error.message}`);
        }
    }
    logger.success(`Customers migration completed: ${created} of ${toCreate.length} created`);
}

/** Creates one Dodo customer from a Creem customer and returns its Dodo ID. */
export async function createCustomer(client: DodoPayments, customer: { email: string; name: string; creemId: string }): Promise<string> {
    const created = await retryWithBackoff(() => client.customers.create({
        email: customer.email,
        name: customer.name,
        metadata: { migrated_from: 'creem', creem_customer_id: customer.creemId }
    }), { label: `create customer ${customer.email}` });
    return created.customer_id;
}
