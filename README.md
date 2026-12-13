# HireLoop Career Engine

**HireLoop Career Engine** (`hireloop-career-engine`) is the standalone, stateless Node.js compute microservice (`http://127.0.0.1:8001`) for **HireLoop AI**.

It is an internal-only service called exclusively by the **`hireloop-ai`** FastAPI gateway (`http://127.0.0.1:8002`) over HTTP/1.1 JSON authenticated with `X-Internal-Api-Key`. It handles multi-ATS job discovery, ghost-job repost clustering, untrusted posting sanitization, structured 1–5 (A–H) job evaluation, mandatory anti-fabrication CV fact verification (**Honesty Guard**), and sandboxed headless Chromium ATS PDF rendering.

---

## Codebase Layout

```text
hireloop-career-engine/
├── src/
│   ├── api/                        # HTTP/1.1 server (:8001), auth, & canonical ApiError
│   ├── features/
│   │   ├── job-discovery/          # Scan orchestrator, scanner, 160 ATS adapters, liveness, dedup, JD fetch
│   │   ├── job-evaluation/         # Eval orchestrator, LLM client (429 retry/fallback), prescore, guards
│   │   └── resume-builder/         # Tailor orchestrator, HTML composer, Honesty Guard verifier, PDF renderer
│   └── shared/                     # Config, ephemeral tmpdir workspace, browser, security, locks, health/doctor
├── assets/                         # HTML CV templates, bundled .woff2 fonts, aggregator list, evaluation modes
├── tests/                          # node:test suites (api, job-discovery, job-evaluation, resume-builder)
└── docs/                           # Internal API contract & architecture/debug guide
```

---

## Documentation

- **[Internal API Contract (`:8001`)](./docs/INTERNAL_API_CONTRACT.md)** — Auth headers, 4 internal endpoints, timeout budgets, `422 FACT_CHECK_BLOCKED` Honesty Guard codes, and error envelopes.
- **[Architecture & Optimization Guide](./docs/ARCHITECTURE_AND_OPTIMIZATION.md)** — Feature-modular directory tree, **"Where to look when X breaks"** debug table, ephemeral `os.tmpdir()` workspace lifecycle, security invariants, and Shubh's optimization roadmap.
- **[Contributing & Git Workflow](https://github.com/unpaid-npc/hireloop-ai/blob/dev/docs/CONTRIBUTING_AND_WORKFLOW.md)** — Canonical branching, PR, and release workflow across HireLoop repositories.

---

## Quick Start

### Prerequisites
- **Node.js:** `^22.13.0 || >=23.4.0`
- **Playwright Chromium:** Installed automatically via `postinstall` on `npm install`

### Setup & Run

```bash
# 1. Install dependencies & Playwright Chromium
npm install

# 2. Create your local untracked .env from the template (never commit .env)
cp .env.example .env
# PowerShell: Copy-Item .env.example .env
# Set INTERNAL_API_KEY (matching hireloop-ai) and GEMINI_API_KEY in .env

# 3. Start the internal microservice on http://127.0.0.1:8001
npm run start:api
```

### Verification & Test Commands

```bash
# Run full test suite (API contract + job-discovery + job-evaluation + resume-builder)
npm test

# Run internal API HTTP contract tests only
npm run test:api

# Check syntax across all .mjs modules
npm run lint

# Environment, Node floor, dependency, and Playwright Chromium diagnostics
npm run doctor
```

---

## License & Attribution

Licensed under the [MIT License](./LICENSE).

Seeded from the MIT-licensed `career-ops` engine. Full upstream copyright notices, component attributions, and bundled SIL Open Font License 1.1 notices are documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
