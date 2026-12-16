# Lidl reference (`www.lidl.ch`)

## Coverage & store format

- **History:** Whatever the Lidl Plus account lists.
- **Store format:** `store` looks like `<town> (Fil.Nr. NNNN)`.
- **Truncated names & grouping:** Lidl truncates `data-art-description` at ~24 characters (often mid-word). `aggregate()` in `core.js` automatically groups Lidl items by `artId` and keeps the longest seen name.

## Tab & sign-in flow

1. Open `https://www.lidl.ch/mre/purchase-history?client_id=SwitzerlandRetailClient&country_code=ch&language=de-CH&page=1` in its own browser tab.
2. Run `scripts/dist/lidl.js` (only if `window.__bonkrake` is not yet defined) and `await window.__bonkrake.run(...)` directly.
3. Only if it returns `{ state: 'needs_login' }` (or manual check `fetch('/mre/api/v1/tickets?country=CH&page=1').then(r=>r.status)` != 200 or page lacks "Meine Kassenbons"):
   - Follow the Lidl Plus login redirect and ask the user to finish sign-in (email, code, or passkey) directly in the browser pane (never type passwords or verification codes).
   - Re-check afterwards.

## API & HTML receipt format

- **List:** `GET /mre/api/v1/tickets?country=CH&page=N` (1-indexed, 10 per page, newest first). `date` is local time despite `+00:00`. `core.js`/`lidl.js` fetches page 1 first, then remaining pages in parallel batches of 6.
- **Detail:** `GET /mre/api/v1/tickets/{id}?country=CH&languageCode=de-CH` → `ticket.htmlPrintedReceipt`.
- Printed lines group `<span>` tags by `id` (`purchase_list_line_N`):
  - `article`: `data-art-id`, `data-art-description`, `data-unit-price`, `data-tax-type`, `data-art-quantity` (when > 1). A trailing `kg x CHF/kg` line updates `qty` and `unitPrice` on the preceding item.
  - `discount`: `Lidl Plus Rabatt -1.01` belongs to the item above (`item_discount`).
  - `.purchase_summary`: `abgerundet -0.04` (5-Rappen rounding) is recorded as `rounding`; `SUMME`, `zu zahlen`, and payment lines are skipped.

## Mismatch debugging (PII-safe)

Returns (`badges.returns`, `returnTickets`) haven't been seen yet. If a return or mismatch appears:
- Inspect **only** `.purchase_list` and `.purchase_summary` — never payment, loyalty, or store footer sections.
- Check that return lines parse negative and reconcile to `totalAmount`, update `skills/bonkrake/scripts/adapters/lidl.js`, run `npm run build`, and add a fixture in `tests/`. Don't hide mismatches.
