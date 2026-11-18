# DueOra — notes for Claude

Bills & renewals tracker: `backend/` (Express 5, Prisma, SQLite by default / Postgres optional, Vitest) and
`mobile/` (Expo SDK 58, Expo Router, Jest). Read `PROGRESS.md`, `DECISIONS.md` and `docs/FEATURE_STATUS.md` first.

## Rules that never change
- Items are **Bills**. Categories belong to each company and are admin-configurable; nothing seeded or hardcoded
  (no company, person or category names in code, seeds or tests — `npm run check:no-sample-data`).
- USD only, integer cents. Real data only, no mock/demo data.
- Company access (all or chosen companies) is enforced on every endpoint, notification, report, export and AI answer.
- Bill reference/account numbers: encrypted, masked, never logged, never sent to the AI or Sentry.
- Light mode default; Settings → Appearance: Light / Dark / System.
- `GEMINI_API_KEY` lives only on the backend.
- Notifications: dedupe key, digest instead of spam, company-based recipients.
- Stop before publishing to the Google Play Store.
- Conventional Commits; update `PROGRESS.md` and `docs/FEATURE_STATUS.md` after each task; run `npm run progress`
  at the end of every session.

## Machine notes
- The repo sits in OneDrive: tests are slow (backend ≈ 10 min, mobile ≈ 6 min); mobile `listControls.test.tsx`
  can time out in a full run but passes alone.
- `gh` is a portable install: `$env:LOCALAPPDATA\gh-cli\bin\gh.exe`. Docker, Maestro and an Android emulator are
  not installed. EAS CLI is logged in as `anitha_dev`.

## Current status (18 Nov 2026)
- **Progress:** see https://annithah.github.io/dueora/progress/ (or `docs/progress/index.html` after
  `npm run progress`). All Finalize Parts 1–7 done; Part 8 AI done; Sentry, legal pages, Play Store notes, Maestro
  flows (not run), progress page, install page and QR code done.
- **Hosting (D42, supersedes D41):** free cloud so the PC can be off. Vercel function (`backend/vercel.json`,
  `src/vercel.ts`) + Neon Postgres + `/internal/tick` called every 15 min by `.github/workflows/reminders.yml`.
  The move is one owner command: `scripts/move-to-cloud.ps1` (Vercel sign-in, Neon, secrets, data copy, deploy,
  `docs/api.json` with `"cloud": true`). Until it runs, the PC server (`scripts/start-server.ps1`, D41) is still live;
  afterwards that script refuses to start. `npm --prefix backend run cloud:rehearse` proves the path locally (PGlite).
- **Blocked on the owner** (full list in `PROGRESS.md` → "Waiting on Anii"): run `scripts/move-to-cloud.ps1`;
  `gh auth login` for Pages and the release; optional email/AI keys; Firebase for push.
- **Next session:**
  1. If `docs/api.json` has `"cloud": true`: check `<apiUrl>/health`, the Reminders workflow runs, and set
     `GEMINI_API_KEY`/`RESEND_API_KEY` in Vercel if the owner has them. If not: remind the owner to run the move.
  2. Once `gh` is logged in: enable Pages (`gh api -X POST repos/Annithah/dueora/pages -f build_type=workflow`),
     `gh release create v1.1.0 DueOra-v1.1.0.apk`, set `"published": true` in `docs/progress/release.json`,
     `npm run progress`; add the `CRON_SECRET` repo secret from `server.env` (`CLOUD_CRON_SECRET`).
  3. Run the Maestro flows in `mobile/e2e/` against the preview APK; verify push on a real phone.
