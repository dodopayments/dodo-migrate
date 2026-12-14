import { checkbox, input, password, select } from '@inquirer/prompts';
import type { TaxCategory } from 'dodopayments/resources/misc';
import { logger } from '../../utils/logger';
import { getDodoCredentials, setupDodoClient, selectDodoBrand } from '../../utils/dodo';
import { parsePrivateKey, WaffoClient, type WaffoCustomer, type WaffoStore } from './api';
import { migrateCustomers, migrateDiscounts, migrateProducts } from './migrate';

const MIGRATE_TYPES = ['products', 'discounts', 'customers'];
const DODO_TAX_CATEGORIES: TaxCategory[] = ['digital_products', 'saas', 'e_book', 'edtech'];

/** A flag, else an environment variable, else a prompt (or exit without a terminal). */
async function getSetting(argv: any, flag: string, envName: string, isInteractive: boolean, ask: () => Promise<string>): Promise<string> {
    const value = argv[flag] ?? process.env[envName];
    if (value) return String(value).trim();
    if (!isInteractive) {
        logger.error(`--${flag} (or the ${envName} environment variable) is required in non-interactive mode`);
        process.exit(1);
    }
    return (await ask()).trim();
}

async function getMigrateTypes(argv: any, isInteractive: boolean): Promise<string[]> {
    if (argv['migrate-types']) {
        const types = String(argv['migrate-types']).split(',').map((type) => type.trim()).filter(Boolean);
        const unknown = types.filter((type) => !MIGRATE_TYPES.includes(type));
        if (unknown.length > 0) logger.warn(`Ignoring unknown migrate types: ${unknown.join(', ')}`);
        return types.filter((type) => MIGRATE_TYPES.includes(type));
    }
    if (!isInteractive) {
        logger.log('Non-interactive mode: defaulting to migrate products and discounts');
        return ['products', 'discounts'];
    }
    return checkbox({
        message: 'Select what you want to migrate:',
        choices: [
            { name: 'Products', value: 'products', checked: true },
            { name: 'Discounts (coupons and promotion codes)', value: 'discounts', checked: true },
            { name: 'Customers', value: 'customers', checked: true }
        ],
        required: true
    });
}

async function selectStore(argv: any, stores: WaffoStore[], isInteractive: boolean): Promise<string> {
    if (argv['waffo-store-id']) {
        const storeId = String(argv['waffo-store-id']).trim();
        if (!stores.some((store) => store.id === storeId)) {
            logger.error(`Waffo store ${storeId} was not found for this merchant`);
            process.exit(1);
        }
        return storeId;
    }
    if (stores.length === 0) {
        logger.error('This Waffo merchant has no stores');
        process.exit(1);
    }
    if (stores.length === 1) {
        logger.log(`Using the only Waffo store: ${stores[0].name} (${stores[0].id})`);
        return stores[0].id;
    }
    if (!isInteractive) {
        logger.error(`This Waffo merchant has ${stores.length} stores; pass --waffo-store-id to choose one`);
        process.exit(1);
    }
    return select({
        message: 'Select the Waffo store to migrate from:',
        choices: stores.map((store) => ({ name: `${store.name} (${store.id})`, value: store.id }))
    });
}

export default {
    command: 'waffo [arguments]',
    describe: 'Migrate from Waffo Pancake to Dodo Payments',
    builder: (yargs: any) => {
        return yargs
            .option('provider-api-key', {
                describe: 'Waffo API private key: PEM, the base64 key or a path to a .pem file (default: $WAFFO_PRIVATE_KEY)',
                type: 'string',
                demandOption: false
            })
            .option('waffo-merchant-id', {
                describe: 'Waffo Merchant ID, MER_... (default: $WAFFO_MERCHANT_ID)',
                type: 'string',
                demandOption: false
            })
            .option('waffo-store-id', {
                describe: 'Waffo store to migrate from, STO_... (default: the only store, or a prompt)',
                type: 'string',
                demandOption: false
            })
            .option('waffo-currency', {
                describe: 'Currency to migrate for products priced in several currencies (default: USD, else the first)',
                type: 'string',
                demandOption: false
            })
            .option('waffo-default-tax-category', {
                describe: 'Dodo tax category for Waffo consulting and professional_service products (skipped without it)',
                type: 'string',
                choices: DODO_TAX_CATEGORIES,
                demandOption: false
            })
            .option('dodo-api-key', {
                describe: 'Dodo Payments API Key',
                type: 'string',
                demandOption: false
            })
            .option('dodo-brand-id', {
                describe: 'Dodo Payments Brand ID',
                type: 'string',
                demandOption: false
            })
            .option('mode', {
                describe: 'Dodo Payments environment',
                type: 'string',
                choices: ['test_mode', 'live_mode'],
                demandOption: false
            })
            .option('migrate-types', {
                describe: 'Types of data to migrate (comma-separated: products,discounts,customers)',
                type: 'string',
                demandOption: false
            });
    },
    handler: async (argv: any) => {
        logger.log('Starting Waffo Pancake to Dodo Payments migration...\n');
        const isInteractive = Boolean(process.stdin.isTTY);

        const rawKey = await getSetting(argv, 'provider-api-key', 'WAFFO_PRIVATE_KEY', isInteractive, () => password({
            message: 'Enter your Waffo API private key (or the path to the .pem file):',
            mask: '*',
            validate: (value: string) => value ? true : 'API key is required'
        }));
        const merchantId = await getSetting(argv, 'waffo-merchant-id', 'WAFFO_MERCHANT_ID', isInteractive, () => input({
            message: 'Enter your Waffo Merchant ID (MER_...):',
            validate: (value: string) => value.trim() ? true : 'Merchant ID is required'
        }));

        let waffo: WaffoClient;
        let stores: WaffoStore[];
        try {
            waffo = new WaffoClient(merchantId, parsePrivateKey(rawKey));
            stores = await waffo.stores();
        } catch (error: any) {
            logger.error(`Failed to connect to Waffo: ${error.message}`);
            process.exit(1);
        }
        logger.log(`Connected to Waffo; found ${stores.length} store(s)`);
        const storeId = await selectStore(argv, stores, isInteractive);

        const { apiKey: DODO_API_KEY, mode: MODE } = await getDodoCredentials(argv);
        const client = setupDodoClient(DODO_API_KEY, MODE);
        const brandId = await selectDodoBrand(client, argv);
        const migrateTypes = await getMigrateTypes(argv, isInteractive);
        logger.log(`Will migrate: ${migrateTypes.join(', ')}`);

        const currency = argv['waffo-currency'] ? String(argv['waffo-currency']).trim().toUpperCase() : undefined;
        const steps: [string, () => Promise<void>][] = [
            ['products', () => migrateProducts(waffo, client, storeId, { brandId, currency, defaultTaxCategory: argv['waffo-default-tax-category'] })],
            ['discounts', () => migrateDiscounts(waffo, client, storeId, brandId, currency)],
            ['customers', async () => {
                const customers: WaffoCustomer[] = await waffo.customers(storeId);
                await migrateCustomers(client, customers);
            }]
        ];
        const completed: string[] = [];
        for (const [type, run] of steps) {
            if (!migrateTypes.includes(type)) continue;
            try {
                await run();
                completed.push(type);
            } catch (error: any) {
                logger.error(`Failed to migrate ${type}!`, error);
            }
        }

        if (completed.length > 0) logger.success(`Migration completed for: ${completed.join(', ')}`);
        process.exit(0);
    }
};
