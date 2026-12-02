# 2026 Chrome Manifest V3 Support Copilot Research & Design Notes

## 1. Browser Sidepanel Architecture in 2026

Following Chrome's full transition to **Manifest V3**, production helpdesk copilots rely on `chrome.sidePanel` rather than injected floating iframes:
- **Zero Host-Page CSS Collisions:** Rendering inside Chrome's native sidepanel isolates UI styles from Chatwoot, Freshchat, or Zendesk React/Vue/Ember upgrades.
- **Strict Backend Secret Boundary:** Because `.crx` / unpacked extensions are readable by any end-user device, LLM provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) and CRM/OMS tokens must remain exclusively on the Express backend (`src/server/`), authenticated via short-lived session JWTs.
- **Hybrid Extraction + Deterministic Pricing (`A1`):** Using an LLM to sum prices or pick multi-item bundles causes arithmetic hallucinations. `agent-copilot-public` restricts the model to **entity/intent extraction**, then runs a deterministic TypeScript set-cover optimizer (`src/server/matching/optimizer.ts`) verified by 23 Vitest suites (295 unit tests).
