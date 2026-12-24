# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

Keep and send the HTTP-only `ovc_session` cookie issued at staff sign-in for protected staff requests. Staff writes expect same-origin JSON. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding`, login, and MFA challenge verification are public.

## Staff authentication and MFA

| Route | Behavior |
| --- | --- |
| `POST /auth/login` | Accepts JSON `email` and `password`. If MFA is enrolled, returns `{ mfa_required: true, challenge_token, expires_at }` without issuing a session cookie; the challenge lasts five minutes. Otherwise, returns `{ user, session }` and sets the cookie. |
| `POST /auth/mfa/verify` | Send `challenge_token` and `code` (a six-digit authenticator code or an unused recovery code). Success consumes the challenge, returns `{ user, session }`, and sets the cookie. Invalid or expired challenges and rejected codes return 401. |
| `GET /auth/mfa/status` | Returns `enabled`, `required`, `enrolled_at`, and `recovery_codes_remaining`. |
| `POST /auth/mfa/enroll/start` | Starts setup and returns `secret`, `otpauth_uri`, `issuer`, and `account`. Treat the secret and URI as credentials. |
| `POST /auth/mfa/enroll/confirm` | Accepts a six-digit `code` and returns `enabled: true` and eight `recovery_codes` on success. Revokes the account's other sessions. |
| `POST /auth/mfa/recovery-codes/regenerate` | Accepts the current `password` and returns new `recovery_codes`, replacing all prior codes. |
| `POST /auth/mfa/disable` | Accepts the current `password` and a fresh six-digit authenticator `code`. Returns `enabled: false`; forbidden when MFA is required. |
| `PATCH /admin/staff/:staffId/mfa/policy` | Requires `staff.manage` and permission to manage the target. Send boolean `mfa_required`; returns the updated staff record. |
| `POST /admin/staff/:staffId/mfa/reset` | Same permissions as the policy route. Clears enrollment, recovery codes, and pending challenges, revokes all target sessions, and returns the updated staff record. Does not change the requirement. |

After login, a staff account with required but unenrolled MFA can use `GET /auth/me`, MFA status and enrollment, and `POST /auth/logout`; other protected requests return 403 until enrollment. The `user` in login, verification, and `GET /auth/me` includes `mfa_enabled` and `mfa_required`. During recovery hold, login, MFA verification, and logout still work, but MFA management writes are blocked.

### Staff OIDC Single Sign-On

Optional BYO OpenID Connect SSO (`database/072_staff_oidc_sso.sql`) keeps local email/password and TOTP sign-in available as a fallback.

| Route | Auth / permission | Behavior |
| --- | --- | --- |
| `GET /auth/oidc/status` | Public | Returns `{ enabled: true, provider_name }` when OIDC is enabled and a valid callback origin is configured, or `{ enabled: false }`. |
| `GET /auth/oidc/start` | Public | Discovers `.well-known/openid-configuration`, stores a 10-minute single-use `identity.oidc_auth_state` row (PKCE `S256`, `state`, `nonce`), sets the HttpOnly `ovc_oidc_state` cookie (`Path=/api/v1/auth/oidc/callback`, `SameSite=Lax`, `Secure` on HTTPS), and redirects to the provider's `authorization_endpoint`. |
| `GET /auth/oidc/callback` | Public | Verifies the `ovc_oidc_state` cookie against `state_hash` using constant-time comparison, consumes the state atomically, exchanges the authorization code with PKCE `code_verifier` (and `client_secret_basic` / `client_secret_post` fallback if configured), fetches JWKS and verifies the ID token signature (`RS256`, `PS256`, `ES256`) and claims (`iss`, `aud`/`azp`, `exp`, `iat`, `nbf`, `nonce`). Matches `identity.staff_oidc_identity` or auto-links by `email_verified: true` when enabled. If local MFA is enrolled and `amr` does not assert MFA (`mfa`, `otp`, `hwk`, `swk`, `fido`, `webauthn`), issues an HttpOnly `ovc_oidc_mfa` cookie (`Path=/api/v1/auth`, 5-minute TTL) and redirects to `/?sso_mfa=1` for `POST /auth/mfa/verify`; otherwise sets `ovc_session` and redirects to `/?sso_login=1`. Failure redirects to `/?sso_error=account` or `/?sso_error=signin`. |
| `GET /admin/oidc` | `staff.manage` | Returns the location's provider configuration (`enabled`, `provider_name`, `issuer_url`, `client_id`, `scopes`, `auto_link_by_email`, `has_client_secret`, `callback_url`, and `links`). Never returns the plaintext client secret. |
| `PUT /admin/oidc` | `staff.manage` + **Admin** role | Saves provider configuration; encrypts an optional `client_secret` with AES-256-GCM (`OIDC_ENCRYPTION_KEY` or `SESSION_SECRET`). Enabling requires an HTTPS `issuer_url`, `client_id`, and configured callback origin. |
| `POST /admin/oidc/test` | `staff.manage` | Validates and fetches `.well-known/openid-configuration` from the supplied or saved `issuer_url` (public HTTPS address required; loopback HTTP allowed outside production). |
| `PUT /admin/staff/:id/oidc-link` | `staff.manage` + role eligibility | Links an active or inactive staff account to an OIDC `subject` (`sub`) for the configured issuer. Returns 409 if the subject is already linked to another staff account. |
| `DELETE /admin/staff/:id/oidc-link` | `staff.manage` + role eligibility | Removes the staff member's OIDC subject link and invalidates pending MFA challenges. |

OIDC audit events: `auth.oidc_login`, `auth.oidc_login_failed`, `auth.oidc_identity_linked`, `auth.oidc_mfa_challenge`, `admin.oidc_config_updated`, `admin.oidc_identity_linked`, and `admin.oidc_identity_unlinked`.

## Public integrations

In **Administration → Integrations**, a staff member with `integrations.manage` can create, rotate, and revoke scoped API keys and manage webhook subscriptions. Copy the raw key or signing secret when it is issued: it is not shown again. Rotating or revoking an API key invalidates the previous value immediately.

The public routes are under `/api/v1/public/*`. Send the API key as `Authorization: Bearer <key>` or `X-API-Key: <key>` over HTTPS; if both headers are present, `Authorization` takes precedence. Staff sessions do not authorize these routes. Missing, invalid, expired, and revoked keys return 401; valid keys without the requested scope return 403. An allowed decision records `public_api.request` and updates the key's last-used timestamp. Denials for recognized keys record `public_api.denied`; missing or unrecognized keys do not create an audit row. The audit records identify the key and endpoint, not the raw credential.

| Route | Required scope | Behavior |
| --- | --- | --- |
| `GET /public/me` | Any valid key | Returns the key's ID, name, prefix, scopes, and expiry. |
| `GET /public/clients` | `clients:read` | Lists client IDs and primary contact information. |
| `POST /public/clients` | `clients:write` | Creates a client with JSON `name` and optional `email` and `phone`. |
| `GET /public/patients` | `patients:read` | Lists patients and their owner IDs. |
| `GET /public/appointments` | `appointments:read` | Lists clinic-location appointments. |
| `GET /public/invoices` | `billing:read` | Lists clinic-location invoices. |

List routes return a JSON array sorted by ID, with at most `limit` rows (1–100, default 100). To read the next page, pass the last row's ID as `after`.

Client and patient data is tenant-scoped; appointments and invoices are scoped to the tenant and clinic location. Public API keys are issued for that tenant and location.

### Integration management routes

`/api/v1/integrations/*` is a staff API: it requires a staff session with `integrations.manage`, not a public API key. Paths in the table are relative to `/api/v1`.

| Route | Behavior |
| --- | --- |
| `GET /integrations/meta` | Lists supported scopes and events. |
| `GET /integrations/api-keys` | Lists key metadata, including prefix, expiry, last use, and revocation; no raw key or hash. |
| `POST /integrations/api-keys` | Accepts `name`, optional `description`, nonempty `scopes`, and optional future `expires_at` (ISO timestamp). Returns the raw value in `key` once; storage keeps its SHA-256 hash and display prefix. |
| `POST /integrations/api-keys/:id/rotate` | Replaces an active key, preserving its name, description, scopes, and expiry. Returns the new `key` once and revokes the old key in the same transaction. |
| `POST /integrations/api-keys/:id/revoke` | Revokes a key, with an optional JSON `reason`. |
| `GET /integrations/webhooks` | Lists subscriptions without signing secrets. |
| `POST /integrations/webhooks` | Creates a subscription with `name`, `target_url`, and nonempty `events`. Optional `active` defaults to true; optional `max_retries` ranges from 0 to 10 and defaults to 3. Returns `signing_secret` once. |
| `PATCH /integrations/webhooks/:id` | Changes subscription settings; set `active` to false to pause or true to resume. |
| `POST /integrations/webhooks/:id/rotate-secret` | Replaces and returns the signing secret once. Configure the receiver to use the new value. |
| `POST /integrations/webhooks/:id/test` | Queues a test event for the selected subscription, even if paused. |
| `DELETE /integrations/webhooks/:id` | Deletes the subscription and its delivery logs. |
| `GET /integrations/webhooks/deliveries` | Returns the latest 100 delivery records for the location, including status, attempt counts, next attempt, and the latest HTTP status, response excerpt, or error when available. |
| `POST /integrations/webhooks/deliveries/:id/retry` | Makes a failed or scheduled retry due immediately, unless an attempt is in flight. A failed delivery gets a fresh attempt budget; an already scheduled retry retains its attempt count. |
| `POST /integrations/webhooks/deliveries/process` | Requests a pass over due deliveries and returns the number processed. Automatic delivery does not require calling this route. |

Key lifecycle actions and webhook administration actions are audited.

### Webhook receivers

Subscriptions send JSON POSTs to HTTPS destinations that resolve to public IP addresses. Redirects are not followed. An event has `id`, `type`, `occurred_at`, and `data`. The headers `X-OVC-Event` and `X-OVC-Event-Id` repeat the type and event ID. Supported operational events are `client.created`, `patient.created`, `appointment.booked`, `appointment.status_changed`, `invoice.created`, and `payment.recorded`. The **Test** action sends a `webhook.test` event to the selected subscription, including a paused one.

`X-OVC-Signature` has the format `t=<Unix seconds>,v1=<hex digest>`. Verify the HMAC-SHA256 over the timestamp, a literal period, and the exact request body bytes (not re-serialized JSON), using the issued signing secret as the key. Compare signatures in constant time and reject stale timestamps. Deduplicate by event ID: retries keep the same ID and body, with a fresh timestamp and signature for each attempt.

A 2xx response completes delivery. Other responses and network failures retry with exponential backoff (30 seconds, 60 seconds, 120 seconds, and so on), up to the retry count captured when the event was queued. Staff can inspect and retry deliveries in **Delivery logs**. Paused subscriptions do not queue new operational events and do not attempt already queued operational deliveries until resumed. Clinic cutover CSV imports do not emit per-record webhooks.

See [Integrations](Integrations) for setup and recovery in the staff workspace.

## Staff onboarding

These routes require a staff session. Personal tours and progress are scoped to the signed-in staff member and location. Tours must match the staff member's role (except Admin and Practice Manager) and pass the tour's page permission checks.

| Route | Behavior |
| --- | --- |
| `GET /onboarding/tours` | Returns available `tours`, personal `progress`, and page-level `contextual_help`. |
| `PUT /onboarding/tours/:tourId/progress` | Send `status` (`in_progress`, `completed`, or `dismissed`), zero-based `current_step_index`, and ordered `completed_steps` starting at 0. Returns the saved progress. Completion requires all steps and is audited; unavailable tours return 404 and invalid progress returns 400. |
| `POST /onboarding/tours/:tourId/reset` | Returns progress reset to step 0 with no completed steps. Reset a completed tour before restarting it. |
| `GET /onboarding/team-progress` | Requires `staff.read`. Returns location `staff` and a `summary` of active staff by their own-role tour status. |

## Backup and recovery

| Route | Permission | Behavior |
| --- | --- | --- |
| `GET /backups/status` | `compliance.read` | Returns RPO/RTO targets, latest and up to ten recent backups and drills each, live record counts, and `recovery_hold`. |
| `POST /backups/runs` | `compliance.manage` | Runs a manual logical backup and returns its run record (201), including the outcome and metadata. |
| `POST /backups/drills` | `compliance.manage` | Runs an isolated logical restore drill and returns its record (201), including measurements and integrity results. |

Start routes run synchronously and audit the outcome. CLI and API operations share a lock: an operation in progress returns 409; an unavailable start or active recovery hold returns 503. Inspect the returned record's `status` even when the request returns 201. The API does not expose an endpoint to restore into a live database or release the hold. See [Backups and Recovery](Backups-and-Recovery).

## Online booking

`/api/v1/online-booking/*` does not use staff sessions or integration API keys. The two GET routes and code request do not require an account; booking requires either a verified guest code or a client portal session. POSTs use same-origin JSON.

| Route | Behavior |
| --- | --- |
| `GET /online-booking/config` | Returns clinic branding, `time_zone`, `currency`, `locale`, `date_format`, `time_format`, local `today`, active species, and active online-bookable `types` with eligible providers and booking rules. |
| `GET /online-booking/slots?type_id=wellness&date=YYYY-MM-DD` | Returns `{slots}` with local `time` values and eligible `providers`. Optionally pass `provider_id`. Times respect the booking window, minimum notice, clinic hours, closures, shifts, bookings, and required resources. |
| `POST /online-booking/request-code` | Send `channel` (`email` or `sms`) and `contact` (email or international phone). Returns `verification_id`; the six-digit code expires in 15 minutes and is delivered via the configured provider. The loopback demo can return `dev_code` when no provider is configured. Returns 429 when the issuance limit is reached, or 503 when delivery is unavailable. |
| `POST /online-booking/check-pet-overlap` | Requires the `ovc_portal_session` cookie scoped to `/api/v1/online-booking` (401 without a valid session). Send `type_id`, `date` (`YYYY-MM-DD`), `time` (`HH:mm`, clinic local), one to ten owned `patient_ids`, and optional `provider_id`. A pet outside the household returns 400. Returns 200 with `{overlap: boolean}` for the type's duration, scoped to that household. Read-only: does not hold a slot or check all booking constraints. |
| `POST /online-booking/book` | Send `type_id`, `date` (`YYYY-MM-DD`), `time` (`HH:mm`, clinic local), `reason`, and optional `provider_id`. For portal booking, send the `ovc_portal_session` cookie and one to ten `patient_ids` from the household. For guest booking, send `verification_id`, `code` as a six-digit string, `client_name`, the verified `email` or `phone`, and one to ten `pets` with `name`, `species` and optional `breed`. |

A successful booking returns 201 with the appointment, `patients`, provider, room if assigned, `booked_online`, `deposit_required_cents`, and `video_link` for a video visit. The first pet remains the primary patient for visit notes and checkout. A stale slot or booking conflict returns 409; an invalid or expired code returns 401, and a guest with no matching account cannot book a current-clients-only type (403). The deposit is recorded, not collected.

## Compliance and privacy

These are staff routes under `/api/v1/compliance`, not public integration routes. The overview requires `compliance.read`; all other routes, including the subject-data export, require `compliance.manage`. Actions and export generation are audited. Writes use same-origin JSON.

| Route | Behavior |
| --- | --- |
| `GET /compliance/overview` | Returns the location’s policy, checklist, legal holds, incidents, privacy requests, and retention counts. The tenant subject picker is returned only with `compliance.manage`. |
| `PATCH /compliance/retention-policy` | Updates `jurisdiction`, `notes` and/or the integer fields `medical_record_retention_years` (3–25), `controlled_drug_retention_years` (2–25), and `billing_retention_years` (3–25). |
| `POST /compliance/checklist` | Adds a custom item with `title`, `description`, `category` and optional `jurisdiction_note`. Categories: `medical_retention`, `controlled_substances`, `consent`, `access_control`, `data_handling`, `incident_response`. |
| `PATCH /compliance/checklist/:id` | Records a review with `status`, `evidence` and/or `jurisdiction_note`. Status: `not_started`, `in_progress`, `complete`, or `not_applicable`. |
| `POST /compliance/legal-holds` | Places a hold with `scope_type` (`client`, `patient`, or `clinic`), `case_reference`, and `reason`. Provide `client_id` for client scope or `patient_id` for patient scope. |
| `POST /compliance/legal-holds/:id/release` | Releases an active hold with `release_reason`. Returns 409 if already released. |
| `POST /compliance/incidents` | Reports an incident with `title`, `summary`, `category` (`privacy`, `security`, `controlled_substance`, `clinical_record`, `other`), and `severity` (`low`, `medium`, `high`, `critical`). Defaults to `open`. |
| `PATCH /compliance/incidents/:id` | Reviews an incident and records the reviewer and time. Incident fields also include `status` (`open`, `investigating`, `contained`, `resolved`, `closed`), `affected_scope`, `discovered_at`, `root_cause`, `remediation`, `regulatory_notification_required`, and `regulatory_notified_at`. |
| `POST /compliance/privacy-requests` | Creates a request with `client_id`, `request_type` (`export` or `deletion`), `regulation` (`ccpa`, `gdpr`, or `other`), and optional `requester_name`, `requester_email`, `notes`, and `due_at` (`YYYY-MM-DD`). |
| `GET /compliance/privacy-requests/:id/export` | Returns non-cacheable subject-data JSON and marks the export request `fulfilled`. Returns 409 for a denied or non-export request. |
| `POST /compliance/privacy-requests/:id/execute-deletion` | Executes a `submitted` or `in_review` deletion request. A matching active hold records an audited denial, keeps the request `in_review`, and returns 409. Otherwise the API anonymizes in place and returns `fulfilled` or `partially_fulfilled` with `retained_exceptions`. |

The export includes tenant registry data for the selected client, household, and current patients, with clinic-location records such as appointments, visits, prescriptions, communications, and invoices. It does not return portal credentials. Staff must verify identity and authority before acting and arrange secure delivery themselves. See [Compliance & Privacy](Compliance-and-Privacy#privacy-requests) for the staff workflow.

## Reporting

`:kind` is `daily`, `financial`, `operational`, or `clinical`.

| Route | Behavior and permissions |
| --- | --- |
| `GET /reports/:kind` | Returns JSON with the report kind, clinic date, time zone, currency, range and table sections. Requires access to that report; the daily sections are permission-filtered. |
| `GET /reports/:kind/export` | Downloads a `text/csv` attachment for the same report and range. Requires report access and `reports.export`. A clinical download can include patient-level rows. |
| `GET /reports/accounting/export?format=quickbooks&from=YYYY-MM-DD&to=YYYY-MM-DD` | Downloads an accounting CSV (200). Required `format`: `quickbooks` or `xero`; requires both `reports.financial` and `reports.export`. |
| `GET /reports/schedules` | Lists the signed-in staff member's own schedules, with `kind`, `send_at`, `next_on` and `last_status`. Requires `reports.export`. |
| `PUT /reports/schedules/:kind` | Creates or updates the caller's schedule with JSON `{"send_at":"08:00"}` (24-hour clinic-local time). Returns the saved schedule. Requires report access and `reports.export`. |
| `DELETE /reports/schedules/:kind` | Removes the caller's own schedule and returns `{"removed":true}`. Requires sign-in; staff can remove their schedule even after losing report or export access. |

Report reads and exports accept optional `from` and `to` query parameters in `YYYY-MM-DD`. Bounds are inclusive in clinic time and default to today if neither is supplied; either bound alone selects that day. Invalid dates, reversed bounds, or ranges over 366 days return 400. `daily` accepts only a single day and omits the live on-site and overdue-task counts for dates other than today. Financial receivables aging, clinical unsigned records and open controlled-drug discrepancies show current state. The clinical report includes **Vaccine compliance**, **Controlled-drug totals** and **Controlled-drug quantities**; see [Clinical and compliance metrics](Reports#clinical-and-compliance-metrics) for definitions. Schedule writes do not take a date range; see [Reports](Reports#schedule-a-daily-email) for which day is emailed.

The accounting attachment is named `accounting-<format>-<from>-<to>.csv`. CSV text cells escape embedded quotes by doubling them and prefix formula-like text with an apostrophe; numeric cells preserve signed amounts. Successful downloads record `report.exported` with `kind: "accounting"`, `format`, `from`, and `to`. See [Accounting CSVs](Reports#download-an-accounting-csv) for the file contents and import caveats.

## Accounts Receivable

| Route | Permission | Request and response |
| --- | --- | --- |
| `GET /ar/aging` | Either `billing.read` or `reports.financial` | Optional `bucket` (`0-30`, `31-60`, `61-90`, `91+`) and `collections_only` (`true` or `false`); returns 200 JSON. |
| `GET /ar/clients/:clientId/statement.pdf` | Either `billing.read` or `reports.financial` | Downloads `account-statement-YYYY-MM-DD.pdf` (200). |
| `POST /ar/clients/:clientId/statement/email` | `billing.write` | No body fields. Sends the PDF to the stored primary client email; returns `{"sent":true}` (201) on SMTP acceptance. Invalid or missing address returns 400; unconfigured or failed SMTP returns 503. |
| `GET /ar/clients/:clientId/collections` | `billing.read` | Returns the latest-first follow-up log (200). |
| `POST /ar/clients/:clientId/collections` | `billing.write` | Send `channel` (`phone`, `email`, `letter`, or `note`), `outcome` (up to 120 characters), `note` (up to 2,000), and optional nullable `next_follow_up_on` (`YYYY-MM-DD`). Returns the new entry (201). |
| `PATCH /ar/clients/:clientId/collections-flag` | `billing.write` | Send `{"collections_flag":true}` or `{"collections_flag":false}`; returns the resulting flag (200). |
| `GET /ar/late-fee-policy`, `PUT /ar/late-fee-policy` | GET: `billing.read`; PUT: `billing.write` | Read or save location settings: `enabled`, `grace_days` (0–365), `fee_type` (`flat` or `percent`), `flat_fee_minor`, and `monthly_interest_bps`. |
| `GET /ar/clients/:clientId/payment-plans`, `POST /ar/clients/:clientId/payment-plans` | GET: `billing.read`; POST: `billing.write` | List plans and installments, or create a plan with `total_minor`, `installment_count` (2–60), `start_date`, and optional `invoice_id`, `title`, `cadence` (`weekly`, `biweekly`, or `monthly`), and `notes`. |
| `POST /ar/payment-plans/:planId/installments/:installmentId/pay`, `PATCH /ar/payment-plans/:planId/cancel` | `billing.write` | Record `amount_minor` and optional `payment_reference` on an active plan, or cancel an active plan without removing payment history. Both return the updated plan. |
| `GET /ar/clients/:clientId/late-fees`, `POST /ar/clients/:clientId/late-fees` | GET: `billing.read`; POST: `billing.write` | List fees or assess one against an optional `invoice_id`. Send both `amount_minor` and `fee_type` for a custom fee, or omit both to use the policy. Optional `reason`. |
| `POST /ar/late-fees/:feeId/pay`, `POST /ar/late-fees/:feeId/waive` | `billing.write` | Mark an assessed fee paid or waive it with a nonblank `reason`. Returns the updated fee. |

Aging returns `as_of_date`, `currency`, `buckets_minor`, `total_due_minor`, and `clients`. The bucket totals are strings in minor units, ordered youngest to oldest. Filters apply to the client list only. Each client includes contact details, its full aging totals, `open_invoices`, `open_invoice_count`, `available_credit_minor`, `collections_flag`, `last_statement_on`, and `next_follow_up_on`. Each open invoice includes its posting date (`posted_on`), `balance_due_minor`, and zero-based `bucket`.

Follow-up entries include `id`, `actor_id`, `actor_name`, the submitted values, and `recorded_at`. Statement downloads, accepted emails, new follow-ups, and actual flag changes respectively record `ar.statement_generated`, `ar.statement_emailed`, `ar.follow_up_logged`, and `ar.collections_flag_updated`.

Each aging client also includes `active_plan_count`, `next_installment_due_on`, and `late_fees_due_minor`. Installment and fee payments are recorded separately from invoice payments. A non-waived fee linked to the same invoice in the same billing month prevents another assessment (409).

## Other route groups

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `PATCH /auth/preferences`, `POST /auth/logout`, `POST /auth/password` |
| Staff access and audit | See [Staff identity, audit, and localization](#staff-identity-audit-and-localization) |
| Client portal | See [Client portal](#client-portal) and [Staff portal request queues](#staff-portal-request-queues) |
| Workspace search | [`GET /search?q=…`](#workspace-search) |
| Registry | See [Clients, households, and patient lifecycle](#clients-households-and-patient-lifecycle) and [species and breeds](#species-and-breeds) |
| Clinic and scheduling | See [Clinic settings](#clinic-settings), [appointments and procedure reminders](#appointments-and-procedure-reminders), [waitlist](#waitlist-and-offers), [emergency triage](#emergency-triage), and [attendance](#attendance-policy-and-events) |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events, and `GET /board/on-site` for physical locations and on-site patients |
| Staff roster and credentials | See [Credentials and skills](#staff-credentials-and-skills), [roster requests](#staff-shifts-time-off-and-swaps), [rotations and coverage](#staff-rotations-and-coverage-rules), [on-call and personal roster](#on-call-rota-and-personal-roster), and [time clock](#time-clock-and-payroll) |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda), [one-step visit actions](#one-step-visit-actions), [clinical alerts](#clinical-alerts), [dental and anesthesia](#dental-and-anesthesia), [prescriptions](#prescriptions), [clinical documents](#clinical-documents), [staff tasks](#staff-tasks), [chart and record export](#chart-and-record-export), [lab orders and results](#lab-orders-and-results), and [clinical attachments](#clinical-attachments) |
| Controlled drugs | See [controlled-drug log](#controlled-drug-log) |
| Vaccination history | `GET /patients/:patientId/chart` includes `vaccinations` and open `recalls`; `GET /patients/:patientId/chart/timeline` includes vaccine and open recall entries (filter by `kind=vaccine` or `kind=recall`) |
| Vaccinations | `GET /patients/:patientId/vaccines` lists records; `POST /patients/:patientId/vaccines` records a vaccination |
| Certificates | `POST /patients/:patientId/vaccines/:vaccineId/sign` signs the record; `GET /patients/:patientId/vaccines/:vaccineId/certificate.pdf` downloads the signed PDF (409 before signing) |
| Recall rules | `GET /recall-rules`, `GET /recall-rules/catalog-items`, `POST /recall-rules`, `PUT /recall-rules/:ruleId` |
| Patient recalls | `GET /recalls` (optional `patient_id`, `status`, `due_within_days`), `POST /patients/:patientId/recalls` (title and due date), `PATCH /recalls/:recallId` (complete or dismiss an open recall) |
| Recall notices | `POST /recalls/process` processes due email/SMS notices and returns counts for `sent`, `failed`, and `suppressed`; `GET /recalls/postcards.csv` downloads a CSV **and marks the rows exported**, once per recall and stage |
| Inpatient and TV board | See [Inpatient admissions, treatments, and wall view](#inpatient-admissions-treatments-and-wall-view) |
| Boarding and grooming | See [Boarding and kennel matching](#boarding-and-kennel-matching) and [Grooming](#grooming) |
| Price catalog | See [Price catalog and fees](#price-catalog-and-fees) |
| Clinical orders and charge reconciliation | See [Prospective clinical orders and charge reconciliation](#prospective-clinical-orders-and-charge-reconciliation) |
| Checkout | `GET /appointments/:appointmentId/checkout?include=account`, `POST /appointments/:appointmentId/checkout`; see [Missed charges and checkout](#missed-charges-and-checkout) |
| Client accounts | `GET /clients/:clientId/account`, `POST /clients/:clientId/deposits`, `PUT /clients/:clientId/tax-exemption` |
| Invoice ledger | `POST /invoices/:invoiceId/payments`, `POST /invoices/:invoiceId/refunds`, `POST /invoices/:invoiceId/credit-notes`, `POST /invoices/:invoiceId/void` |
| Reconciliation | `GET /billing/reconciliation?date=YYYY-MM-DD`, `POST /billing/reconciliation` |
| Financial reports | See [Revenue by provider](#revenue-by-provider) |
| Inventory and billing stock | See [Inventory, catalog, and stock usage](#inventory-catalog-and-stock-usage) and [Vendors, reordering, and purchase orders](#vendors-reordering-and-purchase-orders) |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

## Staff identity, audit, and localization

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /auth/sessions`, `POST /auth/sessions/revoke-others` | Signed-in staff | List your active sessions, or revoke all other sessions and return `{revoked}` without revoking the current one. |
| `GET /auth/token-info`, `POST /auth/complete-token` | Public; valid one-time token | Inspect `?token=…` for purpose and expiry, or send `token` and a new `password` to complete an invitation or recovery and end existing sessions. |
| `PUT /staff/:staffId/grants` | Admin with `staff.manage` | Replace a non-Admin's location-scoped grants. Send `{grants: [{permission, effect, reason}]}`, or an empty list to clear them. |
| `POST /staff/:staffId/tokens` | `staff.manage`; non-Admins must hold all target permissions and cannot manage Admins | Send `purpose: "invite"` for an inactive account or `"recovery"` for an active account. Returns a private 24-hour link and token; keep both out of logs. |
| `POST /staff/:staffId/sessions/revoke` | Same as staff token creation | Revoke the target's sessions and return `{revoked}`. |
| `GET /audit`, `GET /audit/export` | `audit.read` for list; `audit.export` for CSV | Filter by `action`, `actor_id`, `outcome`, `subject_id`, `from`, `to`, or `q`. The list returns `{total, items}` and accepts `limit` and `offset`. |
| `GET /clinic/localization`, `PUT /clinic/localization` | `branding.manage` | Read or save the location's `locale`, `currency` (ISO code with two decimal places), `time_zone` (IANA), `date_format`, `time_format`, and `weight_unit`. |
| `GET /branding`, `PUT /branding` | GET: public; PUT: `branding.manage` | Read or update clinic branding. PUT returns 400 if any checked text/background color pair is below the WCAG AA minimum of 4.5:1. |

## Client portal

The portal is independent of staff authentication. Protected portal routes require the `ovc_portal_session` HttpOnly, SameSite=Lax cookie scoped to `/api/v1/portal`; HTTPS sets Secure. A staff `ovc_session` cookie is not a substitute. The API scopes records to the verified household and clinic location, and rechecks contact eligibility when validating the session.

| Method and path | Request and response |
| --- | --- |
| `POST /portal/magic-link` | Public. Send `{email}`. Returns `{ok: true}` for a valid email syntax, without reporting whether the address is eligible. An eligible, unambiguous address can receive a single-use link valid for 30 minutes. Local development may also return `dev_token` and `dev_url`. |
| `POST /portal/verify` | Public. Send `{token}` from the link. Returns a session summary and sets the eight-hour portal cookie. Expired, used or invalidated links return 401. |
| `GET /portal/me`, `POST /portal/logout` | GET returns the current session summary. POST revokes the current portal session if present, clears the portal cookie, and returns `{ok: true}` without signing out staff. |
| `GET /portal/summary` | Returns session and `clinic` details (`currency`, `time_zone`, `locale`, `date_format`, `time_format`, and local `today`), `client`, `pets`, `appointment_types`, `appointments` (including `patients`, `is_telemedicine`, and `video_link`), `vaccinations`, `invoices`, `receipts`, `balance_due_minor`, `prescriptions`, `refill_requests`, and `appointment_requests`. |
| `GET /portal/patients/:patientId/vaccines/:vaccineId/certificate.pdf` | Downloads a signed certificate available to this household. An unavailable certificate returns 404, including a certificate signed before an ownership transfer. |
| `POST /portal/appointment-requests` | Send `patient_id`, `appointment_type` (active type ID), `preferred_date` (clinic-local today or later), and `reason`. Optional: `preferred_window` (`any`, `morning`, or `afternoon`) and `notes`. Returns a pending `{id, status}`, not a booking. |
| `POST /portal/refill-requests` | Send `prescription_id` and optional `notes`. Returns pending `{id, status}`. A deceased pet, exhausted refills, or an existing pending request returns 409. |
| `POST /portal/appointment-requests/:id/cancel`, `POST /portal/refill-requests/:id/cancel` | Cancels a pending request for the household and returns `{id, status}`. A request that is no longer pending returns 409. |
| `GET /portal/messages`, `POST /portal/messages` | Lists household messages or sends a message with `body` (up to 4,000 characters) and optional `patient_id` from the household. |
| `GET /portal/patients/:patientId/attachments`, `POST /portal/patients/:patientId/attachments` | Lists the household's own upload metadata or uploads a file for a pet in the household. Send the file fields in [Clinical attachments](#clinical-attachments), without links to a visit, appointment, or lab order. |

The client's primary and additional account emails qualify, as does a household member's email with the **Primary contact** role. The same email on multiple active client accounts cannot be used to request a link. See [Client portal](Client-Portal) for user steps and [SMTP configuration](Admin-Deployment#configure-email-smtp) for delivery settings.

## Stripe Checkout and text-to-pay

Optional BYO Stripe Checkout (`database/071_stripe_checkout.sql`) is disabled by default until `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_CHECKOUT_ORIGIN` (or `PORTAL_ORIGIN` / `APPOINTMENT_MESSAGE_ORIGIN`) are set, or `STRIPE_MOCK_MODE=true` is enabled on a disposable local demo/test database. OpenVetClinic never stores raw card numbers or security codes.

| Method and path | Auth / permission | Behavior |
| --- | --- | --- |
| `GET /portal/payment-methods` | Portal session | Returns `{ online_payments: { configured, mode }, saved_payment_methods }` for the household in the active Stripe mode (`live` or `mock`, separated by `livemode`). |
| `POST /portal/invoices/:invoiceId/checkout` | Portal session | Creates or reuses an open 31-minute Stripe Checkout `payment` session for an unpaid household invoice (balance > 0 and <= 99,999,999 minor units) and returns `{ checkout_url }`. |
| `POST /portal/payment-methods/setup` | Portal session | Creates a Stripe Checkout `setup` session to save a tokenized card for the household and returns `{ checkout_url }`. |
| `DELETE /portal/payment-methods/:id` | Portal session | Detaches a saved card in Stripe (in live mode) and marks it `detached`, reassigning the default card if needed. |
| `POST /portal/stripe/mock/:id/complete` | Portal session (`STRIPE_MOCK_MODE=true` only) | Completes a local demo Checkout `payment` or `setup` session without calling Stripe. |
| `GET /payments/invoices/:invoiceId/text-to-pay` | `billing.read` or `billing.write` | Lists generated text-to-pay links for the invoice (`id`, `amount_minor`, `currency`, `channel`, `expires_at`, `paid_at`, `revoked_at`, `created_at`) and `online_payments` status. |
| `POST /payments/invoices/:invoiceId/text-to-pay` | `billing.write` | Generates a 24-hour expiring tokenized link (`/#pay/<token>`, stored as a SHA-256 `token_hash`) for an open invoice and returns the link metadata and `url` for staff to copy manually into SMS. |
| `POST /payments/text-to-pay/:linkId/revoke` | `billing.write` | Revokes an unpaid link and expires any open Stripe Checkout session linked to it. |
| `GET /pay/:token` | Public | Returns clinic branding, `invoice_number`, `amount_minor`, `currency`, `expires_at`, `status` (`open`, `paid`, `closed`, `changed`, `expiring`), and `online_payments` without exposing household details or saved cards. Revoked or expired unpaid links return 410. |
| `POST /pay/:token/checkout` | Public | Creates or reuses a Stripe Checkout `payment` session for an active, unchanged text-to-pay link (without attaching a household Stripe customer or saved cards) and returns `{ checkout_url }`. |
| `POST /pay/:token/mock/:id/complete` | Public (`STRIPE_MOCK_MODE=true` only) | Completes a local demo text-to-pay Checkout session. |
| `POST /webhooks/stripe` | Public (signed JSON) | Exempt from same-origin CSRF checks; requires unmodified raw `application/json` body and verifies `Stripe-Signature` HMAC-SHA256 (`v1=`) with 5-minute (300 s) replay tolerance using constant-time comparison. Idempotently reconciles `checkout.session.completed` and `checkout.session.expired` via `billing.stripe_webhook_event`, recording `card_not_present` payments (or crediting overpayments/voided-invoice payments to `billing.deposit`) and saving tokenized card descriptors from `setup_intents`. |

Stripe audit events: `stripe.payment_method_saved`, `stripe.payment_method_detached`, `stripe.payment_link_created`, `stripe.payment_link_revoked`, and `deposit.recorded` (when excess or voided-invoice payment is credited as a deposit).

## Staff portal request queues

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /portal-requests/appointments` | `appointments.read` | Lists pending appointment requests with matching upcoming bookings that are not linked to a different request. |
| `POST /portal-requests/appointments/:id/decide` | `appointments.book` | Send `status: "scheduled"` with a matching `appointment_id`, or `status: "declined"` without one. Optional `review_notes`. Records an audited decision; it does not create an appointment. |
| `GET /refill-requests?status=pending` | `clinical.read` | Lists location refill requests, with prescription, client and patient details, remaining refills, and available decision fields. The filter defaults to `pending`; also accepts `approved`, `denied`, `cancelled`, and `all`. |
| `POST /refill-requests/:id/approve`, `POST /refill-requests/:id/deny` | `clinical.sign` | Send `decision_notes` (optional on approval, required on denial). Returns the updated request decision and records an audit event. Approval validates the living patient, current household and allowance, then reserves one authorized refill. It does not dispense medication. |
| `GET /clients/:clientId/portal-messages`, `POST /clients/:clientId/portal-messages` | GET: `clinical.read`; POST: `clinical.write` | List household messages or post a staff reply with `body` and optional `patient_id`. |

Stale decisions, mismatched or already linked appointment bookings, and approvals with no remaining refills return 409.

## Clinic settings

Read with any of `appointments.read`, `schedules.read`, or `branding.manage`. All writes require either `branding.manage` or `schedules.manage` and are audited. Hours, closures, rooms and equipment are location-scoped. Appointment types are tenant-scoped; required equipment and online provider allowlists are location-scoped.

| Method and path | Request and response |
| --- | --- |
| `GET /clinic-settings` | Returns `{ hours, closures, resources, appointment_types, online_staff }`, including inactive resources and types. |
| `PUT /clinic-settings/hours` | Send `{ hours }` with all seven weekdays once each: `weekday` (0 = Sunday), `is_closed`, `open_time`, and `close_time` (`HH:mm`, clinic-local). If open, the closing time must be later than the opening time. Returns the saved `{ hours }`. |
| `POST /clinic-settings/closures` | Send `closure_date`, `reason`, and optional `all_day` (defaults to true). For a partial day, send `all_day: false` with local `start_time` and `end_time`. Returns the closure with `flagged_appointments` (overlapping booked or confirmed visits, with `id` and updated `version`). |
| `DELETE /clinic-settings/closures/:id` | Removes the closure; returns `{ deleted: true }`. |
| `POST /clinic-settings/resources`, `PATCH /clinic-settings/resources/:id` | Create with `name`, `kind` (`room` or `equipment`), and optional `category`, `active`, `notes`. PATCH accepts only the fields to change. Returns the saved resource. Use `active: false` to retire it; an assigned resource cannot change kind. |
| `POST /clinic-settings/appointment-types`, `PATCH /clinic-settings/appointment-types/:id` | Create with `id`, `name`, and `duration_minutes` (5–480). Optional fields: `provider_role` (`veterinarian` or `technician`), `requires_technician`, `color` (`#RRGGBB`), `is_procedure`, nullable `required_room_category`, `required_equipment_ids` (active equipment IDs), and `active`. PATCH accepts only the fields to change and does not change the ID. Both return the saved type. |

Appointment type writes accept `eligible_provider_ids` (up to 100 active staff IDs) for primary and assisting staff. An empty list adds no restriction beyond role and availability rules. Writes also accept `is_telemedicine`, `online_bookable`, `online_allow_new_clients`, `online_lead_time_hours` (0–168), `online_max_days_ahead` (1–180), `online_deposit_cents` (nonnegative integer cents), and `online_provider_ids`. The online list is an additional primary-provider filter; leaving it empty does not bypass general eligibility.

## Appointments and procedure reminders

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /clinic` | Signed-in staff | The appointment `types` list includes `is_procedure`, `required_room_category`, and `required_equipment_ids`. |
| `GET /appointments` | `appointments.read` | Use `date=YYYY-MM-DD` or both `from` and `to` (inclusive clinic-local dates, at most 14 days). Without a date or range, defaults to today. Optionally filter by `provider_id` or `role` (`veterinarian` or `technician`). Use `patient_id` instead to list that patient's future booked or confirmed visits, including waitlist candidates. |
| `GET /appointments/:appointmentId` | Any of `appointments.read`, `clinical.read`, `billing.read`, `billing.write`, `estimate.read` | Full scheduling fields are returned with appointment or clinical read access. The billing- and estimate-only response is limited. |
| `POST /appointments`, `PATCH /appointments/:appointmentId` | `appointments.book` | Book or reschedule with a primary pet and up to nine `additional_patient_ids` from the same client. Accepts `video_link` (HTTPS) for a telemedicine type and the procedure fields below for procedure types. PATCH requires the current `version`. |
| `POST /appointments/check-conflicts` | `appointments.book` | Read-only booking or rescheduling preflight with the JSON body described below. Returns 200 with `{conflicts: [{message, overridable}]}`; the array is empty if no conflict is found. |
| `POST /appointments/series` | `appointments.book` | Send the usual booking fields, including any `additional_patient_ids`, plus `frequency` (`daily`, `weekly`, `biweekly`, or `monthly`) and `occurrences` (2–52, including the first visit). The start must be in the future. Returns the series and appointments; conflicts roll back the entire series. |
| `GET /appointments/series/:seriesId` | `appointments.read` | Returns the series with its appointments in occurrence order. |
| `POST /appointments/series/:seriesId/cancel` | `appointments.status` | Accepts an optional `reason`. Cancels only future booked or confirmed visits without an active inpatient admission; returns the series status and `cancelled_count`. Each canceled appointment also runs reminder, attendance, and waitlist handling. |
| `POST /appointments/:appointmentId/resolve-review` | `appointments.book` | Send the current `version`. Audits and clears the review flag without moving the appointment; returns `id`, `status`, the new `version`, and `needs_scheduling_review`. |
| `POST /appointments/:appointmentId/status` | `appointments.status`; also `billing.override` for `waive_fee: true` | A qualifying `no_show` or `cancelled` transition records attendance. A cancellation requires a `reason` and can offer the opened slot to the waitlist. |
| `GET /appointments/:appointmentId/reminders` | `appointments.read` | Message history can include `pre_op` and `fasting` kinds. |
| `GET /board/on-site` | `appointments.read` | Returns `{locations, patients}` for current on-site appointments, boarding stays, and inpatient admissions. |
| `PATCH /appointments/:appointmentId/location` | `appointments.status` | Set `physical_location` to an active location name or `null` to clear the assignment. The appointment must be on-site. |
| `POST /appointments/:appointmentId/status/undo` | `appointments.status` | Send the current `version` to undo your last eligible status move within 20 seconds. Returns the restored status and new version, or 409 if no longer available. |
| `GET /reminder-settings`, `PUT /reminder-settings/:typeId` | `reminders.manage` | Reads or saves per-type rules. The list identifies procedure types with `is_procedure`. In addition to the existing rule fields, accept `pre_op_email`, `pre_op_sms`, `pre_op_lead_minutes`, `pre_op_template`, and the corresponding `fasting_*` fields. Each lead time is 1–10,080 minutes and each template is at most 320 characters. |

Queued check-ins replay through `POST /appointments/:appointmentId/status` with `status: "checked_in"`, the cached `version`, the recorded arrival time as `arrived_at`, and `acknowledge_future` when the user confirmed an early arrival. After a 409, the browser reads `GET /appointments/:appointmentId` and reconciles a visit when `has_visit` is true and the appointment is neither cancelled nor a no-show. The API does not expose a separate offline queue route. See [Offline schedule and check-in](Offline-Check-In).

Booking, recurring booking, and rescheduling accept optional `duration_minutes` (integer 5–480), `room_id`, `equipment_ids` (up to 100), and `override_reason` (up to 300 characters). The duration defaults to the appointment type when booking and the existing visit duration when rescheduling. When no room is specified for a required category, the API picks an available matching room. Required equipment is added to the selection; on PATCH, omitted equipment retains existing assignments. Full appointment reads include `room_id`, `room_name`, `room_category`, and `equipment` (objects with `id`, `name`, and `category`).

For a new-booking preflight, send `patient_id`, `provider_id`, `type_id`, `date` (`YYYY-MM-DD`), and `time` (`HH:mm`, clinic local). For rescheduling, send `exclude_appointment_id` (the appointment being moved), `date`, `time`, and optionally its current `version` or a different `provider_id`. Both forms accept optional `technician_id`, `additional_patient_ids`, and the optional duration and resource selections above; neither needs a reason or override reason. The check does not write an appointment, hold the slot, or extend the staff session. Invalid input can return 400. Hard conflicts are reported as non-overridable warnings in the 200 response; shift conflicts are overridable, and hours and closure warnings are overridable only with `schedules.manage`.

The booking and rescheduling writes recheck availability. An hours or closure conflict returns 409 unless the caller also has `schedules.manage` and supplies a nonempty audited `override_reason`. Staff shift conflicts can use an audited reason without that extra permission. Patient, staff, room, and equipment double-bookings return 409 even with a reason.

Procedure writes accept `drop_off_time` and `pick_up_time` as clinic-local times on the appointment date, `pre_op_instructions` (up to 2,000 characters), and `fasting_hours` (integer 1–72). Drop-off cannot follow the start and pick-up cannot precede the end. Full appointment reads, including `GET /board`, include the stored `drop_off_at` and `pick_up_at` timestamps, local time fields, instructions, fasting hours, and any `series_id` and `occurrence_index`. See [Schedule](Schedule#procedure-windows-and-messages) for template tokens and delivery rules.

## Client outreach

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `POST /appointment-messages/twilio/inbound` | No session; valid Twilio signature required | Accept an inbound SMS for the configured number, deduplicate by provider message ID, and add it to the inbox. STOP blocks the number and clears reminder and marketing SMS consent for matching primary numbers; START only removes the block. |
| `GET /sms-inbox/threads`, `GET /sms-inbox/threads/:id`, `GET /sms-inbox/staff` | `clients.write` | List threads (filter by `status`, `assigned_staff_id`, or `q`), read a thread and its messages (marks read unless `markRead=false`), or list staff for assignment. |
| `POST /sms-inbox/threads`, `PATCH /sms-inbox/threads/:id` | `clients.write` | Start a thread with `client_id` and optional `patient_id`, or change links, assignment, or thread status. |
| `POST /sms-inbox/threads/:id/messages` | `clients.write` | Submit a reply with `body`. Closed threads, blocked numbers, and ineligible linked clients or pets return 409. |
| `GET /sms-inbox/templates`, `POST /sms-inbox/templates`, `PATCH /sms-inbox/templates/:id`, `DELETE /sms-inbox/templates/:id` | `clients.write` | List, create, edit, or delete reply templates. |
| `GET /surveys/settings`, `PUT /surveys/settings` | Read: `appointments.book`; write: `reminders.manage` | Read or update invitation text, enabled state, HTTPS review URL, and minimum review rating. |
| `GET /surveys`, `GET /surveys/encounters`, `GET /surveys/summary` | `appointments.book` | List survey history, search checked-out appointments, or read clinic feedback metrics. |
| `POST /surveys`, `POST /surveys/:id/revoke` | `appointments.book` | Create a survey for exactly one `appointment_id` or `visit_id`, with optional `channel` (`link`, `email`, or `sms`) and `expires_hours` (1–720), or revoke an active link. |
| `GET /surveys/:token`, `POST /surveys/:token` | No session; valid signed link required | Render the form or accept one submission with `rating`, optional `nps_score` and `comment`. Unavailable links return 404; invalid form fields return 400 without consuming the link. |
| `POST /marketing/preview`, `POST /marketing/campaigns` | `reminders.manage` | Preview counts or create a draft for an email or SMS `channel`. `segment_filter` accepts `species`, `has_open_recall`, `visited_within_days`, and `not_visited_in_days`. A draft also includes `name`, `body`, and an email `subject`. |
| `GET /marketing/campaigns`, `GET /marketing/campaigns/:id`, `POST /marketing/campaigns/:id/send` | `reminders.manage` | List campaigns, view campaign and recipient outcomes, or send/resume a campaign. Record and skip previous outcomes on resume; recheck remaining recipients before delivery. |
| `GET /marketing/unsubscribe/:token`, `POST /marketing/unsubscribe/:token` | No session; valid signed link required | Display confirmation, then disable marketing email only on submit. |

Client create and update accept separate `marketing_email` and `marketing_sms` consent fields; see [Clients, households, and patient lifecycle](#clients-households-and-patient-lifecycle).

## Waitlist and offers

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /waitlist` | `appointments.read` | Lists waiting and offered entries and closed entries updated in the last 30 days, each with its latest offer when available. |
| `POST /waitlist` | `appointments.book` | Send `patient_id`, `type_id`, `earliest_date`, and `latest_date`. Optional fields: `preferred_provider_id`, `current_appointment_id`, `preferred_time_window` (`any`, `morning`, or `afternoon`), and `notes`. A linked appointment must be future, booked or confirmed, and match the patient, client, and type. It cannot have an active inpatient admission. |
| `POST /waitlist/:entryId/offer` | `appointments.book` | Send clinic-local `date` and `time`, `provider_id`, optional `technician_id`, and optional `channel` (`email` or `sms`). Queues a matching offer if the client has an eligible contact channel. |
| `POST /waitlist/offers/:offerId/accept` | `appointments.book` | Accepts a sent, unexpired offer if it is still available and applicable. Returns `booked_appointment_id` and the appointment. A linked booking keeps its ID. |
| `POST /waitlist/offers/:offerId/decline` | `appointments.book` | Declines a sent, unexpired offer and returns the entry to waiting. |
| `POST /waitlist/:entryId/cancel` | `appointments.book` | Cancels a waiting or offered entry and expires any queued or sent offer for it. |

Eligible future cancellations, including client manage-link cancellations, and successful moves to earlier slots through the waitlist can queue a new offer. The worker rechecks contact eligibility before delivery. Offers expire at the slot start or after 24 hours, whichever is earlier. Offers are not reservations. Acceptance rechecks clinic hours, closures, and availability of staff, rooms, and equipment without overrides, preserving the existing duration for a moved visit. A conflicting acceptance returns 409 without changing the linked appointment.

## Emergency triage

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /triage` | `appointments.read` | Open cases by default; pass `include_resolved=true` to include closed cases. Sorts by priority (`critical`, `urgent`, `stable`), then arrival. |
| `POST /triage` | `appointments.status` | Register a waiting case with `patient_id`, `priority`, `chief_complaint`, and optional `appointment_id`, `vitals_summary`, `triage_notes`, or `assigned_provider_id` (active veterinarian). |
| `PATCH /triage/:entryId` | `appointments.status` | Send the current `version` and the fields to update. `waiting` can become `in_treatment` or `left`; `in_treatment` can become `admitted`, `discharged`, or `left`. A stale version, resolved case, or invalid transition returns 409. |

Responses blank `vitals_summary` and `triage_notes` without `clinical.read`. The chief complaint is not hidden. The interactive board reads this queue separately from `GET /board`.

## Attendance policy and events

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /attendance/policy` | `appointments.read` | Returns the clinic-location policy, or defaults of 24 hours and zero fees. |
| `PUT /attendance/policy` | `reminders.manage` | Send `late_cancel_window_hours` (integer 0–168, 0 disables), `no_show_fee_cents`, and `late_cancel_fee_cents` (integers 0–2,147,483,647). |
| `GET /attendance/events` | `appointments.read` | Lists up to 200 recent events. Optionally filter by `client_id`. |
| `GET /attendance/clients/:clientId` | `appointments.read` | Returns `no_show_count`, `late_cancel_count`, `total_assessed_fee_cents`, and that client's location-scoped `events`. |
| `POST /attendance/events/:eventId/waive` | `appointments.status` and `billing.override` | Send a nonblank `reason` (up to 500 characters). Saves and audits the waiver. If the fee is not assessed, returns 409. |

Qualifying staff, series, and client-link cancellations use the same late-cancel policy. Each appointment has at most one event of each kind. Fee assessment and waiver update the attendance history, not the billing ledger.

## Staff credentials and skills

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /staff-credentials?staff_id=…` | Signed-in staff; `staff.read` for other staff | Returns `{credentials, skills}`. Omit `staff_id` for your own records, or all staff at the location with `staff.read`. Credential status uses a 60-day window. |
| `GET /staff-credentials/alerts?days=60` | Signed-in staff; `staff.read` for location-wide alerts | Returns `{alerts}` for active staff whose credentials have expired or expire within the window, inclusive of the last day. `days` defaults to 60 and accepts an integer from 0 to 3,650. Dates use clinic time. |
| `POST /staff-credentials` | `staff.manage` | Send `staff_id`, `title`, and `credential_type` (`license`, `dea`, `ce`, or `certification`). Optional fields: `credential_number`, `issuing_authority`, `issued_on`, `expires_on`, `notes`. If both dates are set, expiry cannot precede issue. |
| `PATCH /staff-credentials/:credentialId`, `DELETE /staff-credentials/:credentialId` | `staff.manage` | Update credential fields or remove the credential. DELETE returns `{deleted: true}`. |
| `PUT /staff-credentials/skills/:staffId` | `staff.manage` | Replaces the staff member's skill tags. Send `{skills: [...]}` (up to 50 entries of at most 60 characters); use an empty array to clear them. Returns the normalized, deduplicated list. |

## Staff shifts, time off, and swaps

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /staff-shifts` | `schedules.read` | Returns the roster and daily `coverage`: `doctors`, `technicians`, `kennel`, `skills`, `warnings`, and `rule_alerts` (`{rule_id, rule_name, message}`). Coverage is location-wide even when staff or role filters are applied. Pass `all_staff=true` to include all active roles in the staff list; the default list includes veterinarians, technicians, and kennel staff. |
| `GET /time-off-requests` | `schedules.read` | Returns `{requests}`: your own, or all at the location with `schedules.manage`. |
| `POST /time-off-requests` | `schedules.read`; `schedules.manage` to request for another staff member | Send `start_date` and `end_date` (inclusive, at most 366 days), optional clinic-local `start_time` and `end_time` (defaults 08:00–18:00), and optional `reason` and `staff_id` (defaults to you). |
| `POST /time-off-requests/:requestId/cancel` | `schedules.read` and requester or `schedules.manage` | Cancels a pending request. |
| `POST /time-off-requests/:requestId/decide` | `schedules.manage` | Send `decision` (`approved` or `denied`) and optional `review_note`. Approval creates daily time-off blocks and returns any `flagged_appointments`. |
| `GET /shift-swaps` | `schedules.read` | Returns `{requests}`: swaps you requested or were asked to cover, or all at the location with `schedules.manage`. |
| `POST /shift-swaps` | `schedules.read` | Send `requester_shift_id`, `target_staff_id`, and optional `target_shift_id` and `reason`. Omit the target shift for a one-way handoff or specify it for a two-way swap. Shifts must be working or on-call shifts assigned to the respective staff. |
| `POST /shift-swaps/:swapId/cancel` | `schedules.read` and requester or `schedules.manage` | Cancels a pending request. |
| `POST /shift-swaps/:swapId/decide` | `schedules.manage` | Send `decision` (`approved` or `denied`) and optional `review_note`. Approval reassigns the shifts and returns any `flagged_appointments`. |

Time-off and swap decisions apply only to pending requests. Conflicting approvals return 409 without making partial roster changes. Swap approval checks ownership, the originally requested date and hours, approved time off, and working-shift overlap.

## Staff rotations and coverage rules

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /staff-rotations` | `schedules.read` | Returns `{templates}` with slots, including inactive templates. |
| `POST /staff-rotations` | `schedules.manage` | Creates a template. Send `name`, `cycle_weeks` (1–8), and `slots`; `notes` and `active` are optional. Each slot requires `week_index` (zero-based within the cycle), `weekday` (0=Monday, 6=Sunday), and clinic-local `start_time` and `end_time` on the same day. Optional `kind` is `shift` (default) or `on_call`; optional `notes` overrides the template notes when nonempty. |
| `PATCH /staff-rotations/:id`, `DELETE /staff-rotations/:id` | `schedules.manage` | Update template fields or delete the template. Sending `slots` replaces the slot list. Existing shifts are not rewritten. |
| `POST /staff-rotations/:id/apply` | `schedules.manage` | Send `staff_id`, `start_date`, and `weeks` (1–12). Applies the active template in repeating seven-day periods, skipping overlaps with working shifts, on-call blocks, or time off. Returns `{created, skipped, flagged_appointments}`. |
| `GET /coverage-rules` | `schedules.read` | Returns `{rules}`, including inactive rules. |
| `POST /coverage-rules` | `schedules.manage` | Send `name` and `weekdays` (0=Monday, 6=Sunday). Optional fields: `min_doctors`, `min_technicians`, `min_kennel` (nonnegative integers), `skill_requirements` (entries of `{skill, min_count}` with a positive minimum), and `active` (defaults to true). |
| `PATCH /coverage-rules/:id`, `DELETE /coverage-rules/:id` | `schedules.manage` | Update supplied rule fields or delete the rule. |

## On-call rota and personal roster

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /on-call-rota` | `schedules.read` | Returns `{start, end, today, rotations, assignments}`. Assignments include tier, staff and shift IDs, escalation notes, acknowledgement, and any availability warning. |
| `POST /on-call-rota/rotations` | `schedules.manage` | Send `name`, `tier` (`primary` or `backup`), ordered distinct `staff_ids`, same-day `start_time` and `end_time`, and `rotation_days` (1–14 per member); `notes` and `active` are optional. |
| `DELETE /on-call-rota/rotations/:id` | `schedules.manage` | Deletes the rotation without deleting duties already generated. |
| `POST /on-call-rota/rotations/:id/generate` | `schedules.manage` | Send inclusive `start_date` and `end_date` (up to 93 days). Starts with the first rotation member and skips already generated dates and overlaps. Returns `{assignments, created, skipped, flagged_appointments}`. |
| `POST /on-call-rota/assignments` | `schedules.manage` | Send `staff_id`, `shift_date`, `tier`, same-day `start_time` and `end_time`, and optional `escalation_notes`. Creates a duty and its on-call shift; an overlap returns 409. |
| `PATCH /on-call-rota/assignments/:id/reassign` | `schedules.manage` | Send a different `staff_id` and optional `escalation_notes` (omit to keep the notes). Transfers the backing shift, clears the acknowledgement, notifies both staff members, and returns the updated assignment and `flagged_appointments`. Conflicts return 409. |
| `POST /on-call-rota/assignments/:id/acknowledge` | Signed-in assignee; no `schedules.read` required | Acknowledges the duty and returns the assignment. Repeated acknowledgement returns the existing acknowledgement; other staff receive 403. |
| `GET /my-roster` | Signed-in staff, for self; no `schedules.read` required | Full path: `GET /api/v1/my-roster`. Returns `{start, end, today, shifts, assignments, notifications, unread_count}`. The date range filters shifts and duties, not notifications. |
| `POST /my-roster/notifications/:id/read` | Signed-in staff, own notice only | Marks one notification read and returns `{id, read_at}`. |
| `POST /my-roster/notifications/read-all` | Signed-in staff, own notices only | Marks all the caller's notifications read and returns `{unread_count: 0}`. |

The on-call and personal roster reads accept optional `start` and `end` dates (`YYYY-MM-DD`) for an inclusive range of at most 93 days. They default to clinic-local today through 14 days after the start. Notice and acknowledgement writes do not require a request body. See [Staff roster](Schedule#staff-roster) for the workspace flow.

## Time clock and payroll

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /time-clock` | Signed-in staff; `schedules.manage`, `staff.manage`, or `reports.financial` to view other staff | Returns `{entries, active}`. Optional `start` and `end` filter by inclusive clinic-local clock-in date; authorized readers can use `all=true` or `staff_id`. `active` always describes the caller's open entry (or null). |
| `POST /time-clock/clock-in` | Signed-in staff, for self | Starts a time entry; optionally send `notes` up to 500 characters. An existing open entry returns 409. |
| `POST /time-clock/break-start`, `POST /time-clock/break-end`, `POST /time-clock/clock-out` | Signed-in staff, for self | Update the caller's open entry. Clocking out ends any active break and records its elapsed time. An action that does not match the current clock state returns 400. |
| `GET /time-clock/export?start=YYYY-MM-DD&end=YYYY-MM-DD` | `schedules.manage`, `staff.manage`, or both `reports.financial` and `reports.export` | Downloads an audited payroll CSV of closed time entries for the location, filtered by inclusive clinic-local clock-in date. Returns staff name, role, work date, UTC clock timestamps, break minutes, net hours, and notes. Both date bounds are required. |

## Staff appearance preferences

`POST /auth/login` and `GET /auth/me` include `user.themePreference` (`light` or `dark`; default `light`). Send `PATCH /auth/preferences` with `{"themePreference":"dark"}` or `{"themePreference":"light"}` to update the signed-in staff account. The response echoes the saved preference as `{"themePreference":"dark"}` or `{"themePreference":"light"}`. Invalid values, missing values, and extra fields return 400. This endpoint does not change clinic branding.

## Workspace search

`GET /search?q=…` requires a session. The optional `q` is trimmed and limited to 100 characters; longer terms return 400. Omitted or blank queries return `{"clients":[],"pets":[],"invoices":[]}`. Each array contains at most eight matches; an unavailable category returns an empty array. Text matches are case-insensitive literal substrings, and phone searches compare digits, ignoring common phone punctuation.

| Results | Permission and matched fields | Fields returned |
| --- | --- | --- |
| `clients` | `clients.read`: primary name, email and phone, additional emails and phones, tags, and household member name, email and phone | `id`, `name`, `phone`, `email` |
| `pets` | `clients.read` plus the Accounting restriction below: pet name, microchip, rabies tag, or current owner name | `id`, `client_id`, `name`, `species`, `microchip`, `rabies_tag`, `client_name` |
| `invoices` | `billing.read`: exact invoice number (optional leading `#`) or UUID, or billed client or pet name from the linked appointment. Invoices are scoped to the clinic location. | `id`, `appointment_id`, `invoice_number`, `client_name`, `pet_name`, `currency`, `total_minor`, `status` |

Accounting staff without any of `appointments.book`, `appointments.read`, `clinical.read`, `boarding.read`, or `clients.write` are limited to billing contacts: client matching uses only the primary name, email and phone, `pets` is empty, and invoice matches exclude pet-name searching and return `pet_name: null`.

## Clients, households, and patient lifecycle

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /clients?q=…&tag=…&client=…` | `clients.read` | All filters are optional. `q` searches client and household contacts, patient name or microchip, and tags. With `billing.read`, an exact invoice number (optional leading `#`) also matches the billed client at the clinic location and ranks that match first. `tag` is an exact lowercase match after normalization; `client` restricts results to a client UUID. Returns up to 100 clients with profile fields, `household` and `patients` arrays, and client `version`. |
| `POST /clients`, `PUT /clients/:clientId` | `clients.write` | Create or update the profile described below. PUT requires the current `version`; a stale version returns 409. Both return the saved client and profile. |
| `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` | `clients.write` | Create or update demographics (including required `name` and `species`) and lifecycle fields. Returns the saved patient. |
| `POST /clients/:clientId/merge` | `clients.write` **and** `billing.override` | The path identifies the source client. Send `target_id` (the client to keep) and `reason`; returns `source_id` and `target_id`. |
| `POST /clients/:clientId/patients/:patientId/merge` | `clients.write` | The path identifies the source patient. Send `target_id` (the patient to keep) and `reason`; returns `source_id` and `target_id`. Both patients must belong to the path client. |
| `POST /clients/:clientId/patients/:patientId/transfer` | `clients.write` | Send `target_id` (new client ID) and `reason`. Returns `id` (unchanged patient ID), `client_id` (new owner), and `status: "transferred"`. |
| `GET /clients/:clientId/patients/:patientId/history` | `clients.write` | Use the current client ID. Returns `ownership` entries (`id`, `from_client_name`, `to_client_name`, `reason`, `occurred_at`) and `sympathy_cards` entries (`id`, `method`, `message`, `occurred_at`), newest first. |
| `POST /clients/:clientId/patients/:patientId/sympathy-cards` | `clients.write` | Send `method` (`logged` or `email`) and a nonblank `message` of up to 1,500 characters. Returns `id`, `method`, and `message`. Requires a deceased patient; email also requires an opted-in primary email and SMTP on the API. Unconfigured or unconfirmed delivery returns 503. |

Client writes require `name` and accept primary `phone` and `email`. The optional profile fields are `additional_phones`, `additional_emails`, `addresses`, and `tags` (arrays of strings); `preferred_contact` (`none`, `phone`, `email`, `sms`, `mail`); `marketing_consent` (boolean); and `notes`, `alerts`, `referral_source`, `referring_clinic`, and `referring_vet` (strings). Tags are lowercased and deduplicated. Opt-ins `reminder_email` and `reminder_sms` and the appointment channel preference `appointment_contact` (`any`, `email`, `sms`) are independent of those profile settings.

For Accounting staff without a patient-registry permission, the list matches primary billing contact details or, with `billing.read`, exact invoice numbers. It returns only billing contacts with empty `patients` arrays, omits profiles, and ignores the tag filter. Kennel staff receive patient demographics without insurance fields.

`household` is an optional array of objects with `name`, optional `phone` and `email`, and a nonempty `roles` array containing `primary`, `authorized_treatment`, and/or `authorized_pickup`. Including the array replaces the household; use `[]` to clear it or omit it to keep it.

Patient writes accept `status` (`active`, `inactive`, `deceased`, `transferred`), `deceased_on` (date or null), and `deceased_cause` (string). The legacy `deceased` boolean remains synchronized with `status`. Entering deceased status cancels future booked or confirmed medical visits and future scheduled grooming appointments and suppresses pending appointment messages and open recalls. Booking or rescheduling medical or grooming appointments and creating boarding reservations for a deceased patient return 409.

For merges and transfers, `target_id` must identify a different record and `reason` must be nonblank and at most 500 characters. Patient merges return 409 if owners, deceased flags, or two nonempty microchips conflict, or if conflicting stays or overlaps prevent relinking. A client merge moves invoices, ledger history, statement history, and collections follow-ups to the surviving account and retains collections flags. It returns 409 if the combined data exceeds profile limits. Transfers of deceased patients also return 409.

## Species and breeds

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /species` | `clients.read` | Lists active species with nested active `breeds` arrays. |
| `GET /species/manage` | `branding.manage` | Includes inactive species and breeds. Both lists sort by `sort_order` and then name. |
| `POST /species`, `PATCH /species/:speciesId` | `branding.manage` | Create with `name` and `category`; optional `active` (default true) and integer `sort_order` (0–10,000, default 0). PATCH accepts changed fields only. |
| `POST /species/:speciesId/breeds`, `PATCH /species/:speciesId/breeds/:breedId` | `branding.manage` | Create with `name` and optional `active` and `sort_order` as above. PATCH accepts changed fields only. |

Categories are `companion`, `avian`, `reptile`, `small_mammal`, `equine`, `livestock`, and `other`. Each list entry has `id`, `name`, `active`, and `sort_order`; species also have `category`. Writes return the saved entry and are audited. Duplicate names return 409 (case-insensitive per tenant for species and per species for breeds). Patient writes still accept species and breed strings, not list IDs.

## Billing requests

- Checkout reads return the receipt (or `null`) and whether the note is signed. Add `include=account` for `tax_exempt` and `available_credit_minor`. The receipt includes the invoice balance and the `payments`, `refunds`, and `credit_notes` arrays; use the arrays for ledger history rather than the legacy first-payment fields.
- To post an invoice, send the current appointment `version`, all current draft `charge_ids`, and the current approved `estimate_version` (or `null` if none). The API expands configured bundles into component invoice lines; send the draft bundle charge ID, not its component item IDs. Send `payments` for split or partial payments, or `payments: []` to post with no payment. The legacy `method` field (`cash`, `check`, or `external_card`) instead records full payment; do not send both forms. For a posted invoice, send `{ "payments": [...] }` to the additional-payments route.
- Posting checkout returns 409 while the visit has an active inpatient admission. An estimate with `superseded_by_transfer: true` remains in history but is not eligible for approval or checkout.
- Each payment entry uses a positive integer `amount_minor` in clinic currency (for example, 2500 for USD 25.00), a `method`, and optional `payer_name` and `processor_ref`. Methods are `cash`, `check`, `external_card`, `card_not_present`, `gift_card`, and `account_credit`. Deposits accept the same fields except the `account_credit` method and also accept an optional `note`. Do not send card details; processor references are opaque processor-issued identifiers up to 64 characters, with no spaces.
- Account reads return balances, invoice summaries, tax status, and ledger history. Tax exemption updates send `tax_exempt` and require a `reason` when enabling it. Catalog items accept `tax_category`: `standard`, `medical_exempt`, `retail`, or `reduced`. Medical-exempt items and tax-exempt clients incur no tax; otherwise the fee schedule supplies the tax rate.
- Refunds send `amount_minor`, `method`, and `reason`, with optional `payment_id` and `processor_ref`. Credit notes send `amount_minor` and `reason`; voids send `reason`.
- Reconciliation reads group invoice payments, client deposits, and refunds by method for a clinic-local business date. Record counted cash and the bank deposit with `business_date`, `cash_count_minor`, and `deposit_minor`.

## Vaccinations and recalls

Vaccination reads and PDF downloads require `clinical.read`; recording and signing require `clinical.write` and `clinical.sign`, respectively. Listing recalls, rules, or recall catalog items requires `clinical.read` or `reminders.manage`; adding or resolving patient recalls requires `clinical.write` or `reminders.manage`. Rule changes, processing, and postcard export require `reminders.manage`. Processing accepts an optional JSON `as_of` date and export accepts it as a query parameter; both default to the clinic-local date. Do not prefetch the postcard export URL.

## Patient communications and owner status updates

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/communications` | `clinical.read` | Returns newest-first rows with `author`; optional `visitId`, `appointmentId`, and `channel` filters. A visit filter also matches entries linked to its appointment. |
| `POST /patients/:patientId/communications` | `clinical.write` | Records contact without sending. Returns the new row with `delivery_status: "logged"`. |
| `GET /appointments/:appointmentId/status-updates` | `appointments.status` | Returns up to ten recent owner updates for the appointment, excluding inpatient updates. |
| `POST /appointments/:appointmentId/status-updates` | `appointments.status` | Sends and records an appointment owner update. |
| `GET /inpatient/admissions/:admissionId/status-updates` | `clinical.read` | Returns up to ten recent owner updates for the admission. |
| `POST /inpatient/admissions/:admissionId/status-updates` | `clinical.write` | Sends and records an admission owner update. |

Manual entries require `channel` (`call`, `email`, `sms`, or `in_person`) and `body` (up to 6,000 characters). Optional fields: `subject` (160 characters), `direction` (`outbound`, `inbound`, or `note`, the default), `category` (`general`, the default, or `clinical_follow_up`), `visit_id`, `appointment_id`, `contact_value`, and `occurred_at` (ISO timestamp with offset; defaults to now). Encounter IDs must match the patient.

Status update reads return `{ patient, blocked, updates }`; `blocked` contains reasons for ineligible channels, and each update includes the channel, body, delivery status/error, and occurrence time. Writes take `{ channel, body }` with `sms` or `email` and up to 600 characters. A deceased patient, former owner, missing opt-in or eligible contact, or SMS opt-out blocks sending with 409. A send attempt returns a communication row with `category: "status_update"` and `delivery_status` of `sent` (provider acceptance or simulation) or `failed` (delivery could not be confirmed).

## Pre-visit intake forms

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /intake-forms` | `clinical.read` or `appointments.book` | Optional `appointmentId`, `patientId`, and `visitId` filters. Without clinical read, `appointmentId` is required and the result omits the submitter name, answers, and summary. |
| `POST /appointments/:appointmentId/intake-forms` | `appointments.book` | Creates a request and returns its ID, form and encounter metadata, expiry, `status`, signed `link`, and delivery status/error. |
| `POST /intake-forms/:id/revoke` | `appointments.book` | No body required. Returns `{ id, status: "revoked" }`; returns 409 if there is no active link to revoke. |
| `GET /intake/:token` | Public | Renders the form as HTML. Request `Accept: application/json` for `title`, `form_type`, `expires_at`, and `fields`. |
| `POST /intake/:token` | Public | Accepts form-encoded or JSON answers keyed by the form's field definitions. Returns an HTML confirmation or HTTP 201 JSON `{ "status": "submitted" }`. |

To create a request, send `form_type` (`new_client` or `history_questionnaire`), optional `channel` (`link` by default, `sms`, or `email`), and optional integer `expires_hours` (1–168, default 48). Invitations are logged as `intake_invite`. SMS and email use the same eligibility checks as status updates; link-only still requires a living patient and current owner. Cancelled and no-show appointments cannot accept intake. Request status is `sent`, `submitted`, `expired`, or `revoked`, separate from the invitation delivery outcome.

The public token is signed with HMAC-SHA256 and authorizes one submission without a staff session. Invalid, expired, used, revoked, or no-longer-eligible links return 404. Opening a form does not consume the token; a validation error allows the owner to correct the answers and retry. Check-in links existing requests to the visit.

## Clinical alerts

Structured prescription alerts include `code`, `tier`, `what`, `why`, and `action`; a supported correction includes a `fix` with a label and input patch. An applied fix only changes the draft; issuance rechecks safety.

| Route | Permission | Behavior |
| --- | --- | --- |
| `GET /clinical-alerts/analytics` | Either `reports.clinical` or `audit.read` | Returns location-level all-time `metrics` and up to 50 `recent_overrides`. Rates divide overrides by interruptive warnings shown on submission, excluding previews. `needs_review` is true above 90%. |
| `POST /clinical-alerts/rules/:code` | Any of `clinical.templates.manage`, `compliance.manage`, or `staff.manage` | Send `status` (`active`, `retuned`, or `retired`) and a `tuning_note`. Only `retuned` accepts `tier_override` (`interruptive_warning` or `passive_info`). Changes are audited; hard-stop rules return 409 and cannot be edited. |
| `POST /clinical-alerts/events` | `clinical.write` | Records use of a supported one-click fix. Send `alert_code`, `patient_id`, optional `appointment_id`, `source` (`prescription` or `visit_action`), and `outcome: "fixed"`. The server requires a matching alert shown or blocked for that patient in the last 30 minutes; otherwise it returns 409. |

## One-step visit actions

| Route | Permission | Behavior |
| --- | --- | --- |
| `GET /appointments/:appointmentId/clinical-actions` | `clinical.read` | Returns `{actions, catalog, lots}` for the visit: prior actions with note section, linked charge state and stock movements, active catalog items and bundle components, and eligible tracked lots. |
| `POST /appointments/:appointmentId/clinical-actions` | `clinical.write`; also `charges.write` when selecting a catalog item, and `clinical.sign` to issue a prescription or append to a signed note | Records care and returns the saved action (201), including links to the relevant charge, vaccination or prescription and the `stock_summary`. |

The POST body uses `kind`: `treatment` requires `catalog_item_id`; `vaccine` accepts a nested `vaccination` with optional `stock_lot_id` and `tag_number` (rabies only) and defaults the administration date to the visit date; `prescription` accepts the nested [prescription request](#prescriptions). Catalog selection is optional for vaccine and prescription actions. `quantity` defaults to 1 (1–999, or exactly 1 for a vaccine). The appointment supplies the visit and primary patient.

Vaccines append to **Objective**, treatments and prescriptions to **Plan**, and a signed note receives a signed addendum without editing the original. The clinical entry, note, optional draft charge, stock movement and action log commit together. A treatment can reuse an eligible converted estimate charge. A tracked vaccination deducts the selected dose once, including when its matching charge is created. Closed appointments and hard stops return 409; missing prescription override reasons return 400. A blocked prescription can retain alert events without recording the clinical action.

## SOAP notes, templates, and addenda

These routes require an existing visit (check the patient in first). The appointment determines the visit type; template reads and writes use that type at the clinic location.

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /appointments/:appointmentId/visit` | `clinical.read` | Returns `note` (or `null`), with `addenda`, `previous_weight`, and submitted `intake_forms` when present. Signed notes include `signer_name` and `signed_at`. |
| `GET /appointments/:appointmentId/visit/template` | `clinical.read` | Gets the configured or built-in SOAP template. |
| `PUT /appointments/:appointmentId/visit/template` | `clinical.templates.manage` | Creates or replaces that location/type template. Send the `subjective`, `objective`, `assessment`, and `plan` sections; at least one must be nonempty. |
| `PUT /appointments/:appointmentId/visit/note` | `clinical.write`; also `clinical.sign` when signing | Saves a draft or signs and locks it with `sign: true`. Send the SOAP sections, `weight_kg` (or `null`), and the current `version` (`0` for a new note). Optional `vitals` and `exam` capture structured findings; exam statuses are `normal`, `abnormal`, and `not_examined`. |
| `POST /appointments/:appointmentId/visit/addenda` | `clinical.write` and `clinical.sign` | Appends nonempty `body` to a signed note. Returns `id`, `author_id`, `author_name`, `body`, and `signed_at`. No edit or delete route is available. |

Signing requires SOAP text or an exam exception. A signing request returns 409 while any AI SOAP draft is pending review. Stale note versions, edits to signed notes, and addenda on unsigned notes also return 409. The browser sends a `draft_write_id` for note writes and an `id` for addendum submissions so it can retry without recording the same write twice. Both routes accept `expected_author_id` to reject submissions if the signed-in account has changed.

## AI SOAP scribe and drafts

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /integrations/ai-scribe` | `integrations.manage` | Returns the location's configuration summary: `enabled`, `configured`, `provider`, `base_url`, `model`, `has_api_key`, masked `api_key_hint`, and `updated_at`. Never returns the key. |
| `PUT /integrations/ai-scribe` | `integrations.manage` | Send `enabled`, `provider` (`openai`, `anthropic`, or `openai_compatible`), `model`, and optional `base_url`, `api_key`, or `clear_api_key`. Enabling requires a saved key; a provider or URL change requires replacing or clearing the previous key. Returns the same masked summary. |
| `POST /integrations/ai-scribe/test` | `integrations.manage` | Tests the saved configuration using a synthetic prompt and returns `{ok, provider, model, latency_ms}`. No saved or decryptable key returns 400; provider failure returns 502. |
| `GET /appointments/:appointmentId/visit/ai-drafts` | `clinical.read` | Returns `{configured, enabled, provider, model, drafts}`, up to 20 rows with pending reviews first. Rows include transcript, generated SOAP sections, status, author and review metadata. |
| `POST /appointments/:appointmentId/visit/ai-drafts` | `clinical.write` | Send `{transcript}` (1–24,000 characters). Generates a `pending_review` draft without changing the SOAP note. Disabled or unconfigured generation returns 400, a signed note returns 409, and provider failure returns 502. |
| `POST /appointments/:appointmentId/visit/ai-drafts/:draftId/accept` | `clinical.write` | Send reviewed SOAP sections (at least one nonempty), optional `mode` (`replace` by default or `append`), and optionally `expected_note_version` (`0` for a new note). Applies reviewed text to the unsigned SOAP note and returns the accepted draft. A stale supplied version, signed note, or already reviewed draft returns 409. |
| `POST /appointments/:appointmentId/visit/ai-drafts/:draftId/discard` | `clinical.write` | Marks a pending draft `discarded` without modifying the note; returns 409 if already reviewed. |

Audited actions include `integration.ai_scribe.updated`, `integration.ai_scribe.tested` (success or provider failure), and `clinical.ai_draft.generated`, `clinical.ai_draft.failed`, `clinical.ai_draft.accepted`, and `clinical.ai_draft.discarded`. Acceptance records `edited_before_accept`. Browser dictation is separate and does not use these endpoints.

## Dental and anesthesia

In the table below, paths are relative to `/appointments/:appointmentId`. IDs are UUIDs. GET, PUT, and DELETE return 200 on success; POST returns 201.

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /dental` | `clinical.read` | Returns `{species, chart, entries, catalog_items, providers}`. The species is `canine`, `feline`, or `null`; an unsaved chart has `chart: null`. |
| `PUT /dental` | `clinical.write` | Send `{species, notes?}` with `species` set to `canine` or `feline`; notes default to an empty string. Returns the chart header. |
| `POST /dental/teeth` | `clinical.write` | Send `{tooth_number, finding?, procedure_code?, procedure_label?, catalog_item_id?, provider_id?, notes?}`. At least one finding, procedure code/label, item, or note is required. IDs may be null; a known procedure code supplies the label if omitted. Returns the saved tooth entry. |
| `DELETE /dental/teeth/:entryId` | `clinical.write` | Returns `{id}`; also excludes the entry's included source charge and reverses its stock usage. |
| `GET /anesthesia` | `clinical.read` | Returns `{record, monitoring, catalog_items, providers}`; `record` is null until charted, and `monitoring` is in observation-time order. |
| `PUT /anesthesia` | `clinical.write` | Send the record fields below, plus optional `expected_updated_at` from the last read. Returns the saved record with `recorded_by` and `updated_at`. |
| `POST /anesthesia/monitoring` | `clinical.write` | Send any of the observation fields below. At least one metric, plane, or note is required. Omit `recorded_at` to use server time. Creates an empty parent record if needed and returns the saved observation with `id` and `recorded_by`. |
| `DELETE /anesthesia/monitoring/:entryId` | `clinical.write` | Returns `{id}`. |

- A **chart header** is `{species, notes, recorded_by, updated_at}`. A **tooth entry** has `id`, `tooth_number`, `finding`, `procedure_code`, `procedure_label`, nullable `catalog_item_id` and `provider_id`, `notes`, `recorded_by`, and `recorded_at`. Entries sort by tooth number, time, and ID.
- An **anesthesia record** PUT accepts nullable `asa_status` (integer 1–5), `pre_med`, `induction`, `maintenance`, `airway_notes`, nullable `fluid_rate_ml_hr`, `recovery_status`, nullable `extubated_at`, `recovery_notes`, and nullable `provider_id` and `catalog_item_id`. Each phase is an array of up to 50 `{drug, dose, route, time}` rows. Omitted phases default to empty arrays, text to empty strings, and nullable fields to null. A PUT saves the whole record.
- A **monitoring observation** has `recorded_at`, nullable `heart_rate`, `respiratory_rate`, `spo2`, `etco2`, `temp_c`, `systolic_bp`, `diastolic_bp`, `mean_bp`, `vaporizer_pct`, `oxygen_l_min`, and text `plane` and `notes`. The POST accepts those fields except for generated `id` and `recorded_by`. Input timestamps are ISO 8601 with a timezone offset (including `Z`).
- Options on both GETs are active location `catalog_items` (`{id, description, code}`) and active location staff `providers` (`{id, name}`). Submitted catalog and provider IDs must belong to the location.

Invalid input, including a tooth outside the chart or an unknown species without a saved chart, returns 400. A missing visit or entry returns 404; check in before charting. Writes to checked-out, cancelled, or no-show appointments return 409, as do switching to a species whose chart omits existing tooth entries and saving anesthesia with a stale `expected_updated_at`.

## Inpatient admissions, treatments, and wall view

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /inpatient/admissions?status=admitted` | `clinical.read` | Lists the current census (default); use `status=all` to include discharged patients. |
| `GET /inpatient/admission-options?expected_discharge_on=YYYY-MM-DD` | `clinical.write` | Lists eligible checked-in appointments and kennels available through the requested date (defaults to clinic-local today). |
| `GET /inpatient/admission-options/:appointmentId` | `clinical.write` | Lists visit estimate revisions (excluding those predating an ownership transfer) and, with `billing.read`, the appointment client's existing deposits. |
| `POST /inpatient/admissions` | `clinical.write`; also `billing.write` for a new deposit | Send `patient_id`, `appointment_id`, `kennel_id`, `ward`, `reason`, `attending_vet_id` and `expected_discharge_on`. Optional: `assigned_tech_id`, `estimate_version`, and either `deposit_id` or a new `deposit` with `amount_minor`, `method` and optional `note`. Creates the admission and kennel block together. |
| `GET /inpatient/admissions/:admissionId/flowsheet?date=YYYY-MM-DD` | `clinical.read` | Returns `admission`, `orders`, and hourly `entries` for the clinic-local date, including status, overdue flag, and any charge ID. |
| `POST /inpatient/admissions/:admissionId/orders` | `clinical.write` | Creates a recurring order with `category`, `title`, and distinct `scheduled_hours` (0–23). Supports optional `instructions`, `catalog_item_id`, and `quantity`. A catalog-linked order requires a valid standard price. |
| `POST /inpatient/admissions/:admissionId/orders/:orderId/stop` | `clinical.write` | Stops the order and removes pending slots from the grid without deleting recorded entries or charges. |
| `POST /inpatient/admissions/:admissionId/entries` | `clinical.write`; also `charges.write` for a new auto-charge | Send `order_id`, `scheduled_for` (use the timestamp returned by the flowsheet), `status` (`done` or `skipped`), and optional `notes` or `vitals` (vitals orders only). The slot must have started. Re-saving a charged slot does not duplicate its charge. |
| `POST /inpatient/admissions/:admissionId/discharge` | `clinical.write` | Accepts optional `discharge_notes`; discharges the patient and releases the kennel block. |
| `GET /inpatient/wall` | `appointments.read` | Returns current inpatient summaries for the TV view, including patient, ward, kennel, team, and overdue count. It omits client, financial, and detailed treatment fields. |

The TV view fetches both `GET /board` and `GET /inpatient/wall` after `board` events from `GET /board/events` and on a 15-second timer. All three endpoints require `appointments.read`.

An admission conflict, editing a discharged admission, or marking an already charged slot skipped can return 409. Admission also returns 409 if the appointment belongs to a former owner or the selected estimate revision predates the transfer. Attempting to cancel a visit through `POST /appointments/:appointmentId/status` or post its final invoice through `POST /appointments/:appointmentId/checkout` while it has an active admission also returns 409. Discharge first.

The boarding status route (`POST /boarding/reservations/:reservationId/status`, `boarding.manage`) rejects check-in if the patient or kennel has an active admission. `DELETE /boarding/blocks/:blockId` (`boarding.manage`) cannot remove a block linked to an admission; discharge releases it.

## Boarding and kennel matching

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /boarding/kennels` | `boarding.read` | Lists kennels at the clinic location. |
| `POST /boarding/kennels`, `PATCH /boarding/kennels/:kennelId` | `schedules.manage` | Create or replace kennel settings with `code`, `name`, `size`, and optional `species_allowed`, `daily_rate_minor`, `active`, and `notes`. |
| `GET /boarding/calendar` | `boarding.read` | Lists kennels, reservations, blocks, and today's occupancy statistics. Optional `start` and exclusive `end` dates default to clinic-local today and seven days after the start. |
| `GET /boarding/kennels/match` | `boarding.read` | Query with `patient_id`, `check_in_date`, and `check_out_date` (YYYY-MM-DD; checkout exclusive). Pass optional `reservation_id` when editing to exclude the patient's current reserved or checked-in stay from the conflict check. Returns `{species, weight_kg, size_tier, kennels}`. Weight and tier can be null; `kennels` is a ranked array of `{id, name, code, size, species_allowed, active}` and can be empty. |
| `POST /boarding/reservations`, `PATCH /boarding/reservations/:reservationId` | `boarding.manage` | Send the chosen `kennel_id`, dates, and optional `assigned_staff_id`, `feeding_instructions`, `medication_instructions`, `belongings`, `emergency_contact`, `vaccines_verified`, and `notes`. POST requires `patient_id`; PATCH retains the patient and requires the current `version`. |
| `POST /boarding/reservations/:reservationId/status` | `boarding.manage` | Send `version` and `status` (`checked_in`, `checked_out`, or `cancelled`). Cancellation requires `cancel_reason`. |
| `GET /boarding/reservations/:reservationId/care-logs`, `POST /boarding/reservations/:reservationId/care-logs` | GET: `boarding.read`; POST: `boarding.manage` | List recent care entries or add one with `category`, optional `status` (`completed` or `skipped`), and optional `notes`. |
| `POST /boarding/blocks`, `DELETE /boarding/blocks/:blockId` | `boarding.manage` | Create a block with `kennel_id`, `starts_on`, exclusive `ends_on`, `block_type`, and optional `reason`, or remove a block not held by an inpatient admission. |

Eligible matches are recommendations, not holds. Create and update recheck species and size fit and availability. Incompatible selection returns 400; conflicting reservations or blocks and stale edits return 409. See [Boarding](Boarding#book-a-stay) for ranking and sizing.

## Grooming

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /grooming/services` | `boarding.read` | Lists active and inactive services. |
| `POST /grooming/services`, `PATCH /grooming/services/:serviceId` | `schedules.manage` | Create with `name`, `default_duration_min` (5–480), and integer `price_minor`. Optional: `description`, `species_allowed` (empty for any species), `notes`, and `active` (default true). PATCH accepts changed fields only. |
| `GET /grooming/appointments?date=YYYY-MM-DD` | `boarding.read` | Lists appointments starting on that clinic-local day, including status, version, local times, duration, notes, and patient, client, service and groomer display names. |
| `GET /grooming/groomers` | `boarding.manage` | Lists active staff at the location as `{id, name}`. |
| `POST /grooming/appointments`, `PATCH /grooming/appointments/:appointmentId` | `boarding.manage` | Send `patient_id`, `groomer_staff_id`, `service_id`, `date`, and clinic-local `time` (HH:mm). Optional: `duration_min` (defaults to service duration), `coat_notes`, `style_instructions`, and `special_handling`. PATCH also requires `version`; only scheduled bookings can be edited and the patient cannot change. |
| `POST /grooming/appointments/:appointmentId/status` | `boarding.manage` | Send `version` and the next `status`, or `status: "cancelled"` and a nonempty `cancel_reason`. Returns the updated booking fields, including pickup timestamps when recorded. |

The allowed sequence is `scheduled` → `checked_in` → `bathing` → `drying` → `styling` → `ready_for_pickup` → `picked_up`. The app rejects stale writes, overlapping active bookings for the same groomer or patient, and invalid transitions with 409. A service restriction that does not match the patient species returns 400. These routes do not create boarding or medical appointments.

## Clinical documents

Document templates are scoped to the clinic location, not an appointment. The staff document routes under an appointment require an existing visit.

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /clinical-document-templates` | `clinical.read` or `clinical.templates.manage` | Lists configured or built-in templates for `anesthesia`, `surgery`, `euthanasia`, and `discharge`. |
| `PUT /clinical-document-templates/:kind` | `clinical.templates.manage` | Saves `title` and `body` for that location and kind; existing documents are unchanged. |
| `GET /appointments/:appointmentId/clinical-documents` | `clinical.read` | Lists `consent`, `discharge` (with delivery status), and the current client `email`. |
| `POST /appointments/:appointmentId/clinical-documents/consent` | `clinical.write` | Creates an unsigned form from `kind` (a consent kind), `title`, and `body`. |
| `POST /appointments/:appointmentId/clinical-documents/consent/:formId/sign` | `clinical.write` | Accepts `signer_name`, `signer_capacity` (`Owner` or `Authorized representative`), and `accepted: true`. Records the authenticated staff witness and archives the PDF. Returns 409 if already signed. |
| `GET /appointments/:appointmentId/clinical-documents/consent/:formId/archive.pdf` | `clinical.read` | Downloads the stored PDF; returns 409 until signed. |
| `POST /appointments/:appointmentId/clinical-documents/discharge` | `clinical.write` | Saves an immutable copy of `title` and `body`. |
| `POST /appointments/:appointmentId/clinical-documents/discharge/:instructionId/email` | `clinical.write` | Sends the saved copy over SMTP to `recipient`, which must match the current client email. Returns 409 if the address changed or an attempt already exists, and 503 if email is not configured or provider acceptance cannot be confirmed. |
| `POST /appointments/:appointmentId/clinical-documents/discharge/:instructionId/sms` | `clinical.write` | Sends a private 30-day link to `recipient`, the current client phone in international format. Requires API Twilio settings, a public message origin, and no SMS opt-out. Allows one attempt per saved copy on this channel. |
| `GET /client-discharge/:token` | Public (valid link required) | Shows just that saved copy as HTML. Invalid or expired links return 404; issued links expire after 30 days. |

## Staff tasks

All task endpoints require `clinical.tasks`, independently of `clinical.read`. The UI routes are `#tasks` for the queue and `#tasks/:appointmentId` for the task-only visit screen.

| Method and path | Behavior |
| --- | --- |
| `GET /clinical-tasks` | Lists location tasks. `status=open\|overdue\|completed` defaults to `open`; `mine=true\|false` defaults to `false`. Overdue means not completed and due before today in clinic time. |
| `GET /clinical-tasks/visit/:appointmentId` | Returns the patient name, visit tasks, and eligible staff for an existing visit. |
| `POST /clinical-tasks/visit/:appointmentId` | Creates a task with `title`, optional `notes`, `assignee_id` (active staff with task access), and `due_on` (`YYYY-MM-DD`). |
| `PATCH /clinical-tasks/:taskId` | Accepts `completed: true`. Repeating completion does not change the original time or actor. |

`GET /reports/daily` includes the **Work queue** section with the **Overdue tasks** count only for the current clinic-local date and callers with `clinical.tasks`. Daily report access still requires `appointments.read` or `reports.financial`.

## Prescriptions

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/prescriptions` | `clinical.read` | Lists issued prescriptions, including structured directions and prescriber attribution. |
| `POST /patients/:patientId/prescriptions/calculate` | `clinical.read` | Accepts `drug`, `ingredients`, `route`, `frequency`, `weight_kg`, and `rate_mg_kg`. Returns `species`, `alerts`, `blocks`, `warnings`, `range` (or null), and `dose_mg` (a decimal string or null when blocked). Does not issue a prescription. |
| `POST /patients/:patientId/prescriptions/assess` | `clinical.read` | Accepts the issuance payload and returns a safety preview with structured `alerts`; does not issue a prescription. |
| `POST /patients/:patientId/prescriptions` | `clinical.sign` | Issues an immutable prescription and returns its ID. Send the drug, ingredients, route, frequency, strength, dose and quantity with their unit fields, `duration_days`, and `refills`. Include `weight_kg` for weight-based checks, `schedule` if applicable, and an `override_reason` for interruptive warnings. Hard stops return 409; missing warning reasons or Schedule II refills return 400. The standalone endpoint still accepts legacy `review_warnings: true` with a generic audit reason; visit actions require `override_reason`. |
| `GET /patients/:patientId/prescriptions/:prescriptionId/label.pdf` | `clinical.read` | Returns an inline, printable `application/pdf` label. |

Send fractional medication values, weights and dose rates as decimal strings. Duration and refills are integers.

## Controlled-drug log

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /controlled-drugs` | `controlled.read` | Lists bottles with current recorded balances, pending-entry indicators, and discrepancies from the latest witnessed counts. |
| `POST /controlled-drugs` | `controlled.read`, `controlled.record`, and `clinical.sign` | Registers a bottle receipt with a unique bottle code, opening quantity, inventory unit, supplier, and registrant details. |
| `GET /controlled-drugs/:bottleId/entries` | `controlled.read` | Gets a bottle's pending and witnessed entries. |
| `GET /controlled-drugs/:bottleId/prescriptions` | `controlled.read`, `controlled.record`, and `clinical.read` | Lists issued prescriptions matching the bottle's drug and strength. |
| `POST /controlled-drugs/:bottleId/entries` | `controlled.read` and `controlled.record`; also `clinical.read` for dispensing | Stages a `dispense`, `waste`, or `count` using `kind`, `amount` (a decimal string in the bottle's unit), and `reference`. A dispense also needs `prescription_id` and `client_address`. A second pending entry returns 409. |
| `POST /controlled-drugs/:bottleId/entries/:entryId/witness` | `controlled.read` and `controlled.record` | Attests a pending entry. The witness must be a different staff member from the recorder. |
| `POST /controlled-drugs/:bottleId/entries/:entryId/cancel` | `controlled.read` and `controlled.record`; also `clinical.sign` if not the recorder | Cancels a pending entry without changing the balance. |
| `GET /controlled-drugs/:bottleId/report.csv` | `controlled.read` and `reports.export` | Downloads an inspection CSV for the selected bottle, including the receipt and pending, witnessed and cancelled entries. |

## Lab orders and results

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /labs/doctors` | `clinical.read` | Lists active veterinarians and admins eligible for assignment at the clinic location. |
| `GET /patients/:patientId/labs` | `clinical.read` | Returns `orders` with analyte results, plus numeric `trends` grouped by analyte code and unit. |
| `POST /patients/:patientId/labs/orders` | `clinical.write` | Creates an `ordered` order. Requires `assigned_doctor_id`, `destination_type` (`in_house` or `reference`), `provider_name`, `panel_code` and `panel_name`. Optional fields include `appointment_id`, `visit_id`, `accession_number`, `specimen` and `notes`. |
| `PATCH /patients/:patientId/labs/orders/:orderId/status` | `clinical.write` | Accepts `status`: `ordered` can move to `collected`, `in_progress` or `cancelled`; `collected` can move to `in_progress` or `cancelled`; `in_progress` can only move to `cancelled` through this route. Other transitions return 409. |
| `POST /patients/:patientId/labs/orders/:orderId/results` | `clinical.write` | Appends 1–100 analytes as an array or `{ "results": [...] }` and sets the order to `resulted`. Reviewed or cancelled orders reject new batches with 409. |
| `GET /labs/queue` | `clinical.read` | Accepts `scope=mine\|all` (default `mine`), `status=pending_review\|needs_followup\|all` (default `pending_review`) and `abnormal_only=true\|false` (default `false`). Only resulted and reviewed orders are eligible; `needs_followup` selects reviewed orders with no client follow-up logged. |
| `POST /labs/orders/:orderId/review` | `clinical.sign` and Admin or Veterinarian role | Sets a resulted order to `reviewed`. Send optional `notes` and all `expected_result_ids` that were reviewed. A changed result set or wrong state returns 409. |
| `POST /labs/orders/:orderId/client-followup` | `clinical.write` | Records contact on a reviewed order. Send `channel` (`phone`, `sms`, `email`, `in_person`, or `portal`) and a nonempty `summary`. Each entry is retained; the order shows the latest. Does not send a message. |
| `POST /labs/orders/:orderId/send-followup` | `clinical.write` and Admin or Veterinarian role | Send `channel` (`email` or `sms`), `body` (up to 600 characters), and optionally `expected_client_id` to reject an ownership change. Requires a reviewed order, eligible contact, and a configured API provider. Returns the communication record; only a send accepted by the provider completes follow-up. |

The staff workspace opens the queue at **Pending review**, using **My queue** for staff who can sign off and explicitly requesting **All doctors** for other staff.

Each analyte requires `analyte_code`, `analyte_name`, and a numeric or text value (`value_numeric` or `value_text`). Optional fields include `unit`, `ref_low`, `ref_high`, `ref_text`, and `observed_at` (ISO timestamp with offset; defaults to recording time). An explicit non-normal `flag` is preserved: `low`, `high`, `critical_low`, `critical_high`, or `abnormal`. If omitted or set to `normal`, the server computes `low`, `high`, or `normal` from the numeric value and limits.

## Clinical attachments

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/attachments` | `clinical.read` | Lists metadata, not content. Filter by `?appointment_id=<id>` for a visit's attachments. |
| `POST /patients/:patientId/attachments` | `clinical.write` | Uploads a file. Send `title`, `category`, `file_name`, `mime_type` and `content_base64` (without a data URL prefix). Optional: `notes`, `appointment_id`, `visit_id`, `lab_order_id`. Linked records must belong to the patient in the clinic scope. |
| `GET /patients/:patientId/attachments/:attachmentId/content` | `clinical.read` | Returns decoded file bytes with the validated MIME type and an inline filename. |
| `DELETE /patients/:patientId/attachments/:attachmentId` | `clinical.write` | Deletes the attachment and records an audit event. |

Categories are `photo`, `pdf`, `lab_report`, `radiograph`, `consent` and `other`. Uploads are limited to **4 MB decoded** (4,194,304 bytes). The API validates base64 and checks the file signature against the declared MIME type: `image/jpeg`, `image/png`, `image/webp`, or `application/pdf`. The server-wide JSON request body limit is **6 MB** (`6mb` in Express), which allows for base64 overhead.

## Chart and record export

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/chart` | `clinical.read` | Includes up to three `recent_labs`, prioritizing returned results, and an `insurance_policies` list with policy IDs, insurers, and policy numbers. |
| `GET /patients/:patientId/chart/timeline` | `clinical.read` | Filter by `kind`, including `prescription`, `attachment`, or `communication`. Submitted intake summaries have `kind: "note"` and include an appointment link only once attached to a visit. Use the attachment content route for file bytes. |
| `GET /patients/:patientId/record-export/:format` | `clinical.read` and `clinical.export` | PDF or JSON includes issued prescriptions and structured lab orders and analytes. Optional inclusive `from` and `to` dates (YYYY-MM-DD) use clinic-local issue dates for prescriptions and observation dates for lab results; lab orders with no results use the order date. |

An omitted date bound is open-ended. Visit dates use clinic time. The API returns an attachment; JSON includes `version`, `generated_at`, `range`, `patient`, and `records`. See [Clinical workflows](Clinical-Workflows#export-a-patient-record) for exclusions.

### Direct clinical record sharing

All staff routes below require both `clinical.read` and `clinical.export`.

| Route | Behavior |
| --- | --- |
| `POST /patients/:patientId/record-export/share` | Send required `recipient_email` and optional `recipient_name`, `recipient_type` (`owner`, `clinic`, or default `other`), `message`, inclusive `from` and `to` dates, `attachment_ids` (up to 100 IDs belonging to the patient), and `expires_in_days` (1–30, default 7). Returns 201 with share metadata, `share_url`, and `email_sent`. |
| `GET /patients/:patientId/record-export/shares` | Lists the 50 most recent shares, including delivery status, expiry, revocation, and share-page view counts. Does not return share URLs. |
| `POST /patients/:patientId/record-export/shares/:shareId/revoke` | Revokes an active share and returns updated metadata. Returns 404 if no matching active share exists. |

Creation snapshots the summary PDF. SMTP delivery requires a valid public message origin; if SMTP is configured but the origin is unset, the endpoint returns 503. Status is `sent`, `unconfirmed` after a delivery error, or `link_only` when no mail provider is configured (`pending` while the send is in progress). Without a configured origin the link-only response can contain a relative URL. Creation and manual revocation are audited; delivery is logged in the patient's communications. Ownership transfer revokes existing shares.

The recipient routes require neither a session nor an integration API key. Treat the complete URL as a credential. Invalid, expired, or revoked links return 404.

| Route | Behavior |
| --- | --- |
| `GET /shared-records/:token` | HTML download page; increments the share's view count. |
| `GET /shared-records/:token/summary.pdf` | Downloads the saved summary PDF. |
| `GET /shared-records/:token/attachments/:attachmentId` | Downloads a selected attachment that still exists; unshared or missing files return 404. |

## Price catalog and fees

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /catalog` | `catalog.read` | Returns catalog items, fees, inventory fields, and bundle components for the active location. |
| `POST /catalog` | `catalog.manage` | Creates an item and optionally its first fee. Send `code`, `description`, `kind` (`service`, `product`, or `bundle`), `category`, and `unit`. Returns the item `{ "id": "…" }` (201). |
| `PUT /catalog/:itemId` | `catalog.manage` | Updates item details and active status. Send `description`, `kind`, `category`, `unit`, and `active`; the code does not change. |
| `POST /catalog/:itemId/fees` | `catalog.manage` | Adds an effective-dated fee to an existing item. Send the fee object described below as the request body. Returns the fee ID (201), or 409 if the level and date already have a fee. |

Item writes also accept `tax_category`, `barcode`, `track_stock`, `purchase_unit`, `units_per_purchase`, `purchase_cost_minor`, `markup_bps`, and `components` (entries of `item_id` and `quantity`). Only products can track stock; components belong to bundles.

On creation (`POST /api/v1/catalog`), omit `initial_fee` to create the item without a fixed fee, or send one fee object in `initial_fee`. The item, bundle components if supplied, and initial fee are saved in one transaction; if the fee is invalid or cannot be saved, the item is not created. The response still returns only the item ID. The [Price catalog UI](Price-Catalog#create-an-item) uses the Standard level for inline pricing, but the API accepts any of its four fee levels.

```json
{
  "code": "WELLNESS-EXAM",
  "description": "Wellness exam",
  "kind": "service",
  "category": "Exams",
  "unit": "visit",
  "initial_fee": {
    "level": "standard",
    "effective_on": "2027-01-01",
    "unit_price_minor": 6500,
    "minimum_minor": 0,
    "dispensing_minor": 0,
    "discount_bps": 0,
    "tax_bps": 0
  }
}
```

All fee fields are required when supplying a fee. `level` is `standard`, `after_hours`, `staff`, or `shelter`; `effective_on` is `YYYY-MM-DD`. Money fields are integers from 0 to 10,000,000 in the currency's minor units (for example, cents); discount and tax are integers from 0 to 10,000 basis points (100 basis points = 1%). Send zero for unused adjustments.

## Inventory, catalog, and stock usage

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /inventory?location_id=…` | `catalog.manage` | Defaults to the active location. Returns `location`, `locations`, `lots`, tracked `products`, and up to 50 recent `movements`. PO receipts include their `purchase_order_line_id`. |
| `POST /inventory/movements` | `catalog.manage` | Records a movement using the payload below and returns its `id`. |
| `GET /inventory/clinical-lots?item_id=…` | `clinical.write` | Lists positive-balance, unexpired lots for that catalog item at the active location. |
| `GET /inventory/report?from=YYYY-MM-DD&to=YYYY-MM-DD&location_id=…` | `reports.financial` | Returns `location`, `locations`, valuation/turnover/shrinkage `rows`, and `expiring` lots. Location is optional; dates are inclusive and the end date cannot be in the future at the selected location. |
| `GET /appointments/:appointmentId/estimates`, `POST /appointments/:appointmentId/estimates` | `estimate.read` for GET; `estimate.write` for POST | Reads or saves versioned estimates, with component price snapshots for bundles. Estimates alone do not deduct stock. |
| `POST /appointments/:appointmentId/estimates/decision` | `estimate.decide` | Decide the current draft with `version`, `status` (`approved` or `declined`), `signer`, `signature`, `selected_optional` (array of item IDs), and `authorized: true`. |
| `POST /appointments/:appointmentId/estimates/share` | `estimate.write` and `estimate.decide` | Send the current draft `version`. Returns `{url, expires_at}` for private sharing; requires the public origin and signing key on the API. |
| `GET /client-estimates/:token`, `POST /client-estimates/:token/decision` | Public; valid signed link | Displays the draft and accepts one authorized decision through the HTML form. The link expires after at most seven days and no later than the estimate's expiry day in clinic time. |
| `GET /appointments/:appointmentId/charges` | Any of `billing.read`, `billing.write`, `charges.write` | Returns `{charges, orders, providers, approved, tax_exempt}` (200). Included charges have `id`, `item_id`, `quantity`, `price` (including frozen bundle components), `estimate_version`, `provider_id`, and `provider_name`. Order notes require `clinical.read`. Providers are active location staff (`{id, name}`); `approved` is null without `estimate.read` or a current approved estimate. |
| `POST /appointments/:appointmentId/charges` | `charges.write`; also `billing.override` for a price override | Send `{item_id, quantity, level, source_action?, provider_id?, override?}`. The override is `{unit_price_minor, reason}` and cannot apply to a bundle with components. Returns the charge without `provider_name` (201). |
| `PATCH /appointments/:appointmentId/charges/:chargeId` | `charges.write` | Send `{provider_id}` (location staff UUID, or null to reset to the appointment provider). Returns the charge without `provider_name` (200). |
| `POST /appointments/:appointmentId/charges/convert` | `charges.write` | Send `{version, lines: [{item_id, quantity}]}`. Records included estimate work using the appointment provider and deducts tracked stock where applicable. Returns included charges (201). |
| `POST /appointments/:appointmentId/charges/:chargeId/exclude` | `charges.write` | Requires a `reason`; reverses charge-linked usage, but not vaccination usage. |
| `GET /patients/:patientId/vaccines`, `POST /patients/:patientId/vaccines` | `clinical.read` for GET; `clinical.write` for POST | Reads vaccination history with `stock_lot_id`. For a tracked `catalog_item_id`, POST requires `stock_lot_id` and deducts one dispense unit from that lot. |
| `GET /recall-rules/catalog-items` | Either `clinical.read` or `reminders.manage` | Returns lightweight catalog data, including `track_stock`, for the vaccination item selector. |

Send `kind`, `location_id`, a nonempty `reason`, and an integer `quantity` for each movement:

- `receive`: add `item_id`, `lot_number`, and optional `expires_on` (YYYY-MM-DD). Quantity is in purchase units.
- `count`: add `lot_id`. Quantity is the actual dispense-unit balance, including zero.
- `adjust`: add `lot_id`. Quantity is a nonzero signed change in dispense units.
- `transfer`: add `lot_id` and `destination_id`. Quantity is positive dispense units; both locations must belong to the clinic and use the same currency.

Stock conflicts, including insufficient stock and an inconsistent expiry on a previously received lot, return 409. Checkout limits custom lines to 50; draft charges do not count toward that limit. Checkout then expands bundle snapshots into invoice lines without another stock deduction. See [Inventory](Inventory) for the lot selection rules and report formulas.

Charge quantity is an integer from 1 to 999; `level` is `standard`, `after_hours`, `staff`, or `shelter`. New charges without an explicit provider default to the appointment provider. Replaying an included `source_action` with the same item and quantity returns the existing charge; a different item or quantity returns 409. Charge writes to closed appointments, adding a charge before check-in, and changing the provider of a no-longer-included charge also return 409. An invalid provider or unavailable price returns 400; an unknown appointment returns 404.

## Vendors, reordering, and purchase orders

All routes below require `catalog.manage`, including reads. A stock location can be different from the signed-in user's catalog location but must belong to the same clinic. Vendors are clinic-wide; mappings and orders use the active catalog.

| Method and path | Behavior |
| --- | --- |
| `GET /inventory/vendors` | Lists active and inactive vendors. |
| `POST /inventory/vendors`, `PATCH /inventory/vendors/:id` | Create or update a vendor. Create requires `name`; optional fields are `account_number`, `contact_name`, `email`, `phone`, `notes`, and `active` (defaults to true on create). PATCH accepts a nonempty subset; set `active: false` to deactivate. Active names are unique, ignoring case. |
| `GET /inventory/vendors/:id/items` | Lists the vendor's catalog mappings, including product code, description, and active state. |
| `PUT /inventory/vendors/:id/items/:itemId` | Upserts the mapping for an active vendor and an active stock-tracked product. Send `vendor_sku` and `unit_cost_minor` per purchase unit. A SKU cannot identify two products for the same vendor and catalog. |
| `DELETE /inventory/vendors/:id/items/:itemId` | Removes the mapping and returns its `item_id`. |
| `GET /inventory/reorder?location_id=…` | Lists active tracked products with rules, nonexpired `on_hand`, outstanding `on_order` (both in dispense units), `low_stock`, `suggested_order_quantity` (purchase units), and effective SKU and cost. Suggestions are part of this response, not a separate route. |
| `PUT /inventory/reorder/:itemId` | Upserts one product's rule for `location_id`. Send nonnegative integer `reorder_point` and `par_level` in dispense units, with par at least the reorder point. `preferred_vendor_id` and `vendor_sku` are optional. |
| `GET /inventory/purchase-orders?location_id=…` | Lists orders for the stock location with their lines. Like the reorder list, it defaults to the active location. |
| `POST /inventory/purchase-orders` | Creates a draft. Send `location_id`, `vendor_id`, optional `expected_on` and `notes`, and 1–100 `lines` with distinct `item_id` values. Each line takes `ordered_quantity` (1–10,000 whole purchase units), optional `vendor_sku`, and optional `unit_cost_minor`. An omitted cost uses the vendor mapping, then the catalog purchase cost. |
| `PATCH /inventory/purchase-orders/:id` | Edits a draft. If supplied, `lines` replaces all draft lines; changing the vendor requires sending reviewed lines. |
| `POST /inventory/purchase-orders/:id/order` | Moves a draft to `ordered` after checking that the vendor and products are active and the saved unit conversions still match the catalog. Does not send the order to the vendor. |
| `POST /inventory/purchase-orders/:id/cancel` | Moves a draft or ordered PO to `cancelled`. Send a nonempty `reason` of at most 160 characters. Cannot cancel a partially or fully received order. |
| `POST /inventory/purchase-orders/:id/receive` | Receives against an `ordered` or `partially_received` PO. Send 1–100 `lines` with `line_id`, `lot_number`, optional `expires_on`, and `quantity` (1–10,000 whole purchase units). A line can be split across lots, but the combined quantity cannot exceed what remains. Returns the updated order as `partially_received` or `received`. |

Receipts update order lines and append linked lot movements in one transaction. Invalid transitions, duplicate active vendor names or vendor SKUs, changed conversions at ordering, and over-receipts return 409. The reorder calculation uses only open quantities on ordered or partially received POs and does not reserve stock. See [Inventory](Inventory#reorder-and-par-levels) for an example.

## Wellness plan tiers and enrollments

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /wellness-plans` | Any of `billing.read`, `billing.write`, `catalog.manage` | Lists active and archived tiers with included services. |
| `POST /wellness-plans` | `catalog.manage` | Creates and returns a tier. Send `name`, integer `price_minor`, `term_days` (1–3,650), optional `species`, `renewal_terms`, `cancellation_terms`, and 1–50 distinct `services` entries with `item_id` and integer `quantity` (1–999). Items must be active catalog services. |
| `PUT /wellness-plans/:planId/archive` | `catalog.manage` | Archives the tier for new enrollments; returns `{ id }`. |
| `GET /patients/:patientId/wellness-enrollments` | Either `billing.read` or `billing.write` | Lists enrollments with dates, consent, status, plan, remaining service quantities, and transactions. |
| `POST /patients/:patientId/wellness-enrollments` | `billing.write` | Send `plan_id`, `owner_id`, `consent_name`, and `owner_consented: true`. Requires an active patient, current owner, and eligible active plan; returns `{ id }`. |
| `PUT /patients/:patientId/wellness-enrollments/:enrollmentId/cancel` | `billing.write` | Send `reason` to cancel an active enrollment. Returns `{ id }`; does not refund. |
| `POST /patients/:patientId/wellness-enrollments/:enrollmentId/transactions` | `billing.write`; also `billing.refund` for refunds | Send `kind` (`payment` or `refund`), positive integer `amount_minor`, `method` (`cash`, `check`, `external_card`, `card_not_present`, or `gift_card`), and `reference` (no card details). Returns `{ id }`. |

The enrollment starts on the current clinic-local date and ends at the exclusive term end date. The API returns 409 for overlapping terms for the same patient and owner, payments beyond the remaining plan price, or refunds beyond the net recorded payments.

## Pet insurance policies and claims

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/insurance-policies` | Either `billing.read` or `billing.write` | Lists the patient's policies and versions. |
| `POST /patients/:patientId/insurance-policies` | `billing.write` | Send `insurer`, `policy_number`, optional `holder` and optional nullable `starts_on` / `ends_on` dates. Returns the saved policy. |
| `PUT /patients/:patientId/insurance-policies/:policyId` | `billing.write` | Send the policy fields and current `version`; returns the updated policy. |
| `GET /invoices/:invoiceId/insurance-claims` | Either `billing.read` or `billing.write` | Returns `{ patient_id, voided, policies, claims }`; policies are filtered by the patient's clinic-local visit date. |
| `POST /invoices/:invoiceId/insurance-claims` | `billing.write` | Send an eligible `policy_id` and optional `notes`. Returns the new draft claim. No new claims on voided invoices. |
| `PUT /invoices/:invoiceId/insurance-claims/:claimId` | `billing.write` | Send `status`, `claim_reference`, `notes`, and current `version`. Returns the saved claim. |
| `GET /invoices/:invoiceId/insurance-claims/:claimId/form.pdf` | All of `billing.read`, `clinical.read`, `clinical.export` | Downloads `pet-insurance-claim.pdf` with invoice lines and available signed SOAP text, structured exam, and addenda. Unsigned notes are excluded. |

Allowed transitions are draft → submitted, submitted → approved or denied, approved → paid, and denied → submitted. Updating a claim never posts an invoice payment. Stale versions, duplicate claims for the invoice and policy (including matching insurer and policy-number snapshots), and invalid transitions return 409. Policy corrections can refresh a draft snapshot only if it still covers the visit and the update would not duplicate another claim snapshot on the invoice.

## Clinic cutover CSV import and export

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `POST /clinic-import/preview` | `staff.manage` plus write access for every nonblank CSV supplied | Read-only dry run. |
| `POST /clinic-import/apply` | `staff.manage` plus write access for every nonblank CSV supplied | Revalidates the upload and creates ready rows in one transaction; duplicates or rejections return 409 without writing any records. |
| `GET /clinic-import/export/:kind` | `staff.manage` plus read access for the selected dataset | Downloads a UTF-8 `text/csv` attachment named `clinic-<kind>-export.csv` with `Cache-Control: no-store`. Headers match the import fields, formula-like text is escaped, and each download appends `registry.csv_export_downloaded` with the kind and row count. |

Dataset keys for JSON fields and `:kind` are `clients`, `patients` (pets), `catalog`, `opening_balances`, `appointments`, and `reminders`. See [dataset permissions](Roles-and-Permissions#clinic-cutover-csv-import-and-export). Clients and pets are tenant-wide; other exports are location-scoped.

Both POST routes accept JSON with a stable `source`, CSV text in any subset of the dataset keys (at least one data row in total), and an optional `mapping` keyed by dataset. Each mapping maps canonical fields such as `source_id` to uploaded headers. Each file accepts up to 1,000 data rows and 500,000 characters; see the [runbook](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/clinic-csv-import.md) for default headers.

The response includes one row array per dataset plus `can_apply`, `batch_id`, and `created` (counts keyed by dataset). Each row has `line`, `source_id`, `name`, `status` (`ready`, `duplicate`, `rejected`, or `already imported`), and `messages`. Only an apply that creates records returns a non-null `batch_id` and appends `registry.csv_import_applied`. Reruns key on normalized source name, record kind, and source ID within the tenant for clients and pets and within the location for other datasets. They do not update existing records.

## Prospective clinical orders and charge reconciliation

These routes are relative to `/appointments/:appointmentId`. Read access for this group means any of `billing.read`, `billing.write`, `charges.write`, or `estimate.read`.

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /orders` | Read access | Lists orders, including estimate provenance, lifecycle status, provider, catalog mapping, and linked charge status. Order notes are blank without `clinical.read`. |
| `POST /orders` | `charges.write` | Create a standalone order. Send a description or `catalog_item_id`, with optional `order_type` (`lab`, `procedure`, `prescription`, `service`), `quantity` (1–999, default 1), `provider_id`, and `notes`. Returns the new order (201). |
| `POST /orders/from-estimate` | `charges.write` | Send `{version, lines: [{item_id, quantity, order_type?, provider_id?}]}` for the current approved revision. Expands bundles into component orders with frozen prices; already ordered, non-cancelled lines are not recreated. Returns the order list (201). |
| `PATCH /orders/:orderId` | `charges.write` | Update `catalog_item_id`, `order_type`, `quantity`, `provider_id`, or `notes`. Catalog mapping cannot change on estimate-snapshot orders. An included charge blocks mapping or quantity changes until excluded. Updates the provider on an included linked charge and can capture a charge for a completed order with no included charge. Returns the order (200). |
| `POST /orders/:orderId/status` | `charges.write` | Send `{status}` as `in_progress`, `completed`, or `cancelled`; cancellation also requires `reason`. Returns the order (201). |
| `GET /charge-reconciliation` | Read access | Returns `{pending_orders, missed_charges, excluded_charges, duplicate_charges}`. Duplicate flags identify included charges sharing an item or source action, not confirmed errors. |
| `GET /orders.csv` | Read access | Downloads `clinical-orders-<appointmentId>.csv` with order and charge fields. Notes are blank without `clinical.read`. |
| `GET /charge-reconciliation.csv` | Read access | Downloads `charge-reconciliation-<appointmentId>.csv` with pending, missed, excluded, and possible duplicate rows. |

Writes require a checked-in, open visit. Orders start as `ordered` and can move directly to `completed` or `cancelled`, or via `in_progress`. Completed and cancelled statuses are terminal; repeating the current status returns the order without another charge. Completion captures or links an included charge for mapped work, with the order provider or the appointment provider as fallback. Unmapped work can be completed without a charge and mapped later. Cancellation never captures a charge. The existing `POST /charges/convert` route still records already completed estimate work directly.

## Missed charges and checkout

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /appointments/:appointmentId/missed-charges` | Any of `billing.read`, `billing.write`, `charges.write` | Returns an array of misses (200), empty after checkout. |
| `GET /appointments/:appointmentId/checkout` | Either `billing.read` or `billing.write` | Returns `receipt`, `note_signed`, and the four reconciliation arrays (200). Receipt is null before posting; `missed_charges` is empty after posting. Before posting, a billing writer without `estimate.read` also receives `estimate_version`. With `?include=account`, adds `tax_exempt` and `available_credit_minor`. |
| `POST /appointments/:appointmentId/checkout` | `billing.write`; also `billing.override` for custom lines | Send `version`, optional `method` (`cash`, `check`, or `external_card`) **or** `payments`, and optional `expected_total_minor`, `charge_ids`, `estimate_version`, `acknowledge_unsigned`, `acknowledge_variance`, `acknowledge_missed_charges`, and `lines`. Custom lines contain `description`, `quantity`, `unit_price_minor`, `override_reason`, and optional nullable `provider_id`. Returns the posted receipt (201). |

A miss includes `source_action`, `kind`, `description`, nullable `catalog_item_id` and `provider_id`, and `issue` (`missing_mapping` or `uncharged`). A `clinical_order` miss includes `order_id` and `estimate_version`; capture it by PATCHing the order with its `catalog_item_id`. Capture `dental`, `anesthesia`, or `vaccination` misses by POSTing to the visit's `/charges` with the source and provider, a priced `item_id`, `quantity: 1`, and `level: "standard"`.

Checkout returns 409 if any orders are still `ordered` or `in_progress`. The server also rechecks misses under the appointment lock; remaining misses require `acknowledge_missed_charges: true` and are audited as `invoice.missed_charges_acknowledged` with their `source_actions` on successful posting. Acknowledgement cannot bypass the pending-order guard. State/version, unsigned note, inpatient discharge, and estimate guards still apply. In both checkout responses, `receipt.lines` include nullable `provider_id` and `provider_name`. Posting carries over the draft charge's provider to each bundle component and defaults any otherwise unattributed line to the appointment provider.

When using `payments`, each entry contains `method`, `amount_minor`, and optional `payer_name` and `processor_ref`. Invalid checkout input, including a custom line provider outside the location, returns 400; checkout on an appointment without a visit returns 404.

With `?include=account`, the checkout GET also returns `wellness` (null unless an eligible enrollment is available before posting and the caller has `billing.write`). The context contains `enrollment_id`, `name`, and services with remaining quantities. To apply benefits, POST checkout with `wellness: { enrollment_id, redemptions }`, where each redemption has `charge_id`, zero-based `component`, and positive integer `quantity`. The API rechecks the selection under lock and returns 409 if it changed. Receipt lines show nullable `wellness_quantity` and `wellness_savings_minor`. Voids restore used units without deleting redemption rows.

`GET /billing/reconciliation?date=YYYY-MM-DD` and `POST /billing/reconciliation` require `billing.reconcile`. Totals include plan payments in the per-method payment fields and plan refunds in `refunds` and `refunds_by_method` for the clinic-local business date. POST returns the saved tally's `id` and these totals in `expected`.

## Revenue by provider

`GET /reports/financial` (200 JSON, `reports.financial`) and `GET /reports/financial/export` (200 CSV, additionally `reports.export`) accept optional `from` and `to` in YYYY-MM-DD, with a 400 for invalid ranges. The JSON report contains `kind`, `from`, `to`, `today`, `currency`, `time_zone`, and `sections`. In the **Revenue by provider** section, each row is `{label, revenue}` (revenue is a string of minor units). The aggregation uses invoice-line providers, then appointment providers as fallback, with **Unassigned** when neither exists. Invoice credits are allocated in proportion to pre-tax line amounts.
