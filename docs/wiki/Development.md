# Development

## Local setup

Install Node.js 22.12+ (with npm) and Docker with the Compose plugin. From the repository root, run `npm ci`. For a sample clinic, run `npm run demo`: it starts PostgreSQL, applies migrations, seeds the demo, builds the application, and starts the server. Open [the app](http://localhost:3000) or [Swagger](http://localhost:3000/api/docs).

To run the steps separately:

```sh
docker compose up -d --wait
npm run db:migrate
npm run db:seed
npm run build
npm start
```

- `npm run db:migrate` applies numbered SQL files in filename order and records them in `public.schema_migration` within a transaction. `npm run db:seed` also applies pending migrations before loading fictional Willow Creek records and appointments for the clinic-local day. Migrations alone do not load that clinic.
- `024_inventory.sql` adds inventory lots and movements, catalog tracking and bundle components, and the invoice component and vaccine lot links. `025_vaccination_charge.sql` adds the link used to avoid deducting a recorded vaccine dose again when billing it.
- `npm run build` uses TypeScript and Vite. `npm start` serves the result; rebuild after modifying source. There is no `npm run dev` script.
- `DATABASE_URL` overrides the local Compose connection on loopback port 55432. The app defaults to `HOST=127.0.0.1` and `PORT=3000`; keep the demo on loopback. Compose stores data in a named volume. `docker compose stop` preserves it.
- When upgrading a database with disputed duplicate microchips, the migration clears the active records' disputed values and keeps the original values and patient IDs in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Tests

```sh
docker compose up -d --wait
npm run build
npm test
```

The Node test runner covers board rendering, a booking-to-payment workflow (including SOAP templates, signing, addenda, and conflicts), and authentication, roles, staff, and branding. Integration suites create temporary PostgreSQL databases and launch isolated APIs on ports 3001 and 3002. `TEST_PORT` changes the first port; the second is one higher. If you override `DATABASE_URL`, use a disposable test server and a role that can create databases.

## Where to work

| Path | Responsibility |
| --- | --- |
| `web/` | React screens, hash navigation, API client, tab-local checkout edits, and browser-persisted clinical drafts (`soap-note.tsx`, `soap-draft.ts`, `drafts.ts`) |
| `server/` | NestJS entry point, controllers, validation, authorization, and PostgreSQL access |
| `shared/` | Role/permission, clinical template and exam, branding, and weight definitions shared by both sides |
| `database/` | Numbered SQL migrations and separate demo seed |
| `scripts/database.mjs` | Migration and seed runner |
| `test/` | Node test suites |
| `docs/wiki/` | Source of these wiki pages |

Follow the existing controller pattern for [API](API) changes: validate input with Zod and gate protected actions with the shared permission keys. Use a new numbered SQL migration for schema changes rather than altering one already applied. See [Architecture](Architecture) for current implementation boundaries.

## Local report email

With the demo and Compose services running, start the worker in a separate terminal:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=reminders@example.test npm run reminders:work
```

Sign in with a fictional staff account with export access, schedule a report for an upcoming clinic-local time, and check [Mailpit](http://localhost:8025) for the CSV attachment. Without both SMTP settings, report schedules are not processed.

`server/reports.ts` serves the reporting API, `server/reporting.ts` builds report responses and serializes CSVs, and `server/report-metrics.ts` queries the underlying data. The reminder process invokes `server/report-worker.ts` to deliver schedules defined by `database/021_reporting.sql`. The reporting suite `test/reporting.test.mjs` exercises metrics, access, exports and email processing, and uses an isolated API on `TEST_PORT + 5` (3006 by default).

## Editing the wiki

Change pages and images in `docs/wiki/` through a pull request. The **Publish wiki** workflow mirrors that directory into GitHub's wiki repository after the changes reach `main`, including deletions. Direct wiki edits are overwritten on the next sync.

For the first publish, a maintainer must enable the wiki and save a page in [GitHub](https://github.com/mageru/openvetclinic/wiki), then run **Publish wiki** from the Actions tab on `main`. The workflow uses `GITHUB_TOKEN` by default. If GitHub denies it write access to the wiki, configure an Actions secret named `WIKI_TOKEN` with a maintainer token that has wiki write access, then rerun the workflow.
