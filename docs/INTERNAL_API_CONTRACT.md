# Internal Microservice API Contract (`:8001`)

- **Service:** `hireloop-career-engine` (`career-ops-engine`, stateless Node.js HTTP microservice)
- **Bind Address:** `http://127.0.0.1:8001` (loopback or private internal network only)
- **Caller:** `unpaid-npc/hireloop-ai` FastAPI Gateway (`http://127.0.0.1:8002`)
- **Transport:** HTTP/1.1 UTF-8 JSON (`Content-Type: application/json; charset=utf-8`), max request body `10 MiB` (`413 PAYLOAD_TOO_LARGE`), default concurrency cap `max_in_flight = 4` (`503 SERVICE_OVERLOADED` with `Retry-After: 5`).

---

## 1. Authentication & Tracing Headers

| Header | Required On | Behavior |
|---|---|---|
| `X-Internal-Api-Key` | All `POST /internal/*` routes (`scan`, `evaluate`, `tailor`) | Shared secret validated in constant time (`crypto.timingSafeEqual` over SHA-256 digests) against `INTERNAL_API_KEY`. Missing or invalid values return `401 UNAUTHORIZED`. **Exempt on `GET /internal/health`.** |
| `X-Request-Id` | Recommended on all requests (echoed on all responses) | Correlation ID forwarded from FastAPI (`:8002`). Auto-generated as UUID v4 if omitted; echoed in response headers and error envelopes. |
| `Content-Type` | All `POST` requests | Must be `application/json` (UTF-8 JSON object). |

Security invariants:
- Zero CORS headers, zero cookies, zero persistent candidate PII on disk.
- Per-request workspaces (`hl-cops-<uuid>`) are created under `TEMP_WORKSPACE_ROOT` (or `os.tmpdir()`) and deleted in `finally`.
- Structured JSON logs redact secrets and never log CV bodies, JDs, PDFs, or API keys.

---

## 2. Endpoint Summary & Timeout Budgets

| Method & Route | Auth | Purpose | Default Timeout | Max Timeout |
|---|---|---|---|---|
| `GET /internal/health` | Exempt | Liveness, Node floor, dependency, provider, asset, tmpdir, and Playwright Chromium probe (`?probe=fast\|deep`). | `5 s` (`fast`) / `15 s` (`deep`) | `15 s` |
| `POST /internal/jobs/scan` | `X-Internal-Api-Key` | Multi-ATS board & company discovery, filtering, deduplication against `prior_scan_history`, optional liveness check, and 90-day ghost-job repost clustering. | `60 s` (`180 s` with `verify_liveness: true`) | `240 s` |
| `POST /internal/jobs/evaluate` | `X-Internal-Api-Key` | Liveness check, `posting-guard` prompt-injection defense, pre-evaluation gates (blacklist/dealbreakers/agency), and structured 1–5 (A–H) fit evaluation. | `90 s` | `180 s` |
| `POST /internal/resumes/tailor` | `X-Internal-Api-Key` | Schema-validated ATS HTML generation, **mandatory** Honesty Guard fact verification (`src/features/resume-builder/verifier/verify-cv-facts.mjs`), chronology/locked-section checks, and Playwright Chromium PDF rendering. | `30 s` (`render_payload`) / `120 s` (`tailor_and_render`) | `180 s` |

---

## 3. `GET /internal/health`

Query parameter: `probe=fast` (default) or `probe=deep` (launches and closes a fresh headless Playwright Chromium context). Invalid values return `400 VALIDATION_ERROR`; non-`GET` methods return `405 METHOD_NOT_ALLOWED`.

### `200 OK` (Healthy) / `503 Service Unavailable` (Degraded)

```json
{
  "status": "ok",
  "service": "career-ops-engine",
  "version": "1.40.0",
  "request_id": "a7f3c910-6f2d-4c8a-9b1e-1d82c1f35012",
  "timestamp": "2026-12-06T12:00:00.000Z",
  "uptime_seconds": 1842,
  "gemini_configured": true,
  "checks": {
    "node": {
      "ok": true,
      "version": "22.14.0",
      "required": "^22.13.0 || >=23.4.0"
    },
    "playwright_chromium": {
      "ok": true,
      "playwright_version": "1.65.1",
      "browser_source": "bundled",
      "launch_probe": "fast",
      "launch_latency_ms": 412,
      "error": null
    },
    "dependencies": {
      "ok": true,
      "missing": []
    },
    "providers": {
      "ok": true,
      "loaded_count": 160
    },
    "assets": {
      "ok": true,
      "templates_ready": true,
      "fonts_ready": true,
      "modes_ready": true
    },
    "tmpdir": {
      "ok": true,
      "writable": true
    }
  },
  "capacity": {
    "in_flight": 0,
    "max_in_flight": 4
  }
}
```

