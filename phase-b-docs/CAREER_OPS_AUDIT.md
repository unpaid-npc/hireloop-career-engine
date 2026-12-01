# Career-Ops Audit for Phase B Stateless Microservice

**Audited repository:** `C:\Users\parth\Projects\career-ops`  
**Audited version:** `career-ops@1.40.0` (MIT License)  
**Target role:** Repo 2 — Standalone, stateless Node.js compute microservice listening on `http://127.0.0.1:8001`, called exclusively over internal HTTP by Repo 1 (`hireloop-ai` FastAPI gateway on `http://127.0.0.1:8000`).

---

## 1. Runtime, Dependencies, and Playwright Requirements

Source of truth: `package.json`, `lib/node-floor.mjs`, `lib/browser-launch.mjs`, `doctor.mjs`, and `Dockerfile`.

### 1.1 Node.js Version Floor

| Field | Exact Value | Notes |
|---|---|---|
| `package.json` → `engines.node` | `^22.13.0 \|\| >=23.4.0` | Enforced programmatically by `lib/node-floor.mjs` (`NODE_MIN = '22.13.0'`, `NODE_MIN_23 = '23.4.0'`). |
| Module System | Native ESM (`.mjs`) | All scripts use `import`/`export` syntax directly without a transpiler or bundler. |
| Why `22.13.0+`? | Unflagged `node:sqlite` | `tracker.mjs` imports `node:sqlite` without `--experimental-sqlite`. Node `22.5–22.12` and `23.0–23.3` fail at import time; Node 18 and 20 are EOL and unsupported. |
| Recommended production runtime | Node.js `22.13.0+` LTS (or `24.x` LTS) | Stable LTS avoids pre-release rejections in `nodeFloor()`. |

### 1.2 Exact npm Dependencies (`package.json`)

The root package declares **5 runtime dependencies** and **0 `devDependencies`**:

| Package | Version Spec | Role in `career-ops` | Needed in Microservice? |
|---|---|---|---|
| `@google/generative-ai` | `^0.24.1` | Google Gemini SDK used by `gemini-eval.mjs` (and `scan-hn.mjs`). | **Optional** (Keep if `/internal/jobs/evaluate` supports Gemini directly). |
| `dotenv` | `^18.0.4` | Loads `.env` files in `scan.mjs`, `doctor.mjs`, evaluators, and `openai-tailor.mjs`. | **Yes** (For microservice service config; disable per-request `.env` loading from temp workspaces). |
| `js-yaml` | `^5.3.0` | Parses/serializes `portals.yml`, `profile.yml`, and YAML blocks via `lib/yaml-document.mjs`. Note: `js-yaml` 5.x dropped default export; always use namespace/named imports. | **Yes** (Core). |
| `playwright` | `1.65.1` (exact pin) | Headless Chromium for ATS PDF generation (`generate-pdf.mjs`), liveness fallback (`liveness-browser.mjs`), and JS-rendered JD extraction (`browser-extract.mjs`). | **Yes** (Core). |
| `undici` | `^8.13.1` | HTTP client / dispatcher support for providers and egress pinning (`lib/egress-pin.mjs`, `providers/_http.mjs`). | **Yes** (Core). |

### 1.3 Playwright & Chromium Requirements

- **`postinstall` hook (`package.json`):** Automatically runs `npx playwright install chromium` (up to 2 attempts) unless `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` is set to a truthy value other than `""`, `"0"`, or `"false"`.
- **Docker baseline (`Dockerfile`):** `FROM mcr.microsoft.com/playwright:v1.65.1-jammy` with `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` and `playwright@1.65.1` installed `--save-exact` so the npm package matches the preinstalled Chromium build.
- **Browser resolution precedence (`lib/browser-launch.mjs`):**
  1. Caller-supplied `executablePath` or `channel`.
  2. `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` (shell env first, then `{DATA_ROOT}/.env`).
  3. `CAREER_OPS_BROWSER_AUTODETECT=true` (probes standard install paths for Brave, Chrome, Edge, Chromium).
  4. For untrusted external web pages (`localContentOnly: false`): auto-prefers system-installed Google Chrome (for faster security patches) unless `PLAYWRIGHT_BROWSERS_PATH` is explicitly set.
  5. Fallback: Playwright's bundled Chromium (`headless-shell` / Chromium binary).
- **Sandbox & OS libraries:**
  - External page fetches enforce Chromium's sandbox by default (`CAREER_OPS_BROWSER_SANDBOX=off` disables it when containers lack user namespaces).
  - PDF rendering (`generate-pdf.mjs`) sets `localContentOnly: true`, `javaScriptEnabled: false`, strict CSP (`RENDER_CSP`), and blocks all non-local network requests via `page.route`.
  - **Linux (Debian/Ubuntu):** Requires system shared libs via `npx playwright install-deps chromium` (or the Playwright Docker image).
  - **Windows:** Requires Media Foundation DLLs (`npx playwright install-deps chromium` in an admin shell, or Microsoft Media Feature Pack on Windows N editions).
  - **Health probe nuance:** `doctor.mjs` proves Chromium readiness by actually calling `chromium.launch({ headless: true })`, because `chromium.executablePath()` can point to the full binary while `launch()` invokes `chromium-headless-shell` (catching missing headless binaries and missing shared libraries).

---

## 2. Core Script Audit: CLI Flags, Inputs, Outputs, and Exports

### 2.1 `scan.mjs` — Zero-Token Portal Scanner

Uses a plugin-based provider architecture under `providers/` (**160 ATS/job-board source modules** + **24 `_*.mjs` shared helpers** including SSRF/IP guards, DNS caching, trust validation, country/workplace normalization, and HTTP caching).

