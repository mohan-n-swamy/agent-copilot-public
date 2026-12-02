# High-Level Design (HLD) — Support AI Agent Copilot — Chrome MV3 Sidepanel + Bundle Optimizer

A Manifest V3 Chrome Sidepanel Extension and TypeScript/Express backend copilot for live customer support and inside-sales agents across Chatwoot, Freshchat, and Zendesk — combining active-conversation extraction, deterministic minimum-cost SKU/bundle optimization, SOP guidebook lookup, and quote-to-booking analytics.

## 1. System Topology

```mermaid
flowchart LR
    Inbox["Chatwoot / Freshchat / Zendesk DOM"] --> Content["MV3 content.js"]
    Content --> Sidepanel["Chrome Sidepanel UI"]
    Sidepanel -->|"JWT + transcript"| API["Express TypeScript Server (:3002)"]
    API --> Extract["LLM Entity Extractor"]
    Extract --> Solver["Deterministic Set-Cover Optimizer"]
    Catalog["data/sample-catalog.json / API"] --> Solver
    Solver -->|"exact quote + SOPs"| Sidepanel
```

## 2. Architectural Decisions and Rejected Alternatives

| Decision | Why It Holds | Rejected Alternative |
|---|---|---|
| LLM extracts entities; TypeScript solves pricing (`optimizer.ts`) | Eliminates arithmetic and bundle-inclusion hallucinations completely while handling messy natural-language requests. | Prompting an LLM to calculate bundle totals |
| Zero credentials in `src/extension/` | Unpacking the Chrome extension reveals only the backend URL; all LLM, CRM, and catalog keys stay server-side. | Direct browser-to-OpenAI/Anthropic BYOK calls for multi-agent teams |
| Declarative `config/selectors.json` + `scripts/configure-manifest.mjs` | Lets teams adopt the extension on self-hosted Chatwoot, Freshchat, or Zendesk in minutes. | Hardcoding one SaaS vendor's URL and CSS classes |

## 3. Data Flow and Failure Boundaries

1. **Configuration Boundary:** Startup validates `.env` variables and declarative config schemas before accepting traffic or running scheduled jobs.
2. **Adapter Boundary:** External services (databases, chat channels, HRMS, warehouses, or LLM providers) sit behind explicit adapter modules so failures stay isolated and testable with local mocks.
3. **Observability and Audit:** State transitions and job executions emit structured logs and deterministic status records rather than mutating state silently.

## 4. Scaling Notes

- **1x to 10x load:** Single-node Docker Compose or process supervisor handles standard team workloads with indexed database queries and bounded worker concurrency.
- **First bottleneck at 10x+:** High-frequency webhook or batch ingestion queues; mitigate by separating the stateless HTTP receiver from background worker processes sharing Redis or PostgreSQL locks.
