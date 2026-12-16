# Security Policy

## Security Model

Bonkrake is designed to analyze a user's own grocery receipts inside their authenticated browser tabs with minimal privilege and zero external infrastructure:

- **Same-origin, read-only `GET` requests:** All network calls use relative paths with `credentials: 'same-origin'` and `redirect: 'manual'`. Runtime origin validation (`allowedHosts` + `https:`) ensures each bundle only executes on its official retailer origin (`account.migros.ch`, `www.supercard.ch`, `www.coop.ch`, `www.lidl.ch`).
- **No external servers or CDNs:** Zero runtime dependencies and zero external network calls (PDF decompression uses native `DecompressionStream`).
- **No credential handling:** The skill never types passwords or verification codes; authentication uses the user's own interactive sign-in.
- **Private runtime state, bounded queries & automatic cleanup:** Receipt arrays, line items, and Coop `encBarcode` tokens are kept out of public `window` properties; in-page query methods (`searchItems`, `comparePeriods`, `priceHistory`, `cadence`, `receipts`) return bounded summaries without exposing raw dumps; and a rolling 20-minute idle TTL (plus explicit `cleanup()`) clears in-memory state and cancels any running jobs.
- **CSV formula-injection & export consent:** Raw CSV exports are never written to the workspace or downloaded silently; downloads require explicit confirmation and escape formula triggers on all text columns.
- **Prompt-injection & PII minimization:** Retailer receipt text is treated strictly as untrusted data, and mismatch debugging instructions strip payment, loyalty, and address sections.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on [`nikita-graf/bonkrake`](https://github.com/nikita-graf/bonkrake/security/advisories/new) or open an issue on the repository if the finding does not expose sensitive details.
