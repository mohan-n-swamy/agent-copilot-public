# AGENTS.md — Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer

Read this file first before modifying `agent-copilot-public`.

## Purpose

A Manifest V3 Chrome Sidepanel Extension and TypeScript/Express backend copilot for live customer support and inside-sales agents across Chatwoot, Freshchat, and Zendesk — combining active-conversation extraction, deterministic minimum-cost SKU/bundle optimization, SOP guidebook lookup, and quote-to-booking analytics.

## Commands

```bash
npm install
npm run configure:manifest          # injects HELPDESK_ORIGIN into src/extension/manifest.json
npm test                            # runs all 23 Vitest matching & optimizer suites (295 tests)
npm run dev                         # starts backend + dashboard on http://localhost:3002
# Load src/extension/ via chrome://extensions -> Developer Mode -> Load unpacked
```

## Module Map

  - `src/extension/`: Manifest V3 service worker, content script, network UUID bridge, sidepanel UI, and generated icons
  - `config/selectors.json`: Declarative conversation URL and message-pane CSS selectors for Chatwoot, Freshchat, Zendesk, and mock demo
  - `src/server/matching/optimizer.ts`: Minimum-cost set-cover solver with <=20% bonus cap and exclusion watchlists
  - `src/server/matching/normalize.ts & scoring.ts`: Fuzzy alias canonicalization and collision-safe token scoring
  - `src/server/routes/`: Express routes for `/api/conversation`, `/api/search`, `/api/guide`, `/api/events`, and `/api/reports`
  - `demo/mock-helpdesk.html`: Standalone local inbox page for testing DOM extraction without a live SaaS login
  - `tests/matching/`: 23 Vitest test suites (295 tests) covering optimizer correctness, edge cases, and outcome reconciliation

## Invariants

1. Keep all organization names, credentials, domains, and thresholds in `.env` or external config files. Never hardcode company names, host IPs, or secrets in source files.
2. Deterministic business logic belongs in code and lookup tables, not inside LLM prompts.
3. Update `docs/HLD.md`, `docs/LLD.md`, and `.env.example` in the same commit whenever an interface or environment variable changes.
4. Run the repository smoke check and secret scan before opening a pull request.
