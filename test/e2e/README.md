# Live sandbox E2E (local only)

These specs run the **built CLI** (`node dist/index.js <provider> …`, stdin `/dev/null`, so non-interactive) against
real provider sandboxes and a Dodo Payments **test-mode** account, then check what landed in Dodo. They need private keys,
so they never run in CI.

```sh
bun run test:e2e        # builds dist/ first, then runs test/e2e/*.e2e.test.ts serially
```

## Keys (environment variables)

Put them in `.env` in the repo root (gitignored; Bun loads it automatically), or inject them from a secrets manager,
for example `infisical run --projectId <your-project> --env <env> --path <folder> -- bun run test:e2e`.

| Name | What | Guard (any failure aborts the whole run) |
| --- | --- | --- |
| `DODO_KEY` | Dodo Payments test-mode API key (required) | `brands.list` must succeed against `test_mode` |
| `STRIPE_KEY` | Stripe test secret/restricted key | must match `^(sk\|rk)_test_` |
| `PADDLE_KEY` | Paddle sandbox API key | must match `^pdl_sdbx_` |
| `POLAR_KEY` | Polar **sandbox** organization access token | must get 401 on `api.polar.sh` and 200 on `sandbox-api.polar.sh` |
| `CREEM_KEY` | Creem test key | must match `^creem_test_` |
| `LEMONSQUEEZY_KEY` | Lemon Squeezy test-mode key | every resource read must have `test_mode: true` |
| `WAFFO_PRIVATE_KEY` | Waffo Pancake **test** API private key (PEM or base64) | `WAFFO_KEY_ENV` must be `test` and every API key of the merchant (`apiKeys` query) must be a test key |
| `WAFFO_MERCHANT_ID`, `WAFFO_E2E_STORE_ID` | Waffo merchant and the dedicated store the spec seeds into | Waffo is skipped with a reason when either is missing |
| `WAFFO_KEY_ENV` | must be `test` | |

A provider whose key is missing is reported as `SKIPPED: <provider>: <KEY> is not set`. If every provider is skipped the
run fails, unless `E2E_ALLOW_SKIP=1` is set.

## What each spec does

guard → seed RUN-tagged fixtures in the provider sandbox → run the CLI → assert the Dodo products (price, currency,
interval, 20-year subscription period, trial), discounts (basis points, `subscription_cycles`, `restricted_to`,
`usage_limit`), customers and license keys → run the CLI again and assert nothing new was created → cleanup.

- The run id is `E` + 6 base36 chars (for example `E33BHKY`); every name, code and email of a run contains it.
- Everything lands in the Dodo brand named `dodo-migrate-e2e` (created on first use; the run aborts if it cannot be
  created, so nothing is ever written into another brand).
- Cleanup archives every product the provider migrated into that brand and deletes the run's discounts. Dodo customers and
  license keys cannot be deleted. Provider fixtures are deleted or archived where the API allows it.
- Waffo seeds only into `WAFFO_E2E_STORE_ID`. The CLI reads the key and merchant ID from the inherited environment,
  never from argv. Cleanup deactivates the seeded coupons and products (Waffo can't delete them). The store has no
  buyers, so no customers are expected.
- Lemon Squeezy products cannot be created through the API: the spec uses the persistent test-mode products
  `E2E LS monthly`, `E2E LS yearly` (license keys) and `E2E LS ebook` in store "Test 2" and never deletes them. It is
  skipped with a reason if they are missing.
- Values a provider does not carry over by design are printed as `FINDING:` and do not fail the run (`knownGaps` in
  `checkDiscount`; none today).

## Browser (Creem and Lemon Squeezy license keys)

License keys for Creem and Lemon Squeezy are minted by a headless test-card checkout with `playwright-core`. The browser
is `PLAYWRIGHT_CHROMIUM` (path to a Chromium/Chrome binary) if set, else Playwright's cached Chromium
(`npx playwright install chromium`), else the installed Google Chrome. Without a browser the license-key assertions are
reported as `SKIPPED` with the reason; nothing is faked.

## Evidence

Every run writes to `.omo/evidence/e2e/<RUN>/` (gitignored), with every key (including RSA private keys) replaced by `<redacted>`:
`<provider>-run1.txt` / `-run2.txt` (CLI output), `-seed.json`, `-dodo-after-run1.json` (RUN-filtered Dodo objects with
counts), `-dodo-after-run2.json` (counts before/after the re-run), `-checks.json`, `-cleanup.json` and `SUMMARY.txt`.

## Options

- `E2E_ALLOW_SKIP=1` - allow a run where every provider is skipped.
- `E2E_CLI=<path>` - run another build of the CLI (for example a worktree's `dist/index.js`) instead of `dist/index.js`.
- `E2E_RUN=<id>` - force the run id (≤7 characters so discount codes stay within 16).
