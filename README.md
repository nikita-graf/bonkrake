<p align="center"><img src=".claude-plugin/icon.png" alt="Bonkrake logo" width="160"></p>

# Bonkrake

Analyze your Swiss grocery spending across **Migros**, **Coop (Supercard)**, and **Lidl (Lidl Plus)** using bounded in-page queries in your signed-in browser.

## How it works

Ask questions like *"What did I spend at Migros last month?"*, *"Compare my grocery prices in H1 vs H2 — what got more expensive?"*, *"How much have I spent on coffee and how often do I buy it?"*, or *"Find my Jumbo warranty receipt"*. Bonkrake opens your retailer receipt pages (`account.migros.ch`, `www.supercard.ch`, `www.lidl.ch`) using your active sign-in, fetches receipts in-page, and runs bounded queries (spending trends, top products, item/warranty search, period comparisons, personal grocery inflation, price history, and restock cadence) in CHF.

- **Private & read-only:** Runs inside your signed-in browser tabs via same-origin `GET` requests—no external servers, no passwords handled, a 20-minute rolling idle auto-cleanup TTL, and no raw CSVs exported unless you ask. See [SECURITY.md](SECURITY.md).
- **Requirements:** An AI agent environment with browser tab control and in-page JS execution (Claude Code/Desktop, Antigravity, or Gemini CLI with Chrome DevTools / Playwright MCP) and your own active sign-in(s) to Migros, Coop Supercard, and/or Lidl Plus.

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
