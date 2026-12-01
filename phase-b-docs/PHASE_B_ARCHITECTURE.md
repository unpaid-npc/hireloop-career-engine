# Phase B Architecture: Hybrid Polyrepo (`hireloop-ai` + `career-ops` Microservice)

This document explains how **Repo 1 (`hireloop-ai`)** and **Repo 2 (`career-ops` microservice)** work together as a clean, beginner-friendly Hybrid Polyrepo system.

---

## 1. Mental Model: Why Two Repositories?

Think of the system like a restaurant with a **Front-of-House / Pantry (Repo 1)** and a **Stateless Kitchen (Repo 2)**:

- **Repo 1 — `hireloop-ai` (Product, User Experience, and Permanent State)**
  - Owns everything a user sees and stores: user accounts, login/auth, master CV, preferences, discovered jobs, evaluation history, tailored PDF files, and application tracking status.
  - Built in **TypeScript/React** (Chrome MV3 Extension + Vite/React Web App) and **Python/FastAPI** (`http://127.0.0.1:8000`) backed by **SQLite** (local dev) or **PostgreSQL** (production).
  - **Only** Repo 1 talks to browsers, extensions, and databases.

- **Repo 2 — `career-ops` Microservice (Pure Compute Engine)**
  - Runs as a standalone **Node.js `22.13+`** internal HTTP service on `http://127.0.0.1:8001`.
  - Owns the battle-tested `career-ops` domain engines: **160 zero-token ATS job-board providers**, **repost/ghost-job detection**, **A–H job evaluation & prompt-injection guard (`posting-guard.mjs`)**, **anti-fabrication fact checking (`verify-cv-facts.mjs`)**, and **Playwright Chromium ATS PDF rendering (`generate-pdf.mjs`)**.
  - **Completely stateless:** stores zero permanent user data, has no database, and forgets everything the instant an HTTP response finishes.
  - Keeping `career-ops` in its own repo preserves its clean MIT upstream history, isolates heavy Playwright Chromium RAM/CPU usage from FastAPI, and lets Node.js and Python dependencies evolve independently.

### Responsibility Split

| Concern | Repo 1 (`hireloop-ai` `:8000`) | Repo 2 (`career-ops` `:8001`) |
|---|---|---|
| User auth, JWT/sessions, rate limits | **Yes** | No (only `X-Internal-Api-Key`) |
| Persistent database (SQLite / PostgreSQL) | **Yes** (Master CV, profiles, jobs, scan history, reports, tracker) | **Never** |
| Permanent file/object storage (PDFs) | **Yes** | **Never** (returns PDF bytes/base64, deletes temp files) |
| Chrome MV3 Extension & React UI | **Yes** | No |
| 160 ATS public board scrapers & liveness checks | Calls Repo 2 | **Yes** (`providers/`, `scan.mjs`, `check-liveness.mjs`) |
| Repost & ghost-job clustering | Sends prior history from DB; saves clusters | **Yes** (`detect-reposts.mjs`) |
| Prompt-injection sanitization & A–H scoring | Sends JD + candidate snapshot; stores report | **Yes** (`posting-guard.mjs`, `modes/oferta.md`, `modes/_shared.md`) |
| Anti-fabrication fact check + ATS PDF render | Sends master CV + JD/report; stores PDF | **Yes** (`build-cv-html.mjs`, `verify-cv-facts.mjs`, `generate-pdf.mjs`) |
| Submitting applications / sending messages | **Never automatic** (Human clicks Submit) | **Strictly forbidden** (No submit/send endpoints exist) |

---

## 2. High-Level System Architecture