- **Exact CLI Flags (`KNOWN_FLAGS`):**
  - `--dry-run` — Fetch and filter without writing any files (`pipeline.md`, `scan-history.tsv`, caches, portal health, scan runs).
  - `--company <name>` (or `--company=<name>`) — Restrict scan to one matching tracked company/board (ignores legal suffixes).
  - `--verify` — Verify new offers via public ATS API first (`liveness-api.mjs`), falling back sequentially to Playwright (`liveness-browser.mjs`).
  - `--headed-fallback` — Retry anti-bot-challenged URLs in a headed browser (requires display; **never use in headless microservice**).
  - `--throttle` / `--throttle=<ms>` / `--throttle <ms>` — Jittered gap between `--verify` browser checks (default `5000ms` when bare).
  - `--rediscover-404` — Re-verify tracked company URLs that return 404/410 (rides on `--verify`).
  - `--include-blacklisted` — Pass blacklisted postings through annotated instead of dropping them.
  - `--since <days>` — Relative lower bound on employer posting date (`job.postedAt`); also enables early-stop pagination on Workday.
  - `--posted-after <YYYY-MM-DD>` — Absolute lower bound on `job.postedAt`.
  - `--posted-before <YYYY-MM-DD>` — Absolute upper bound on `job.postedAt`.
  - `--json` — Redirects human logs (`console.log`) to `stderr` and emits a single machine-readable JSON receipt (`version: "careerops.scan.receipt@1"`) to `stdout`.
  - `--quiet` — Suppress manifesto footer.
  - `--help`, `-h` — Print usage and exit `0`.
- **Environment Variables:**
  - `CAREER_OPS_ROOT` / `CAREER_OPS_DATA_DIR`, `CAREER_OPS_PORTALS`, `CAREER_OPS_PROFILE`, `CAREER_OPS_SCAN_HISTORY`, `CAREER_OPS_PIPELINE`, `CAREER_OPS_TRACKER`, `CAREER_OPS_AGGREGATOR_DOMAINS`
  - `CAREER_OPS_SCAN_CONCURRENCY` (default `10`), `CAREER_OPS_SCAN_HOST_CONCURRENCY` (default `10`)
  - `CAREER_OPS_HTTP_CACHE` (`"0"` disables disk HTTP cache), `CAREER_OPS_HTTP_CACHE_TTL_MS` (default `15 min`)
- **Inputs (Disk):**
  - `{DATA_ROOT}/portals.yml` (required — `tracked_companies`, `job_boards`, filters)
  - `{DATA_ROOT}/config/profile.yml` (optional — experience years, location/country policy)
  - `{DATA_ROOT}/data/scan-history.tsv`, `{DATA_ROOT}/data/pipeline.md`, `{DATA_ROOT}/data/applications.md` (dedup snapshots)
  - `{DATA_ROOT}/data/blacklist.md` (optional opt-in company/domain blocklist)
  - `{CODE_ROOT}/data-static/aggregator-domains.txt` (known aggregator repost warnings)
  - `{CODE_ROOT}/providers/*.mjs` + `{CODE_ROOT}/plugins/_engine.mjs`
- **Outputs:**
  - **Stdout (`--json`):** `{ version: "careerops.scan.receipt@1", date, scanned, skipped, found, filtered, duplicates, added, added_urls, errors, unverified_zero, partial, query_scoped?, dry_run }`.
  - **Disk writes (unless `--dry-run`):** Appends to `data/pipeline.md`, `data/scan-history.tsv`, `data/portal-health.tsv`, `data/scan-runs.tsv`; writes `data/cache/http/*` and `data/cache/provider-ids/<provider>.json`.
  - **Exit codes:** `0` success; `1` config/flag/fatal error; `2` every target failed (or, under `--json`, **any** target failed).
- **Microservice Gap:** `--json` returns only `added_urls[]` and aggregate counters—it does **not** serialize the full rich `verifiedOffers` objects (`title`, `company`, `location`, `description`, `postedAt`, `salary`, `trustScore`, `fingerprint`, `crossListings`). Those must either be parsed back out of temp `data/scan-history.tsv` + `data/pipeline.md` (losing `description`) or exposed by adding a thin internal runner/flag in Phase B.

---

### 2.2 `detect-reposts.mjs` — Ghost-Job & Repost Cluster Detector

Identifies roles re-listed by the same employer under different URLs on distinct dates within a sliding window, while avoiding false positives from concurrent regional openings or multi-employer aggregators.

- **Exact CLI Flags (`KNOWN_FLAGS`):**
  - `--window <days>` (default `90`) — Maximum span between sightings in a cluster.
  - `--min-span <days>` (default `1`) — Minimum span in days between earliest and latest sighting (prevents same-day concurrent requisitions from looking like reposts).
  - `--summary` — Print human-readable ASCII table instead of JSON.
  - `--retain-days <N>` — Prune rows older than `N` days from `data/scan-history.tsv` before clustering (preserves `skipped_invalid_url`, `skipped_blocked_host`, `cooldown:*`, and unparseable dates; writes `.bak` backup under pipeline lock).
  - `--dry-run` — Valid **only** with `--retain-days`; previews retention count without writing.
  - `--self-test` — Run in-memory regression tests.
  - `--help`, `-h` — Print usage and exit `0`.
- **Detection Rules (3 Hard Constraints):**
  1. **Minimum span (`>= minSpan`):** At least 2 distinct URLs seen across distinct scan dates (`span >= 1`, `span <= windowDays`).
  2. **Exact title word-set identity (`titleIdentityKey`):** Accent-folded, lowercased, punctuation-stripped, sorted unique Unicode word set (tolerates word reordering/punctuation churn, but keeps cities, seniority, and languages distinct).
  3. **Same source host (`sourceHost`):** Groups Greenhouse aliases to `greenhouse.io` and folds regional `www.`/`xx.` prefixes on `linkedin.com`/`indeed.com`; cross-site sightings are treated as duplicates, not reposts.
  4. **Aggregator exclusion:** Companies marked `aggregator: true` in `portals.yml` (`tracked_companies` or `job_boards`) are skipped.
