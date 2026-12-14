/**
 * Products, discounts and customers steps of the Waffo Pancake migration. Each step previews what it will create, asks
 * for confirmation (skipped without a terminal) and skips anything an earlier run already created.
 */
import DodoPayments from 'dodopayments';
import { select } from '@inquirer/prompts';
import { logger } from '../../utils/logger';
import { describeDiscountValue, retryWithBackoff } from '../../utils/common';
import { listDiscountCodes, mapCustomersByEmail, mapMigratedProducts } from '../../utils/dodo';
import type { WaffoClient, WaffoCustomer } from './api';
import { planCoupon, planProduct, type PlannedDiscount, type PlannedProduct, type ProductOptions } from './mapping';

async function confirm(message: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        logger.log('Non-interactive mode: proceeding automatically');
        return true;
    }
    const answer = await select({ message, choices: [{ name: 'Yes', value: 'yes' }, { name: 'No', value: 'no' }] });
    return answer === 'yes';
}

export async function migrateProducts(waffo: WaffoClient, client: DodoPayments, storeId: string, options: ProductOptions): Promise<void> {
    logger.info('=== Starting Products Migration ===');
    const [onetime, subscription] = [await waffo.onetimeProducts(storeId), await waffo.subscriptionProducts(storeId)];
    const products = [
        ...onetime.map((product) => ({ kind: 'onetime' as const, ...product })),
        ...subscription.map((product) => ({ kind: 'subscription' as const, ...product }))
    ];
    logger.log(`Found ${onetime.length} one-time and ${subscription.length} subscription products in Waffo`);

    const alreadyMigrated = await mapMigratedProducts(client, options.brandId, 'waffo_product_id');
    const toCreate: PlannedProduct[] = [];
    let alreadyMigratedCount = 0;
    for (const product of products) {
        if (product.status !== 'active') {
            logger.log(`Skipping ${product.status} product: ${product.name}`);
            continue;
        }
        if (alreadyMigrated.has(product.id)) {
            alreadyMigratedCount++;
            continue;
        }
        const planned = planProduct(product, options);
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
    toCreate.forEach((item, index) => logger.log(`${index + 1}. ${item.label} (Waffo ID: ${item.waffoId})`));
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

export async function migrateDiscounts(waffo: WaffoClient, client: DodoPayments, storeId: string, brandId: string, currency?: string): Promise<void> {
    logger.info('=== Starting Discounts Migration ===');
    const coupons = await waffo.coupons(storeId);
    logger.log(`Found ${coupons.length} coupons in Waffo`);
    if (coupons.length === 0) return;

    const existingCodes = await listDiscountCodes(client);
    const context = { brandId, currency, dodoIdsByWaffoProduct: await mapMigratedProducts(client, brandId, 'waffo_product_id') };
    const toCreate: PlannedDiscount[] = [];
    let alreadyMigratedCount = 0;

    for (const coupon of coupons) {
        if (coupon.status !== 'active') {
            logger.log(`Skipping ${coupon.status} coupon: ${coupon.code}`);
            continue;
        }
        if (coupon.redeemBy && new Date(coupon.redeemBy) < new Date()) {
            logger.log(`Skipping expired coupon: ${coupon.code}`);
            continue;
        }
        const promotionCodes = coupon.promotionCodesCount > 0 ? await waffo.promotionCodes(coupon.id) : [];
        const { planned, skipped, warnings } = planCoupon(coupon, promotionCodes, context);
        [...skipped, ...warnings].forEach((message) => logger.warn(message));
        for (const item of planned) {
            if (existingCodes.has(item.data.code.toLowerCase())) {
                alreadyMigratedCount++;
                continue;
            }
            toCreate.push(item);
        }
    }

    if (alreadyMigratedCount > 0) logger.log(`${alreadyMigratedCount} discount code(s) already exist in Dodo Payments and will be skipped`);
    if (toCreate.length === 0) {
        logger.log('No discounts to migrate');
        return;
    }

    logger.log('\n[PREVIEW] Discounts to be migrated:');
    toCreate.forEach(({ data, source }, index) => {
        const scope = data.restricted_to ? `${data.restricted_to.length} product(s)` : 'all products';
        const cycles = data.subscription_cycles ? `${data.subscription_cycles} billing period(s)` : 'every renewal';
        logger.log(`${index + 1}. ${data.code} - ${describeDiscountValue(data)} (${scope}), ${cycles}, ${data.usage_limit ? `${data.usage_limit} uses` : 'unlimited uses'} [${source}]`);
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

export async function migrateCustomers(client: DodoPayments, waffoCustomers: WaffoCustomer[]): Promise<void> {
    logger.info('=== Starting Customers Migration ===');
    logger.log(`Found ${waffoCustomers.length} customers in Waffo`);
    const existing = await mapCustomersByEmail(client);
    const toCreate: { email: string; name: string; waffoId: string }[] = [];
    const planned = new Set<string>();
    let alreadyMigratedCount = 0;

    for (const customer of waffoCustomers) {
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
        toCreate.push({ email, name: customer.name?.trim() || email, waffoId: customer.id });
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
            const result = await retryWithBackoff(() => client.customers.create({
                email: customer.email,
                name: customer.name,
                metadata: { migrated_from: 'waffo', waffo_customer_id: customer.waffoId }
            }), { label: `create customer ${customer.email}` });
            logger.success(`Migrated: ${customer.email} (Dodo ID: ${result.customer_id})`);
            created++;
        } catch (error: any) {
            logger.error(`Failed to migrate customer "${customer.email}": ${error.message}`);
        }
    }
    logger.success(`Customers migration completed: ${created} of ${toCreate.length} created`);
}
