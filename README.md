<p align="center"><img src=".claude-plugin/icon.png" alt="Bonkrake logo" width="160"></p>

# Bonkrake

Analyze your Swiss grocery spending across **Migros**, **Coop (Supercard)**, and **Lidl (Lidl Plus)** directly in Claude.

## How it works

Ask Claude questions like *"What did I spend at Migros last month?"* or *"Top products at Coop and Lidl this year"*. Bonkrake opens your retailer receipt pages (`account.migros.ch`, `www.supercard.ch`, `www.lidl.ch`) in Claude's built-in browser using your active sign-in, fetches and aggregates receipts in-page, and reports spending, trends, savings, and top products in CHF.

- **Private & read-only:** Runs inside your signed-in browser tabs via same-origin `GET` requests—no external servers, no passwords handled, and no raw CSVs exported unless you ask. See [SECURITY.md](SECURITY.md).
- **Requirements:** Claude with built-in browser tools enabled and your own active sign-in(s) to Migros, Coop Supercard, and/or Lidl Plus.

## Install

### Claude Desktop / claude.ai (Skill ZIP)

1. Download [`bonkrake.zip`](https://github.com/nikita-graf/bonkrake/releases/latest/download/bonkrake.zip).
2. In Claude, open **Customize → Skills → `+` → Upload a skill** and select `bonkrake.zip`.

### Claude Desktop / Cowork (GitHub Marketplace)

1. Open **Customize → Plugins → `+` → Add marketplace → Add from GitHub**.
2. Enter `nikita-graf/bonkrake` and install **bonkrake**.

### Claude Code (CLI)

```sh
claude plugin marketplace add nikita-graf/bonkrake && claude plugin install bonkrake@bonkrake
```

Or install as a standalone skill:

```sh
npx skills add nikita-graf/bonkrake
```

---

[MIT License](LICENSE). Independent open-source project; not affiliated with or endorsed by Migros, Coop, or Lidl.