- **Inputs:** `{DATA_ROOT}/data/scan-history.tsv` (or `CAREER_OPS_SCAN_HISTORY`) and optional `{DATA_ROOT}/portals.yml` (or `CAREER_OPS_PORTALS`). Considers only rows with `status === 'added'`.
- **Outputs:**
  - **Stdout (default JSON):** `{ metadata: { windowDays, minSpanDays, totalRows, aggregatorCompanies, clusters }, clusters: [{ company, role, repostCount, firstSeen, lastSeen, daysSpan, appearances: [{ url, date, title }] }] }`.
  - **Exit codes:** `0` success; `1` invalid flags or self-test failure.
- **Reusable Pure Exports:** `parseScanHistory(content)`, `detectReposts(rows, windowDays, minSpan, aggregators)`, `loadAggregatorCompanies(portalsPath)`, `titleIdentityKey(title)`, `sourceHost(url)`, `companyKey(row)`, `planScanHistoryPrune(...)`. **Ideal for direct in-process invocation in Repo 2 without touching disk.**

---

### 2.3 `generate-pdf.mjs` — ATS-Safe HTML-to-PDF Renderer

Converts a tailored HTML document (ideally produced deterministically by `build-cv-html.mjs` from a validated JSON payload) into an ATS-parseable PDF using headless Playwright Chromium, running structural, voice, ATS-normalization, and fact-verification gates before rendering.

- **Exact CLI Flags & Modes:**
  - **Single-file mode:** `node generate-pdf.mjs <input.html> <output.pdf> [flags]`
  - **Batch mode:** `node generate-pdf.mjs --batch=<manifest.json> [flags]` (shares one Chromium instance; writes `<manifest>.results.json`; forbids global `--report`, `--kind`, `--upload-copy`).
  - **Shared painter daemon mode:** `node generate-pdf.mjs --pdf-server` (starts local IPC socket/Windows named pipe via `lib/pdf-server.mjs` when `CAREER_OPS_PDF_SHARED=1`).
  - `--format=letter|a4` — Explicit paper size (else resolved from `config/profile.yml` or `--country`).
  - `--country=XX` — Two-letter ISO 3166-1 code for `page_format: auto`.
  - `--report=NNN` — Numeric report/tracker ID for `data/pdf-index.tsv` linkage.
  - `--kind=cv|cover` — Artifact kind (`cv` or `cover`; inferred from filename if omitted).
  - `--max-pages=N` — Positive integer page budget (default `2`; overridable by `cv.max_pages` in `profile.yml`).
  - `--strict-pages` — Exit non-zero if rendered page count exceeds `max-pages` (otherwise writes sibling `{output}.overflow.pdf`, leaves `<output.pdf>` untouched, and exits `0` with warning).
  - `--allow-reorder` — Downgrades `validateCvSectionOrder()` mismatch vs. `cv.md`/canonical order from fatal error to warning.
  - `--allow-nonchronological` — Downgrades `validateCvExperienceOrder()` (reverse-chronological guard from `cv-experience-order.mjs`) from fatal error to warning.
  - `--strict-fact-check` — Makes `warn` verdicts from `verify-cv-facts.mjs` fatal (cannot combine with `--skip-fact-check`).
  - `--skip-fact-check` — Opts out of `runFactGate()` (**MUST NEVER be exposed in Repo 2 API**).
  - `--upload-copy` / `--upload-role="Role"` — Writes human-named copy to `{output dir}/upload/{stem}/First-Last-Role-CV.pdf`.
- **Pre-Render Pipeline (in exact execution order):**
  1. Path containment checks (`assertInsideWorkspace` / `isWorkspaceOutputPath` — resolves symlinks via `realpathSync`).
  2. `stripEmptyRenderedSections(html)` and `reorderCvSections(html, profileOrder)`.
  3. `validateCvSectionOrder(html, cvMarkdown)` + `validateCvExperienceOrder(html)` + `validateLockedSections(html, cvMarkdown, lockedKeys)`.
  4. `normalizeTextForATS(html)` — converts em/en dashes, smart quotes, zero-width chars, arrows, bullets, Euro/Pound glyphs, Markdown bold/italic, and wraps hyphenated words in `white-space:nowrap` spans.
  5. `warnLongPortalFields(html, outputPath)` (64-char advisory limit for CV headline and filename).
  6. `runFactGate()` (when `cv.md` exists and `--skip-fact-check` is absent): runs `cv-voice.mjs` (`voiceIssues` / AI-tell blocker) AND `verify-cv-facts.mjs` (`assertFacts`).
  7. Injects theme CSS tokens, `@page` print CSS, base64-inlined local fonts (`fonts/*.woff2`), and `RENDER_CSP`.
  8. Renders via Playwright in an isolated context (`javaScriptEnabled: false`, `page.route` enforcing `pdfRequestAllowed` so external network beacons and out-of-scope `file://` reads are aborted).
  9. Counts PDF pages from root PDF page tree (`countRenderedPdfPages`), enforces page budget, writes PDF atomically (`writeFileAtomic`), and updates `data/pdf-index.tsv`.
- **Outputs:** Rendered PDF file (or `{output}.overflow.pdf` on budget overflow), human logs to stdout/stderr, updated `data/pdf-index.tsv`, optional upload copy. Exit `0` on success (including warn-only page overflow), `1` on gate/validation/render failure.
- **Reusable Exports:** `renderHtmlToPdf(html, outputPath, opts)`, `renderBatch(entries, opts)`, `normalizeTextForATS(html)`, `validateCvSectionOrder(...)`, `validateLockedSections(...)`, `inlineLocalFonts(html)`, `launchChromium(options)`, `pdfRequestAllowed(...)`, `injectRenderCsp(html)`.

---

### 2.4 `verify-cv-facts.mjs` — Anti-Fabrication Fact Gate

Deterministic, zero-LLM verification engine comparing any generated candidate document (`.html`, `.md`, `.tex`) against ground-truth source files (`cv.md`, optional `article-digest.md`, optional `config/cv-facts.json`).