```text
+------------------------------------------------------------------------------+
|                       REPO 1: hireloop-ai (State & UI)                       |
|                                                                              |
|  +---------------------------+          +---------------------------------+  |
|  |   Chrome MV3 Extension    |          |     Vite / React Web App        |  |
|  |  - Detects job pages      |          |  - Master CV & Profile editor   |  |
|  |  - Captures JD / URL      |          |  - Job Inbox & Repost badges    |  |
|  |  - Assists form pre-fill  |          |  - A-H Report & Score viewer    |  |
|  |  - NEVER auto-submits     |          |  - Tailored CV preview & review |  |
|  +-------------+-------------+          +----------------+----------------+  |
|                |  HTTPS / Auth Token                     |  HTTPS / Cookie   |
|                +-------------------+---------------------+                   |
|                                    v                                         |
|                 +--------------------------------------+                     |
|                 |     FastAPI Gateway (:8000)          |                     |
|                 |  - User Auth & Tenant Isolation      |                     |
|                 |  - Request Orchestration & Retries   |                     |
|                 |  - Human-in-the-Loop Approval Gates  |                     |
|                 +---------+-------------------+--------+                     |
|                           |                   |                              |
|                SQL / ORM  |                   |  HTTP over Loopback / VPC    |
|                           v                   |  Header: X-Internal-Api-Key  |
|                 +-------------------+         |  Header: X-Request-Id        |
|                 | SQLite (dev) /    |         |                              |
|                 | PostgreSQL (prod) |         |                              |
|                 | + PDF Blob Store  |         |                              |
|                 +-------------------+         |                              |
+-----------------------------------------------|------------------------------+
                                                |
================================================|==== Trust & Network Boundary =
                                                v
+------------------------------------------------------------------------------+
|                 REPO 2: career-ops Microservice (:8001)                      |
|               (Bound strictly to 127.0.0.1 / Private Network)                |
|                                                                              |
|  +------------------------------------------------------------------------+  |
|  |  Node.js 22.13+ Internal HTTP Server (Express / Fastify / node:http)   |  |
|  |  - Middleware: X-Internal-Api-Key (timingSafeEqual), body-size cap,    |  |
|  |    request-id logging (PII-redacted), per-request timeout controller   |  |
|  +----+----------------------+----------------------+----------------+----+  |
|       |                      |                      |                |       |
|       v                      v                      v                v       |
|  [GET /health]      [POST /jobs/scan]     [POST /jobs/eval]  [POST /resumes] |
|  - Node floor       - 160 ATS providers   - Liveness check   - Payload JSON  |
|  - Playwright       - Filters & dedup     - posting-guard    - Structure chk |
|    Chromium         - detect-reposts      - PII redactor     - HTML builder  |
|    readiness        - Cross-listing       - A-H LLM eval     - Fact-check    |
|                                                                (MANDATORY)   |
|                                                              - ATS normalize |
|                                                              - Chromium PDF  |
|                                                                              |
|  +-------------------------------------+  +-------------------------------+  |
|  | Ephemeral Per-Request Workspace     |  | Warm Headless Chromium Pool   |  |
|  | /tmp/career-ops-req-<uuid>/ (0700)  |  | - Fresh isolated context per  |  |
|  | - CAREER_OPS_DATA_DIR=<tmpDir>      |  |   request (JS disabled, CSP,  |  |
|  | - ALWAYS deleted in `finally {}`    |  |   external network aborted)   |  |
|  +-------------------------------------+  +---------------+---------------+  |
+---------------------------|-------------------------------|------------------+
                            |                               |
          +-----------------+-------------------+           |
          v                                     v           v
+-------------------+                 +-------------------------+
| Public ATS APIs   |                 | Configured LLM Provider |
| Greenhouse, Ashby |                 | OpenAI-compatible /     |
| Lever, Workday,   |                 | Gemini / Local Ollama   |
| SmartRecruiters...|                 | (Optional PII redacted) |
+-------------------+                 +-------------------------+
```

---

## 3. Request Lifecycle Diagrams

### 3.1 Lifecycle (a): Job Scan & Repost Filter (`POST /internal/jobs/scan`)

Because Repo 2 has no database, FastAPI sends the user's target portals AND their recent seen-history rows from SQLite/PostgreSQL so deduplication and 90-day repost clustering work cleanly in one stateless round-trip.

```text
Web UI / Cron       FastAPI (:8000)         DB (Repo 1)       career-ops (:8001)      Public ATS APIs
     |                     |                     |                     |                     |
     |-- Trigger Scan ---->|                     |                     |                     |
     |                     |-- Load portals, --->|                     |                     |
     |                     |   blacklist & last  |                     |                     |
     |                     |   90d scan_history  |                     |                     |
     |                     |<-- User config -----|                     |                     |
     |                     |                                           |                     |
     |                     |-- POST /internal/jobs/scan -------------->|                     |
     |                     |   (X-Internal-Api-Key, portals_config,    |                     |
     |                     |    prior_scan_history, blacklist, opts)   |                     |
     |                     |                                           |-- Create /tmp/      |
     |                     |                                           |   req-<uuid>/       |
     |                     |                                           |   (portals.yml +    |
     |                     |                                           |   scan-history.tsv) |
     |                     |                                           |                     |
     |                     |                                           |-- Parallel HTTP --->|
     |                     |                                           |   (160 providers,   |
     |                     |                                           |    SSRF IP-guarded) |
     |                     |                                           |<-- Raw job feeds ---|
     |                     |                                           |                     |
     |                     |                                           |-- Filter (title,    |
     |                     |                                           |   location, age,    |
     |                     |                                           |   salary, visa,     |
     |                     |                                           |   dedup, blacklist) |
     |                     |                                           |-- Optional --verify |
     |                     |                                           |   liveness check    |
     |                     |                                           |-- Run detect-reposts|
     |                     |                                           |   on (prior + new)  |
     |                     |                                           |-- `finally`: rm -rf |
     |                     |                                           |   /tmp/req-<uuid>/  |
     |                     |<-- 200 OK { jobs[], repost_clusters[], ---|                     |
     |                     |    cross_listings[], portal_health[],     |                     |
     |                     |    summary, errors[] }                    |                     |
     |                     |                                           |                     |
     |                     |-- Upsert jobs, new  |                     |                     |
     |                     |   scan_history rows,|                     |                     |
     |                     |   & repost flags -->|                     |                     |
     |<-- Inbox updated ---|                     |                     |                     |
```

