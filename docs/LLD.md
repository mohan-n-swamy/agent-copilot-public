# Low-Level Design (LLD) & Operations Runbook — Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer

This document defines the module responsibilities, environment contract, and operational procedures for `agent-copilot-public`.

## 1. Module and File Inventory

| Path | Responsibility |
|---|---|
| `src/extension/` | Manifest V3 service worker, content script, network UUID bridge, sidepanel UI, and generated icons |
| `config/selectors.json` | Declarative conversation URL and message-pane CSS selectors for Chatwoot, Freshchat, Zendesk, and mock demo |
| `src/server/matching/optimizer.ts` | Minimum-cost set-cover solver with <=20% bonus cap and exclusion watchlists |
| `src/server/matching/normalize.ts & scoring.ts` | Fuzzy alias canonicalization and collision-safe token scoring |
| `src/server/routes/` | Express routes for `/api/conversation`, `/api/search`, `/api/guide`, `/api/events`, and `/api/reports` |
| `demo/mock-helpdesk.html` | Standalone local inbox page for testing DOM extraction without a live SaaS login |
| `tests/matching/` | 23 Vitest test suites (295 tests) covering optimizer correctness, edge cases, and outcome reconciliation |

## 2. Environment Variable Contract

| Variable | Default / Example | Required | Description |
|---|---|---|---|
| `PORT` | `3002` | Yes | HTTP port for the Express copilot backend and analytics dashboard |
| `HELPDESK_ORIGIN` | `http://localhost:3000` | Yes | Origin URL of your Chatwoot, Freshchat, or Zendesk workspace |
| `COPILOT_JWT_SECRET` | `replace_me` | Yes | HMAC secret signing agent session cookies/tokens |
| `CATALOG_API_URL` | `http://localhost:3002/api/mock-catalog` | Yes | Product/service SKU & bundle catalog endpoint (or local `data/sample-catalog.json`) |
| `OMS_API_URL` | `http://localhost:3002/api/mock-oms` | Yes | Order Management endpoint for booking verification & reconciliation |
| `ANTHROPIC_API_KEY` | `sk-ant-...` | Yes | Backend-only LLM key for unstructured chat item extraction |

## 3. Extension Recipe

1. Replace `data/sample-catalog.json` (or point `CATALOG_API_URL`) with your own SKUs, component features/parameters, and bundle prices.
2. Set `HELPDESK_ORIGIN` in `.env` and run `npm run configure:manifest` to authorize your Chatwoot, Freshchat, or Zendesk domain.
3. Run `npm test` to verify all 23 optimizer and matching test suites pass, then load `src/extension/` in `chrome://extensions`.

## 4. Operations Runbook

### 1. Run the 23 Vitest unit suites (295 tests)

```bash
npm test
```

### 2. Add your self-hosted Chatwoot domain to MV3 host_permissions

```bash
HELPDESK_ORIGIN=https://support.example.org npm run configure:manifest
```

### 3. Package unpacked extension zip for internal Chrome Enterprise rollout

```bash
bash ops/pack-extension.sh
```