- **Exact CLI Flags:**
  - `<generated-document>` (required positional path) — HTML, Markdown, or LaTeX file to audit.
  - `--source <path>` (repeatable) — Override default source files (`{DATA_ROOT}/cv.md`, `{DATA_ROOT}/article-digest.md`). Explicit missing `--source` exits `1`.
  - `--config <path>` — Override default `{DATA_ROOT}/config/cv-facts.json` (`allow_metrics`, `allow_facts`, `forbidden_phrases`, `warn_phrases`, `allow_swaps`).
  - `--json` — Emit structured JSON result to `stdout`, including `"evidence"` array mapping each verified claim back to source file & line number.
  - `--self-test` — Run extensive built-in regression test suite.
  - `--help`, `-h` — Print usage and exit `0`.
- **What It Enforces (Blocking vs. Advisory):**
  - **BLOCK (`verdict: "block"`, CLI exit `1`):**
    1. **Invented metrics & numbers (`invented[]`):** Percentages, currencies (`$`, `€`, `£`, `USD`, `EUR`, `GBP`, spelled dollars/euros), multipliers (`10x`, `5-fold`), magnitude suffixes (`50k`, `1.5M`, `50 million`), spelled-out numbers (`forty engineers`), Unicode digits (Arabic-Indic, Devanagari, full-width CJK), and multilingual count nouns (English, German, French).
    2. **Fabricated/contradicted dates (`unsupportedFacts`):**
       - `kind: "employment-dates"` — Compares structured HTML `.job-period` against the matching employer's dates in `cv.md` (`datesSupported()` supports English, numeric `MM/YYYY` / `YYYY-MM`, and Chinese `YYYY年M月 - 至今`).
       - `kind: "graduation-date"` — Compares `.edu-year` against `cv.md`'s `## Education` entries.
    3. **Fabricated entities & associations (`unsupportedFacts`):** Unsourced employers (`job-company` or prose triggers like `"Worked at X"`), client-promoted-to-employer (`employer-association`), degree/school swaps (`education-association`), unsourced tools/technologies in prose or `.skill-item`/`.competency-tag` blocks.
    4. **Authorship & scope inflation (`unsupportedFacts`):** Delegated third-party/teammate work rewritten as direct authorship (`authorship`), scope-verb escalation across Tier 1→2→3 (e.g., `"contributed to"` → `"led"`, English + Simplified Chinese), and English bullet verb drift (`drift`).
    5. **Forbidden phrases (`forbidden[]`):** Matches from `config/cv-facts.json` → `forbidden_phrases`.
  - **WARN (`verdict: "warn"`, CLI exit `0` unless `--strict-fact-check`):**
    - Advisory phrases (`warn_phrases`), unsourced adoption/reach phrasing (`used daily`, `company-wide`), reframed titles (`title-association`), reused metric in different lexical context (`metric-context`), multi-word Title Case skills, and coverage gaps (`coverage` when source formatting prevented checking dates/associations/counts).
- **Outputs (`--json`):**
  ```json
  {
    "verdict": "pass | warn | block",
    "invented": ["50k users"],
    "unsupportedFacts": [{ "kind": "employment-dates", "value": "acme: 2020 - 2024", "line": "...", "sourceLine": "..." }],
    "advisoryFacts": [],
    "forbidden": [],
    "warnings": [],
    "coverage": null,
    "configMissing": false,
    "evidence": [{ "kind": "metric", "value": "60%", "source": "cv.md", "line": 14, "text": "..." }]
  }
  ```
- **Reusable Exports:** `verifyFacts(targetText, { sourcePaths, planTexts, configPath, cwd, evidence })`, `assertFacts(targetText, options)`, `stripMarkup(...)`, `foldDigits(...)`, `structuredAssociationClaims(...)`. **Safe to run in-process** when explicit per-request `sourcePaths` and `configPath` are passed.

---

### 2.5 Companion CV Scripts (`verify-cv-structure.mjs` & `build-cv-html.mjs`)

- **`verify-cv-structure.mjs`:**
  - **CLI Flags:** `<payload.json> [--source cv.md]`, `--self-test`, `--help`, `-h`.
  - **Behavior:** Checks a tailored CV JSON payload (the input to `build-cv-html.mjs`) against `cv.md` for (a) experience entries rendered out of `cv.md` chronological file order and (b) dropped company descriptors (`· Series B fintech`). Non-blocking (`exit 0` for `pass`, `warn`, `unverified`; `exit 1` only on malformed JSON/CLI error or path traversal). `--source` MUST be relative to `CAREER_OPS_ROOT` (rejects absolute paths and `..`/symlink escapes).
  - **Pure Export:** `verifyStructure(payload, cvMdText)` → `{ verdict: 'pass'|'warn'|'unverified', reason?, orderViolations, descriptorViolations }`.
- **`build-cv-html.mjs`:**
  - **CLI Flags:** `<input.json> <output.html> [template.html]`, `--preview <input.json> [template.html]`, `<input.json> --markdown <output.md> [template.html]`, `--test`, `--help`.
  - **Behavior:** Deterministically renders a schema-validated JSON payload (`lib/cv-payload-schema.mjs`) into an ATS-safe HTML template (`templates/cv-template*.html` + `templates/sections/*.html` or `templates/ats/`), handling HTML escaping, URL sanitization, locked-section validation, and empty-section stripping. **Strongly preferred over LLM-generated raw HTML (`openai-tailor.mjs`).**

---

### 2.6 `doctor.mjs` — Environment & Setup Diagnostic

- **Exact CLI Flags (`KNOWN_FLAGS`):**
  - `--json` — Read-only machine-readable onboarding state (for AI CLI startup checks).
  - `--init-templates` — Requires `--json`; copies missing template seeds (`_profile.md`, `_custom.md`, `_brief.md`, `voice-dna.md`) into data root.
  - `--strict` — Adds live network reachability probes for `portals.yml` entries (human mode).
  - `--target <path>` — Diagnose a different checkout/directory.
  - `--cli <name>` — Check a specific AI CLI's MCP/skill integration.
  - `--check-data` (combinable with `--json`) — Read-only integrity audit of tracker, report links, and JD archives.
  - `--help`, `-h` — Print usage and exit `0`.
