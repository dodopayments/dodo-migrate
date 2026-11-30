# Lemon Squeezy ➡ Dodo Payments migrator

#### Usage:
```
dodo-migrate lemonsqueezy
```

#### Supported methods:
- Move one-time payment products from Lemon Squeezy to Dodo Payments (products already migrated are found by `metadata.ls_product_id` and not created again)
- Move subscription products (monthly/yearly) from Lemon Squeezy to Dodo Payments
- Move percentage-based coupons/discounts from Lemon Squeezy to Dodo Payments
- Move customers from Lemon Squeezy to Dodo Payments (customers already in Dodo Payments are matched by email and not created again)
- Move license keys from Lemon Squeezy to Dodo Payments

#### Coupon Migration Details:
- Only **published** coupons are migrated
- Only **percentage-based** discounts are supported (fixed amount discounts are skipped with a warning)
- Preserves expiration dates and usage limits
- Maps discount codes and names accurately
- Keeps product limits: a coupon limited to certain products only applies to the Dodo Payments products migrated from them. Limited coupons whose products have not been migrated yet are skipped with a warning, so migrate products first (or together with coupons). A limited coupon whose products cannot be read from Lemon Squeezy is skipped with a warning; the rest of the run continues.
- Duration: "once" applies to 1 billing cycle and "forever" to every cycle. "Repeating for N months" becomes billing cycles by the interval of the subscription plans the coupon applies to (the variants it is limited to, or every migrated subscription variant when it is not limited):
  - only yearly plans: one cycle per started year (3 months → 1 cycle, 14 months → 2 cycles)
  - only monthly plans (or no subscription plans): N cycles
  - monthly and yearly plans mixed: N cycles, and the coupon preview warns that on yearly plans this is N renewals

#### License Key Migration Details:
- Maps license keys to Dodo products and customers using the product and customer IDs found in Dodo Payments
- Activation limit of 0 in Lemon Squeezy is converted to unlimited (null) in Dodo
- Automatically adds expiry to Dodo Payments licence key where applicable
- Disabled and expired keys are skipped with a warning by default; pass `--include-inactive-licenses` to migrate them (disabled keys are created and then disabled in Dodo Payments; if a re-run finds one that already exists, it is disabled if it is still active)
- Products and customers from an earlier run are looked up in Dodo Payments (by `metadata.ls_product_id` and by email), so license keys can be migrated in a later session
- Duplicate keys (409) are handled gracefully for idempotent re-runs
- License key activations (device instances) are not migrated — customers will need to re-activate

#### Arguments (completely optional):
| name | value | info
--- | --- | ---
| --provider-api-key | (string) | Lemon Squeezy API key
| --dodo-api-key | (string) | Dodo Payments API key
| --mode | test_mode / live_mode | Choose your desired mode
| --dodo-brand-id | (string) | Your Dodo Payments brand ID
| --include-inactive-licenses | (boolean) | Also migrate expired and disabled license keys (skipped by default)


