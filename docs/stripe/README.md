# Stripe ➡ Dodo Payments migrator

#### Usage:
```
dodo-migrate stripe
```

#### Supported methods:
- Move products (one-time and subscription) from Stripe to Dodo Payments
- Move coupons/discounts from Stripe to Dodo Payments
- Move customers from Stripe to Dodo Payments

#### Arguments (completely optional):
| name | value | info
--- | --- | ---
| --provider-api-key | (string) | Stripe Secret API key (sk_...)
| --dodo-api-key | (string) | Dodo Payments API key
| --mode | test_mode / live_mode | Choose your desired mode
| --dodo-brand-id | (string) | Your Dodo Payments brand ID
| --migrate-types | (string) | Comma-separated list: products,coupons,customers

#### Examples:

**Interactive migration (recommended):**
```bash
dodo-migrate stripe
```

**Non-interactive migration with all options:**
```bash
dodo-migrate stripe \
  --provider-api-key=sk_test_XXXXXXXXXXXXXXXX \
  --dodo-api-key=dp_XXXXXXXXXXXXXXXX \
  --mode=test_mode \
  --dodo-brand-id=brand_XXXXXX \
  --migrate-types=products,coupons
```

**Migrate only products:**
```bash
dodo-migrate stripe --migrate-types=products
```

**Migrate customers and products:**
```bash
dodo-migrate stripe --migrate-types=customers,products
```

#### What gets migrated:

**Products:**
- Product name and description
- One-time prices → One-time products in Dodo Payments
- Recurring prices → Subscription products in Dodo Payments
- Currency and pricing information
- Active products only. Each active price becomes its own Dodo Payments product.
- Subscriptions bill at the Stripe price's interval (for example every 3 months) and renew for up to 20 years
- Tiered, usage-based (metered), and customer-chosen prices are skipped with a warning and must be recreated manually

**Coupons:**
- Coupon codes and names
- Percentage discounts, and fixed amount coupons as flat discounts (one row per currency the coupon defines)
- Duration: `once` applies to one billing period, `forever` to every renewal, and `repeating` is converted to billing
  periods of the plans it applies to (on yearly-only plans, one per started year)
- Product restrictions (`applies_to`), mapped to the Dodo Payments products migrated from those Stripe products.
  Migrate products first: a restricted coupon whose products have not been migrated yet is skipped with a warning
- Expiration dates, and usage limits counting only the uses left: a limit of 100 with 95 used becomes 5, and a code with none left is skipped
- Valid coupons only

**Customers:**
- Customer email and name
- Phone number, when it is in international format (for example `+14155550123`)
- Metadata including original Stripe customer ID
- Non-deleted customers only
- Customers without an email are skipped, because Dodo Payments requires one. When several Stripe customers share an email, only the first is migrated.

All products, prices, coupons, and customers are fetched, however many pages Stripe returns them in.

#### Re-running the migration:

Re-running is safe. Anything an earlier run already created is detected and skipped instead of duplicated:
- Products, by the `stripe_price_id` stored in each migrated product's metadata
- Coupons, by discount code (case-insensitive)
- Customers, by email (case-insensitive)

Earlier versions of this migrator created subscriptions that charged once every 240 months. When a re-run finds such products, it lists them and asks before fixing their billing frequency. Products that earlier versions created from metered or tiered prices are not repaired: they are listed so they can be archived and recreated manually.

#### Prerequisites:

1. **Stripe API Key**: You'll need a Stripe Secret API key (starts with `sk_`)
   - For test data: Use your test mode secret key
   - For live data: Use your live mode secret key
   - Find your API keys in the Stripe Dashboard → Developers → API keys

2. **Dodo Payments Account**: You'll need:
   - A Dodo Payments API key
   - At least one brand created in your Dodo Payments account

#### Security Notes:

- Never share your Stripe secret API key
- Use test mode keys for testing migrations
- The migration tool only reads data from Stripe, it doesn't modify your Stripe account
- All data is migrated to the Dodo Payments environment you specify (test_mode or live_mode)

#### Migration Process:

1. The tool connects to both Stripe and Dodo Payments
2. Fetches the selected data types from Stripe
3. Shows you a preview of what will be migrated
4. Asks for confirmation before creating anything in Dodo Payments
5. Creates the data in Dodo Payments with progress logging
6. Reports success/failure for each item

#### Troubleshooting:

**"Failed to connect to Stripe"**
- Verify your Stripe API key is correct and has the right permissions
- Make sure you're using a secret key (sk_...) not a publishable key (pk_...)

**"Failed to fetch brands from Dodo Payments"**
- Verify your Dodo Payments API key is correct
- Make sure you have at least one brand created in your account

**"No products/coupons/customers found"**
- Check that you have active data in your Stripe account
- For products: Make sure they have active prices
- For coupons: Make sure they are valid and not expired

**Migration errors for specific items**
- Some items may fail due to validation errors
- Check the error messages for specific issues
- You can re-run the migration to retry failed items. Items that were already migrated are skipped.