- **Environment Variable:** `CAREER_OPS_DOCTOR_SKIP_BROWSER=1` skips launching Chromium during test suites.
- **Outputs & Critical Nuances for `/internal/health`:**
  - **Human mode (`node doctor.mjs`):** Checks Node floor, npm dependencies, `web/` dependencies, Playwright Chromium launch (`chromium.launch({ headless: true })`), remote-page browser check, CLI MCP configs, tracked `.bak` files, skill entrypoints, user-layer prerequisites, profile schema, and **side-effect:** auto-creates `data/pipeline.md` inside `checkPipelineFile()`!
  - **JSON mode (`node doctor.mjs --json`):** Emits `{ onboardingNeeded, data_root, project_root, missing, unpersonalized, warnings, autoCopied, plugins, playwright_mcp, active_cli, cli_source }` and exits `0` (or `1` on `CAREER_OPS_UNSAFE_DATA_ROOT`). **CRITICAL:** `--json` mode does **NOT** check Node version, npm dependencies, or Playwright Chromium launch!
  - **Cannot be imported in-process:** Top-level code executes immediately (no `isMainModule` guard) and calls `process.exit()`. For `GET /internal/health`, Repo 2 should invoke `lib/node-floor.mjs`, `providers/_registry.mjs`, and `generate-pdf.mjs`'s `launchChromium()` directly rather than shelling out to `doctor.mjs`.

---

## 3. Data Contract & Ephemeral Per-Request `CAREER_OPS_DATA_DIR` Compatibility

### 3.1 System Layer vs. User Layer (`DATA_CONTRACT.md` & `path-resolver.mjs`)

`career-ops` strictly separates immutable code/logic (**System Layer**, resolved from `CODE_ROOT` / `__dirname`) from personal candidate state (**User Layer**, resolved from `DATA_ROOT` via `getCareerOpsRoot()`).

**`getCareerOpsRoot()` Resolution Precedence (`path-resolver.mjs`):**
1. `process.env.CAREER_OPS_ROOT` (highest priority) or `process.env.CAREER_OPS_DATA_DIR` (resolved relative to `CODE_ROOT` if relative). Refuses paths inside `~/.claude/plugins/{cache,marketplaces,synced}` with `UnsafeDataRootError`.
2. `.career-ops-data` marker file in `CODE_ROOT`.
3. `~/career-ops-data` when running inside a Claude Code plugin copy.
4. `CODE_ROOT` (`__dirname`) fallback.

Additional per-file lane env overrides exist: `CAREER_OPS_TRACKER`, `CAREER_OPS_PROFILE`, `CAREER_OPS_PORTALS`, `CAREER_OPS_PIPELINE`, `CAREER_OPS_SCAN_HISTORY`, `CAREER_OPS_BLACKLIST`, `CAREER_OPS_ADDITIONS`, `CAREER_OPS_PDF_INDEX`.

| Layer | Paths | Microservice Handling |
|---|---|---|
| **System Layer** (Code checkout, read-only) | `*.mjs`, `lib/`, `utils/`, `providers/`, `modes/` (except `_profile.md`, `_custom.md`, `_brief.md`), `templates/`, `fonts/`, `data-static/`, `VERSION`, `LICENSE` | Baked into Repo 2 container/checkout (immutable at runtime). |
| **User Layer** (Candidate PII & state) | `cv.md`, `article-digest.md`, `voice-dna.md`, `config/profile.yml`, `config/cv-facts.json`, `modes/_profile.md`, `modes/_custom.md`, `modes/_brief.md`, `portals.yml`, `data/*` (`applications.md`, `pipeline.md`, `scan-history.tsv`, `portal-health.tsv`, `pdf-index.tsv`, `blacklist.md`, `cache/*`), `output/*`, `reports/*`, `jds/*`, `documents/*`, `interview-prep/*`, `writing-samples/*`, `batch/tracker-additions/*` | **NEVER stored permanently in Repo 2.** Materialized inside an ephemeral temp directory per request (`CAREER_OPS_DATA_DIR=/tmp/career-ops-req-<uuid>`) only when needed, and deleted in `finally`. |

### 3.2 Per-Script Compatibility with Ephemeral Request Directories

| Script | Subprocess with `env: { CAREER_OPS_DATA_DIR: tmpDir }`? | Safe In-Process for Concurrent Requests? | Root Cause / Exact Caveats |
|---|---|---|---|
| `scan.mjs` | **Yes (Safe)** — with `CAREER_OPS_HTTP_CACHE=0` or temp cache | **NO** | Freezes `DATA_ROOT`, `PORTALS_PATH`, `SCAN_HISTORY_PATH`, `PIPELINE_PATH`, `APPLICATIONS_PATH` as top-level `const`s at module import time; loads `{DATA_ROOT}/.env` via `dotenv` at top level (mutating `process.env`). |
| `detect-reposts.mjs` | **Yes (Safe)** | **Yes (Pure exports only)** | CLI freezes `CAREER_OPS`, `SCAN_HISTORY_PATH`, `PORTALS_PATH` at import time, but `parseScanHistory()` and `detectReposts()` are pure in-memory functions (zero disk I/O required). |
| `generate-pdf.mjs` | **Yes (Safe)** | **Partial (Needs refactor)** | Top-level `const workspaceRoot = resolveWorkspaceRootFor(getCareerOpsRoot())` (line 105) + **import-time side effect** `mkdirSync(resolve(workspaceRoot, 'output'), { recursive: true })` (line 248). `runFactGate()`, `factGateInputs()`, `updatePDFManifest()`, and `resolvePdfCliPath()` read frozen `workspaceRoot`, even though `renderHtmlToPdf(..., { workspaceRoot })` accepts an option. |
| `verify-cv-facts.mjs` | **Yes (Safe)** | **Yes (With explicit opts)** | Top-level freezes `DATA_ROOT`, `DEFAULT_SOURCES`, `DEFAULT_CONFIG` (lines 41–43), but `verifyFacts(text, { sourcePaths, configPath })` and `assertFacts(...)` use caller-supplied paths cleanly with no global state. |
| `verify-cv-structure.mjs` | **Yes (Safe)** | **Yes (Pure export)** | CLI resolves `getCareerOpsRoot()` dynamically per call, and `verifyStructure(payload, cvMdText)` is completely pure in-memory. |
| `build-cv-html.mjs` | **Yes (Safe)** | **NO (CLI script)** | Freezes `DATA_ROOT`, `workspaceRoot`, `PROFILE_PATH` at import time AND runs `main()` unconditionally at bottom (line 1659, no `isMainModule` guard). |
| `openai-eval.mjs` / `gemini-eval.mjs` / `openai-tailor.mjs` | **Yes (Safe)** | **NO (CLI scripts)** | Freeze `DATA_ROOT` and `PATHS` at import time, load `.env`, patch `globalThis.fetch` via `installPiiInterceptor()`, execute top-level CLI logic with no `isMainModule` guard, and call `process.exit()`. |
| `doctor.mjs` | **Yes (with caveats)** | **NO** | Executes top-level code immediately (no `isMainModule` guard), calls `process.exit()`, and human mode auto-creates `data/pipeline.md`. |
| `posting-guard.mjs` | **Yes (Safe)** | **Yes** | Pure deterministic HTML/text sanitization with `isMainModule` guard; zero persistent writes unless `--out` passed. |

