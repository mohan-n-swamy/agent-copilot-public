# Product Requirements Document — Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer

A Manifest V3 Chrome Sidepanel Extension and TypeScript/Express backend copilot for live customer support and inside-sales agents across Chatwoot, Freshchat, and Zendesk — combining active-conversation extraction, deterministic minimum-cost SKU/bundle optimization, SOP guidebook lookup, and quote-to-booking analytics.

## 1. Problem

Live chat agents lose minutes per conversation switching tabs between the helpdesk, product catalog spreadsheets, SOP wikis, and order systems — and generic 'draft a reply' browser extensions hallucinate prices and bundle contents. `agent-copilot-public` pins a fast, zero-client-secret Chrome sidepanel next to the inbox that extracts what the customer asked for, computes the exact lowest-price SKU/bundle combination in deterministic TypeScript, surfaces SOP guidance, and measures conversion lift.

## 2. Users and Jobs-to-be-Done

| Persona | Job-to-be-Done |
|---|---|
| Live Support / Inside-Sales Agent | See extracted customer requests, exact best-value bundle pricing, and 1-click reply drafts inside a persistent Chrome sidepanel. |
| Support Operations / Catalog Owner | Update SKU catalogs, synonyms, and SOP guides via JSON/Sheets without redeploying extension code, and track quote-to-order conversion on `/dashboard.html`. |
| Platform Engineer | Point `config/selectors.json` and `HELPDESK_ORIGIN` at self-hosted Chatwoot (`chatwoot-public`), Freshchat, or Zendesk with zero secrets inside the browser bundle. |

## 3. Core Capabilities

- **Manifest V3 Chrome Sidepanel Extension (`src/extension/`):** Ephemeral-worker-safe `background.js`, virtual-scroll-aware `content.js`, network UUID `interceptor.js`, and `sidepanel.html`.
- **Declarative Multi-Helpdesk Selector Profiles (`config/selectors.json`):** Ready-to-use DOM mappings for Chatwoot, Freshchat, Zendesk, plus `demo/mock-helpdesk.html`.
- **Deterministic Set-Cover Bundle Optimizer (`src/server/matching/`):** Synonym canonicalization, condition-watchlist filtering, <=20% bonus-item cap, and minimum-price combination solver.
- **SOP Guidebook & Analytics Dashboard (`src/web/dashboard.html`):** Real-time SOP search plus quote-to-booking outcome attribution.
- **23 Automated Vitest Suites / 295 Tests (`tests/matching/`):** Comprehensive regression tests for optimizer math, synonym collisions, quantity scaling, and reconciliation.

## 4. Configurable Inputs

Adopters configure the system for their own organization without editing core application logic:

| Variable | Default / Example | Purpose |
|---|---|---|
| `PORT` | `3002` | HTTP port for the Express copilot backend and analytics dashboard |
| `HELPDESK_ORIGIN` | `http://localhost:3000` | Origin URL of your Chatwoot, Freshchat, or Zendesk workspace |
| `COPILOT_JWT_SECRET` | `replace_me` | HMAC secret signing agent session cookies/tokens |
| `CATALOG_API_URL` | `http://localhost:3002/api/mock-catalog` | Product/service SKU & bundle catalog endpoint (or local `data/sample-catalog.json`) |
| `OMS_API_URL` | `http://localhost:3002/api/mock-oms` | Order Management endpoint for booking verification & reconciliation |
| `ANTHROPIC_API_KEY` | `sk-ant-...` | Backend-only LLM key for unstructured chat item extraction |

## 5. Phasing and Stability Exit Criteria

1. **Phase 1 (Local Synthetic Run):** Clone the repository, copy `.env.example` to `.env`, and run the quickstart commands against synthetic seed data. Exit criterion: smoke checks pass with zero external credentials.
2. **Phase 2 (Read-Only Shadow Wiring):** Connect read-only credentials or webhook listeners in shadow/dry-run mode. Exit criterion: 100 consecutive events or queries reconcile cleanly against source records.
3. **Phase 3 (Production Cutover):** Enable live writes, alerts, or routing behind bounded retry and idempotency guards.

## 6. Non-Goals

- Shipping organization-specific business rules hardcoded in application source.
- Storing credentials, personal customer records, or tenant URLs inside version control.
- Replacing deterministic validation or arithmetic with unconstrained model prompts.
