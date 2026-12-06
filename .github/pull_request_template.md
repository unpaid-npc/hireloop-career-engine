## Summary

<!-- Briefly describe what this PR changes and why. -->

## Pre-Merge Checklist

- [ ] This PR targets the **`dev`** branch (never `main`).
- [ ] Automated tests pass locally (`npm run test:api` and `npm run lint`).
- [ ] `GET http://127.0.0.1:8001/internal/health?probe=fast` returns `200 OK`.
- [ ] Zero `.env` files, API keys, secrets, or local temporary artifacts are committed (`git status` verified).
