# Creem ➡ Dodo Payments migrator

#### Usage:
```
dodo-migrate creem
```

#### Supported methods:
- Move products (one-time, pay-what-you-want, and subscriptions) from Creem to Dodo Payments
- Move discount codes from Creem to Dodo Payments
- Move customers from Creem to Dodo Payments
- Move license keys from Creem to Dodo Payments

#### Arguments (completely optional):
| name | value | info
|--- | --- | ---
| --provider-api-key | (string) | Creem API key
| --dodo-api-key | (string) | Dodo Payments API key
| --mode | test_mode / live_mode | Choose your desired mode
| --dodo-brand-id | (string) | Your Dodo Payments brand ID
| --migrate-types | (string) | Comma-separated list: products,discounts,customers,license_keys
| --creem-environment | test / live | Creem API to read from. Defaults to `test` for keys starting with `creem_test_`, otherwise `live`

#### Examples:

**Interactive migration (recommended):**
```bash
dodo-migrate creem
```

**Non-interactive migration with all options:**
```bash
export CREEM_API_KEY="creem_XXXXXXXXXXXXXXXX"
export DODO_API_KEY="dp_XXXXXXXXXXXXXXXX"

dodo-migrate creem \
  --provider-api-key="$CREEM_API_KEY" \
  --dodo-api-key="$DODO_API_KEY" \
  --mode=test_mode \
  --dodo-brand-id=brand_XXXXXX \
  --migrate-types=products,discounts,customers,license_keys
```

Without a terminal (CI, scripts, `</dev/null`) the migrator asks nothing: `--provider-api-key` is required, every step proceeds without confirmation, and `--migrate-types` defaults to `products,discounts`.

#### Getting a Creem API key:
1. In the Creem dashboard, open **Developers → API Keys**
2. Copy the API key. Test mode keys start with `creem_test_` and read from Creem's test API (`https://test-api.creem.io`); other keys read from `https://api.creem.io`. Use `--creem-environment` to choose explicitly.

#### What gets migrated:

**Products** (active products only; archived products are skipped):
- Name, description, price, and currency
- One-time products. Pay-what-you-want products keep pay-what-you-want, with Creem's price as the minimum.
- Subscriptions are charged at their Creem billing period (monthly, every 3 months, every 6 months, or yearly) and renew for up to 20 years. Free trials are kept.
- Tax category: `saas`, e-books, and education map to the matching Dodo Payments category; anything else becomes `digital_products`
- Products with a license key feature get license keys turned on, with the same activation limit

**Discount codes** (active, unexpired codes):
- Percentage codes, with their expiry date and their usage limit, counting only the uses left: a limit of 100 with 95 used becomes 5, and a code with none left is skipped
- Duration: `once` applies to the first payment, `forever` to every renewal, and `repeating` to the given number of months. On yearly plans, months are rounded up to whole years (14 months is 2 renewals). When a code applies to both monthly and yearly plans, the preview warns that the number of months is used as the number of renewals.
- Codes stay restricted to the Dodo Payments products made from their Creem products. A code whose products have not been migrated is skipped with a warning.
- Fixed amount codes are skipped with a warning (Dodo Payments supports percentage codes only)

**Customers:**
- Email and name of every Creem customer

**License keys:**
- Every license of every Creem customer, with the same key, activation limit, and expiry, attached to the customer (matched by email) and the product migrated from its Creem product
- Licenses that are issued but not activated yet (`inactive` in Creem) and active licenses stay active. Disabled and expired licenses are created and then disabled.
- License keys are turned on for a Dodo Payments product when it receives its first key

Run customers before (or together with) license keys. When customers are not selected, a license key whose customer is not in Dodo Payments yet is skipped with a warning.

#### Re-running the migration:

Re-running is safe. Anything an earlier run already created is detected and skipped instead of duplicated:
- Products, by the `creem_product_id` stored in each migrated product's metadata
- Discount codes, by code (case-insensitive)
- Customers, by email (case-insensitive)
- License keys, by key

#### Limitations:
- Active subscriptions and payment history are not migrated. Subscribers need to subscribe again in Dodo Payments.
- Pay-what-you-want subscriptions are migrated at their fixed price
- Fixed amount discount codes are not migrated
- License key activations (instances) are not migrated

#### Prerequisites:

1. **Creem API key** (see above)
2. **Dodo Payments account** with an API key and at least one brand

#### Security Notes:

- Never share your Creem API key or Dodo Payments API key
- The migration tool only reads data from Creem, it doesn't modify your Creem account
- Try a migration into `test_mode` first and check the result before migrating to `live_mode`
