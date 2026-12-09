# Architecture & Optimization Guide

`hireloop-career-engine` is the stateless Node.js compute microservice (`http://127.0.0.1:8001`) for **HireLoop AI**. It receives server-to-server requests exclusively from `unpaid-npc/hireloop-ai` (`http://127.0.0.1:8002`), executes job discovery, fit evaluation, or fact-checked ATS PDF generation inside an ephemeral workspace, and returns structured JSON.

For the exact HTTP routes, headers, and error codes, see [`INTERNAL_API_CONTRACT.md`](./INTERNAL_API_CONTRACT.md). For Git branching and PR workflow rules across HireLoop repositories, see [`CONTRIBUTING_AND_WORKFLOW.md`](https://github.com/unpaid-npc/hireloop-ai/blob/dev/docs/CONTRIBUTING_AND_WORKFLOW.md).

---

## 1. Module Map

| Path | Responsibility |
|---|---|
| `api/server.mjs` | HTTP/1.1 server (`127.0.0.1:8001`), constant-time `X-Internal-Api-Key` verification, `max_in_flight` concurrency cap, `10 MiB` JSON body cap, structured JSON logging, and graceful shutdown. |
| `api/config.mjs` | Loads `.env` from `CODE_ROOT` only, defaults `GEMINI_MODEL` to `gemini-3.5-flash-lite`, parses timeout budgets, provides `redactSecrets()`, and constructs `buildSafeChildEnv()` for isolated child script execution. |
| `api/engine.mjs` | Stateless request handlers (`checkHealth`, `runJobScan`, `runJobEvaluation`, `runResumeTailor`), bounded 2-retry `429` jittered backoff + evaluation heuristic fallback, SSRF URL validation, Playwright Chromium health probe, and `ApiError` mapping. |
| `api/workspace.mjs` | Ephemeral workspace manager (`withTempWorkspace`, `sweepOrphanWorkspaces`, `cleanupActiveWorkspaces`). |
| `api/tests/` | Automated `node:test` integration/contract suite (`internal-api.test.mjs`). |
| `scan.mjs` & `providers/` | Zero-token ATS & job-board discovery adapters (`providers/_ip-guard.mjs` enforces SSRF IP blocking). |
| `verify-cv-facts.mjs` | Mandatory anti-fabrication **Honesty Guard** comparing tailored CVs against ground-truth `cv.md` / `article-digest.md`. |
| `build-cv-html.mjs` & `generate-pdf.mjs` | Schema-validated ATS HTML builder and headless Playwright Chromium PDF renderer. |
| `templates/`, `fonts/`, `modes/` | ATS HTML templates (`default`, `ats`, `compact`, `executive`, `jake`, `leadership`, `modern`, `zh-minimal`), bundled `.woff2` fonts, and evaluation prompts (`_shared.md`, `oferta.md`). |

---

## 2. Ephemeral `os.tmpdir()` Workspace Lifecycle

1. Every `scan`, `evaluate`, and `tailor` request allocates an isolated directory `hl-cops-<uuid>` under `TEMP_WORKSPACE_ROOT` (defaulting to `os.tmpdir()`) with `0o700` permissions on POSIX.
2. Request-scoped inputs (`cv.md`, `config/profile.yml`, `config/cv-facts.json`, `portals.yml`, `data/scan-history.tsv`, `data/blacklist.md`, `modes/_profile.md`, `modes/_custom.md`) are materialized inside that directory.
3. Child processes receive `buildSafeChildEnv(tempDir)` with `CAREER_OPS_DATA_DIR=tempDir`, `CAREER_OPS_ROOT=tempDir`, and `CAREER_OPS_HTTP_CACHE=0`, and **never** inherit parent `INTERNAL_API_KEY`, `GEMINI_API_KEY`, or `OPENAI_API_KEY`. During `runJobScan()`, `scan.mjs --json` also writes an ephemeral `data/scan-offers.json` sidecar inside `tempDir` so `workplace_type`, `salary`, `description` (`<= 400` chars), and `posted_at` are hydrated before cleanup while keeping `scan-history.tsv` unchanged.
4. `withTempWorkspace()` deletes `tempDir` recursively in `finally` on both success and failure.
5. `api/server.mjs` runs `sweepOrphanWorkspaces()` on startup and on a periodic interval (`ORPHAN_SWEEP_INTERVAL_MS`) to clean up directories left by hard crashes (`SIGKILL`/OOM), and `cleanupActiveWorkspaces()` on `SIGTERM`/`SIGINT`.

---

## 3. Security Invariants

- **Loopback / Private Binding:** Defaults to `127.0.0.1:8001` with zero CORS headers and zero cookies.
- **Constant-Time Auth:** Every `POST /internal/*` endpoint verifies `X-Internal-Api-Key` via `crypto.timingSafeEqual` over SHA-256 digests (`401 UNAUTHORIZED` on mismatch).
- **SSRF Protection:** `assertSafeExternalUrl()` and `providers/_ip-guard.mjs` block private, loopback, `.local`, and cloud metadata hosts (`400 SSRF_BLOCKED`). Remote `llm_config.base_url` requires `https://` unless targeting loopback.
- **No Persistent PII & Secret Redaction:** Zero candidate PII is persisted on disk; `redactSecrets()` strips keys and bearer tokens from logs and error messages; `.env` is never written into temp workspaces.
- **Mandatory Honesty Guard & Human-in-the-Loop:** `skip_fact_check` is permanently rejected (`400 VALIDATION_ERROR`). `verify-cv-facts.mjs` always runs before PDF rendering (`422 FACT_CHECK_BLOCKED` produces zero PDF bytes). The service exposes **no** automated application-submission or outreach endpoints.

---

## 4. Shubh's Local Setup & Optimization Checklist

### Local Setup (`dev` branch)

1. Ensure Node.js `^22.13.0 || >=23.4.0` is installed.
2. Install dependencies and Playwright Chromium: `npm install` (run `npx playwright install chromium` if Chromium was skipped).
3. Copy `.env.example` to `.env` (never commit `.env`), and set `INTERNAL_API_KEY` (matching `CAREER_OPS_INTERNAL_API_KEY` in `hireloop-ai`) and `GEMINI_API_KEY`.
4. Start the service (`npm run start:api`) and verify `npm run test:api`, `npm run lint`, and `npm run doctor`.

### Prioritized Optimization Roadmap

- [ ] **1. `.env` / `GEMINI_API_KEY` Loading & Health Check (`gemini_configured`)**
  - Ensure `.env` and `GEMINI_API_KEY` load reliably across entrypoints and expose `gemini_configured: true | false` (boolean only) in `GET /internal/health` so `hireloop-ai` (`:8002`) can verify live tailoring readiness.
- [ ] **2. Job Board Scanner Caching, Backoff & Rate-Limit Protection**
  - Add bounded TTL caching per ATS board/query, per-host rate limiting, exponential backoff with jitter, and circuit-breaking/partial-result resilience in `POST /internal/jobs/scan`.
- [ ] **3. Strengthen Honesty Guard (`422 FACT_CHECK_BLOCKED`) & Polish PDF Layout**
  - Tighten anti-fabrication checks in `verify-cv-facts.mjs` across employers, titles, employment dates, graduation years, tools, and numeric metrics while keeping `skip_fact_check` prohibited.
  - Polish ATS PDF spacing, margins, and typography across `templates/` and `fonts/`, and safely reuse Playwright browser contexts for lower tail latency.
- [ ] **4. Add Indian Job Board Connectors**
  - Add providers and schema normalization for **Naukri**, **Instahyre**, and **Wellfound**, adhering to `providers/_ip-guard.mjs` SSRF guards and scan output schemas.
- [ ] **5. Expand Automated Test Coverage (`9` → `30+` Tests)**
  - Grow `api/tests/internal-api.test.mjs` (and companion suites in `api/tests/`) from `9` to `30+` tests covering `/internal/health` (`gemini_configured`, fast/deep probes), scanner caching/retries/repost clustering, Indian job-board parsing, Honesty Guard fabrication traps, PDF page-budget enforcement (`422 PAGE_BUDGET_EXCEEDED`), concurrency capping (`503 SERVICE_OVERLOADED`), and ephemeral workspace cleanup.
