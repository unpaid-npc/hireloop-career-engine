## Summary

<!-- Briefly describe what this PR changes and why. -->

## Pre-Merge Checklist

- [ ] This PR targets the **`dev`** branch (never `main`).
- [ ] Automated tests pass locally (`npm run test:api` and `npm run lint`).
- [ ] `GET http://127.0.0.1:8001/internal/health?probe=fast` returns `200 OK`.
- [ ] `docs/INTERNAL_API_CONTRACT.md` and `docs/ARCHITECTURE_AND_OPTIMIZATION.md` were updated if endpoints, headers, error codes, or env vars changed.
- [ ] Zero `.env` files, API keys, secrets, or local temporary artifacts are committed (`git status` verified).
