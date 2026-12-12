# Coop reference (`www.supercard.ch`)

## Coverage & `formatId` store map

Coop store names are place names only — **filter Coop by `formats` (`formatId`), not by name**:

| What the user says | `formats` filter | Typical `location.name` |
|---|---|---|
| Coop supermarket | `['retail']` | `<town> <district>` |
| Coop City (Food & non-food) | `['city']` | `City <town> <site>`, `<canton>City <site> Food`, `<canton> C.<site>.NF` |
| Coop to go (stations, airport) | `['togo']` | `<town> HB to go`, `<town> <station> t` (~20 chars) |
| Bau+Hobby, Jumbo | `['bh']` | `<town>`, `E-Shop Jumbo <town>` (online orders have no receipt) |
| Other Coop group shops (Interdiscount, Fust, Pronto, Vitality …) | omit `formats` first | inspect the `formatId`s and names returned; if none match, say so |

- **History:** Supercard keeps **12 months**.

## Tab & sign-in flow

1. Open `https://www.supercard.ch/de/profitieren/vorteile/meine-einkaeufe.html` in its own tab (`preview_start`). A Supercard ID session from `coop.ch` signs in automatically (`?scid-oidc-login=1`).
2. Run `scripts/dist/coop.js` and `await window.__bonkrake.run(...)` directly.
3. Only if it returns `{ state: 'needs_login' }` (or manual check `Boolean((await fetch('/bin/coop/supercard/oidc/pwa/configs.json').then(r=>r.ok?r.json():{})).jwtToken)` is `false` — never return the raw `jwtToken` string):
   - Click the site's own login link/button on `www.supercard.ch` so the application generates its own OIDC `state` and `nonce`.
   - When email and password are on one page, call `browser_form_request` without `first_step`, then `browser_form_status`.
   - If declined, ask the user to sign in in the pane themselves, then reopen the Meine Einkäufe page and re-check.

## API & PDF format

- **List:** `GET /bin/coop/supercard/digitalReceipt/getPurchases.json?currentPage=N` (newest first; page `N` returns pages `0..N`). `date` is local time despite `+0000`; `total.amount` is in Rappen.
- **Receipt:** `GET /bin/coop/kbk/kassenzettelpoc?bc={encodeURIComponent(encBarcode)}&pdfType=receipt` (~40 KB Flate PDF). `encBarcode` is kept in a private in-memory `Map` during the run and never exposed on `window.__bonkrake`.
- **Columns by x-coordinate:** `name < 240`, `qty < 290`, `price < 350`, `promo < 410`, `total < 470`, `extra >= 470` (`#` = points only, no discount).
- `Rabatt …` lines belong to the preceding item (`item_discount`); `Bon …` lines are Supercard Bons (`bon`); returns have negative quantity and total.

## Fallback for receipts 12–13 months old (`coop.ch`)

On `https://www.coop.ch/de/my-orders` (same Supercard ID), `GET /de/my-orders/orders/json?sortOrder=date&page=0` wraps HTML order items (`li[data-order-id]`, `.order__item-shop`, `.order__item-delivery`, `.order__item-purchaseValue`), and `/de/my-orders/order/{id}/receipt` serves the same PDF layout. Older than ~13 months it returns 503 (totals only — don't retry). `coop.ch` omits Coop to go and Bau+Hobby receipts, and its order detail pages show current prices rather than paid prices (don't use them for spending).

## Mismatch debugging (PII-safe)

If `mismatches` is non-empty:
- Dump **only** extracted PDF rows between the `Artikel` header and the `Total` row — never header/footer rows containing Supercard numbers, payment card details, or terminal IDs.
- Update `skills/bonkrake/scripts/pdf.js` or `adapters/coop.js`, run `npm run build`, and add a test case in `tests/`. Don't hide mismatches.
