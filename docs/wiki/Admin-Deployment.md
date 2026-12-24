# Admin deployment and configuration

This guide is for operators running OpenVetClinic outside the local demo. Use fictional data for evaluation, and validate access controls, backups, and delivery before connecting clinic systems.

## Overview and runtime architecture

- **Web and API:** One Node.js 22.12+ HTTP listener serves the Vite single-page app from `dist/web/` and the NestJS API under `/api/v1`. Swagger is at `/api/docs`. The API process also sends outbound integration webhooks; the separate reminder worker is not involved.
- **Worker:** Run `npm run reminders:work` separately for appointment messages, preventive care recalls, and scheduled report email. The worker has no HTTP listener.
- **Database:** Both processes use PostgreSQL. PostgreSQL 17 is the repository's reference version.
- **Ingress:** Put a TLS-terminating reverse proxy in front of the web and API listener.

`compose.yaml` and `npm run demo` are demo-only. Compose starts PostgreSQL and Mailpit, not the web or worker processes. The demo command also migrates, seeds fictional data and shared demo accounts, builds, and starts the web server. Keep the demo on a trusted local machine.

## Package the application

From the repository root on the build machine:

```sh
npm ci
npm run build
```

Ship `dist/`, `scripts/backup.mjs`, `scripts/restore.mjs`, `scripts/recovery-drill.mjs`, `package.json`, and `package-lock.json`. If migrations will run from the release, also ship `scripts/database.mjs` and `database/` in their original relative locations. On the target, from the release directory:

```sh
npm ci --omit=dev
```

The bundled Dockerfile packages the web/API and database scripts. Its default startup seeds demo accounts on an empty database; do not use that startup command for a real clinic.

## Deploy a persistent demo on Railway

Use a dedicated Railway project and PostgreSQL service with persistent storage. **The nightly job deletes all demo records and sessions.** Use only fictional data, keep the demo behind trusted access (the seed creates shared staff credentials), and do not connect live email, SMS, webhooks, or payment integrations.