---

### 3.2 Lifecycle (b): 1–5 / A–H JD Evaluation (`POST /internal/jobs/evaluate`)

Every external posting is treated as **untrusted data**. Before an LLM ever sees the JD, Repo 2 verifies liveness (for URLs), strips hidden prompt injections via `posting-guard.mjs`, checks user gates (blacklist / dealbreakers), and applies the canonical `modes/_shared.md` + `modes/oferta.md` A–H rubric.

```text
Extension / UI      FastAPI (:8000)         DB (Repo 1)       career-ops (:8001)     ATS / LLM API
     |                     |                     |                     |                   |
     |-- Evaluate JD/URL ->|                     |                     |                   |
     |                     |-- Fetch master CV ->|                     |                   |
     |                     |   profile, rules,   |                     |                   |
     |                     |   blacklist         |                     |                   |
     |                     |<-- Candidate ctx ---|                     |                   |
     |                     |                                           |                   |
     |                     |-- POST /internal/jobs/evaluate ---------->|                   |
     |                     |   (job.url / jd_text, candidate, llm_cfg) |                   |
     |                     |                                           |-- Create /tmp/    |
     |                     |                                           |   req-<uuid>/     |
     |                     |                                           |                   |
     |                     |                                           |-- [If URL only]   |
     |                     |                                           |   check-liveness /  |
     |                     |                                           |   fetch-jd -------->|
     |                     |                                           |<-- Live JD text --|
     |                     |                                           |   (If dead ->     |
     |                     |                                           |    stop early!)   |
     |                     |                                           |                   |
     |                     |                                           |-- Run posting-    |
     |                     |                                           |   guard.mjs       |
     |                     |                                           |   (strip hidden   |
     |                     |                                           |    HTML & flags)  |
     |                     |                                           |-- Check blacklist |
     |                     |                                           |   & dealbreakers  |
     |                     |                                           |   (if hit & !force|
     |                     |                                           |   -> needs_confirm|
     |                     |                                           |-- Optional PII    |
     |                     |                                           |   redaction       |
     |                     |                                           |-- Call LLM with ->|
     |                     |                                           |   _shared.md +    |
     |                     |                                           |   oferta.md + CV  |
     |                     |                                           |<-- A-H Report + --|
     |                     |                                           |   Machine Summary |
     |                     |                                           |-- Normalize score |
     |                     |                                           |   via score-action|
     |                     |                                           |   + keyword-match |
     |                     |                                           |-- `finally`:      |
     |                     |                                           |   rm -rf tmpDir   |
     |                     |<-- 200 OK { score, final_decision, -------|                   |
     |                     |    ethical_advisory, blocks A-H,          |                   |
     |                     |    machine_summary, report_markdown,      |                   |
     |                     |    posting_guard, token_usage }           |                   |
     |                     |                                           |                   |
     |                     |-- Persist report -->|                     |                   |
     |<-- Show A-H Report -|   (Status=Evaluated)|                     |                   |
     |    (User decides!)  |                     |                     |                   |
```

> **Score Band Enforcement (`lib/score-action.mjs`):**
> - `4.5 – 5.0` → `Strong apply` (`final_decision: "Apply"`, includes Block H draft answers)
> - `4.0 – 4.4` → `Apply` (`final_decision: "Apply"`, Block H omitted)
> - `3.0 – 3.9` → `Maybe` (`final_decision: "Consider"`, `ethical_advisory` explicitly discourages applying without user reason)
> - `< 3.0` → `Skip` (`final_decision: "Skip"`, strongly recommends skipping)
> - Hard stops override `final_decision` to `"Skip"`; Suspicious Block G overrides to `"Research first"` without changing the numeric `1–5` score.

---

### 3.3 Lifecycle (c): Fact-Checked ATS PDF Generation (`POST /internal/resumes/tailor`)