- Returns `503` with `"status": "degraded"` whenever any check in `checks` has `"ok": false`.
- `gemini_configured` *(boolean)*: Top-level readiness flag indicating whether `GEMINI_API_KEY` is configured with a non-empty, non-placeholder value (never exposes the key value). A `false` value does not degrade `/internal/health` (the endpoint still returns `200 OK` when all `checks` pass).

---

## 4. `POST /internal/jobs/scan`

- **Key Request Fields:**
  - `portals_config` *(required object)*: `tracked_companies[]`, `job_boards[]`, `title_filter`, `location_filter`, `skip_tiers`, `max_posting_age_days`, `trust_filter`, `scan_history`. At least one enabled company or board is required (`400 VALIDATION_ERROR`). External URLs are checked against SSRF blocklists (`400 INVALID_URL` / `400 SSRF_BLOCKED`).
  - `prior_scan_history` *(optional array)*: Prior seen postings from `hireloop-ai` DB for stateless deduplication and repost clustering.
  - `blacklist` *(optional array)*: Entries with `scope: "company" | "domain"`.
  - `candidate_profile` *(optional object)*: Experience and location context.
  - `options` *(optional object)*: `company`, `since_days`, `posted_after`, `posted_before`, `verify_liveness`, `rediscover_404`, `throttle_ms`, `include_blacklisted`, `run_repost_detector`, `repost_window_days` (`1..365`, default `90`), `repost_min_span_days` (`1..90`, default `1`), `concurrency` (`1..20`, default `10`), `host_concurrency` (`1..20`, default `10`), `timeout_ms`.
- **Key Response Fields (`200 OK`):**
  - `receipt_version`, `request_id`, `scanned_at`, `partial_failure`, `summary`, `jobs[]`, `repost_clusters[]`, `cross_listings[]`, `portal_health[]`, `partial_boards[]`, `errors[]`, `duration_ms`.
  - Each `jobs[]` item includes `workplace_type` (`"remote" | "hybrid" | "onsite" | null`), `salary` (formatted annualized range string such as `"2800000-4200000 INR"`, or `null`), `description` (plain-text excerpt `<= 400` chars, or `null`), and `posted_at` (`"YYYY-MM-DD" | null`), hydrated from an ephemeral `scan-offers.json` sidecar inside `tempDir` before cleanup.
- **Partial vs. Total Failure:**
  - Partial target failure returns `200 OK` with `partial_failure: true` and `errors[]` populated.
  - Total target failure (or missing JSON receipt) returns `502 ALL_SCAN_TARGETS_FAILED`.

---

## 5. `POST /internal/jobs/evaluate`

- **Key Request Fields:**
  - `job` *(required object)*: At least one of `job.url` (checked against SSRF blocklist) or `job.jd_text` is required.
  - `candidate` *(required object)*: `cv_markdown` *(required non-empty string, else `400 MISSING_SOURCE_CV`)*, `profile`, `blacklist`, optional `article_digest_markdown` / `profile_mode_markdown` / `custom_rules_markdown`.
  - `llm_config` *(optional object)*: `provider` (`"openai_compatible" | "gemini" | "ollama"`), `base_url` (remote non-loopback must use `https://`), `model` (server Gemini fallback defaults to `"gemini-3.5-flash-lite"`), `api_key`, `max_tokens`, `redact_pii`.
  - `options` *(optional object)*: `check_liveness`, `run_posting_guard` (default `true`), `force_evaluate_on_gate` (default `false`), `include_block_h_threshold` (default `4.5`), `timeout_ms`.
- **Rate-Limit Resilience (`429`):**
  - Upstream `429 UPSTREAM_RATE_LIMITED` responses are retried up to `2` times with jittered exponential backoff (`~1.5 s` then `~3.5 s`) strictly within the remaining `timeout_ms` budget.
  - If rate-limiting persists on `/internal/jobs/evaluate`, the engine degrades gracefully (`200 OK`) to the deterministic heuristic evaluator, tagging `token_usage.provider = "heuristic-rate-limit-fallback"` and appending `[Fast heuristic fallback — Gemini rate-limited]` to `verdict_lead`.
- **Key Response Fields (`200 OK`):**
  - `status`: `"evaluated"` | `"dead_posting"` | `"needs_confirmation"`.
  - `gate_result`, `posting_guard`, `score` (1–5), `score_band`, `final_decision`, `ethical_advisory`, `verdict_lead`, `machine_summary`, `blocks` (`a_role_summary` .. `h_draft_answers`), `keywords_extracted`, `keyword_coverage`, `archived_jd_text`, `report_markdown`, `token_usage`, `duration_ms`.

---

## 6. `POST /internal/resumes/tailor`

