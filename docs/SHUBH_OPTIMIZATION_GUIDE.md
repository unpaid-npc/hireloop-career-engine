# Shubh's Backend Ownership & Optimization Roadmap

## 1. Ownership & Handoff Context

- **Parth (`@unpaid-npc`)** delivered the initial working stateless microservice baseline (`api/`), internal HTTP contract, and the initial 9 automated contract tests (`api/tests/internal-api.test.mjs`).
- **Shubh (`@shubhyadav4838`)** owns the full optimization, hardening, Indian job-board expansion, and scaling of `hireloop-career-engine` on the `dev` branch through the April/May final presentation.

All work must target the **`dev`** branch via `feat/shubh-...` pull requests (see [`BRANCHING_AND_WORKFLOW.md`](./BRANCHING_AND_WORKFLOW.md)).

---

## 2. Clone & Local Setup

### Prerequisites
- **Node.js:** `^22.13.0 || >=23.4.0` (Node `22.13+` LTS or `24.x` LTS recommended)
- **npm** (bundled with Node.js)
- **Git** configured with your `@shubhyadav4838` identity

### Step 1 — Clone the `dev` Branch
```bash
git clone -b dev https://github.com/unpaid-npc/hireloop-career-engine.git
cd hireloop-career-engine
```

### Step 2 — Install Dependencies & Playwright Chromium
```bash
npm install
```
`postinstall` automatically installs Playwright Chromium. If it was skipped or you need to reinstall it manually:
```bash
npx playwright install chromium
```

### Step 3 — Configure `.env` (Never Commit)
Copy the template to a local untracked `.env` file:

**Windows PowerShell:**
```powershell
Copy-Item .env.example .env
```

**macOS / Linux / Git Bash:**
```bash
cp .env.example .env
```

Open `.env` and set the required local values:
```dotenv
HOST=127.0.0.1
PORT=8001
INTERNAL_API_KEY=<shared-secret-matching-hireloop-ai-CAREER_OPS_INTERNAL_API_KEY>
GEMINI_API_KEY=<your-local-gemini-api-key>
# Optional overrides:
# GEMINI_MODEL=gemini-3.6-flash
# CAREER_OPS_HTTP_CACHE=0
```

> **Important:** `INTERNAL_API_KEY` must match `CAREER_OPS_INTERNAL_API_KEY` in `unpaid-npc/hireloop-ai` (`:8002`) character-for-character and must not start with `replace_with_`. Never commit `.env` to Git.

### Step 4 — Start the Microservice (`127.0.0.1:8001`)
```bash
npm run start:api
```

Verify liveness and Chromium readiness in a second terminal:

**Windows PowerShell:**
```powershell
Invoke-RestMethod "http://127.0.0.1:8001/internal/health?probe=fast"
```

**curl:**
```bash
curl -s "http://127.0.0.1:8001/internal/health?probe=fast"
```

### Step 5 — Run the Test Suite & Diagnostics
```bash
# Run the internal API contract test suite (currently 9 tests)
npm run test:api

# Run syntax lint across engine scripts
npm run lint

# Run environment, Node floor, dependency, and Chromium diagnostics
npm run doctor

# Core engine self-tests
node verify-cv-facts.mjs --self-test
node detect-reposts.mjs --self-test
node verify-cv-structure.mjs --self-test
```

---

## 3. Priority Optimization Checklist (Until April/May)

Execute these items as clean, scoped `feat/shubh-...` PRs into `dev`:

- [ ] **1. Fix `.env` / `GEMINI_API_KEY` Loading & Health Reporting**
  - Ensure `.env` and `GEMINI_API_KEY` load reliably across all entrypoints and child/runtime contexts.
  - Expose `gemini_configured: true` (boolean only — never leak key values) in `GET /internal/health` so `hireloop-ai` (`:8002`) and operators can verify live resume tailoring readiness immediately.

- [ ] **2. Job Board Scanner Caching, Retries & Rate-Limit Protection**
  - Add bounded TTL caching per ATS board/query, per-host rate limiting, exponential backoff with jitter, and circuit-breaking/partial-result resilience in `POST /internal/jobs/scan` so live scans never hang or get IP-blocked.

- [ ] **3. Strengthen Honesty Guard (`422 FACT_CHECK_BLOCKED`) & Polish Tailored PDF Layout**
  - Tighten anti-fabrication verification in `verify-cv-facts.mjs` across employers, job titles, employment dates, graduation years, tools, and numeric metrics while keeping `skip_fact_check` permanently disallowed and returning `422 FACT_CHECK_BLOCKED` with zero PDF output on violations.
  - Polish tailored ATS PDF layout, spacing, margins, and typography across templates (`templates/`, `fonts/`) and reuse Playwright browser contexts safely for lower tail latency.

- [ ] **4. Add Indian Job Board Connectors & Support**
  - Add providers/connectors and normalization support for major Indian job boards: **Naukri**, **Instahyre**, and **Wellfound**, adhering to existing SSRF guards (`providers/_ip-guard.mjs`) and scan output schemas.

- [ ] **5. Expand Automated Test Coverage (`9` -> `30+` Tests)**
  - Expand `api/tests/internal-api.test.mjs` (and companion test files under `api/tests/`) from the baseline `9` tests to `30+` automated tests covering:
    - `/internal/health` fast/deep probes and `gemini_configured` status
    - Scanner caching, rate-limit retries, partial failures, and repost clustering edge cases
    - Indian job board provider parsing and error handling
    - Honesty Guard fabrication traps (dates, employers, metrics, scope escalation, `skip_fact_check` rejection)
    - PDF page-budget enforcement (`422 PAGE_BUDGET_EXCEEDED`), concurrency capping (`503 SERVICE_OVERLOADED`), and ephemeral workspace cleanup
