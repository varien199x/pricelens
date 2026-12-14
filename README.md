# PriceLens

[![CI](https://github.com/varien199x/pricelens/actions/workflows/ci.yml/badge.svg)](https://github.com/varien199x/pricelens/actions/workflows/ci.yml)
![MV3 Extension](https://img.shields.io/badge/Extension-MV3%20%2884.2%20KiB%29-38bdf8)
![Zero Dependencies](https://img.shields.io/badge/Runtime%20Deps-0-22c55e)
![License](https://img.shields.io/badge/license-MIT-green)

**See when surveillance pricing is charging you more.** Local-first algorithmic price-discrimination diff tool. **Zero accounts. Zero cloud servers. Zero telemetry. Zero external runtime dependencies.**

Open any flight, hotel, rental, or retail page and click **Inspect This Page** to compare your live session simultaneously against isolated zero-cookie, paired-control, alternate-device/mobile, and comparison-referrer contexts—without touching your passwords or logging you out.

![PriceLens extension popup showing confirmed surveillance pricing diff](docs/screenshots/pricelens-popup.png)

---

## How It Works

1. **Simultaneous Paired Probes**: Captures your active browser tab's live price alongside isolated parallel probes:
   - **Clean Guest #1** — strips outgoing `Cookie` and incoming `Set-Cookie` per probe tab via MV3 `declarativeNetRequest` session rules (plus a `MAIN`-world ephemeral storage shim) so probes never read or overwrite your real logged-in session.
   - **Clean Guest #2 (Noise Control)** — a second independent clean session fetched at the same moment. If Clean #1 and Clean #2 disagree, PriceLens flags **`inconclusive_noise`** (random A/B test or live inventory shift) instead of crying wolf.
   - **Alt Device / Mobile** — swaps `User-Agent`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`, and mobile viewport (`412×915`) to surface desktop/OS price steering.
   - **Comparison Referrer** — sends `Referer: https://www.google.com/shopping` to detect stealth discounts hidden from direct/loyal visitors.
   - **Alternate Network / Geo (CLI)** — routes an isolated CDP `BrowserContext` through a user-supplied SOCKS5/HTTP proxy (`--proxy`).
2. **3-Layer Price + Hidden-Fee Extraction**:
   - Community site rulepack (`src/core/rulepack.mjs`), `schema.org` JSON-LD / OpenGraph metadata, and a site-agnostic DOM visual heuristic (skips strikethrough "was" prices, down-ranks monthly financing strings, and sums taxes/resort fees/shipping to catch drip-pricing markups).
   - Pairs every extracted number with a real captured screenshot so you verify the diff with your own eyes.
   - **Anti-Bot Honesty**: Detects CAPTCHA / Turnstile / human-verification gates and reports `challenge_required`—never attempts to solve or bypass challenges.
3. **Actionable Consumer Outputs**:
   - **1-Click "Open Lower-Price Context"**: Launches the exact winning clean context (in real Incognito when **Allow in Incognito** is enabled, or a clean cookie-stripped window otherwise).
   - **PII-Scrubbed SHA-256 Evidence Receipt (`.html` & `.json`)**: Automatically strips tracking query params (`utm_*`, `fbclid`, `gclid`, tokens), detected emails/phone numbers/greetings, and all cookies before computing a verifiable `SHA-256` payload digest suitable for sharing or attaching to FTC / State AG / EU consumer filings.

---

## Quick Start

### 1. Build (`84.2 KiB`, 0 external deps)
```bash
git clone https://github.com/varien199x/pricelens.git
cd pricelens
npm run build
```
Outputs the unpacked MV3 extension to `dist/extension/`.

### 2. Load the Browser Extension
- **Chrome / Edge / Brave**: Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `dist/extension`.
  - *(Optional)* Enable **Allow in Incognito** on PriceLens so **Open Lower-Price Context** launches a full isolated Incognito checkout window.
- **Firefox**: Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select `dist/extension/manifest.json`.

### 3. Run the Local CDP CLI (Multi-Context + Optional Proxy)
```bash
node cli/pricelens-cli.mjs "https://example.com/offer" \
  --proxy socks5://127.0.0.1:1080 \
  --proxy-label "eu-exit" \
  --out-dir ./receipts
```

---

## Reproducible Verification

Requires Node.js `>=22` and Chrome/Chromium/Edge installed locally:

```bash
npm test
```

Runs:
- `test/core.test.mjs` — 9 unit tests (multi-currency parsing, JSON-LD, DOM heuristic + fees, challenge detection, all verdict classes, A/B noise guard, PII redaction, SHA-256 integrity).
- `test/e2e-extension.test.mjs` — Real Chrome MV3 extension E2E across 8 live local storefront scenarios (cookie markup + `Set-Cookie` session-safety invariant, device/OS markup via DOM heuristic, comparison-referrer discount via JSON-LD, hidden-fee drip pricing, A/B jitter noise rejection, CAPTCHA gate honesty, fair pricing, loyalty discount, popup UI zero-overflow check, winning-context window open, and PII-scrubbed receipt verification).
- `test/e2e-cli.test.mjs` — Real Chrome CDP CLI E2E verifying isolated `BrowserContext` probes and on-disk `.html` / `.json` SHA-256 receipts.

---

## Limitations

- **Network / Geo**: Running from one residential IP isolates cookies, device/OS, viewport, and referrer; testing regional/geo pricing requires supplying your own proxy or VPN exit via the CLI (`--proxy`).
- **Bot Defenses**: Sites that gate fresh guest sessions behind CAPTCHAs/Turnstile report `challenge_required` rather than returning a clean price.
- **Multi-Step SPAs**: Multi-step checkout modals or seat-selection screens that do not expose prices at the target URL require navigating to the priced offer step before running a scan.

## License

MIT
