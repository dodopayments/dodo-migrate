# Gumroad ➡ Dodo Payments migrator

#### Usage:
```
dodo-migrate gumroad
```

#### Supported methods:
- Move products (one-time, pay-what-you-want, variants, and memberships) from Gumroad to Dodo Payments
- Move discount codes from Gumroad to Dodo Payments
- Move customers from Gumroad to Dodo Payments
- Move license keys from Gumroad to Dodo Payments

#### Arguments (completely optional):
| name | value | info
|--- | --- | ---
| --provider-api-key | (string) | Gumroad access token
| --dodo-api-key | (string) | Dodo Payments API key
| --mode | test_mode / live_mode | Choose your desired mode
| --dodo-brand-id | (string) | Your Dodo Payments brand ID
| --migrate-types | (string) | Comma-separated list: products,discounts,customers,license_keys

#### Examples:

**Interactive migration (recommended):**
```bash
dodo-migrate gumroad
```

**Non-interactive migration with all options:**
```bash
export GUMROAD_ACCESS_TOKEN="your_gumroad_access_token"
export DODO_API_KEY="dp_XXXXXXXXXXXXXXXX"

dodo-migrate gumroad \
  --provider-api-key="$GUMROAD_ACCESS_TOKEN" \
  --dodo-api-key="$DODO_API_KEY" \
  --mode=test_mode \
  --dodo-brand-id=brand_XXXXXX \
  --migrate-types=products,discounts,customers,license_keys
```

#### Getting a Gumroad access token:
1. In Gumroad, open **Settings → Advanced → Applications**
2. Create an application (any name; the redirect URI can be `http://localhost`)
3. Click **Generate access token** and copy it

#### What gets migrated:

**Products** (all products that are not deleted, published or not):
- Name and description (Gumroad's HTML description is converted to plain text)
- One-time products. Pay-what-you-want products keep pay-what-you-want, with Gumroad's price as the minimum.
- Products with variants: one Dodo Payments product per option of the first variant category, priced at the base price plus the option's price difference
- Memberships: one subscription product per tier and billing period, for example `Pro (Yearly)`. Monthly, quarterly, every 6 months, yearly, and every 2 years are supported. Subscriptions renew for up to 20 years.
- Tax category is set to `digital_products`

**Discount codes:**
- Percentage codes, and fixed amount codes (in the currency of their products), with their start date, expiry date, and usage limit, counting only the uses left: a limit of 100 with 95 used becomes 5, and a code with none left is skipped
- Codes for specific products are restricted to the Dodo Payments products made from those products. Universal codes apply to all products.
- Expired codes, 0% codes, and fixed amount codes on products in different currencies are skipped with a warning

**Customers:**
- Every unique buyer email from your Gumroad sales, with the buyer's name when Gumroad has one

**License keys:**
- The license key of every sale, attached to the buyer and to the matching product (for memberships, the purchased tier and billing period)
- Keys that are disabled in Gumroad are disabled in Dodo Payments
- License keys are turned on for a Dodo Payments product when its first key is migrated

Run customers before (or together with) license keys: a license key is only migrated once its buyer exists in Dodo Payments.

#### Re-running the migration:

Re-running is safe. Anything an earlier run already created is detected and skipped instead of duplicated:
- Products, by the `gumroad_key` stored in each migrated product's metadata
- Discount codes, by code (case-insensitive)
- Customers, by email (case-insensitive)
- License keys, by key

#### Limitations:
- Active subscriptions and payment history are not migrated. Buyers of memberships need to subscribe again in Dodo Payments.
- Only the first variant category of a product is migrated

#### Prerequisites:

1. **Gumroad access token** (see above)
2. **Dodo Payments account** with an API key and at least one brand

#### Security Notes:

- Never share your Gumroad access token or Dodo Payments API key
- The migration tool only reads data from Gumroad, it doesn't modify your Gumroad account
- Try a migration into `test_mode` first and check the result before migrating to `live_mode`