> **Key Architectural Takeaway:** Because most root `.mjs` scripts cache `getCareerOpsRoot()` at ESM import time, Repo 2 has two clean execution patterns:
> 1. **Direct in-process calls** for pure/parameterized functions (`verifyFacts`, `verifyStructure`, `detectReposts`, `posting-guard`, and refactored `renderInPage` on a pooled Chromium browser), and
> 2. **Isolated child processes (`child_process.execFile`)** with per-request `env: { CAREER_OPS_DATA_DIR: tmpDir }` (and stripped parent secrets) for unmodified CLI scripts like `scan.mjs`—or thin Phase B wrapper exports that pass `dataRoot` explicitly instead of reading module-level constants.

---

## 4. Exact Repository Inventory: KEEP vs. PRUNE Later

> **Note:** Do not prune yet during Phase B documentation. Several folders marked PRUNE have static imports from core scripts that must be decoupled first (flagged explicitly below).

### 4.1 KEEP (Core Compute Engine + Legal Compliance)

| Path | Category | Why Keep |
|---|---|---|
| `LICENSE` | Legal | Mandatory MIT license text and copyright notice (Santiago Fernández de Valderrama). |
| `package.json`, `VERSION`, `.env.example`, `DATA_CONTRACT.md` | Manifest / Metadata | Node engine spec, exact dependencies, version string (`endpointHeaders` reads `VERSION`), and boundary spec. |
| `providers/` (160 source `*.mjs` + 24 `_*.mjs` helpers) | Scanner Core | Zero-token public ATS/job-board adapters, SSRF IP guards (`_ip-guard.mjs`, `_safe-url.mjs`), trust validator, HTTP retry/cache layer. |
| `data-static/aggregator-domains.txt` | Scanner Static Data | Read directly by `scan.mjs` (`loadAggregatorDomains`) to warn on known aggregator reposts. |
| `modes/_shared.md`, `modes/_writing.md`, `modes/oferta.md`, `modes/pdf.md`, `modes/oferta-signals/`, `modes/regional/` (+ optional market locale subdirs `modes/{de,es,fr,...}/`) | Evaluation & Tailoring Brain | Authoritative 1–5 scoring rubric, A–H report structure, Block G legitimacy signals, and anti-fabrication writing guardrails. |
| `templates/` (`cv-template*.html`, `templates/sections/`, `templates/ats/`, `ats-rules.yml`, `discard-reasons.yml`, `states.yml`, jurisdiction `*.yml` tables) | Rendering & Rules | Deterministic ATS-safe HTML CV templates, section partials, canonical discard reasons, and Block G legal/jurisdiction reference tables. |
| `fonts/` (`dm-sans-*.woff2`, `space-grotesk-*.woff2`, `*-OFL.txt`) | PDF Rendering | Self-hosted fonts inlined as base64 `data:` URLs by `generate-pdf.mjs` + mandatory Open Font Licenses. |
| `lib/` (core modules) | Shared Engine Libs | `yaml-document.mjs`, `browser-launch.mjs`, `hardened-chromium.mjs`, `chromium-launch-error.mjs`, `pdf-server.mjs`, `cv-payload-schema.mjs`, `cv-markdown.mjs`, `cv-section-aliases.mjs`, `score-action.mjs`, `machine-summary-section.mjs`, `page-format.mjs`, `node-floor.mjs`, `cli-flags.mjs`, `is-main-module.mjs`, `local-today.mjs`, `parse-date.mjs`, `scan-history-columns.mjs`, `board-truncation.mjs`, `entry-response-cap.mjs`, `entry-timeout.mjs`, `rename-retry.mjs`, `dir-lock.mjs`, `lock-path.mjs`, `context-budget.mjs`, `eval-evidence.mjs`, `endpoint-headers.mjs`, `llm-outbound.mjs`, `pii-interceptor.mjs`, `privacy-guard.mjs`, `jd-parse.mjs`, `jd-page-fetch.mjs`, `posting-close.mjs`, `tracker-addition.mjs`, `tsv-formula-escape.mjs`, `upload-name.mjs`, `ascii-fold.mjs`. |
| `utils/` (`privacy-filter.mjs`, `token-tracker.mjs`) | Privacy & Metering | Reversible candidate PII redaction before outbound LLM calls + per-request token & USD cost estimation. |
| Core root engine scripts (`*.mjs`) | Engine Entrypoints | `path-resolver.mjs`, `scan.mjs`, `detect-reposts.mjs`, `generate-pdf.mjs`, `build-cv-html.mjs`, `verify-cv-facts.mjs`, `verify-cv-structure.mjs`, `cv-experience-order.mjs`, `cv-sections-core.mjs`, `cv-voice.mjs`, `cv-templates.mjs`, `theme-style.mjs`, `posting-guard.mjs`, `check-liveness.mjs`, `liveness-api.mjs`, `liveness-browser.mjs`, `liveness-core.mjs`, `fetch-jd.mjs`, `browser-extract.mjs`, `robots-check.mjs`, `url-key.mjs`, `title-keywords.mjs`, `role-matcher.mjs`, `invite-match.mjs`, `fingerprint-core.mjs`, `listing-fingerprint.mjs`, `jd-years.mjs`, `keyword-match.mjs`, `classify-tier.mjs`, `validate-portals.mjs`, `verify-portals.mjs`, `provider-id-cache.mjs`, `pipeline-lock.mjs`, `portal-health-lock.mjs`, `tracker-parse.mjs`, `tracker-utils.mjs`, `profile-language.mjs`, `reserve-report-num.mjs`, `openai-eval.mjs`, `gemini-eval.mjs`, `ollama-eval.mjs`, `openai-tailor.mjs`, `doctor.mjs`. |
| `tests/` (engine test suites) | QA / Regression | Retain core scanner, fact-gate, PDF, and security tests for microservice CI. |
| `Dockerfile` (trimmed later) | Containerization | Keep Playwright base image (`mcr.microsoft.com/playwright:v1.65.1-jammy`); strip Go and TeX Live layers when pruning. |

