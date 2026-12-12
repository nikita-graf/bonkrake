# Migros reference (`account.migros.ch`)

## Coverage & store names

- **History:** Back to 2023 via the API (further than the page's ~3-year UI list).
- **Store filtering (`store` option):** Pass a regex or substring (e.g. `/migrolino/i` or `/^MM? /`) to `window.__bonkrake.run({ from, to, store })`.
  - Migros supermarkets (`M <place>`, `MM …`, `MMM …`): full item details (`hasDetail: true`).
  - `migrolino`, `Migrol`, `Shell` (fuel/shop): `hasDetail: false` — totals only, reported separately in `noDetail`.

## Tab & sign-in flow

1. Open `https://account.migros.ch/purchases/receipts` in its own tab (`preview_start`).
2. Run `scripts/dist/migros.js` and `await window.__bonkrake.run(...)` directly.
3. Only if it returns `{ state: 'needs_login' }` (or manual check `fetch('/ma/api/user/receipt?dateFrom=2026-01-01&dateTo=2026-01-02').then(r=>r.status)` != 200):
   - Go to `https://login.migros.ch` (or click "Anmelden").
   - At the email step, call `browser_form_request` with `first_step: true`, then `browser_form_status`.
   - Let the user finish passkey, password, or SMS in the Browser pane themselves (never type passwords or codes).
   - Re-check sign-in before re-running.

## API & receipt format

- **List:** `GET /ma/api/user/receipt?dateFrom=FROM&dateTo=TO` → `[{transactionId, transactionDate, storeName, total, cumulusPoints, hasDetail}]`.
- **Detail:** `GET /ma/api/user/receipt/{transactionId}?type=HTML`.
  - `.article` is a fixed-width text block: `Artikelbezeichnung  Menge  Preis  Gespart  Total  #` (`#` is VAT code `1`, `2`, `S1`, `L1`).
  - `Gespart` can be empty or `*` (discounted further below). Negative amounts have a trailing minus (`7.95-`).
  - Returns (`Warenrücknahme`) wrap the name across preceding lines before the numbers line.
  - Subtotals (`Zwischentotal`, `Sous-total`, `Total intermedio`, `Subtotal`) are skipped.
  - Receipt-wide deductions (`.ucbs` Cumulus Bons, `.discount` like `-10% gesamtes Sort.` or Rundungsvorteil) are parsed from non-ignored `.wrapper > div` sections.

## Mismatch debugging (PII-safe)

If `mismatches` or `odd` is non-empty:
- Inspect **only** `.article` and non-payment discount blocks inside `.wrapper > div`.
- Explicitly strip images and `.eftpayments`, `.payment`, `.cumukus`, `.bonuspoints`, `.store`, `.vat`, `.footer`, `.barcode`, `.disclaimer` so payment card, loyalty card, and address details are never sent to the model.
- Update `skills/bonkrake/scripts/adapters/migros.js`, run `npm run build`, and add a regression fixture in `tests/`. Don't hide mismatches.
