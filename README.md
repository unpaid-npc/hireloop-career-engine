# HireLoop Career Engine

**HireLoop Career Engine** (`hireloop-career-engine`) is the standalone, stateless Node.js compute microservice (**Repo 2**, `http://127.0.0.1:8001`) for **HireLoop AI Phase B**.

It encapsulates zero-token multi-ATS job discovery, ghost-job repost clustering, untrusted posting sanitization, structured 1–5 (A–H) job evaluation, mandatory anti-fabrication CV fact verification, and sandboxed headless Chromium ATS PDF rendering behind an internal server-to-server HTTP contract.

---

## Role in the Hybrid Polyrepo Architecture

| Component | Service & Address | Responsibility |
|---|---|---|
| **Repo 1 — `hireloop-ai`** | FastAPI Gateway (`http://127.0.0.1:8000`) + React Web UI + Chrome MV3 Extension | User authentication, SQLite/PostgreSQL persistence, master CVs, job inbox, evaluation history, stored PDFs, and human-in-the-loop review gates. |
| **Repo 2 — `hireloop-career-engine`** *(this repo)* | Node.js Internal Microservice (`http://127.0.0.1:8001`) | Stateless compute engine authenticated via `X-Internal-Api-Key`. Materializes per-request inputs in ephemeral temp workspaces (`finally` cleanup), stores zero persistent PII, and exposes **no** automated application-submission or outreach endpoints. |

### Phase B Documentation

- **[Phase B Architecture](./phase-b-docs/PHASE_B_ARCHITECTURE.md)** — Hybrid polyrepo boundaries, request lifecycle diagrams, ephemeral workspace cleanup, SSRF/browser sandboxing, and human-in-the-loop safety guarantees.
- **[Internal API Contract](./phase-b-docs/INTERNAL_API_CONTRACT.md)** — Request/response schemas, error codes, and timeout budgets for:
  - `GET /internal/health` — Node floor, dependency, provider, asset, and Playwright Chromium readiness probes
  - `POST /internal/jobs/scan` — Multi-ATS portal discovery, filtering, deduplication, and 90-day repost clustering
  - `POST /internal/jobs/evaluate` — Liveness check, `posting-guard` prompt-injection defense, and A–H scoring
  - `POST /internal/resumes/tailor` — Schema-validated HTML build, **mandatory** anti-fabrication fact gate, and ATS PDF rendering
- **[Engine Runtime Audit](./phase-b-docs/CAREER_OPS_AUDIT.md)** — Detailed audit of core `.mjs` modules, CLI flags, reusable exports, and Chromium runtime requirements.

---

## Core Engine Modules

- **Discovery & Liveness:** `scan.mjs`, `providers/` (160+ ATS/job-board adapters with SSRF IP guards), `check-liveness.mjs`, `verify-portals.mjs`
- **Repost & Ghost-Job Detection:** `detect-reposts.mjs`, `fingerprint-core.mjs`, `listing-fingerprint.mjs`
- **Untrusted Input Guard & Evaluation:** `posting-guard.mjs`, `modes/_shared.md`, `modes/oferta.md`, `keyword-match.mjs`, `lib/score-action.mjs`
- **Fact-Checked ATS CV Pipeline:** `build-cv-html.mjs`, `verify-cv-structure.mjs`, `verify-cv-facts.mjs`, `cv-experience-order.mjs`, `cv-voice.mjs`, `generate-pdf.mjs`, `templates/`, `fonts/`

---

## Prerequisites & Setup

- **Node.js:** `^22.13.0 || >=23.4.0` (Node `22.13+` LTS or `24.x` LTS recommended)
- **Playwright Chromium:** `playwright@1.65.1` headless browser binary

```bash
# 1. Install dependencies (postinstall automatically installs Playwright Chromium)
npm install

# 2. Explicitly install Chromium if skipped during install
npx playwright install chromium

# On Debian/Ubuntu Linux hosts missing system shared libraries:
# sudo npx playwright install-deps chromium
```

### Environment Variables (Service Runtime)

Configure via process environment or `.env` (never committed; see `.env.example`):

| Variable | Default / Example | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Loopback/private bind address (never `0.0.0.0` on public hosts) |
| `PORT` | `8001` | Internal HTTP port called by `hireloop-ai` (`:8000`) |
| `INTERNAL_API_KEY` | *(32+ random bytes)* | Shared secret verified via `crypto.timingSafeEqual` on `X-Internal-Api-Key` |
| `CAREER_OPS_HTTP_CACHE` | `0` | Disables cross-request disk HTTP caching in stateless mode |

---

## Verification & Run Commands

```bash
# Environment, Node floor, dependency, and Playwright Chromium health check
node doctor.mjs --json

# Syntax check across engine scripts
npm run lint

# Core engine regression self-tests
node verify-cv-facts.mjs --self-test
node detect-reposts.mjs --self-test
node verify-cv-structure.mjs --self-test

# Standalone CLI smoke runs (optional local debugging)
node scan.mjs --help
node posting-guard.mjs --help
node generate-pdf.mjs --help
```

Once the Phase B HTTP adapter (`api/`) is wired:

```bash
# Start the internal microservice on http://127.0.0.1:8001
npm start
```

---

## License & Attribution

Licensed under the [MIT License](./LICENSE).

This service is seeded from the MIT-licensed `career-ops` engine. Full upstream copyright notices, component attributions, and bundled SIL Open Font License 1.1 notices are documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
