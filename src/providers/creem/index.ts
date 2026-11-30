import { checkbox, password } from '@inquirer/prompts';
import { logger } from '../../utils/logger';
import { getDodoCredentials, setupDodoClient, selectDodoBrand } from '../../utils/dodo';
import { CreemClient, resolveCreemEnvironment, type CreemCustomer, type CreemProduct } from './api';
import { migrateCustomers, migrateDiscounts, migrateProducts } from './migrate';
import { migrateLicenseKeys } from './licenses';

const MIGRATE_TYPES = ['products', 'discounts', 'customers', 'license_keys'];

async function getCreemApiKey(argv: any, isInteractive: boolean): Promise<string> {
    if (argv['provider-api-key']) return String(argv['provider-api-key']).trim();
    if (!isInteractive) {
        logger.error('--provider-api-key required in non-interactive mode');
        process.exit(1);
    }
    return (await password({
        message: 'Enter your Creem API key:',
        mask: '*',
        validate: (value: string) => value ? true : 'API key is required'
    })).trim();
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
            { name: 'Discounts', value: 'discounts', checked: true },
            { name: 'Customers', value: 'customers', checked: true },
            { name: 'License Keys', value: 'license_keys', checked: true }
        ],
        required: true
    });
}

export default {
    command: 'creem [arguments]',
    describe: 'Migrate from Creem to Dodo Payments',
    builder: (yargs: any) => {
        return yargs
            .option('provider-api-key', {
                describe: 'Creem API key',
                type: 'string',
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
                describe: 'Types of data to migrate (comma-separated: products,discounts,customers,license_keys)',
                type: 'string',
                demandOption: false
            })
            .option('creem-environment', {
                describe: 'Creem API to read from (default: test for creem_test_ keys, otherwise live)',
                type: 'string',
                choices: ['test', 'live'],
                demandOption: false
            });
    },
    handler: async (argv: any) => {
        logger.log('Starting Creem to Dodo Payments migration...\n');
        const isInteractive = Boolean(process.stdin.isTTY);

        const apiKey = await getCreemApiKey(argv, isInteractive);
        const creem = new CreemClient(apiKey, resolveCreemEnvironment(apiKey, argv['creem-environment']));
        const { apiKey: DODO_API_KEY, mode: MODE } = await getDodoCredentials(argv);

        // Products are needed by the products and discounts steps; listing them also checks the API key
        let creemProducts: CreemProduct[] = [];
        try {
            creemProducts = await creem.products();
            logger.log(`Connected to Creem (${creem.environment}); found ${creemProducts.length} products`);
        } catch (error: any) {
            logger.error(`Failed to connect to Creem (${creem.baseUrl}). Check your API key and --creem-environment.`, error);
            process.exit(1);
        }

        const client = setupDodoClient(DODO_API_KEY, MODE);
        const brandId = await selectDodoBrand(client, argv);
        const migrateTypes = await getMigrateTypes(argv, isInteractive);
        logger.log(`Will migrate: ${migrateTypes.join(', ')}`);

        let creemCustomers: CreemCustomer[] = [];
        if (migrateTypes.includes('customers') || migrateTypes.includes('license_keys')) {
            try {
                creemCustomers = await creem.customers();
                logger.log(`Found ${creemCustomers.length} customers in Creem`);
            } catch (error: any) {
                logger.error('Failed to fetch customers from Creem!', error);
                process.exit(1);
            }
        }

        const steps: [string, () => Promise<void>][] = [
            ['products', () => migrateProducts(client, brandId, creemProducts)],
            ['discounts', () => migrateDiscounts(creem, client, brandId, creemProducts)],
            ['customers', () => migrateCustomers(client, creemCustomers)],
            ['license_keys', () => migrateLicenseKeys(creem, client, brandId, creemCustomers, migrateTypes.includes('customers'))]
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
