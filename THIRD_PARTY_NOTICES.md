# Third-Party Notices

**HireLoop Career Engine** (`hireloop-career-engine`) incorporates open-source software and font assets under permissive licenses. This document records upstream attributions and license terms in full compliance with their respective licenses.

> HireLoop AI and `hireloop-career-engine` are independent software components and are not affiliated with, endorsed by, or sponsored by the upstream `career-ops` maintainers or contributors.

---

## 1. Upstream Core Engine: `career-ops` (MIT License)

This microservice repository was seeded from the open-source **`career-ops`** project (`v1.40.0`):

- **Upstream Project:** `career-ops`
- **Original Author:** Santiago Fernández de Valderrama and `career-ops` contributors
- **Upstream Source:** `https://github.com/career-ops-hq/career-ops`
- **License:** MIT License (preserved verbatim in the root [`LICENSE`](./LICENSE) file and reproduced below)

### Seeded Components Retained & Adapted

- **Multi-ATS Portal Discovery & Liveness:** `scan.mjs`, `providers/` (ATS/job-board adapters, SSRF/IP egress guards, workplace/country normalization, trust validation), `check-liveness.mjs`, `liveness-api.mjs`, `liveness-browser.mjs`, `liveness-core.mjs`, `verify-portals.mjs`, `validate-portals.mjs`, `seeds/`, and `employers/`.
- **Deduplication & Ghost-Job Repost Detection:** `detect-reposts.mjs`, `fingerprint-core.mjs`, `listing-fingerprint.mjs`, and `url-key.mjs`.
- **Untrusted Posting Sanitization & A–H Evaluation:** `posting-guard.mjs`, `modes/` (evaluation rubrics and regional market context), `gemini-eval.mjs`, `openai-eval.mjs`, `ollama-eval.mjs`, `keyword-match.mjs`, and `lib/score-action.mjs`.
- **Deterministic ATS CV Rendering & Anti-Fabrication Verification:** `build-cv-html.mjs`, `verify-cv-facts.mjs`, `verify-cv-structure.mjs`, `cv-experience-order.mjs`, `cv-voice.mjs`, `generate-pdf.mjs`, `templates/`, `doctor.mjs`, `path-resolver.mjs`, `lib/`, and `utils/`.

### MIT License Text (`career-ops`)

```text
MIT License

Copyright (c) 2026 Santiago Fernández de Valderrama

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Bundled Web Fonts (`fonts/` — SIL Open Font License 1.1)

Local `.woff2` subsets are bundled in `fonts/` and base64-inlined during PDF rendering so headless Chromium requires zero external network access:

- **DM Sans 4.004 (Variable)** — `fonts/dm-sans-latin.woff2`, `fonts/dm-sans-latin-ext.woff2`
  - Upstream: `https://github.com/googlefonts/dm-fonts`
  - License: SIL Open Font License 1.1 — see [`fonts/dm-sans-OFL.txt`](./fonts/dm-sans-OFL.txt)
- **Space Grotesk 2.000 (Variable)** — `fonts/space-grotesk-latin.woff2`, `fonts/space-grotesk-latin-ext.woff2`
  - Upstream: `https://github.com/floriankarsten/space-grotesk`
  - License: SIL Open Font License 1.1 — see [`fonts/space-grotesk-OFL.txt`](./fonts/space-grotesk-OFL.txt)

---

## 3. Runtime npm Dependencies

Declared in [`package.json`](./package.json) and resolved via `node_modules/` at install time:

| Package | License | Purpose |
|---|---|---|
| `@google/generative-ai` | Apache-2.0 | Google Gemini evaluation SDK |
| `dotenv` | BSD-2-Clause | Service environment configuration loader |
| `js-yaml` | MIT | YAML parsing and serialization |
| `playwright` | Apache-2.0 | Sandboxed headless Chromium PDF rendering & liveness checks |
| `undici` | MIT | HTTP/1.1 client and pinned-egress dispatcher |