Repo 2 **never** lets an LLM directly emit an unchecked PDF. Tailoring uses structured JSON (`lib/cv-payload-schema.mjs`) → deterministic HTML templating (`build-cv-html.mjs`) → mandatory anti-fabrication verification (`verify-cv-facts.mjs`) → sandboxed headless Chromium PDF printing (`generate-pdf.mjs`).

```text
Web UI (User)       FastAPI (:8000)         DB (Repo 1)       career-ops (:8001)     LLM / Chromium
     |                     |                     |                     |                   |
     |-- Click "Tailor" -->|                     |                     |                   |
     |                     |-- Load master CV, ->|                     |                   |
     |                     |   article-digest,   |                     |                   |
     |                     |   profile, cv-facts,|                     |                   |
     |                     |   JD & eval report  |                     |                   |
     |                     |<-- Ground truth ----|                     |                   |
     |                     |                                           |                   |
     |                     |-- POST /internal/resumes/tailor --------->|                   |
     |                     |                                           |-- Create /tmp/    |
     |                     |                                           |   req-<uuid>/     |
     |                     |                                           |   (cv.md, profile,|
     |                     |                                           |    cv-facts.json) |
     |                     |                                           |                   |
     |                     |                                           |-- [If mode=tailor]|
     |                     |                                           |   Redact PII ->   |
     |                     |                                           |   LLM generates ->|
     |                     |                                           |   CV JSON payload |
     |                     |                                           |<-- JSON payload --|
     |                     |                                           |   Restore PII     |
     |                     |                                           |                   |
     |                     |                                           |-- 1. validatePayload()
     |                     |                                           |      (schema check)
     |                     |                                           |-- 2. verify-cv-structure
     |                     |                                           |      (order/descriptors)
     |                     |                                           |-- 3. build-cv-html.mjs
     |                     |                                           |      (safe HTML template)
     |                     |                                           |-- 4. Section order,
     |                     |                                           |      reverse-chrono,
     |                     |                                           |      locked sections,
     |                     |                                           |      ATS normalization,
     |                     |                                           |      voice-tell check
     |                     |                                           |-- 5. verify-cv-facts.mjs
     |                     |                                           |      *** MANDATORY ***
     |                     |                                           |      Checks numbers,
     |                     |                                           |      dates, employers,
     |                     |                                           |      tools, scope,
     |                     |                                           |      authorship
     |                     |                                           |                   |
     |                     |         [IF verdict == "block"]           |                   |
     |                     |<-- 422 FACT_CHECK_BLOCKED (no PDF!) ------| (finally: rm tmp) |
     |                     |                                           |                   |
     |                     |         [IF verdict == "pass"|"warn"]     |                   |
     |                     |                                           |-- 6. Render PDF ->|
     |                     |                                           |   Playwright      |
     |                     |                                           |   (JS=off, CSP,   |
     |                     |                                           |    no net egress) |
     |                     |                                           |<-- PDF buffer ----|
     |                     |                                           |-- 7. Count pages  |
     |                     |                                           |   (enforce budget)|
     |                     |                                           |-- `finally`:      |
     |                     |                                           |   rm -rf tmpDir   |
     |                     |<-- 200 OK { pdf_base64, page_count, ------|                   |
     |                     |    fact_check, structure_check,           |                   |
     |                     |    ats_normalization, tailored_payload }  |                   |
     |                     |                                           |                   |
     |                     |-- Store PDF & ----->|                     |                   |
     |                     |   fact-check audit  |                     |                   |
     |<-- Preview PDF -----|                     |                     |                   |
     | (Human reviews &    |                     |                     |                   |
     |  downloads/applies) |                     |                     |                   |
```

---

## 4. Security, Privacy, and Ethical Rules (Non-Negotiable)

### 4.1 Server-to-Server Authentication (`X-Internal-Api-Key`)
1. **Network binding:** Repo 2 binds strictly to `127.0.0.1:8001` in single-host deployments (or a private non-routable Docker/VPC internal interface in containers). It is **never** bound to `0.0.0.0` on a public host and **never** exposed behind a public reverse proxy.
2. **Shared secret header:** Every route under `/internal/*` (including `/internal/health`) MUST require `X-Internal-Api-Key: <secret>`.
3. **Constant-time check:** Validate the header using `crypto.timingSafeEqual` on equal-length SHA-256 digests of the expected secret (`INTERNAL_API_KEY` env var, minimum 32 random bytes) and the incoming header to prevent timing attacks. Missing or invalid keys immediately return `401 Unauthorized` without executing any handler logic.
4. **No CORS & no browser cookies:** Repo 2 emits no `Access-Control-Allow-Origin` headers. Browser tabs and the Chrome MV3 extension MUST ONLY communicate with FastAPI (`:8000`).

