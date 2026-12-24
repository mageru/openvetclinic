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
- `029_client_households_merge_transfers_bereavement.sql` adds client profile fields, household members, patient lifecycle, and merge, ownership, and sympathy card history. It backfills deceased statuses from the existing boolean without inventing death dates and splits the client and patient foreign keys on appointments, boarding reservations, and inpatient admissions.
- `030_waitlist_recurring_triage_noshow.sql` adds recurring series, the waitlist and offers, emergency triage entries, and attendance policy and events. It flags procedure appointment types and extends appointments and reminder rules with procedure windows and messages.
- `031_dental_anesthesia_provider_charges.sql` adds visit dental and anesthesia tables, nullable provider links on charges and invoice lines, and a unique source-action index limited to included charges.
- `032_staff_theme_preference.sql` adds `identity.staff.theme_preference`, restricted to `light` or `dark` and defaulting to `light` for existing and new staff accounts.
- `033_vendors_purchase_orders.sql` adds vendors and catalog mappings, stock-location reorder rules, purchase orders and lines, and a purchase-order-line link on stock movements.
- `034_staff_credentials_swaps_timeclock.sql` adds staff credentials and skills, time-off and shift swap requests, and time entries. It also updates the working-shift overlap constraint.
- `041_client_portal_refills.sql` adds portal authentication and appointment requests, plus prescription refill requests. `test/client-portal-refills.test.mjs` covers session isolation, household-scoped data, both decision queues, and ownership changes.
- `045_species_and_grooming.sql` seeds tenant species and breed suggestions and adds grooming service and appointment tables. `test/grooming-kennel-species.test.mjs` covers the grooming workflow, kennel matching, and species settings.
- `066_staff_totp_mfa_and_record_sharing.sql` adds staff TOTP enrollment, challenges, recovery codes, and clinical record shares. `test/mfa-and-record-sharing.test.mjs` covers authentication, recovery hold, and the share lifecycle.
- `071_stripe_checkout.sql` adds BYO Stripe Checkout tables (`billing.stripe_customer`, `billing.saved_payment_method`, `billing.payment_link`, `billing.stripe_checkout_session`, `billing.stripe_webhook_event`) and allows null `recorded_by` on webhook-credited `card_not_present` deposits.
- `072_staff_oidc_sso.sql` adds optional staff OIDC SSO tables (`identity.oidc_provider`, `identity.staff_oidc_identity`, `identity.oidc_auth_state`).
- `npm run build` uses TypeScript and Vite. `npm start` serves the result; rebuild after modifying source. There is no `npm run dev` script.
- `npm run reminders:work` runs separately from the API and checks for due preventive care recalls about once a minute. Review the [vaccines and recalls guide](Vaccines-and-Recalls) for on-demand processing and test delivery settings.
- `DATABASE_URL` overrides the local Compose connection on loopback port 55432. The app defaults to `HOST=127.0.0.1` and `PORT=3000`; keep the demo on loopback. Compose stores data in a named volume. `docker compose stop` preserves it.
- When upgrading a database with disputed duplicate microchips, the migration clears the active records' disputed values and keeps the original values and patient IDs in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Tests

```sh
docker compose up -d --wait
npm run build
node --test --test-concurrency=1 test/*.test.mjs
```

The Node test runner covers board rendering, a booking-to-payment workflow (including SOAP templates, signing, addenda, and conflicts), and authentication, roles, staff, and branding. `test/payment-ledger.test.mjs` covers deposits, split payments and credit limits, tax and corrections, reconciliation, permissions, and immutable ledger records. The labs and attachments suite covers the order lifecycle, review and follow-up permissions, trends, record export, and visit-scoped uploads and validation. Integration suites create temporary PostgreSQL databases and launch isolated APIs on ports from 3001 through 3095 by default. Run the full suite serially as shown above because some suites reuse offsets. `TEST_PORT` sets the base port; the labs and attachments suite uses the base plus 14. If you override `DATABASE_URL`, use a disposable test server and a role that can create databases.