### 4.2 PRUNE Later (Non-Microservice UIs, Multi-CLI Plugins, Stateful Local Tools)

| Path | Category | Prune Rationale & Required Pre-Prune Decoupling |
|---|---|---|
| `dashboard/`, `build-dashboard.mjs` | Go TUI | Replaced by Repo 1 Vite/React Web UI; also remove Go toolchain from `Dockerfile`. |
| `web/`, `scripts/ui-server.mjs` | Local Web App | Replaced by Repo 1 (`hireloop-ai`) Web UI + FastAPI Gateway. |
| `.agents/`, `.antigravitycli/`, `.claude/`, `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `.grok/`, `.kimi/`, `.omp/`, `.opencode/`, `.qwen/`, `.well-known/`, `antigravity-directory/`, `claude-directory/`, `cursor-directory/`, `openai-directory/`, `gemini-extension/`, `gemini-extension.json`, `hooks/` | Multi-CLI Plugin Wrappers | Repo 2 is an HTTP microservice, not an interactive coding CLI plugin. |
| `AGENTS.md`, `CLAUDE.md`, `CODEX.md`, `OPENCODE.md`, `KIMI.md`, `GEMINI.md`, `opencode.example.json`, `cops` | CLI Agent Instructions | Interactive CLI router/instruction files not consumed by HTTP API. |
| `scaffolder/` | CLI Scaffolder | **DECOUPLE FIRST:** `doctor.mjs` (line 19) statically imports `./scaffolder/bin/skill-entrypoints.mjs`. Remove/replace `doctor.mjs` check before deleting `scaffolder/`. |
| `plugins/`, `plugins-registry/`, `plugins.mjs`, `plugin-install.mjs`, `plugin-audit.mjs`, `validate-plugin-registry.mjs` | Third-Party Plugin System | **DECOUPLE FIRST:** `scan.mjs` (line 66) and `doctor.mjs` (line 15) statically import `./plugins/_engine.mjs`. Remove `mergeProviderPlugins` from `scan.mjs` (or stub it) before deleting `plugins/`. |
| `batch/` (`batch-runner.sh`, `batch-prompt.md`) | Headless CLI Batch Runner | Replaced by FastAPI job queues; preserve Machine Summary schema contract in `INTERNAL_API_CONTRACT.md` first. |
| `employers/`, `seeds/`, `scan-ats-full.mjs`, `employers-gap.mjs`, `harvest-buildlist.mjs` | Mass ATS Seeding & Registry | Bulk community board discovery outside per-user portal scans. |
| `data/`, `documents/`, `interview-prep/`, `jds/`, `output/`, `reports/`, `writing-samples/` | Local User-Layer Scaffolds | Repo 2 is stateless and never persists candidate data locally; use ephemeral OS tmpdirs per request. |
| `config/*.example.*` (except schema reference) | Local Setup Templates | FastAPI passes structured JSON per request instead of local config files. |
| Local stateful tracker & CLI scripts: `tracker.mjs`, `merge-tracker.mjs`, `dedup-tracker.mjs`, `set-status.mjs`, `normalize-statuses.mjs`, `reconcile-pipeline.mjs`, `verify-pipeline.mjs`, `fix-report-links.mjs`, `import-tracker.mjs`, `apply-scope.mjs`, `capture-server.mjs`, `capture-jd.mjs`, `intake.mjs`, `reply-watch.mjs`, `paste-reply.mjs`, `linkedin-*.mjs`, `outcome.mjs`, `agent-inbox.mjs`, `followup-*.mjs`, `assessment-log.mjs`, `contacts.mjs`, `salary-gap.mjs`, `calibrate.mjs`, `analyze-patterns.mjs`, `weekly-digest.mjs`, `openrouter-runner.mjs`, `onboard-write.mjs`, `backup.mjs`, `pii-workspace.mjs`, `update-system.mjs`, `updater-migration-tests.mjs`, `upgrade-tests.mjs`, `community-asks.mjs`, `hired-*.mjs`, `manifesto.mjs`, `generate-latex.mjs`, `build-cv-latex.mjs` | Stateful CLI / Self-Updater / Community Tools | Persistence, tracking, and workflows live in Repo 1 (FastAPI + SQLite/PostgreSQL). Remove TeX Live from `Dockerfile` if LaTeX export is not offered. |
| `docs/`, `examples/`, `evals/`, `test-fixtures/`, `README.*.md` (18 localized READMEs), `HIRED.md`, `MANIFESTO.md`, `SIGNATURES.md`, `CITATION.cff`, `flake.nix`, `flake.lock`, `.coderabbit.yaml`, `.all-contributorsrc`, `.release-please-manifest.json`, `release-please-config.json` | Upstream Repo Docs & CI Meta | Upstream community documentation and Nix/release scaffolding not required at microservice runtime. |

---

## 5. Technical Blockers & Refactoring Checklist for Phase B

The following concrete blockers were identified directly in the audited scripts and must be addressed when building the `:8001` HTTP server wrapper:

1. **Module-Load-Time `DATA_ROOT` Freezing (High Priority):**
   `scan.mjs`, `generate-pdf.mjs`, `verify-cv-facts.mjs`, `detect-reposts.mjs`, `build-cv-html.mjs`, `openai-eval.mjs`, `gemini-eval.mjs`, and `openai-tailor.mjs` resolve `getCareerOpsRoot()` once as top-level `const` bindings. Running two concurrent HTTP requests in-process by mutating `process.env.CAREER_OPS_DATA_DIR` would cause cross-tenant race conditions and PII leakage.
   - *Fix:* Run CLI scripts in isolated child processes with per-request `env: { CAREER_OPS_DATA_DIR: tmpDir }`, OR refactor entry functions to accept an explicit `{ dataRoot }` / in-memory payload parameter without mutating `process.env`.
2. **`scan.mjs --json` Omits Job Metadata (High Priority):**
   The `careerops.scan.receipt@1` receipt only emits `added_urls: string[]` and numeric counts—not job titles, companies, locations, descriptions, salaries, posting dates, trust scores, or cross-listing alerts.
   - *Fix:* Export a programmatic `runScan(config, options)` function from `scan.mjs` (or add a `--json-offers` flag) that returns the full `verifiedOffers`, `crossListings`, `portalHealth`, and `errors` arrays directly.
3. **`openai-tailor.mjs` Skips `verify-cv-facts.mjs` & Generates Raw HTML (High Priority):**
   `openai-tailor.mjs` asks the LLM to output raw HTML directly and only checks `validateLockedSections()`—it does **not** run `verify-cv-facts.mjs` or `verify-cv-structure.mjs`, relying on the caller later running `generate-pdf.mjs`. Furthermore, raw LLM HTML is token-heavy and prone to broken tags/classes (breaking `.job-period` / `.job-company` date and association extraction in `verify-cv-facts.mjs`!).
   - *Fix:* Have `/internal/resumes/tailor` instruct the LLM to output a compact JSON payload conforming to `lib/cv-payload-schema.mjs` → validate with `validatePayload()` + `verify-cv-structure.mjs` → render deterministically via `build-cv-html.mjs` → enforce `verify-cv-facts.mjs` + `generate-pdf.mjs`.
4. **`generate-pdf.mjs` Import-Time Side Effect & Chromium Cold-Start (Medium Priority):**
   Line 248 of `generate-pdf.mjs` unconditionally executes `mkdirSync(resolve(workspaceRoot, 'output'), { recursive: true })` on module import, and launching a fresh Chromium per request adds ~1–3s latency + RAM spikes.
   - *Fix:* Guard directory creation inside render functions and run a single warm headless Chromium browser inside the `:8001` service (creating and closing a fresh isolated `browser.newContext({ javaScriptEnabled: false })` per request, mirroring `lib/pdf-server.mjs`).
5. **`lib/llm-outbound.mjs` Treats `127.0.0.1:8000` as a Local vLLM Server (Medium Priority):**
   Lines 86–87 of `lib/llm-outbound.mjs` list `localhost:8000` and `127.0.0.1:8000` inside `LOCAL_LLM_ENDPOINTS`. If `installPiiInterceptor()` is active in Repo 2, any outbound `fetch()` from Repo 2 to FastAPI (`http://127.0.0.1:8000`) would be intercepted as an LLM endpoint and could trigger `PrivacyGuardError`.
   - *Fix:* Keep communication strictly request-response (FastAPI calls `:8001`; `:8001` never calls `:8000`), and explicitly exclude internal callback hosts if webhooks are ever introduced.
6. **`doctor.mjs --json` Does Not Probe Playwright Chromium & Auto-Creates `data/pipeline.md` (Medium Priority):**
   `doctor.mjs` cannot be imported in-process (no `isMainModule` guard), its `--json` mode skips Node/dependency/Chromium checks, and its human mode writes `data/pipeline.md` to disk.
   - *Fix:* Implement `GET /internal/health` directly using `nodeFloor()` from `lib/node-floor.mjs`, `loadProviders()`, and a real Playwright Chromium launch/version probe.
7. **`lib/browser-launch.mjs` Unbounded `__envFileCache` Memory Leak (Low-Medium Priority):**
   `__envFileCache` (line 108) caches parsed `.env` objects keyed by `projectRoot` forever. Passing unique per-request temp paths as `projectRoot` to `browserLaunchOptions()` in a long-lived server will leak memory indefinitely.
   - *Fix:* Pass a fixed immutable service root (never the ephemeral per-request `tmpDir`) as `projectRoot` to `browserLaunchOptions()`, and configure browser env vars at process startup only.
8. **Static Imports from Prunable Directories (Low Priority — Prune Hazard):**
   `scan.mjs` imports `./plugins/_engine.mjs` (line 66) and `doctor.mjs` imports `./scaffolder/bin/skill-entrypoints.mjs` (line 19) + `./plugins/_engine.mjs` (line 15). Decouple these imports before pruning `plugins/` or `scaffolder/`.
9. **Top-Level `.env` Loading & `chcp.com` Side Effects (Low Priority):**
   `scan.mjs`, `openai-eval.mjs`, `gemini-eval.mjs`, and `openai-tailor.mjs` load `{DATA_ROOT}/.env` into `process.env` at startup; `gemini-eval.mjs` runs `execFileSync('chcp.com', ['65001'])` on Windows at module load. In a multi-tenant microservice, never allow untrusted request payloads to write `.env` files into ephemeral workspaces.
