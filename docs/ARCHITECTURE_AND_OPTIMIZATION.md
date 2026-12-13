# Architecture & Optimization Guide

`hireloop-career-engine` is the stateless Node.js compute microservice (`http://127.0.0.1:8001`) for **HireLoop AI**. It receives server-to-server requests exclusively from `unpaid-npc/hireloop-ai` (`http://127.0.0.1:8002`), executes job discovery, fit evaluation, or fact-checked ATS PDF generation inside an ephemeral workspace, and returns structured JSON.

For the exact HTTP routes, headers, and error codes, see [`INTERNAL_API_CONTRACT.md`](./INTERNAL_API_CONTRACT.md). For Git branching and PR workflow rules across HireLoop repositories, see [`CONTRIBUTING_AND_WORKFLOW.md`](https://github.com/unpaid-npc/hireloop-ai/blob/dev/docs/CONTRIBUTING_AND_WORKFLOW.md).

---

## 1. Structured Directory Tree & Module Map

```text
hireloop-career-engine/
├── src/
│   ├── api/
│   │   ├── server.mjs              # HTTP/1.1 server (127.0.0.1:8001), constant-time X-Internal-Api-Key auth, concurrency cap
│   │   └── errors.mjs              # ApiError class mapped to canonical JSON error envelopes
│   ├── features/
│   │   ├── job-discovery/
│   │   │   ├── orchestrator.mjs    # POST /internal/jobs/scan validation, scan.mjs execution, sidecar/TSV hydration
│   │   │   ├── scanner/            # scan.mjs, ats-vendor, board-truncation, robots-check, validate/verify-portals, company-normalizer
│   │   │   ├── providers/
│   │   │   │   ├── shared/         # _registry.mjs, _http.mjs, _ip-guard.mjs (SSRF), _trust-validator.mjs, _country.mjs
│   │   │   │   └── adapters/       # 160 zero-token ATS & job-board adapters (greenhouse, lever, ashby, workday, ...)
│   │   │   ├── liveness/           # liveness-api.mjs, liveness-browser.mjs, liveness-core.mjs, himalayas-posting, linkedin-url
│   │   │   ├── deduplication/      # detect-reposts.mjs, fingerprint-core.mjs, listing-fingerprint.mjs, url-key.mjs
│   │   │   └── jd-fetch/           # browser-extract.mjs, jd-page-fetch.mjs, jd-parse.mjs, jd-years.mjs, jd-archive-section.mjs
│   │   ├── job-evaluation/
│   │   │   ├── orchestrator.mjs    # POST /internal/jobs/evaluate gates, A-H evaluation, & 429 deterministic heuristic fallback
│   │   │   ├── llm/                # llm-client.mjs (Gemini / OpenAI-compatible / Ollama + bounded 2-retry 429 jittered backoff)
│   │   │   ├── scoring/            # prescore.mjs, role-matcher.mjs, score-action.mjs, eval-evidence.mjs
│   │   │   ├── extraction/         # keyword-match.mjs, skill-extract.mjs, jd-skill-gap.mjs
│   │   │   └── guards/             # posting-guard.mjs (hidden HTML & prompt-injection defense)
│   │   └── resume-builder/
│   │       ├── orchestrator.mjs    # POST /internal/resumes/tailor pipeline & mandatory Honesty Guard enforcement
│   │       ├── composer/           # build-cv-html.mjs, cv-payload-schema.mjs, cv-sections-core.mjs, page-format.mjs, theme-style.mjs
│   │       ├── verifier/           # verify-cv-facts.mjs (Honesty Guard), verify-cv-structure.mjs, cv-experience-order.mjs, cv-voice.mjs
│   │       └── renderer/           # generate-pdf.mjs (headless Playwright Chromium PDF renderer + local font inlining)
│   └── shared/
│       ├── config.mjs              # .env loader (CODE_ROOT only), timeout budgets, redactSecrets(), buildSafeChildEnv()
│       ├── path-resolver.mjs       # Workspace/data-root & profile path resolution
│       ├── workspace.mjs           # Ephemeral tmpdir lifecycle (withTempWorkspace, sweepOrphanWorkspaces, cleanupActiveWorkspaces)
│       ├── browser/                # browser-launch.mjs, chromium-launch-error.mjs, hardened-chromium.mjs, user-agent.mjs
│       ├── security/               # egress-proxy.mjs, privacy-filter.mjs (PII redaction/restoration)
│       ├── tracker/                # tracker-parse.mjs, tracker-utils.mjs, tracker-addition.mjs
│       ├── locks/                  # dir-lock.mjs, lock-path.mjs, pipeline-lock.mjs, portal-health-lock.mjs
│       ├── monitoring/             # health.mjs (GET /internal/health), doctor.mjs, token-tracker.mjs
│       └── utils/                  # runtime-helpers.mjs, cli-flags.mjs, yaml-document.mjs, node-floor.mjs, parse-date.mjs, ...
├── assets/
│   ├── templates/                  # ATS HTML CV templates (default, ats, compact, executive, jake, leadership, modern, zh-minimal)
│   ├── fonts/                      # Bundled .woff2 subsets (DM Sans & Space Grotesk) inlined offline during PDF generation
│   ├── data-static/                # aggregator-domains.txt shared by scanner & URL canonicalizer
│   ├── modes/                      # _shared.md & oferta.md evaluation reference prompts
│   └── tracker-aliases.json        # Header alias map loaded by src/shared/tracker/tracker-parse.mjs
└── tests/
    ├── api/                        # internal-api.test.mjs (end-to-end HTTP contract & workspace cleanup tests)
    ├── job-discovery/              # discovery.test.mjs (provider registry, company normalizer, repost clustering)
    ├── job-evaluation/             # evaluation.test.mjs (posting-guard, prescore, 429 retry/fallback)
    └── resume-builder/             # resume-builder.test.mjs (Honesty Guard fact checker & structure verifier)
```

---

## 2. Quick Debug Table ("Where to Look When X Breaks")

| Symptom / Failure Mode | Primary File(s) to Inspect | Quick Diagnostic Command |
|---|---|---|
| `GET /internal/health` returns `503 degraded` (`playwright_chromium`, `assets`, or `providers`) | `src/shared/monitoring/health.mjs`, `src/shared/browser/browser-launch.mjs` | `node src/shared/monitoring/doctor.mjs --json` |
| `401 UNAUTHORIZED` or `503 SERVICE_OVERLOADED` on `POST /internal/*` | `src/api/server.mjs`, `src/shared/config.mjs` | `npm run test:api` |
| `POST /internal/jobs/scan` returns `502 ALL_SCAN_TARGETS_FAILED` or misses sidecar fields (`salary`, `workplace_type`, `description`) | `src/features/job-discovery/orchestrator.mjs`, `src/features/job-discovery/scanner/scan.mjs` | `node --test tests/job-discovery/discovery.test.mjs` |
| Specific ATS board adapter fails to detect or parse postings | `src/features/job-discovery/providers/shared/_registry.mjs`, `src/features/job-discovery/providers/adapters/<provider>.mjs` | `npm run verify:portals` |
| Ghost-job repost clusters or URL deduplication misbehaves | `src/features/job-discovery/deduplication/detect-reposts.mjs`, `url-key.mjs`, `scanner/company-normalizer.mjs` | `node src/features/job-discovery/deduplication/detect-reposts.mjs --self-test` |
| `POST /internal/jobs/evaluate` hits `429` rate limits, LLM timeouts, or fallback mismatches | `src/features/job-evaluation/llm/llm-client.mjs`, `src/features/job-evaluation/orchestrator.mjs` | `node --test tests/job-evaluation/evaluation.test.mjs` |
| Prompt injection / hidden HTML slips into JD evaluation or `prescore` drifts | `src/features/job-evaluation/guards/posting-guard.mjs`, `scoring/prescore.mjs` | `node --test tests/job-evaluation/evaluation.test.mjs` |
| `POST /internal/resumes/tailor` returns `422 FACT_CHECK_BLOCKED` (false positive or missed fabrication) | `src/features/resume-builder/verifier/verify-cv-facts.mjs`, `src/features/resume-builder/orchestrator.mjs` | `node src/features/resume-builder/verifier/verify-cv-facts.mjs --self-test` |
| CV chronology/section order errors (`422 EXPERIENCE_ORDER_VIOLATION` / `SECTION_ORDER_VIOLATION`) | `src/features/resume-builder/verifier/verify-cv-structure.mjs`, `cv-experience-order.mjs` | `node src/features/resume-builder/verifier/verify-cv-structure.mjs --self-test` |
| PDF layout overflow (`422 PAGE_BUDGET_EXCEEDED`), missing fonts, or HTML template slot issues | `src/features/resume-builder/composer/build-cv-html.mjs`, `renderer/generate-pdf.mjs`, `assets/templates/`, `assets/fonts/` | `node --test tests/resume-builder/resume-builder.test.mjs` |
| Leftover `hl-cops-*` temp folders in `os.tmpdir()` | `src/shared/workspace.mjs`, `src/api/server.mjs` | `npm run test:api` |

---

## 3. Ephemeral `os.tmpdir()` Workspace Lifecycle

1. Every `scan`, `evaluate`, and `tailor` request allocates an isolated directory `hl-cops-<uuid>` under `TEMP_WORKSPACE_ROOT` (defaulting to `os.tmpdir()`) with `0o700` permissions on POSIX (`src/shared/workspace.mjs`).
2. Request-scoped inputs (`cv.md`, `config/profile.yml`, `config/cv-facts.json`, `portals.yml`, `data/scan-history.tsv`, `data/blacklist.md`, `modes/_profile.md`, `modes/_custom.md`) are materialized inside that directory.
3. Child processes receive `buildSafeChildEnv(tempDir)` (`src/shared/config.mjs`) with `CAREER_OPS_DATA_DIR=tempDir`, `CAREER_OPS_ROOT=tempDir`, and `CAREER_OPS_HTTP_CACHE=0`, and **never** inherit parent `INTERNAL_API_KEY`, `GEMINI_API_KEY`, or `OPENAI_API_KEY`. During `runJobScan()`, `src/features/job-discovery/scanner/scan.mjs --json` writes an ephemeral `data/scan-offers.json` sidecar inside `tempDir` so `workplace_type`, `salary`, `description` (`<= 400` chars), and `posted_at` are hydrated before cleanup while keeping `scan-history.tsv` unchanged.
4. `withTempWorkspace()` deletes `tempDir` recursively in `finally` on both success and failure.
5. `src/api/server.mjs` runs `sweepOrphanWorkspaces()` on startup and on a periodic interval (`ORPHAN_SWEEP_INTERVAL_MS`) to clean up directories left by hard crashes (`SIGKILL`/OOM), and `cleanupActiveWorkspaces()` on `SIGTERM`/`SIGINT`.

---

## 4. Security Invariants

- **Loopback / Private Binding:** Defaults to `127.0.0.1:8001` with zero CORS headers and zero cookies.
- **Constant-Time Auth:** Every `POST /internal/*` endpoint verifies `X-Internal-Api-Key` via `crypto.timingSafeEqual` over SHA-256 digests (`401 UNAUTHORIZED` on mismatch).
- **SSRF Protection:** `assertSafeExternalUrl()` (`src/shared/utils/runtime-helpers.mjs`) and `src/features/job-discovery/providers/shared/_ip-guard.mjs` block private, loopback, `.local`, and cloud metadata hosts (`400 SSRF_BLOCKED`). Remote `llm_config.base_url` requires `https://` unless targeting loopback.
- **No Persistent PII & Secret Redaction:** Zero candidate PII is persisted on disk; `redactSecrets()` strips keys and bearer tokens from logs and error messages; `.env` is never written into temp workspaces.
- **Mandatory Honesty Guard & Human-in-the-Loop:** `skip_fact_check` is permanently rejected (`400 VALIDATION_ERROR`). `src/features/resume-builder/verifier/verify-cv-facts.mjs` always runs before PDF rendering (`422 FACT_CHECK_BLOCKED` produces zero PDF bytes). The service exposes **no** automated application-submission or outreach endpoints.

---

## 5. Shubh's Local Setup & Optimization Checklist

### Local Setup

1. Ensure Node.js `^22.13.0 || >=23.4.0` is installed.
2. Install dependencies and Playwright Chromium: `npm install` (run `npx playwright install chromium` if Chromium was skipped).
3. Copy `.env.example` to `.env` (never commit `.env`), and set `INTERNAL_API_KEY` (matching `CAREER_OPS_INTERNAL_API_KEY` in `hireloop-ai`) and `GEMINI_API_KEY`.
4. Start the service (`npm run start:api`) and verify `npm test`, `npm run lint`, and `npm run doctor`.

### Prioritized Optimization Roadmap

- [x] **1. `.env` / `GEMINI_API_KEY` Loading & Health Check (`gemini_configured`)**
  - Implemented in `src/shared/config.mjs` and `src/shared/monitoring/health.mjs`.
- [ ] **2. Job Board Scanner Caching, Backoff & Rate-Limit Protection**
  - Add bounded TTL caching per ATS board/query, per-host rate limiting, exponential backoff with jitter, and circuit-breaking/partial-result resilience in `src/features/job-discovery/orchestrator.mjs` & `providers/shared/_http.mjs`.
- [ ] **3. Strengthen Honesty Guard (`422 FACT_CHECK_BLOCKED`) & Polish PDF Layout**
  - Tighten anti-fabrication checks in `src/features/resume-builder/verifier/verify-cv-facts.mjs` across employers, titles, employment dates, graduation years, tools, and numeric metrics while keeping `skip_fact_check` prohibited.
  - Polish ATS PDF spacing, margins, and typography across `assets/templates/` and `assets/fonts/`, and safely reuse Playwright browser contexts in `src/features/resume-builder/renderer/generate-pdf.mjs`.
- [ ] **4. Add Indian Job Board Connectors**
  - Add adapters under `src/features/job-discovery/providers/adapters/` for **Naukri**, **Instahyre**, and **Wellfound**, adhering to `providers/shared/_ip-guard.mjs` SSRF guards and scan output schemas.
- [ ] **5. Expand Automated Test Coverage (`30+` Tests)**
  - Expand `tests/api/`, `tests/job-discovery/`, `tests/job-evaluation/`, and `tests/resume-builder/` to cover fast/deep health probes, scanner caching/retries, Indian job-board adapters, Honesty Guard fabrication traps, PDF page-budget enforcement (`422 PAGE_BUDGET_EXCEEDED`), and concurrency capping (`503 SERVICE_OVERLOADED`).
