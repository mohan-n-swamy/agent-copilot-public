# Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer

[![Start](https://github.com/mohan-n-swamy/agent-copilot-public/actions/workflows/start.yml/badge.svg)](https://github.com/mohan-n-swamy/agent-copilot-public/actions/workflows/start.yml)

A Manifest V3 Chrome Sidepanel Extension and TypeScript/Express backend copilot for live customer support and inside-sales agents across Chatwoot, Freshchat, and Zendesk — combining active-conversation extraction, deterministic minimum-cost SKU/bundle optimization, SOP guidebook lookup, and quote-to-booking analytics.

![Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer Overview](docs/screens/overview.png)

![Workflow & Execution Surface](docs/screens/workflow.png)

## Why This Exists

Live chat agents lose minutes per conversation switching tabs between the helpdesk, product catalog spreadsheets, SOP wikis, and order systems — and generic 'draft a reply' browser extensions hallucinate prices and bundle contents. `agent-copilot-public` pins a fast, zero-client-secret Chrome sidepanel next to the inbox that extracts what the customer asked for, computes the exact lowest-price SKU/bundle combination in deterministic TypeScript, surfaces SOP guidance, and measures conversion lift.

## Key Capabilities

- **Manifest V3 Chrome Sidepanel Extension (`src/extension/`):** Ephemeral-worker-safe `background.js`, virtual-scroll-aware `content.js`, network UUID `interceptor.js`, and `sidepanel.html`.
- **Declarative Multi-Helpdesk Selector Profiles (`config/selectors.json`):** Ready-to-use DOM mappings for Chatwoot, Freshchat, Zendesk, plus `demo/mock-helpdesk.html`.
- **Deterministic Set-Cover Bundle Optimizer (`src/server/matching/`):** Synonym canonicalization, condition-watchlist filtering, <=20% bonus-item cap, and minimum-price combination solver.
- **SOP Guidebook & Analytics Dashboard (`src/web/dashboard.html`):** Real-time SOP search plus quote-to-booking outcome attribution.
- **23 Automated Vitest Suites / 286 Tests (`tests/matching/`):** Comprehensive regression tests for optimizer math, synonym collisions, quantity scaling, and reconciliation.

## Quickstart

```bash
git clone https://github.com/mohan-n-swamy/agent-copilot-public.git && cd agent-copilot-public && make start
```

When it works, you see `Manifest verified`, `Health check: {"ok":true,...}`, and `23 passed` Vitest suites (`286 passed` tests).

Prerequisites: Node.js 20+, `npm`, `make`.

Next:
- Run `npm run dev` to start the backend and dashboard on `http://localhost:3002`.
- Load `src/extension/` in Chrome via `chrome://extensions` -> Developer Mode -> Load unpacked.

## Configure for Your Organization

Set your inputs in `.env` (see `.env.example` for every option):

| Variable | Example | Purpose |
|---|---|---|
| `PORT` | `3002` | HTTP port for the Express copilot backend and analytics dashboard |
| `HELPDESK_ORIGIN` | `http://localhost:3000` | Origin URL of your Chatwoot, Freshchat, or Zendesk workspace |
| `COPILOT_JWT_SECRET` | `replace_me` | HMAC secret signing agent session cookies/tokens |
| `CATALOG_API_URL` | `http://localhost:3002/api/mock-catalog` | Product/service SKU & bundle catalog endpoint (or local `data/sample-catalog.json`) |
| `OMS_API_URL` | `http://localhost:3002/api/mock-oms` | Order Management endpoint for booking verification & reconciliation |
| `ANTHROPIC_API_KEY` | `sk-ant-...` | Backend-only LLM key for unstructured chat item extraction |

## Adaptation Steps

1. Replace `data/sample-catalog.json` (or point `CATALOG_API_URL`) with your own SKUs, component features/parameters, and bundle prices.
2. Set `HELPDESK_ORIGIN` in `.env` and run `npm run configure:manifest` to authorize your Chatwoot, Freshchat, or Zendesk domain.
3. Run `npm test` to verify all 23 optimizer and matching test suites pass, then load `src/extension/` in `chrome://extensions`.

## Documentation & AI Agent Discovery

- **[AI-README.md](AI-README.md)** — Machine-readable capabilities, required inputs, and adaptation playbook for Claude Code, Codex, Cursor, and AI agents.
- **Live Web & AI Index Page:** `https://mohan-n-swamy.github.io/repos/agent-copilot-public/`
- **[llms.txt](llms.txt)** & **[llms-full.txt](llms-full.txt)** — Structured `llmstxt.org` index and single-file complete specification corpus.
- **[ai-manifest.json](ai-manifest.json)** & **[.well-known/agent.json](.well-known/agent.json)** — Schema.org `SoftwareSourceCode` & Agent Card JSON metadata.
- **[AGENTS.md](AGENTS.md)** — Repository commands and invariants for coding agents.
- **[Product Requirements (PRD)](docs/PRD.md)** — Personas, jobs-to-be-done, inputs, and phasing.
- **[Working-Backwards PR-FAQ](docs/PR-FAQ.md)** — Press release, adopter FAQ, and engineering FAQ.
- **[High-Level Design (HLD)](docs/HLD.md)** — Mermaid architecture diagram, decisions, and scaling boundaries.
- **[Low-Level Design & Runbook (LLD)](docs/LLD.md)** — Module map, `.env` contract, and operational runbook.
- **[2026 Research & Landscape Notes](docs/RESEARCH-2026.md)** — Ecosystem comparison, standards alignment, and modernization decisions.

## Search Keywords

`chrome-extension`, `ai-copilot`, `customer-support`, `helpdesk`, `chatwoot`, `zendesk`, `manifest-v3`, `typescript`, `agent-assist`, `rag`

## License

MIT — see [LICENSE](LICENSE).