- **Key Request Fields:**
  - `mode`: `"tailor_and_render"` (LLM tailors from `job.jd_text` + `llm_config`, then verifies and renders) or `"render_payload"` (verifies and renders a provided `tailored_payload`).
  - `candidate.cv_markdown` *(always required)*: Ground-truth source CV (`400 MISSING_SOURCE_CV` if missing).
  - `render_options`: `template` (`default | ats | compact | executive | jake | leadership | modern | zh-minimal`), `format` (`letter | a4 | auto`), `max_pages` (`1..5`, default `2`), `strict_pages` (default `true`), `strict_fact_check` (default `false`), `include_html`, `timeout_ms`.
- **Non-Negotiable Safety Contract:**
  - `skip_fact_check` is **permanently prohibited** and rejected with `400 VALIDATION_ERROR`.
  - `src/features/resume-builder/verifier/verify-cv-facts.mjs` always runs **before** Playwright Chromium PDF rendering. If verification fails, zero PDF bytes are produced.
  - In `"tailor_and_render"` mode, transient upstream `429` errors use the same bounded 2-retry jittered backoff (`~1.5 s`, `~3.5 s`), and return an explicit `429 UPSTREAM_RATE_LIMITED` (`retryable: true`) if synthesis remains rate-limited.
- **Key Response Fields (`200 OK`):**
  - `request_id`, `pdf_base64`, `pdf_sha256`, `pdf_size_bytes`, `page_count`, `format_used`, `template_used`, `tailored_payload`, `tailored_html`, `fact_check`, `structure_check`, `ats_normalization`, `portal_field_warnings`, `token_usage`, `duration_ms`.

---

## 7. Canonical Error Envelope & Honesty Guard Codes

All `4xx` and `5xx` error responses (note: `GET /internal/health` returns the health payload with `"status": "degraded"` on `503`) use this envelope:

```json
{
  "error": {
    "code": "FACT_CHECK_BLOCKED",
    "message": "Tailored CV contains unverified claims absent from cv.md/article-digest.md. PDF generation blocked.",
    "retryable": false,
    "details": {
      "verdict": "block",
      "invented": ["50k users", "85%"],
      "unsupported_facts": [],
      "forbidden": [],
      "advisory_facts": [],
      "warnings": []
    },
    "request_id": "a7f3c910-6f2d-4c8a-9b1e-1d82c1f35012"
  }
}
```

### Honesty Guard & CV Safety Error Codes (`422 Unprocessable Entity`)

| Error Code | Trigger |
|---|---|
| `FACT_CHECK_BLOCKED` | `src/features/resume-builder/verifier/verify-cv-facts.mjs` detected invented numbers/metrics, altered employment dates, altered graduation years, fabricated employers/tools, scope-verb inflation, delegated authorship, or forbidden phrases (or `warn` when `strict_fact_check: true`). Zero PDF is generated. |
| `LOCKED_SECTION_MODIFIED` | A section listed in `profile.cv.locked_sections` was altered during tailoring. |
| `EXPERIENCE_ORDER_VIOLATION` | Work experience chronology was reordered when `allow_nonchronological` is `false`. |
| `SECTION_ORDER_VIOLATION` | CV section order violated the configured template/profile order when `allow_reorder` is `false`. |
| `VOICE_CHECK_BLOCKED` | Tailored CV triggered blocked voice/AI-tell checks. |
| `INVALID_CV_PAYLOAD` | `tailored_payload` failed `src/features/resume-builder/composer/cv-payload-schema.mjs` schema validation or `src/features/resume-builder/composer/build-cv-html.mjs` failed. |
| `PAGE_BUDGET_EXCEEDED` | Rendered PDF exceeded `render_options.max_pages` while `strict_pages: true`. |

### Standard Transport & Runtime Error Codes

| HTTP Status | Codes |
|---|---|
| `400 Bad Request` | `INVALID_JSON`, `VALIDATION_ERROR`, `MISSING_SOURCE_CV`, `INVALID_URL`, `SSRF_BLOCKED` |
| `401 Unauthorized` | `UNAUTHORIZED` |
| `404 Not Found` | `NOT_FOUND` |
| `405 Method Not Allowed` | `METHOD_NOT_ALLOWED` |
| `413 Payload Too Large` | `PAYLOAD_TOO_LARGE` |
| `429 Too Many Requests` | `UPSTREAM_RATE_LIMITED` (`retryable: true`) |
| `500 Internal Server Error` | `INTERNAL_ERROR` |
| `502 Bad Gateway` | `UPSTREAM_LLM_ERROR`, `UPSTREAM_LLM_TRUNCATED`, `ALL_SCAN_TARGETS_FAILED`, `JD_FETCH_FAILED` |
| `503 Service Unavailable` | `CHROMIUM_UNAVAILABLE`, `SERVICE_OVERLOADED` (`retryable: true`) |
| `504 Gateway Timeout` | `REQUEST_TIMEOUT` (`retryable: true`) |