After building, run `node --test test/registry-lifecycle.test.mjs` to test profiles, role checks, transactional merges, ownership transfers, and bereavement in isolation (default port 3016, or `TEST_PORT + 15`). To try sympathy card email in the demo, set `REMINDER_SMTP_URL=smtp://127.0.0.1:1025` and `REMINDER_EMAIL_FROM=care@example.test` when starting the API, then open [Mailpit](http://localhost:8025). A reminder worker is not required to send a card.

After building, run `node --test test/scheduling-workflows.test.mjs` for recurring visits and conflicts, procedure reminders, waitlist delivery and acceptance, triage, and attendance policy and fees. This suite uses `TEST_PORT + 40` (3041 by default).

Booking preflight coverage is in `test/scheduling-workflows.test.mjs` (staff) and `test/online-booking-multipet-telemedicine.test.mjs` (portal clients). `test/ux-locale-contrast.test.mjs` covers shared formatting, the portal and booking configuration payloads, selected contrast pairs in light and dark themes, and shared dialog labels. These are targeted accessibility checks, not a full WCAG 2.1 AA audit.

After building, run `node --test test/dental-anesthesia-billing.test.mjs` to check the adult tooth maps, clinical records, missed-charge capture and checkout guard, and provider revenue attribution. The integration test uses the base test port plus 16 (3017 by default).

For [prospective clinical orders](Visit-Notes#prospective-clinical-orders), `npm run db:migrate` applies `067_prospective_clinical_orders.sql` and `068_order_charge_source_uniqueness.sql`. `server/clinical-orders.ts` handles order writes and CSV exports; `server/order-records.ts` handles scoped reads and notes visibility, and `server/missed-charges.ts` builds reconciliation. After building, run `node --test test/clinical-orders.test.mjs` against disposable PostgreSQL to cover approved prices, per-order capture, pending checkout, exclusions, duplicates, and CSVs. It uses `TEST_PORT + 65` (3066 by default).

After building, run `node --test test/ai-soap-drafts.test.mjs` against disposable PostgreSQL. It uses a local mock provider, applies `070_ai_soap_drafts.sql`, and tests key storage, configuration fallback, permissions, review before signing, and audits. The API uses `TEST_PORT + 92` (3093 by default). Browser dictation is implemented separately in `web/dictation.tsx` and requires browser speech support and microphone permission.

After building, run `node --test test/stripe-checkout.test.mjs` against disposable PostgreSQL. It applies `071_stripe_checkout.sql`, runs against a local loopback Stripe API stub and `STRIPE_MOCK_MODE=true`, and tests disabled-by-default behavior, household-scoped portal checkout and saved-card detachment, staff text-to-pay link generation/revocation, public `/api/v1/pay/:token` checkout, raw-body `Stripe-Signature` HMAC-SHA256 verification and idempotent webhook reconciliation, and household merges. It uses `TEST_PORT + 87` (3088 by default). To exercise interactive demo checkout locally without Stripe, start the demo API with `STRIPE_MOCK_MODE=true` against a disposable database.

After building, run `node --test test/oidc-sso.test.mjs` against disposable PostgreSQL. It applies `072_staff_oidc_sso.sql`, runs an isolated API on an ephemeral loopback port with a local mock OIDC provider, and tests disabled-by-default fallback, admin configuration and discovery, secret redaction, PKCE S256 + state/nonce + JWKS verification, verified-email auto-linking, manual subject linking/unlinking, local TOTP MFA fallback when `amr` does not assert MFA, invalid/replayed state/nonce/signature rejections, and audit events.

Run `node --test test/command-palette-dark-mode.test.mjs` after building to check preference validation and isolation, search permissions and matching, and registry invoice-match ranking.

Run `node --test test/purchasing.test.mjs` after building to check vendor catalogs, reorder suggestions by location, order status and permissions, and partial and full lot receiving. It uses `TEST_PORT + 17` (3018 by default).

Run `node --test test/staff-workforce.test.mjs` after building to check credential and skill access, expiry alerts, request approvals and appointment flags, stale swaps, time clock actions, and payroll CSV permissions. It uses `TEST_PORT + 41` (3042 by default).

Migration `058_staff_rotations_coverage_oncall_notifications.sql` adds staff rotation, coverage, on-call and notification records. After building, run `node --test test/staff-rotations-coverage-roster.test.mjs` against disposable PostgreSQL to check rotation overlaps, weekday and skill alerts, on-call generation and handoffs, and personal roster permissions and notifications. It uses `TEST_PORT + 91` (3092 by default).

## Performance and workflow benchmarks

Install Chrome or Chromium on `PATH` (or set `CHROME_BIN`), start a disposable PostgreSQL server, and use a role that can create databases. From the repository root:

```sh
npm run build
npm run benchmark
```

The runner seeds and drops a temporary database, using `DATABASE_URL` for the PostgreSQL connection if supplied. It starts an isolated API on a free port unless the standalone run sets `TEST_PORT`. `scripts/benchmark-fixture.sql` adds synthetic clinic history, including 120 appointments across 15 doctors on the measured day. Never point this setup at production.

| NF-2 measure | p95 budget |
| --- | --- |
| Global search, including HTTP and JSON parsing | <300 ms |
| Cold page load through rendered staff overview and bootstrap data | <1,500 ms |
| Calendar date change through rendering all 15 provider columns and 120 appointment cards | <1,000 ms |

The Markdown report describes a single local user with browser caching disabled, not a 50-user load test. UX-10 allows at most three activation clicks in each of ten workflows from their named start pages: check in a patient, open a chart, search for a patient, book an appointment, open a SOAP note, add a lab order, open a visit invoice, record a payment, view returned lab results, and view the wall board. Scripted elapsed times exclude human typing and decision time.

`test/performance-ux-benchmarks.test.mjs` enforces the budgets as part of `npm test`. After a build, run `node --test test/offline.test.mjs test/service-worker.test.mjs` to exercise session scope, queue replay, and service-worker caching separately. See [offline architecture](Architecture#offline-staff-workspace) for the storage boundaries.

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

For inpatient care, start with `server/inpatient.ts`, `web/inpatient.tsx`, and `database/027_inpatient_flowsheet.sql`. The TV view is in `web/wall-board.tsx` and uses the shared board event feed. `test/inpatient-flowsheet.test.mjs` covers admission and boarding conflicts, treatment recording and charge retries, discharge, and permission checks.

Follow the existing controller pattern for [API](API) changes: validate input with Zod and gate protected actions with the shared permission keys. Use a new numbered SQL migration for schema changes rather than altering one already applied. See [Architecture](Architecture) for current implementation boundaries.

For public integrations (AD-5), start with `server/integrations.ts`, `server/public-api.ts`, `server/webhooks.ts`, `web/integrations.tsx`, and `database/048_public_api_webhooks.sql`. After building, run `node --test test/integrations-api-webhooks.test.mjs test/webhook-network.test.mjs`. The integration suite uses disposable PostgreSQL and an API on `TEST_PORT + 70` (3071 by default); it enables the loopback receiver override in its own API process. The network suite exercises webhook destination validation and connection behavior.

For [Compliance & Privacy](Compliance-and-Privacy), see `server/compliance.ts`, `server/compliance-subject.ts`, `server/registry-actions.ts`, `web/compliance.tsx`, and `database/050_compliance_retention_privacy.sql`. After building, run `node --test test/compliance-retention-privacy.test.mjs`. The compliance and public integration suites both use `TEST_PORT + 70`; run them serially (use `node --test --test-concurrency=1 test/*.test.mjs` for the full suite), or assign a different `TEST_PORT` to separately launched suites.

For [online booking](Online-Booking), start with `server/online-booking.ts`, `server/scheduling.ts`, `web/online-booking.tsx`, and `database/049_online_booking_multipet_telemedicine.sql`. After building, run `node --test test/online-booking-multipet-telemedicine.test.mjs` with disposable PostgreSQL. The suite uses `TEST_PORT + 69` (3070 by default).

For [role tours](Role-Tours), see `shared/onboarding.ts`, `server/onboarding.ts`, and `web/onboarding.tsx`. For [backups and recovery](Backups-and-Recovery), see `server/backups.ts`, `web/backups.tsx`, and the three scripts under `scripts/`: `backup.mjs`, `restore.mjs`, and `recovery-drill.mjs`. Both use migration `database/056_onboarding_and_recovery_drills.sql`. After building, run `node --test test/onboarding-and-backups.test.mjs` with disposable PostgreSQL and compatible client tools. The suite creates and drops databases and uses `TEST_PORT + 90`.

For [one-step actions](Visit-Notes#record-one-step-clinical-actions), see `server/visit-actions.ts`, `web/visit-actions.tsx`, and `web/visit.tsx`. Alert definitions live in `shared/clinical-alerts.ts`; see `server/clinical-alerts.ts`, `server/prescriptions.ts`, `web/prescriptions.tsx`, and `web/reports.tsx` for safety and analytics. Migrations `052_visit_actions_and_clinical_alerts.sql` and `053_merge_visit_actions_and_alert_events.sql` add the records and preserve them through patient merges. After building, run `node --test test/visit-actions-alerts.test.mjs` with disposable PostgreSQL.

Clinical workflows are in `web/clinical-tools.tsx`, `server/clinical-documents.ts`, `server/clinical-tasks.ts`, and `server/clinical-export.ts`; their tables are in `database/025_clinical_workflows.sql`. After building, run `node --test test/clinical-workflows.test.mjs` against the same disposable PostgreSQL setup described above. To test discharge email manually with Compose's Mailpit, set `REMINDER_SMTP_URL=smtp://127.0.0.1:1025` and `REMINDER_EMAIL_FROM=care@example.test` on the **API** process. Set `APPOINTMENT_MESSAGE_ORIGIN=http://127.0.0.1:3000` there to include a local client link.

## Local report email

With the demo and Compose services running, start the worker in a separate terminal:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=reminders@example.test npm run reminders:work
```

Sign in with a fictional staff account with export access, schedule a report for an upcoming clinic-local time, and check [Mailpit](http://localhost:8025) for the CSV attachment. Without both SMTP settings, report schedules are not processed.

`server/reports.ts` serves the reporting API, `server/reporting.ts` builds report responses and serializes CSVs, and `server/report-metrics.ts` queries the underlying data. The reminder process invokes `server/report-worker.ts` to deliver schedules defined by `database/021_reporting.sql`. The reporting suite `test/reporting.test.mjs` exercises metrics, access, exports and email processing, and uses an isolated API on `TEST_PORT + 5` (3006 by default).

## Accounts Receivable and accounting exports

Apply `database/035_ar_collections_statements.sql` with `npm run db:migrate`. The Accounts Receivable screen is in `web/ar.tsx`, its API in `server/ar.ts`, and the QuickBooks Online and Xero CSV serializers in `server/accounting-export.ts`.

To try statement delivery, set `REMINDER_SMTP_URL=smtp://127.0.0.1:1025` and `REMINDER_EMAIL_FROM=billing@example.test` when starting the **API**, not just the worker. With a valid fictional primary email on the client and billing write access, choose **Email Statement** in [Accounts Receivable](Accounts-Receivable) and check [Mailpit](http://localhost:8025) for the PDF. This action does not require the reminder worker.

After building, run `node --test test/ar-accounting-compliance.test.mjs` with the disposable PostgreSQL setup above. It exercises AR aging, statements, collections and client merges, accounting export data, permissions and formula escaping, and the live clinical compliance metrics. It uses an isolated API on `TEST_PORT + 42` (3043 by default).

## Clinic settings and calendar availability

Migration `036_clinic_hours_rooms_resources.sql` adds local hours, closures and resource assignments; `database/demo.sql` seeds examples. Settings are in `server/clinic-settings.ts` and `web/clinic-settings.tsx`. `server/clinic-availability.ts` supplies availability checks to booking, rescheduling and waitlist flows; calendar views and date helpers live in `web/schedule.tsx` and `web/schedule-calendar.ts`.

After building, run `node --test test/clinic-settings.test.mjs test/schedule-calendar.test.mjs`. The settings suite uses disposable PostgreSQL and an API on `TEST_PORT + 58` (3059 by default); the calendar suite tests date range and resource grouping helpers.

## Communications and intake

Apply `database/037_communications_status_intake.sql` with `npm run db:migrate`. The controllers are `server/communications.ts` and `server/intake-forms.ts`; the shared staff dialogs are in `web/communications.tsx`. The public form is API-rendered and uses `public/intake.css`.

After building, run `node --test test/communications-intake.test.mjs` against the disposable PostgreSQL setup above. The suite uses `TEST_PORT + 43` (3044 by default) and unconfigured delivery providers. To manually verify a message with Mailpit, set SMTP on the API process, not just the reminder worker. See [Admin deployment](Admin-Deployment#owner-updates-and-intake-links) for the local signing-key fallback.

### SMS inbox, surveys, and marketing

Apply `database/043_sms_inbox_surveys_marketing.sql` with `npm run db:migrate`. Staff routes are in `server/sms-inbox.ts`, `server/surveys.ts`, and `server/marketing.ts`; the inbound Twilio route is in `server/appointment-messages.ts`. After building, run `node --test test/sms-surveys-marketing.test.mjs` against the disposable PostgreSQL setup above.

## Wellness plans, insurance, and clinic cutover CSVs

Run `npm run db:migrate` to apply `038_wellness_plans.sql`, `039_pet_insurance.sql`, `040_csv_registry_import.sql`, and `068_clinic_cutover_import_export.sql`. The controllers are `server/wellness.ts`, `server/insurance.ts`, and `server/clinic-import.ts`; the corresponding workspace screens are in `web/`. Checkout's benefit calculation is shared in `shared/wellness.ts`, and invoice posting and redemption are in `server/visits.ts`. CSV parsing is in `server/import-csv.ts`, export serialization and auditing are in `server/clinic-export.ts`, and both use the dataset definitions in `shared/clinic-import.ts`.

After building, run `node --test test/wellness-insurance-import.test.mjs` against disposable PostgreSQL for benefit redemption and voids, reconciliation, claim status and PDFs, and cutover coverage across all six datasets: validation, permissions, rollback, reruns, and audited exports. When running it alongside other suites, use a separate `TEST_PORT` base if ports collide; this suite uses `TEST_PORT + 43` (3044 by default). See the [CSV cutover runbook](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/clinic-csv-import.md) for file format and recovery.

## Editing the wiki

Change pages and images in `docs/wiki/` through a pull request. The **Publish wiki** workflow mirrors that directory into GitHub's wiki repository after the changes reach `main`, including deletions. Direct wiki edits are overwritten on the next sync.

For the first publish, a maintainer must enable the wiki and save a page in [GitHub](https://github.com/openvetclinic/openvetclinic/wiki), then run **Publish wiki** from the Actions tab on `main`. The workflow uses `GITHUB_TOKEN` by default. If GitHub denies it write access to the wiki, configure an Actions secret named `WIKI_TOKEN` with a maintainer token that has wiki write access, then rerun the workflow.
