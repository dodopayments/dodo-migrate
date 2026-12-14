# Waffo Pancake ➡ Dodo Payments migrator

#### Usage:
```
dodo-migrate waffo
```

#### Supported methods:
- Move products (one-time and subscriptions) from Waffo Pancake to Dodo Payments
- Move coupons and promotion codes from Waffo Pancake to Dodo Payments as discount codes
- Move customers from Waffo Pancake to Dodo Payments

#### Arguments (completely optional):
| name | value | info
|--- | --- | ---
| --provider-api-key | (string) | Waffo API private key: PEM text, the bare base64 key as shown by the Waffo dashboard, or a path to a `.pem` file. Defaults to the `WAFFO_PRIVATE_KEY` environment variable
| --waffo-merchant-id | (string) | Waffo merchant ID (`MER_...`). Defaults to the `WAFFO_MERCHANT_ID` environment variable
| --waffo-store-id | (string) | Waffo store to read from. Defaults to the only store. With several stores the migrator prompts, and without a terminal it exits asking for this flag
| --waffo-currency | (string) | The one currency to migrate prices in. Without it, each product uses its `USD` price, or its alphabetically first currency if it has no USD price. With it, products that have no price in that currency are skipped
| --waffo-default-tax-category | digital_products / saas / e_book / edtech | Tax category for Waffo `consulting` and `professional_service` products, which are otherwise skipped
| --dodo-api-key | (string) | Dodo Payments API key
| --mode | test_mode / live_mode | Choose your desired mode
| --dodo-brand-id | (string) | Your Dodo Payments brand ID
| --migrate-types | (string) | Comma-separated list: products,discounts,customers

#### Examples:

**Interactive migration (recommended):**
```bash
dodo-migrate waffo
```

**Non-interactive migration with all options:**
```bash
export WAFFO_PRIVATE_KEY="$(cat waffo_private_key.pem)"
export WAFFO_MERCHANT_ID="MER_XXXXXXXX"
export DODO_API_KEY="YOUR_DODO_API_KEY"

dodo-migrate waffo \
  --waffo-store-id=STO_XXXXXXXX \
  --waffo-currency=USD \
  --waffo-default-tax-category=saas \
  --dodo-api-key="$DODO_API_KEY" \
  --mode=test_mode \
  --dodo-brand-id=brand_XXXXXX \
  --migrate-types=products,discounts,customers
```

Passing the key through `WAFFO_PRIVATE_KEY` keeps it out of your shell history.

Without a terminal (CI, scripts, `</dev/null`) the migrator asks nothing: the Waffo key and merchant ID are required, `--waffo-store-id` is required when the merchant has more than one store, every step proceeds without confirmation, and `--migrate-types` defaults to `products,discounts`.

#### Getting a Waffo private key and merchant ID:
1. In the Waffo dashboard, open **API & Development**
2. Copy your merchant ID (`MER_...`) and your API private key. A test key reads test-mode data, and a production key reads production data.

#### What gets migrated:

**Products** (active products only; inactive products are skipped):
- Name, description, and price
- One-time products become one-time prices
- Subscriptions are charged every 1 week, 1 month, 3 months, or 1 year (weekly, monthly, quarterly, yearly) and renew for up to 20 years
- Display prices are converted to the smallest unit of each currency (JPY has 0 decimals, BHD has 3)
- Products priced in several currencies are migrated in one currency (`USD` by default, or `--waffo-currency`), with a warning. With `--waffo-currency`, products that have no price in that currency are skipped.
- Tax category: `digital_goods` becomes `digital_products`, `saas` and `software` become `saas`, `ebook` becomes `e_book`, and `online_course` becomes `edtech`
- `consulting` and `professional_service` products are skipped unless you pass `--waffo-default-tax-category`
- Trials: `metadata.trialDays` becomes the trial period in days. Paid trials (`trialAmount`) are migrated without a trial, with a warning.

**Discount codes** (active, unexpired coupons and promotion codes):
- Percentage coupons become percentage discounts (basis points). Fixed amount coupons become flat discounts and keep every currency.
- Duration: `once` applies to 1 billing period, `repeating` to the given number of billing periods, and `forever` to an unlimited number. Waffo counts billing periods the same way Dodo Payments does.
- Coupons stay restricted to the Dodo Payments products made from their Waffo products. A coupon is skipped with a warning if any of its products wasn't migrated.
- `redeemBy` becomes the expiry date. `maxRedemptions` becomes the usage limit, counting only the uses left (a coupon with 10 uses of which 4 are redeemed gets a limit of 6), and a coupon with no uses left is skipped.
- Each active promotion code becomes its own Dodo Payments discount, with the coupon's terms and the code's own expiry. Its usage limit is the smaller of its own remaining uses and the coupon's remaining uses.
- In Waffo, a coupon's `maxRedemptions` is one pool shared by its own code and all its promotion codes. Dodo Payments limits each discount code separately, so after migration the codes together can be redeemed more often than the original pool. The migrator prints a warning with the new total when this happens.

**Customers:**
- Email and name of every Waffo customer, de-duplicated by email

#### Skipped with a warning:
- Inactive products and coupons
- Expired coupons and promotion codes, and coupons or promotion codes with no uses left
- Capped coupons split into several codes (warning only: the shared limit becomes a per-code limit)
- Promotion codes limited to customer emails, with a per-customer limit, or with a minimum amount
- Codes longer than 16 characters
- Coupons restricted to products that weren't migrated
- `consulting` and `professional_service` products when `--waffo-default-tax-category` is not set
- Products with no price in the `--waffo-currency` currency, when that flag is set

#### Metadata on created objects:

Every object created in Dodo Payments gets `migrated_from=waffo` plus the Waffo ID it came from: `waffo_product_id`, `waffo_coupon_id`, `waffo_promotion_code_id`, or `waffo_customer_id`.

#### Re-running the migration:

Re-running is safe. Anything an earlier run already created is detected and skipped instead of duplicated:
- Products, by the `waffo_product_id` stored in each migrated product's metadata
- Discount codes, by code
- Customers, by email

#### Limitations:
- Subscriptions, orders, and payment methods are not migrated. Subscribers need to subscribe again in Dodo Payments.
- Webhooks, product groups, and media are not migrated
- License keys are not migrated, because Waffo has none
- Products with several currencies are migrated in a single currency

#### Prerequisites:

1. **Waffo private key and merchant ID** (see above)
2. **Dodo Payments account** with an API key and at least one brand

#### Security Notes:

- Never share your Waffo private key or Dodo Payments API key
- The migration tool only reads data from Waffo, it doesn't modify your Waffo account
- Try a migration into `test_mode` first and check the result before migrating to `live_mode`