### 4.2 Zero Permanent User PII in Repo 2
1. **No database, no long-lived user files:** Repo 2 ships with zero persistent `cv.md`, `config/profile.yml`, `portals.yml`, `data/`, `reports/`, `output/`, or `jds/` directories.
2. **Disable cross-request disk caches for user inputs:** Set `CAREER_OPS_HTTP_CACHE=0` (or point cache dirs strictly inside the ephemeral per-request directory) so board responses and resolved IDs never bleed across requests or persist on disk.
3. **PII-safe structured logging:** Never log raw request bodies, `cv_markdown`, `profile`, `jd_text`, `tailored_html`, `pdf_base64`, or LLM API keys. Log only `request_id`, route, HTTP status, duration, error code, and non-PII counters (`jobs_found`, `page_count`, `fact_check_verdict`). Reuse `redactKey()` for all upstream LLM errors.
4. **Optional outbound LLM PII redaction:** When `llm_config.redact_pii: true`, Repo 2 runs `utils/privacy-filter.mjs` (`redactCandidatePII`) before sending `cv_markdown` and `profile` to any external LLM endpoint, and reverses it (`restoreCandidatePII`) on tailored CV output before returning to FastAPI.
5. **No `.env` injection from user payloads:** Ephemeral request workspaces must NEVER receive a `.env` file, preventing untrusted inputs from influencing `dotenv` or `lib/browser-launch.mjs`.

### 4.3 Mandatory `finally` Cleanup & Orphan Recovery
Every request that materializes files on disk MUST follow this exact lifecycle:

```js
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function withEphemeralWorkspace(requestId, fn) {
  const dir = await mkdtemp(join(tmpdir(), `career-ops-req-${requestId.slice(0, 8)}-`));
  // Restrict permissions on POSIX (0o700) so sibling OS users cannot read PII
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((err) => {
      console.error(`[${requestId}] workspace cleanup failed: ${err.code || err.message}`);
    });
  }
}
```

- **Crash safety (`SIGKILL` / OOM):** On microservice startup (and on a periodic 10-minute background sweep), Repo 2 scans `os.tmpdir()` for orphaned `career-ops-req-*` directories older than `15 minutes` and deletes them.
- **Graceful shutdown:** On `SIGTERM` / `SIGINT`, stop accepting new HTTP connections, kill in-flight child processes, close the warm Playwright Chromium browser, wipe active temp dirs, and exit cleanly.

### 4.4 Untrusted Content & Browser Sandboxing
- **Prompt-injection defense:** All job postings (fetched or pasted) pass through `posting-guard.mjs` before LLM evaluation. Imperative instructions embedded in JDs are treated strictly as Block G anomalies, never obeyed.
- **SSRF protection:** Retain `providers/_ip-guard.mjs` and `providers/_safe-url.mjs` so user-provided URLs in `/internal/jobs/scan` or `/internal/jobs/evaluate` cannot probe private RFC1918/loopback/cloud-metadata IPs (`169.254.169.254`, `127.0.0.1`, `::1`).
- **PDF renderer isolation:** Keep `generate-pdf.mjs`'s `javaScriptEnabled: false`, `RENDER_CSP`, `pdfRequestAllowed` route interception, and `assertInsideWorkspace` realpath checks active on every render.
- **Loopback port collision guard:** Because `lib/llm-outbound.mjs` treats `127.0.0.1:8000` as a local vLLM endpoint, Repo 2 operates strictly via synchronous HTTP responses to FastAPI and never initiates outbound HTTP calls back to `:8000`.

### 4.5 Strict Human-in-the-Loop (HITL) Boundary
- **Zero automated submission:** Neither Repo 1 nor Repo 2 may click "Submit", "Apply", or "Send" on any employer ATS, email server, or LinkedIn DM.
- **No outreach/submission endpoints in Repo 2:** Repo 2 exposes **only** read-only scanning, evaluation/drafting, fact-checking, and local PDF rendering.
- **Anti-spam quality gate:** Any role scoring `< 4.0 / 5.0` carries `ethical_advisory.recommend_apply = false` and an explicit warning in the UI discouraging mass-applying unless the candidate enters an explicit reason to proceed.
- **Fact-check cannot be bypassed:** `/internal/resumes/tailor` permanently enforces `verify-cv-facts.mjs` and never exposes `--skip-fact-check`. The user always reviews the tailored PDF and fact-check receipt before uploading it themselves.
