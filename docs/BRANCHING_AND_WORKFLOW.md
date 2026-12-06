# Branch Rules & April/May Release Plan

This document defines the Git branching model, pull-request rules, and final release workflow for **`unpaid-npc/hireloop-career-engine`**.

---

## 1. Branch Topology

| Branch | Status | Purpose | Direct Push? |
|---|---|---|---|
| `main` | **LOCKED / Read-Only** | Frozen working baseline preserved until the April/May final presentation. | **No** (protected) |
| `dev` | **ACTIVE** | Primary integration branch where all optimization, hardening, and test expansion PRs land. | **No** (PR required) |
| `feat/shubh-*` | **Feature / Optimization** | Short-lived branches cut from `dev` by Shubh (`@shubhyadav4838`) for each optimization task. | Owner branch only |

---

## 2. Day-to-Day PR Workflow (`dev` Integration)

1. **Always clone or sync from `dev`:**
   ```bash
   git clone -b dev https://github.com/unpaid-npc/hireloop-career-engine.git
   cd hireloop-career-engine
   ```
   If you already have a local clone:
   ```bash
   git fetch origin
   git checkout dev
   git pull origin dev
   ```

2. **Create a scoped feature branch off `dev`:**
   ```bash
   git checkout -b feat/shubh-<short-topic>
   ```
   Examples:
   - `feat/shubh-gemini-env-health`
   - `feat/shubh-scanner-cache-ratelimit`
   - `feat/shubh-honesty-guard-pdf-polish`
   - `feat/shubh-indian-job-boards`
   - `feat/shubh-expand-api-tests`

3. **Verify locally before pushing:**
   ```bash
   npm run lint
   npm run test:api
   ```
   Confirm `git status` contains zero `.env` files, secrets, or stray artifacts.

4. **Push and open a Pull Request into `dev`:**
   ```bash
   git push -u origin feat/shubh-<short-topic>
   ```
   - Set **Base branch:** `dev` (never `main`).
   - Set **Compare branch:** `feat/shubh-<short-topic>`.
   - Complete the PR checklist in `.github/pull_request_template.md`.
   - CODEOWNERS (`@shubhyadav4838` and `@unpaid-npc`) review and merge into `dev` once all checks pass.

---

## 3. April/May Final Presentation Release Plan (`dev` -> `main`)

`main` remains **locked and read-only** throughout the optimization cycle so a known-good baseline is always preserved.

Before the April/May final presentation:

1. **Feature Freeze on `dev`:** All planned optimization PRs are merged into `dev`, and the full automated test suite (`30+` tests), `npm run lint`, and live integration tests with `unpaid-npc/hireloop-ai` (`:8002` <-> `:8001`) are green.
2. **Release Verification:** Verify `GET /internal/health?probe=deep` returns `200 OK` (including `playwright_chromium.ok: true` and `gemini_configured: true`) and confirm zero secrets or temporary files are tracked.
3. **Unlock `main` Temporarily:** Repository admin (`@unpaid-npc`) temporarily unlocks `main` branch protection.
4. **Promote `dev` -> `main`:** Open a release PR from `dev` into `main`, complete joint sign-off between `@shubhyadav4838` and `@unpaid-npc`, and merge.
5. **Re-Lock `main` & Tag Release:** Re-enable branch protection on `main` and tag the presentation release commit.
