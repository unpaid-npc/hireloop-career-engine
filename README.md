# HireLoop Career Engine

**HireLoop Career Engine** (`hireloop-career-engine`) is the standalone, stateless Node.js compute microservice (`http://127.0.0.1:8001`) for **HireLoop AI**.

It provides zero-token multi-ATS job discovery, ghost-job repost clustering, untrusted posting sanitization, structured 1–5 (A–H) job evaluation, mandatory anti-fabrication CV fact verification (**Honesty Guard**), and sandboxed headless Chromium ATS PDF rendering behind an internal server-to-server HTTP contract.

---

## Role Alongside `unpaid-npc/hireloop-ai`

| Repository | Service & Address | Responsibility |
|---|---|---|
| **`unpaid-npc/hireloop-ai`** | FastAPI Gateway (`http://127.0.0.1:8002`) + React Web UI + Chrome MV3 Extension | User authentication, database persistence, Document Vault, job inbox, evaluation history, stored PDFs, and human-in-the-loop review gates. |
| **`unpaid-npc/hireloop-career-engine`** *(this repo)* | Node.js Internal Microservice (`http://127.0.0.1:8001`) | Stateless compute engine authenticated via `X-Internal-Api-Key`. Materializes per-request inputs in ephemeral temp workspaces (`finally` cleanup), stores zero persistent PII, and exposes **no** automated application-submission or outreach endpoints. |

---

## Documentation

- **[Branching & Workflow](./docs/BRANCHING_AND_WORKFLOW.md)** — Branch protection rules (`main` locked / `dev` active), `feat/shubh-...` PR workflow, and the April/May release plan.
- **[Shubh's Optimization Guide](./docs/SHUBH_OPTIMIZATION_GUIDE.md)** — Ownership handoff, clone & local `.env` setup, and the priority optimization roadmap.
- **[Internal API Contract (`:8001`)](./docs/API_CONTRACT.md)** — Exact endpoints called by `hireloop-ai` (`:8002`), `X-Internal-Api-Key` auth headers, `/internal/health` payload, and Honesty Guard (`422 FACT_CHECK_BLOCKED`) error codes.

---

## Quick Start

### Prerequisites
- **Node.js:** `^22.13.0 || >=23.4.0` (Node `22.13+` LTS or `24.x` LTS recommended)
- **Playwright Chromium:** Installed automatically on `npm install`

### Clone, Configure & Run (`dev` branch)

```bash
# 1. Clone the active dev branch
git clone -b dev https://github.com/unpaid-npc/hireloop-career-engine.git
cd hireloop-career-engine

# 2. Install dependencies & Playwright Chromium
npm install

# 3. Create your local untracked .env from the template (never commit .env)
cp .env.example .env
# Set INTERNAL_API_KEY (matching hireloop-ai) and GEMINI_API_KEY in .env

# 4. Start the internal microservice on http://127.0.0.1:8001
npm run start:api
```

### Environment Variables

Configure via `.env` (never committed; see [`.env.example`](./.env.example)):

| Variable | Default / Example | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Loopback/private bind address (never `0.0.0.0` on public hosts) |
| `PORT` | `8001` | Internal HTTP port called by `hireloop-ai` (`:8002`) |
| `INTERNAL_API_KEY` | *(shared secret)* | Shared secret verified via `crypto.timingSafeEqual` on `X-Internal-Api-Key` |
| `GEMINI_API_KEY` | *(local API key)* | Gemini API key for live job evaluation and resume tailoring |
| `CAREER_OPS_HTTP_CACHE` | `0` | Disables cross-request disk HTTP caching in stateless mode |

### Verification & Test Commands

```bash
# Run internal API contract tests (9 baseline tests -> expanding to 30+)
npm run test:api

# Check syntax across engine scripts
npm run lint

# Environment, Node floor, dependency, and Playwright Chromium diagnostics
npm run doctor

# Verify live health endpoint (while npm run start:api is running)
curl -s "http://127.0.0.1:8001/internal/health?probe=fast"

# Core engine regression self-tests
node verify-cv-facts.mjs --self-test
node detect-reposts.mjs --self-test
node verify-cv-structure.mjs --self-test
```

---

## Core Engine Modules

- **HTTP Microservice Adapter:** `api/server.mjs`, `api/engine.mjs`, `api/config.mjs`, `api/workspace.mjs`, `api/tests/`
- **Discovery & Liveness:** `scan.mjs`, `providers/` (160+ ATS/job-board adapters with SSRF IP guards), `check-liveness.mjs`, `verify-portals.mjs`
- **Repost & Ghost-Job Detection:** `detect-reposts.mjs`, `fingerprint-core.mjs`, `listing-fingerprint.mjs`
- **Untrusted Input Guard & Evaluation:** `posting-guard.mjs`, `modes/_shared.md`, `modes/oferta.md`, `keyword-match.mjs`, `lib/score-action.mjs`
- **Fact-Checked ATS CV Pipeline:** `build-cv-html.mjs`, `verify-cv-structure.mjs`, `verify-cv-facts.mjs`, `cv-experience-order.mjs`, `cv-voice.mjs`, `generate-pdf.mjs`, `templates/`, `fonts/`

---

## License & Attribution

Licensed under the [MIT License](./LICENSE).

This service is seeded from the MIT-licensed `career-ops` engine. Full upstream copyright notices, component attributions, and bundled SIL Open Font License 1.1 notices are documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