The repository defines the Railway demo in [`.railway/railway.ts`](https://github.com/openvetclinic/openvetclinic/blob/main/.railway/railway.ts) using [Railway Infrastructure as Code](https://docs.railway.com/infrastructure-as-code). For a new deployment, use IaC below. The dashboard settings are listed for manual setup or to compare with an existing deployment.

### Option A: Configure the dashboard

1. Create a dedicated demo project and add a PostgreSQL 17 service named `Postgres` with persistent storage.
2. Add a `web` service from the repository root using the Dockerfile. Set `DATABASE_URL=${{Postgres.DATABASE_URL}}` in its service variables (substitute the name of your PostgreSQL service if different). Leave the start command at the Dockerfile default. It applies migrations, seeds only if there is no clinic tenant, and serves on `0.0.0.0` using Railway's `PORT`. Data persists across deploys and restarts.
3. Set the web deployment healthcheck to `/` (timeout: 300 seconds). The root URL serves the frontend after startup migration and seeding have completed. Use trusted ingress if enabling a domain.
4. Add a separate `demo-reset` service from the same repository and branch, using the same Dockerfile. Set its `DATABASE_URL` to the same demo PostgreSQL service and set `ALLOW_DEMO_RESET=true` **only on `demo-reset`**. Set the start command to `npm run demo:reset`, the cron schedule to `0 8 * * *` (08:00 UTC daily, after midnight in the demo clinic’s `America/Chicago` time zone), and the restart policy to **Never**. Do not configure a domain or healthcheck for the job; it does not listen on a port.

### Option B: Apply Railway IaC

For a new demo, create an empty dedicated Railway project in the dashboard. Install or upgrade the [Railway CLI](https://docs.railway.com/cli#installing-the-cli) to version 5.42.1 or newer, then run these commands from the repository root:

```sh
npm install --no-save --package-lock=false railway@3.26.0
railway login
railway link
railway config plan
```

Link only the demo project and environment. The definition sets up `Postgres`, `web`, and `demo-reset` without public domains. Both app services build the repository's `main` branch with the Dockerfile and use the same private database. Review the plan; do not proceed if it would remove or replace an existing database, volume, or service you intend to keep. Run `railway config apply` only after reviewing the plan. If you enable a web domain in the dashboard, use trusted ingress.

The definition pins the database to `ghcr.io/railwayapp-templates/postgres-ssl:17` with a volume at `/var/lib/postgresql/data`. For an existing demo, match the service names, exact PostgreSQL image and tag (or digest), and database volume mount path to the running deployment before planning. Do not apply a cutover plan that changes the existing database image or mount path: changing the image does not migrate an existing data directory to a different major version. Handle any [major version upgrade](https://docs.railway.com/databases/postgresql-major-upgrade) separately.

If the existing demo still uses legacy Config as Code, preserve its effective settings in the dashboard and clear the old **Config File** paths in the service settings before deploying from current `main`. Follow [Railway's cutover instructions](https://docs.railway.com/infrastructure-as-code#migrating-from-config-as-code), then review the IaC plan before applying it.

### Verify the scheduled reset

Check the first scheduled run in Railway's logs. Success logs `Demo database reset complete.` and exits 0. The job drops the application schemas and migration history, then migrates and reloads demo fixtures in one transaction. Requests during the reset can briefly fail; sign in again after it completes. For an intentional manual reset, run `ALLOW_DEMO_RESET=true npm run demo:reset` only with `DATABASE_URL` pointing to the disposable demo database.

## Deploy behind a reverse proxy

Configure the database and run migrations before starting the services. For a new non-demo database, also complete the clinic and admin bootstrap below.

Run the following commands from the release directory as separate supervised services (for example, with systemd). Configure restarts and collect stdout and stderr for both services.

```sh
# Web and API service
npm start

# Reminder worker service
npm run reminders:work
```

Inject each service's environment explicitly through your supervisor or secret manager. The application does not auto-load a `.env` file.

Configure the proxy to:

- Terminate HTTPS and keep Node bound privately. Use its default loopback binding when the proxy is on the same host; otherwise restrict access to the private upstream.
- Overwrite client-supplied `X-Forwarded-Proto` with `https` on HTTPS requests. The application uses it to set the session cookie's `Secure` attribute.
- Preserve streaming at `/api/v1/board/events`: disable response buffering and use a read timeout longer than the stream's 15-second periodic events.
- Allow 6 MB JSON request bodies for uploads. The app accepts attachments up to 4 MB before base64 encoding.
- Redact token-bearing paths in access logs: `/api/v1/appointment-messages/manage/:token`, `/api/v1/appointment-messages/unsubscribe/:token`, `/api/v1/client-discharge/:token`, `/api/v1/intake/:token`, `/api/v1/shared-records/:token` (including its download subpaths), and `/api/v1/pay/:token` (including its subpaths such as `/checkout`). Do not cache shared record or payment-link responses.
- Forward the unmodified raw JSON body and `Stripe-Signature` header to `POST /api/v1/webhooks/stripe` if BYO Stripe Checkout is enabled.

## Verify offline operation

- Serve the built app over HTTPS (or loopback for development). Serve `/sw.js`, the app shell, and built `/assets/` on the same origin. Preserve the API's `Cache-Control: no-store`; do not have the proxy or CDN cache authenticated API responses.
- On a managed test device with fictional data, sign in and load the schedule, status board, and a patient summary before disconnecting. Check the offline banner, cached views, a queued arrival, and server confirmation after reconnect. Test a cancelled appointment and check that its failed queue item does not block other arrivals.
- Confirm local session expiry and sign-out behavior. Snapshots use tab-scoped browser storage; queued check-ins use persistent local storage and are discarded on deliberate sign-out. Plan for shared-device handling, storage eviction, and revocation that cannot be learned while disconnected. Offline check-in is a fallback, not proof of 99.9% availability.

See [Offline schedule and check-in](Offline-Check-In) for the staff workflow.

## Configuration reference

| Variable | Process | Default | Requirements |
| --- | --- | --- | --- |
| `DATABASE_URL` | API, worker, migration runner | `postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic` | Set explicitly for external PostgreSQL. Percent-encode special characters in URI credentials. |
| `HOST` | API | `127.0.0.1` | HTTP bind address; keep it private. |
| `PORT` | API | `3000` | HTTP listen port; match it in the proxy upstream. |
| `SESSION_IDLE_TIMEOUT_SECONDS` | API | `1800` | Integer from 1 to 86400 seconds; invalid values fall back to 1800. The absolute session lifetime is fixed at 24 hours. |
| `MFA_ENCRYPTION_KEY` | API | Local-development key when neither this nor `SESSION_SECRET` is set outside production | Set a dedicated, private stable random value before staff enroll. Use the same key across API instances and restores. If lost or changed, affected staff need an unused recovery code or a staff manager reset and re-enrollment. |
| `AI_ENCRYPTION_KEY` | API | `SESSION_SECRET` if set; development-only fallback outside production | Set a dedicated stable secret for saved AI provider keys. Keep it consistent across API instances and restores; if it changes, re-enter the provider key. |
| `OVC_AI_ALLOW_LOOPBACK` | API | Unset | Local testing only: `1` permits literal `127.0.0.1` and `[::1]` provider endpoints, including HTTP. |
| `OIDC_CALLBACK_ORIGIN` | API | `APPOINTMENT_MESSAGE_ORIGIN` | Public HTTPS origin (no path, query, or fragment) for `/api/v1/auth/oidc/callback`. Required in production to enable staff OIDC SSO; loopback HTTP is allowed outside production. |
| `OIDC_ENCRYPTION_KEY` | API | `SESSION_SECRET` if set; development-only fallback outside production | Dedicated stable secret used with AES-256-GCM to encrypt saved OIDC client secrets. Required (or `SESSION_SECRET`) in production before saving a confidential client secret; keep consistent across API instances and restores. |
| `STRIPE_SECRET_KEY` | API | Unset | Clinic BYO Stripe secret or restricted key (`sk_live_…` / `rk_live_…`; test keys require `STRIPE_ALLOW_TEST_MODE=true` in production). Online payments remain disabled when unset. |
| `STRIPE_WEBHOOK_SECRET` | API | Unset | Stripe webhook endpoint signing secret (`whsec_…`) for `POST /api/v1/webhooks/stripe`. Required with `STRIPE_SECRET_KEY` and an origin to enable live Stripe Checkout. |
| `STRIPE_CHECKOUT_ORIGIN` | API | `PORTAL_ORIGIN` then `APPOINTMENT_MESSAGE_ORIGIN` | Public HTTPS origin for Stripe Checkout return/cancel URLs and text-to-pay links (`/#pay/<token>`). |
| `STRIPE_MOCK_MODE` | API | Unset | Set `true` only on a disposable local demo or test database (with `STRIPE_SECRET_KEY` unset) to exercise local checkout without Stripe or real charges. Never enable on a production clinic database. |
| `STRIPE_ALLOW_TEST_MODE` | API | Unset | Set `true` only on a disposable production-mode environment to allow Stripe test keys (`sk_test_` / `rk_test_`) and non-livemode webhooks. |
| `STRIPE_API_BASE` | API | `https://api.stripe.com` | Optional Stripe API base URL override; loopback HTTP is accepted only for local test stubs. |
| `OVC_ADMIN_EMAIL` | Migration runner | Unset | Required with `OVC_ADMIN_PASSWORD` for provisioning or reset. Valid email up to 254 characters; trimmed and lowercased. |
| `OVC_ADMIN_PASSWORD` | Migration runner | Unset | Required with `OVC_ADMIN_EMAIL`; 8–200 characters. Inject as a secret. |
| `OVC_ADMIN_NAME` | Migration runner | `Clinic Admin` | Optional display name; trimmed and capped at 100 characters. |
| `REMINDER_SMTP_URL` | API, worker | Unset | Set with `REMINDER_EMAIL_FROM` for live email. Use `smtp://` or `smtps://`. |
| `REMINDER_EMAIL_FROM` | API, worker | Unset | Set with `REMINDER_SMTP_URL`. Use an address authorized by the SMTP provider. |
| `APPOINTMENT_MESSAGE_ORIGIN` | API, worker | Unset | Exact public HTTPS origin without credentials, path, query, or fragment. HTTP is allowed on loopback for demos. Used for signed appointment, intake, remote estimate, and outreach links, private discharge and clinical record share links, and Twilio appointment status callbacks. Required on the API to email clinical record share links. |
| `PORTAL_ORIGIN` | API | `APPOINTMENT_MESSAGE_ORIGIN` | Public HTTPS origin for client portal sign-in links; loopback HTTP is accepted for local testing. |
| `PORTAL_DEV_LINKS` | API | Unset | Set to `false` for deployment. Demo links are limited to direct loopback requests outside production. |
| `APPOINTMENT_MESSAGE_KEY` | API, worker | Unset | Private random value of at least 32 bytes. Set on the API for signed intake, estimate, and outreach links, and on both services for signed appointment links. Clinical record links use this key if configured; changing it invalidates existing links. Not needed for discharge links or Twilio callbacks. |
| `APPOINTMENT_CLINIC_PHONE` | API, worker | Unset | Optional public contact number for appointment emails and pages. After removing spaces, dots, parentheses, and hyphens, it must be 7–15 digits with an optional leading `+`; otherwise it is omitted. |
| `APPOINTMENT_CLINIC_EMAIL` | API, worker | Unset | Optional public contact email for appointment emails and pages. Invalid addresses are omitted. This is not the sender setting. |
| `TWILIO_ACCOUNT_SID` | API, worker | Unset | Required with the other Twilio variables for live SMS. Must be `AC` followed by 32 hexadecimal digits. |
| `TWILIO_AUTH_TOKEN` | API, worker | Unset | Required with the other Twilio variables. Secret used to send SMS and verify callbacks. |
| `TWILIO_FROM_NUMBER` | API, worker | Unset | Required with the other Twilio variables. International sender number: `+` followed by 8–15 digits, starting with a nonzero digit. |

## Configure external PostgreSQL

1. **Provision a PostgreSQL 17 database.** Allow private connections from the API, worker, and migration runner. The first migration needs `pg_trgm` and `btree_gist`: let the migration role install them or ask a database administrator to install them first. The migration role also needs permission to create and modify the application schemas and objects.
2. **Set `DATABASE_URL` on each process.** For example, `postgresql://ovc_app:PASSWORD@db.example.com:5432/openvetclinic?sslmode=verify-full&sslrootcert=/etc/openvetclinic/db-ca.pem` verifies TLS using a provider CA. Use a hostname matching the certificate, make the CA file readable where the URL is used, and inject real credentials through secret storage.
3. **Budget connections.** The API and worker each use a Node PostgreSQL pool. Each API also holds a dedicated connection for `LISTEN ovc_board`. Use a direct or session-mode endpoint for the API; transaction pooling cannot preserve its listener session.
4. **Apply migrations.** Run `npm run db:migrate` from the release directory with the migration runner's `DATABASE_URL`. The runner takes an advisory lock and applies numbered SQL files in filename order in a transaction, tracking them in `public.schema_migration`. Do not run `npm run db:seed` on a non-demo database.

### Bootstrap a new non-demo clinic

Migrations create the schema but no clinic. After migrating a fresh database, open it with a PostgreSQL client such as `psql` with permission to insert into the identity tables. Replace the example names, IANA time zone, and currency code below, but keep the IDs: the application uses them for its single-clinic scope. Do not run this on an existing clinic database.

```sql
BEGIN;

INSERT INTO identity.tenant (id, name)
VALUES ('00000000-0000-4000-8000-000000000001', 'Example Veterinary Clinic');

INSERT INTO identity.location (tenant_id, id, name, time_zone, currency)
VALUES (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  'Main Clinic',
  'America/Chicago',
  'USD'
);

COMMIT;
```

Set `OVC_ADMIN_EMAIL` and `OVC_ADMIN_PASSWORD` (optionally `OVC_ADMIN_NAME`) in the migration runner's environment. Rerun `npm run db:migrate` to provision the first admin. Start the API and verify sign-in, then remove the bootstrap credentials from the runner's environment. The API and worker do not need them.

Ordinary migrations skip provisioning if an active admin already has a password. For deliberate account recovery, set the provisioning variables for the intended account and run `npm run db:migrate -- --reset-admin`. Updating an existing matching account revokes its sessions and invalidates outstanding staff tokens.

### Backups and upgrades

See [Backups and recovery](Backups-and-Recovery) for the staff workspace and how to interpret drill results.

Use two layers: a **daily logical backup** for portable restores and **physical base backups plus continuous WAL archiving** for point-in-time recovery (PITR). A daily dump by itself cannot satisfy the 15-minute recovery-point objective (RPO). Attachment contents are stored in PostgreSQL with their metadata, so both layers recover them together.

**Daily backups and upgrades.** Install PostgreSQL client tools compatible with the server (PostgreSQL 17 for the reference deployment). The local demo can fall back to the Compose PostgreSQL container. Set `DATABASE_URL` through secret storage for a role that can read the entire database, export a snapshot, and insert/update `ops.backup_run`. Run from the release directory. Set `OVC_BACKUP_DIR` to a private encrypted volume outside the release directory; the fallback `backups/` is for local use. Keep verified copies outside the database host and the release system. Use separate, restricted credentials for backup storage. Do not expose artifacts through the web root.

Configure a systemd timer or cron entry under the backup service account. For example, set up the job's protected environment and `PATH` (including Node and PostgreSQL client binaries), then use:

```cron
15 2 * * * cd /opt/openvetclinic && npm run db:backup -- --kind scheduled_daily --out-dir /var/lib/openvetclinic/backups --retention-days 30
```

Alert on a nonzero exit, missing daily success, or failed off-host replication. Retention removes only this tool's expired local dump and manifest pairs; set independent retention and expiry rules on off-host storage. Before an upgrade, run `npm run db:backup -- --kind pre_upgrade`, verify that the dump and its matching manifest reached the backup store, and rehearse the upgrade against a restored copy. The manifest records the snapshot time, WAL LSN, server version, attachment counts/bytes, and dump size and SHA-256 for verification.

**Point-in-time recovery.** On self-managed PostgreSQL, configure `wal_level = replica`, `archive_mode = on`, and `archive_command` to durably archive `%p` under its WAL segment name `%f` in encrypted off-host storage. The command must return zero only when the segment is stored intact (or an identical segment is already stored). Set e.g. `archive_timeout = '300s'` to bound how long a lightly used server can hold WAL before archiving. Schedule regular physical base backups with `pg_basebackup` or the hosting provider's equivalent and retain the complete WAL chain for every retained recovery point. Monitor archiver failures and age of the latest recoverable point, not just the time of the last dump; size the archive and alert before the 15-minute objective can be missed.

To rehearse a PITR or recover an incident, restore an eligible base backup to a private PostgreSQL instance with no route to production providers. Set `restore_command` to fetch the requested WAL segment into `%p`, set `recovery_target_time` to the chosen timestamp with an explicit UTC offset, create `recovery.signal`, and start PostgreSQL. Confirm that replay reached the intended point before promoting. Before attaching any API or worker, apply release migrations if needed, then run `SELECT ops.activate_recovery_fence('PITR recovery; external reconciliation pending');` in the recovered application database. Managed databases should use their provider's equivalent isolated restore and follow the same fencing and verification steps.

**Logical restores and timed drills.** Set `OVC_RECOVERY_TARGET_URL` to a private scratch PostgreSQL cluster with a role able to create/drop databases and install the repository's trusted extensions. Use a separate cluster and credentials in deployments; the demo uses a new database name on its Compose cluster. Do not attach delivery workers, public ingress, or live processors to the drill target. Example:

```sh
npm run db:restore -- /var/lib/openvetclinic/backups/EXAMPLE.dump --target-database ovc_restore_demo
npm run db:recovery-drill
```

Restore verifies the paired manifest and refuses an existing target unless `--force` is supplied. Do not use `--force` during drills; take the application and workers offline before any intentional replacement. The timed drill creates and removes an isolated database, checks the restored charts, audit log, invoices/payments and attachment contents against the dump snapshot, and tests the recovery hold. It reports seconds from the snapshot to a simulated outage (RPO), elapsed milliseconds from that outage through restore and verification (RTO, target four hours), and rows missing or older than the outage across the checked tables. These measurements cover the logical drill only; rehearse actual WAL replay and promotion separately. Use realistic data sizes and your production restore location before treating the objectives as met.

Clinic admins can see outcomes under **Backups & Recovery**; staff with `compliance.manage` can start a backup or drill from there. The API uses the same storage and scratch configuration as the CLI. Run long drills from the CLI if the reverse proxy times out synchronous requests. CLI jobs and admin requests share a database lock; both write run history and admin requests also emit audit events.

**Before reopening access:**

1. Keep public ingress, worker processes, and live delivery and payment connections disabled. Verify the intended recovery point, schema version, staff sign-in and restored row counts. Confirm an authorized operator can download and inspect sampled attachment files.
2. Check recent and signed chart entries, audit history, invoice totals and individual payments/refunds against external records. Record actual data loss, elapsed time, integrity results and the operator decision. Do not reopen on unexplained mismatches.
3. Review provider logs for reminders and receipts already sent; reconcile appointment messages, recall notices, waitlist offers and other scheduled deliveries. The fence suppresses copied in-flight, previously attempted, or already-due appointment reminders and blocks automatic delivery while active. Unattempted reminders scheduled after the hold began remain queued; review these before releasing the hold and never requeue blindly. Reconcile external terminal receipts and processor references before recording charges or payments again.
4. After reconciliation and sign-off, have the database operator release the hold with `UPDATE ops.recovery_fence SET released_at=clock_timestamp() WHERE singleton AND released_at IS NULL;`. Enable access and delivery deliberately while monitoring for duplicates. Never release the fence on an abandoned drill copy.

Also block outbound webhook traffic before starting an API on a restored copy: its database can contain signing secrets and pending deliveries.

For a clinic cutover, use the [CSV import and export runbook](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/clinic-csv-import.md). Rehearse a dry run on an isolated restored copy, verify a pre-import database backup, and pause clinic writes before applying the import. The six CSV exports are cutover snapshots, not backups.

## Configure email (SMTP)

Set `REMINDER_SMTP_URL` and `REMINDER_EMAIL_FROM` together. Use `smtps://smtp.example.com:465` for implicit TLS or `smtp://smtp.example.com:587` for STARTTLS. Ports 465 and 587 are the respective defaults. With `smtp://`, STARTTLS is required except for `localhost` and `127.0.0.1`. If authentication is required, percent-encode the username and password in the SMTP URI and store the URI as a secret.

| Set SMTP on | What it sends |
| --- | --- |
| Worker | Queued appointment reminders and confirmations, preventive care recalls, and scheduled CSV reports. |
| API | Staff-initiated owner updates, intake invitations, discharge instructions, clinical record shares, lab follow-up, sympathy cards, [account statement PDFs](Accounts-Receivable#download-or-email-a-statement), and [client portal sign-in links](Client-Portal#sign-in), plus manually triggered recalls. |

Set the public HTTPS `APPOINTMENT_MESSAGE_ORIGIN` and the same secret `APPOINTMENT_MESSAGE_KEY` of at least 32 bytes on both services for appointment manage and unsubscribe links. Discharge email uses the origin alone to include a private 30-day link. Optionally set `APPOINTMENT_CLINIC_PHONE` and `APPOINTMENT_CLINIC_EMAIL` on both services for public contact details.

To send client portal sign-in links, also set the API's `PORTAL_ORIGIN` or use the appointment origin fallback. Use `NODE_ENV=production` and `PORTAL_DEV_LINKS=false` on a deployment. Portal delivery does not require the reminder worker.

With neither SMTP setting, appointment and recall email and staff-initiated owner update and intake email are simulated. Scheduled reports are not processed, and the API cannot send discharge, lab follow-up, sympathy, or account statement email. Statement PDFs can still be downloaded. Simulated messages are not replayed when SMTP is enabled. With only one SMTP setting, initialization fails: the worker cannot start and staff-initiated communications record a failed delivery.

**Sent** means SMTP accepted the message, not that it reached the inbox. The appointment worker retries explicit temporary SMTP rejections (4xx) up to four total attempts. It marks ambiguous outcomes as failed for staff follow-up rather than resending automatically. Check the appointment's **Messages** history and use the provider's logs for bounces and rejections.

### Verify locally with Mailpit

Start the demo with fictional data. In a separate shell, run the worker against the same demo database:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=reminders@example.test npm run reminders:work
```

In **Reminders & Recalls → Appointment reminders**, check that email is enabled for the appointment type. Use a fictional client with a primary email address and appointment email opt-in. Book a future appointment inside the configured lead time (24 clinic-local hours by default), then check **Messages** on the schedule and the [Mailpit inbox](http://localhost:8025). To verify a staff-initiated email, start the demo API with the same SMTP settings and test the action separately.

### Optional Twilio SMS

Set all three `TWILIO_*` variables on the API and worker for live SMS; if all are unset, SMS is simulated. Configure the Twilio number to POST incoming messages to `<origin>/api/v1/appointment-messages/twilio/inbound`. With the public origin set, the worker supplies the appointment status callback URL. Preserve the exact public URL and form parameters so the API can verify Twilio's signature. Verify sender registration, client consent, and opt-out handling before connecting a live number.

### Owner updates and intake links

The API sends these messages on demand using the same SMTP and Twilio settings as the worker; running the worker alone does not send them. A channel with no provider configured simulates delivery and logs the message kind and ID in the API output. Use fictional recipients when testing. Owner updates and intake invitations do not use the appointment reminder retry queue or Twilio appointment delivery callbacks.

Configure the public origin and signing key on the API for intake, including **Link only** requests. A loopback development or test API (or one with `NODE_ENV` unset) can use its local origin and a temporary process key when those settings are absent; links signed with that key stop working when the API restarts. Keep a stable private key across API restarts and instances for a deployed clinic. Share links privately and do not cache or log token-bearing URLs.

### Client outreach

The SMS inbox uses the same [Twilio inbound webhook](#optional-twilio-sms) as appointment messages. Incoming messages require a valid Twilio signature; repeated provider message IDs are ignored. Replies, survey invitations and campaigns send from the API, not the reminder worker. Set SMTP or Twilio variables on the API for real delivery.

Survey links and marketing email unsubscribe links use the same `APPOINTMENT_MESSAGE_ORIGIN` and private `APPOINTMENT_MESSAGE_KEY` as intake links. Test with fictional contacts before enabling live providers.

### Lab follow-up

Configure both SMTP settings on the API to send lab follow-up email, or all three Twilio settings on the API to send it by SMS. The reminder worker does not send these messages. This action does not simulate delivery when a provider is missing; it records an unconfirmed attempt without completing follow-up.

## Configure online booking and video visits

Apply migration `database/049_online_booking_multipet_telemedicine.sql` with `npm run db:migrate` before starting the upgraded API. Publish clinic hours and staff shifts, then enable types and set lead time, booking window, providers, new-client rules, and the required deposit in **Clinic settings → Appointment Types**.

- Configure SMTP for email and/or Twilio for SMS on the API process to send six-digit guest booking codes. Codes expire after 15 minutes. Set `NODE_ENV=production` and `PORTAL_DEV_LINKS=false` for deployment so code previews are not exposed. The reminder worker does not send guest verification codes.
- Set the same private, randomly generated `ONLINE_BOOKING_CODE_SECRET` on every API instance. Without it, an instance uses an in-memory secret that changes at restart; a pending code may fail on another instance.
- Set `TELEMEDICINE_VIDEO_BASE_URL` to the clinic-approved HTTPS room URL base without credentials, query, or fragment. It defaults to public Jitsi Meet for demos. Review the video provider’s access and privacy settings before live calls. OpenVetClinic links to the provider; it does not host call media.
- Verify the booking path at `/#book` with fictional data. Confirm that the schedule receives the appointment and shows all pets, and that a video visit shows its link. The confirmation records and displays a required deposit without collecting payment.

## Configure AI SOAP Scribe

Apply `070_ai_soap_drafts.sql` with `npm run db:migrate`. Set a stable `AI_ENCRYPTION_KEY` on the API before saving a provider key. Keep the secret separate from database backups. The feature is optional; leave generation disabled unless the clinic has approved provider processing of transcripts and visit context.

Use [Integrations → AI SOAP Scribe](Integrations#configure-ai-soap-scribe) to choose a provider and test the saved connection. Endpoint URLs must use HTTPS and omit embedded credentials, queries, and fragments. Outbound requests reject private and reserved addresses and do not follow redirects. For local tests only, `OVC_AI_ALLOW_LOOPBACK=1` allows the literal loopback addresses listed above, not `localhost` or other private hosts. Block outbound provider traffic on isolated restore drills.

## Configure Stripe Checkout

Apply `database/071_stripe_checkout.sql` with `npm run db:migrate`. Online payments are disabled by default when `STRIPE_SECRET_KEY` is unset.

- Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_CHECKOUT_ORIGIN` (falls back to `PORTAL_ORIGIN`, then `APPOINTMENT_MESSAGE_ORIGIN`) on the API process.
- In the same Stripe account, register `POST <origin>/api/v1/webhooks/stripe` for `checkout.session.completed` and `checkout.session.expired`. Ensure the reverse proxy forwards the unmodified raw JSON body and `Stripe-Signature` header so HMAC-SHA256 verification (with a 5-minute replay tolerance) succeeds.
- Staff generate expiring 24-hour text-to-pay links (`/#pay/<token>`) from posted invoices and copy them into SMS manually; automatic SMS dispatch is not included. Refunds must still be issued in Stripe and recorded in the clinic ledger.
- Stripe test keys (`sk_test_` / `rk_test_`) and test-mode webhooks are ignored or disabled when `NODE_ENV=production` unless `STRIPE_ALLOW_TEST_MODE=true` is explicitly set on a disposable environment. Sandbox and live customers/cards are kept separate.
- Set `STRIPE_MOCK_MODE=true` only on a disposable local demo or test database (without `STRIPE_SECRET_KEY`) to test interactive flows without Stripe. Never enable mock mode on a production clinic database, and keep live Stripe credentials disconnected on restore drills.

## Configure staff OIDC Single Sign-On

Apply `database/072_staff_oidc_sso.sql` with `npm run db:migrate`. OIDC SSO is optional and disabled until an Admin enables it in [Team & roles → OIDC Single Sign-On](Team-and-Roles#oidc-single-sign-on).

- Set `OIDC_CALLBACK_ORIGIN` (or `APPOINTMENT_MESSAGE_ORIGIN`) on the API to the clinic's public HTTPS origin, and register `<origin>/api/v1/auth/oidc/callback` with your identity provider.
- Set a stable `OIDC_ENCRYPTION_KEY` (or `SESSION_SECRET`) on every API instance before saving an OIDC client secret in production. Keep the secret separate from database backups.
- The OIDC issuer, discovery document, token endpoint, and JWKS URI must use HTTPS at public addresses (private/reserved addresses are blocked; loopback HTTP is permitted only when `NODE_ENV !== 'production'`). Run **Test Discovery** before enabling SSO.
- Require MFA in your identity provider for SSO users. If a staff member has local TOTP enrolled and the ID token's `amr` claim does not assert MFA, OpenVetClinic requires local TOTP or a recovery code before issuing a session. Enable **Auto-link by verified email** only if the provider verifies and controls staff email addresses; otherwise link staff manually by `sub`. Local email/password and TOTP sign-in remain available as a fallback.

## Configure public API and webhooks

Apply [`database/048_public_api_webhooks.sql`](https://github.com/openvetclinic/openvetclinic/blob/main/database/048_public_api_webhooks.sql) through `npm run db:migrate` before starting the upgraded API. Configure keys and subscriptions in [Administration → Integrations](Integrations) with a staff account that has `integrations.manage`.

- Serve the public API over HTTPS. Preserve the caller's `Authorization` or `X-API-Key` header through the proxy and redact both from logs. Do not log credential issuance responses.
- Allow the API process to resolve and reach approved public HTTPS webhook destinations. Redirects are not followed. Keep the loopback-only test override `OVC_WEBHOOK_ALLOW_LOOPBACK` unset in deployment.
- Limit access to database backups: API keys are stored as SHA-256 hashes, but webhook signing secrets must be available to the sender. Delivery logs can contain a receiver's response excerpt; receivers should not return secrets in response bodies.
- Verify a least-privilege API key and a test webhook with fictional data. Review **Delivery logs** for failed or delayed events separately from reminder delivery.

## Review compliance before go-live

Run `npm run db:migrate` to apply [`database/050_compliance_retention_privacy.sql`](https://github.com/openvetclinic/openvetclinic/blob/main/database/050_compliance_retention_privacy.sql). It creates the compliance schema and seeds a retention policy and checklist for each location. In [Compliance & Privacy](Compliance-and-Privacy), have an Admin or Practice Manager set the clinic’s jurisdiction and retention periods, review the seeded checklist, and record the clinic’s procedures for holds, privacy requests, and incident response. Confirm local legal obligations before using real records.

Treat downloaded subject-data JSON and database backups as sensitive. Verify requester identity and authority, deliver exports securely, and account for prior redactions and active holds when restoring backups. The application does not purge records on policy expiry or notify regulators automatically.

## Set up monitoring

There is no built-in `/health` route, readiness endpoint, or infrastructure metrics exporter. The API uses default Nest logging; the worker and PostgreSQL listener use console logging. Collect both processes' output and avoid logging credentials, session cookies, or client data.

| Check | How to monitor it |
| --- | --- |
| Web liveness | Probe `GET /` through the proxy. A successful response checks the listener and static frontend, not database or worker health. |
| Database-backed readiness | Use a dedicated, minimally privileged staff account and a maintained session for authenticated `GET /api/v1/auth/me` or `GET /api/v1/board` (requires `appointments.read`). Expect HTTP 200. Distinguish expired monitoring sessions from database failures. |
| Live board | Authenticated `GET /api/v1/board/events` requires `appointments.read`. Its `board` events report `live` when the PostgreSQL listener is connected and `degraded` when it is disconnected, while the session and stream are usable. HTTP may still respond while the listener reconnects. |
| Services and proxy | Alert on API and worker exits or repeated restarts, proxy 5xx rates, and request latency. A healthy web probe says nothing about whether the worker is processing jobs. |
| PostgreSQL | Monitor active connections, storage, backup age and failures, and restore-test results. |
| Delivery | Alert on worker errors and stale or failed deliveries. Review appointment message, recall, and scheduled report status; monitor SMTP bounces and rejections with your provider. |
