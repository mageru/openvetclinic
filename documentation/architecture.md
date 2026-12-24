# OpenVetClinic architecture proposal

**Status:** Proposed, with shipped sections labeled below · **Scope:** Single-clinic MVP and path to v1 · **Input:** [Product requirements v0.4](requirements.md)

Start with a **modular monolith on PostgreSQL**. Run a web API and a separate worker from the same TypeScript codebase. Keep stock writes in the same transaction as the completed charge or vaccination that caused them; isolate vendor calls and background work so they cannot block that transaction. Keep clinic and location boundaries in the data model without building a multi-location product (AD-2, NF-11).

## 1. Decisions at a glance

| Area | Proposal | Why not the alternative yet? |
|---|---|---|
| Staff web app | React + Vite responsive SPA, installable as a PWA; shared components with a separately served client portal entry point in v1 | No server-rendering requirement for staff workflows; no native tablet app to maintain (NF-1, UX-21) |
| API | TypeScript and NestJS on Node.js, versioned REST and generated OpenAPI | NestJS modules and guards give clear dependency and access boundaries; bare Fastify would require defining those conventions ourselves |
| Data | PostgreSQL 16+; schema per domain, single primary for transactional writes | Splitting databases now would make clinical-to-billing consistency harder |
| Background work | Graphile Worker in PostgreSQL; transactional outbox for cross-module events and provider dispatch | No Redis or broker to operate at MVP scale; use separate API/worker connection pools and cap worker concurrency |
| Status updates | Server-sent events (SSE), signaled by PostgreSQL LISTEN/NOTIFY | Board traffic is server-to-client; WebSockets add two-way session handling without a current need |
| Search | PostgreSQL exact/prefix indexes, `pg_trgm`, and full-text search where appropriate | No external search cluster or indexing pipeline at one clinic's scale |
| Files | Proposed production design: private S3-compatible object storage with metadata and links in PostgreSQL. The demo stores clinical attachments and signed consent PDFs in PostgreSQL. | Object storage keeps photos, PDFs and exports out of database backups and query paths; storing consent PDF bytes with the form makes signing and archiving atomic |
| Identity | Staff OIDC, clinic-managed permissions; separate passwordless client sessions in v1 | Delegate staff credential security to an identity provider without coupling clinic permissions to IdP groups |

## 2. System context and containers

The diagrams in this section show the proposed topology. Today, NestJS serves the React staff workspace, client portal, and REST API from the same process. The local Compose stack runs PostgreSQL and Mailpit only. A separate Node.js worker polls for reminders, recalls, and scheduled reports; webhook delivery runs in the API process. See [current architecture](../docs/wiki/Architecture.md) and the [deployment guide](admin-deployment.md).

```mermaid
flowchart LR
    Staff["Clinic staff and tablet users"] --> StaffWeb["Staff PWA"]
    Board["Staff wall display (#wall)"] --> StaffWeb
    Owners["Pet owners"] --> Portal["Mobile portal and requests (demo)"]
    StaffWeb -->|"HTTPS REST / SSE"| API["NestJS API"]
    Portal -->|"HTTPS REST"| API
    IntegrationClient["External integration client"] -->|"Scoped API key over HTTPS"| API
    API -->|"Signed outbound event POST"| IntegrationReceiver["External webhook receiver"]
    Owners -->|"Expiring discharge link (demo)"| API
    API <-->|"OIDC"| IdP["Staff identity provider"]
    API <-->|"SQL and LISTEN/NOTIFY"| DB[("PostgreSQL")]
    Worker["Graphile Worker process"] <-->|"Jobs, outbox and SQL"| DB
    API --> Objects[("Private object storage")]
    Worker --> Objects
    Worker --> Comms["SMS / email providers"]
    API -->|"Discharge email over SMTP (demo)"| Comms
    Worker --> Vendors["Lab and accounting vendors (planned)"]
    StaffWeb -->|"Hosted fields / terminal"| Pay["Payment processor"]
    Portal -.->|"Hosted checkout (proposed)"| Pay
    Pay -->|"Signed webhook"| API
    Comms -->|"Delivery / inbound webhook"| API
    Vendors -->|"Inbound results (planned)"| API
```

The API is authoritative for permissions, business rules and durable writes. The proposed worker handles provider calls, PDF generation, reminders, imports and exports; provider outages must not prevent non-dependent work such as charting. Shipped on-demand workflows run in the API: it sends requested discharge and account statement email, generates consent archives and statement PDFs, and builds clinical record and accounting exports. Use the same deployable image with distinct API and worker entry points and a one-off migration command. No separate service is needed for an individual module at launch.

The shipped lab and attachment paths run entirely inside the staff app, API, and PostgreSQL:

```mermaid
flowchart LR
    Chart["Patient chart: orders, results, SVG trends"] <-->|"REST"| Labs["Labs API"]
    Queue["Doctor queue: review and follow-up"] <-->|"REST"| Labs
    Files["Visit or chart: select file or capture photo"] <-->|"JSON upload / binary read"| Attachments["Attachments API"]
    Labs <--> DB[("PostgreSQL clinical schema")]
    Attachments <--> DB
```

### Request paths

| Path | Contract |
|---|---|
| Interactive read | Staff web app requests a patient summary or a calendar window. The API checks scope, fetches a bounded read model, and records an access event for medical-record views. The chart timeline loads separately in pages. |
| Workspace search | The palette filters permitted commands locally and debounces record lookups through `GET /api/v1/search?q=…`. The API returns at most eight records per result type, filtered by the signed-in staff member's permissions. |
| Interactive write | The API validates the caller and current record version, executes a domain command, and returns the committed state. On rejection, the UI retains input and explains what to do next. |
| Long or unreliable work | The API accepts the request and records a job or outbox event. The worker performs the work and publishes a durable result; the UI shows status without holding the original request open. |
| Vendor callback | Verify the callback, durably record the provider event, and acknowledge it without retrying a vendor call inline. Process duplicates and out-of-order events against the affected aggregate's current state. Acknowledgment means accepted, not applied. |

## 3. Modules and contracts

| Module / schema | Owns | Exposes to other modules |
|---|---|---|
| Identity and clinic admin / `identity` | Clinic and location settings, staff profiles and credentials, role grants, room/resource catalog | Actor and scope resolution, authorization checks, settings |
| Clients and patients / `registry` | Expanded profiles, household roles, patient identity and lifecycle, duplicate merges, ownership and sympathy card history | Patient summary, contact and tag search; transactional booking and message updates on transfer or death |
| Scheduling / `scheduling` | Appointment types, provider shifts, staff and online bookings, multi-pet visits, room/resource reservations, check-in and on-site status | Availability, scoped state transitions, board snapshot; `BoardChanged` |
| Client portal / `portal` | Client magic links, household sessions, appointment requests | Household record summary and request actions; staff can link appointments or decline requests |
| Clinical / `clinical` | Visits, SOAP notes and templates, signed addenda, consent forms and PDF archives, discharge instructions and delivery, vitals, dental charts, anesthesia records and timed observations, lab orders and review, prescriptions, controlled-drug bottle ledger, vaccines, staff tasks, attachments | Chart, doctor results queue, and clinical action commands, on-demand record export, dose checks, issuance, labels and controlled-drug attestation; structured dental, anesthesia, and vaccination records for missed-charge review; `ClinicalActionRecorded` |
| Inpatient / `inpatient` | Admissions, cage assignments, recurring orders, and hourly treatment entries | Requires an open checked-in visit; coordinates boarding blocks, draft charges, and board notifications in PostgreSQL transactions |
| Inventory / `inventory` | Per-location lot balances, expiry, receiving, counts, adjustments, transfers and append-only movements | Lot selection, stock consumption and reversal, and location-scoped stock reports |
| Billing / `billing` | Catalog and bundle components, price levels, estimates, provider-attributed draft charges and invoice lines, invoices, taxes, payments, credits, refunds, statements and collections history | Component price snapshots; estimate, charge, checkout, allocation and reconciliation commands; missed-charge detection and line attribution for financial reporting; receivables aging and collections |
| Communications / `comms` | Reminders, templates, messages and delivery state | Delivery requests; opt-in and patient eligibility rechecked before sending |
| Client outreach / `clinical` and `registry` | SMS threads and templates, visit surveys, marketing campaigns and channel consent | Staff inbox, signed feedback and unsubscribe forms, and resumable sends with recipient outcomes |
| Integrations / `integrations` | Implemented: scoped key metadata, webhook subscriptions and delivery queue. Broader adapter boundary: external IDs and inbound receipt/dedupe. | Versioned public REST, staff management, and signed outbound domain events (AD-5); provider adapters are separate. |
| Compliance / `compliance` | Retention policy, checklist, legal holds, incidents, and privacy requests | Staff compliance overview, subject-data export, and hold-checked anonymization (AD-8, NF-6, NF-7) |
| Reporting / `reporting` | Read models and export jobs | Clinic dashboards and authorized reports; no transactional writes |
| Audit / `audit` | Access, clinical, financial, inventory and permission history | Append and authorized read/export; no edit/delete API |

```mermaid
flowchart LR
    API["API and application commands"] --> Access["Identity / clinic admin"]
    API --> Registry["Clients / patients"]
    API --> Schedule["Scheduling / status"]
    API --> Clinical["Clinical"]
    Clinical --> Documents["Consent archive and discharge instructions"]
    Clinical --> Tasks["Staff tasks"]
    Tasks -->|"Current overdue count"| Reporting
    API --> Inpatient["Inpatient"]
    API --> Boarding["Boarding / kennel blocks"]
    API --> Grooming["Grooming / service and pickup"]
    API --> Reporting["Reporting queries"]
    Inpatient --> Clinical
    Inpatient --> Schedule
    Inpatient --> Boarding
    Inpatient -->|"Completed catalog-linked treatment"| Billing
    Clinical --> Charge["Visit action coordinator"]
    Clinical --> Medications["Prescriptions and controlled-drug ledger"]
    API --> Stock["Inventory lots and movement ledger"]
    Clinical -->|Tracked vaccination uses selected lot| Stock
    Charge --> Billing["Billing"]
    Billing -->|Completed charge uses stock or links prior dose| Stock
    Reporting -->|Stock balances and expiry| Stock
    Charge --> Audit["Audit"]
    Medications --> Audit
    Charge --> Events[("Outbox")]
    Registry --> Events
    Schedule --> Events
    Billing --> Events
    Events --> Worker["Worker"]
    Worker --> Comms["Communications"]
    Worker --> Adapter["Integration adapters"]
    Worker --> Reporting
```

The diagram above is the target module layout. In the implemented registry workflows, the API coordinates merges, ownership transfers, and bereavement directly in PostgreSQL rather than publishing a worker event to perform those writes:

```mermaid
flowchart LR
    API["Registry API"] --> Registry["Registry transaction"]
    Registry --> Audit["Audit and registry history"]
    Registry -->|Relink or cancel eligible bookings| Schedule["Medical appointments, boarding and grooming"]
    Registry -->|Suppress or requeue eligible jobs| Messages["Appointment messages and recalls"]
    Messages --> Worker["Reminder worker"]
    API -->|Optional staff-initiated sympathy card| SMTP["SMTP provider"]
```

- Modules own their writes. Call typed in-process commands for synchronous work, passing a shared transaction context when consistency is required. Do not write another module's tables directly; chart composition and reporting can use explicitly published read contracts.
- Keep an infrastructure outbox alongside authoritative writes. Commit event ID, tenant scope, schema version, aggregate ID and minimal payload in the same transaction. A worker dispatcher enqueues handlers, tracks delivery and retries with backoff; handlers deduplicate by event ID and use provider idempotency keys where supported. Persist failed jobs for review and replay; delivery is at least once, not exactly once.
- The shipped inpatient commands use the same PostgreSQL `LISTEN/NOTIFY` board feed as appointment changes. `GET /board/events` sends a `board` event with connection health, not patient data. The read-only `#wall` view fetches `GET /board` and `GET /inpatient/wall` when events arrive and on a 15-second timer, so the display refreshes even without SSE. These routes all require a staff session with `appointments.read`; the ward endpoint omits client, financial and detailed clinical fields (PS-1, PS-7, UX-22).
- AD-5 is implemented: [public integration routes](../docs/wiki/API.md#public-integrations) use scoped keys, cursor pagination on lists, and signed outbound webhooks. Staff manage keys and subscriptions under `/api/v1/integrations/*` with `integrations.manage`. Rate limits and request idempotency keys are not part of this implementation.

### Integration boundary

| Adapter | What crosses the boundary |
|---|---|
| Payments | Send the local attempt ID, amount and currency. Map the external ID back to the attempt; permissions, invoices and allocations remain in Billing. |
| Communications | Send the minimum contact and message content needed. Store provider delivery IDs and inbound events; keep patient linkage and consent in the clinic system. |
| Labs and imaging | Planned: link imported results to an existing order by verified identifiers; send unmatched results to review instead of attaching by name. The demo records orders and results manually. Keep DICOM storage/viewing in PACS (LB-3). |
| Accounting and cutover | Send summarized sales, tax and payment mappings to accounting, not medical records. Preview, apply, and export the six clinic cutover datasets as CSVs; broader PIMS migration still needs mapping and reconciliation (AD-3, BL-15). |
| Pet insurance | Authorized staff download a claim form and share it outside the app. There is no insurer submission or direct-pay adapter. Claim state stays separate from the invoice ledger (BL-10). |
| Public integrations | Scoped keys authorize selected versioned REST operations. Outbound webhooks send event and record IDs plus event-specific fields, not full patient or payment records. Bulk CSV import does not emit per-row events. |

### Implemented public API authorization and webhook delivery

Staff issue, rotate, and revoke keys in **Administration → Integrations**. An API key is bound to a tenant and location; PostgreSQL stores its SHA-256 hash, display prefix, scopes, and optional expiry. On public routes the API looks up the hash within that scope, checks expiry and revocation, then checks the route scope. It audits allowed and denied decisions for recognized keys without storing the supplied credential.

Registry creation, appointment transitions, invoice posting, and payment recording can enqueue a delivery per matching active subscription in their domain transaction. Enqueuing is best effort: a subscription locked by a concurrent change can be skipped, and an enqueue error rolls back to a savepoint rather than failing the clinic action. The API process listens for `ovc_webhooks` and also polls PostgreSQL every second; the reminder worker does not handle these deliveries.

```mermaid
sequenceDiagram
    participant Caller as Staff or scoped API caller
    participant API as Domain API
    participant DB as PostgreSQL
    participant Sender as Webhook dispatcher in API process
    participant Receiver as External HTTPS receiver
    Caller->>API: Authorized domain operation
    API->>DB: Domain write and enqueue matching deliveries
    DB-->>API: Commit
    API-->>Caller: Return domain result
    DB-->>Sender: NOTIFY after commit (polling fallback)
    loop Due attempt while retry budget remains
        Sender->>DB: Claim delivery and read current subscription
        Sender->>Receiver: POST exact JSON bytes with HMAC-SHA256 signature
        alt 2xx response
            Sender->>DB: Record delivered
        else Non-2xx response or network failure
            Sender->>DB: Record outcome and backoff or mark failed
        end
    end
```

Manual retry makes a failed or scheduled delivery due now without changing its event ID. Each attempt signs the Unix timestamp, a literal period, and the exact body bytes; receivers should verify the signature and deduplicate on event ID. See the [receiver contract](../docs/wiki/API.md#webhook-receivers).

Keep each adapter behind a typed interface. Develop against a simulator or a provider sandbox; contract-test payloads, retries and callbacks before enabling a provider in the pilot.

## 4. PostgreSQL data model

### Core schema sketch (§7)

| Owner | Entities and key relationships |
|---|---|
| Identity | `tenant` 1:N `location`; `staff` attaches to tenant and location via membership and permission grants; credentials attach to staff. The shipped `identity.staff.theme_preference` is `light` by default and also accepts `dark`. |
| Registry | `registry.client` stores primary and additional contact details, consent/preferences, notes, alerts, referral information, and tags. `registry.household_member` links named contacts and their roles to a client. `registry.patient.client_id` identifies the current owner; a patient retains identity across transfers. |
| Scheduling | `shift` references staff/location; an `appointment` references a location, client, patient, appointment type and provider, with optional room and equipment assignments; transitions are timestamped. Hours, closures, and resources belong to a location. |
| Clinical | `visit` references patient and location. The demo stores one versioned SOAP note per visit in `clinical.note` (including vitals and structured exam findings), zero or more `clinical.note_addendum` rows linked to that note, and one `clinical.soap_template` per tenant/location/appointment type. Dental charts and anesthesia records link separately to the visit. Structured lab orders, analyte results, follow-ups, and attachments use the tables below. Vaccine administration can reference a stock lot. |
| Inpatient | `inpatient.admission` links an open appointment and patient to a kennel, a live kennel block, the care team, and optional estimate revision and deposit. Each admission has recurring `treatment_order` rows and per-slot `treatment_entry` records. |
| Inventory | `inventory.lot` identifies a catalog product's lot number and optional expiry. `inventory.movement` records signed dispense-unit deltas per stock location, with actor, reason and optional count, transfer, charge or vaccination reference. `clinical.vaccination.stock_lot_id` records the administered lot; `inventory.vaccination_charge` links each already-consumed dose to at most one charge. |
| Billing | `billing.catalog_item` stores barcode, track-stock flag, purchase unit, conversion, cost and markup. `billing.bundle_component` links bundles to quantities of products or services. Estimates and charges snapshot prices; `billing.invoice_line.charge_component` distinguishes lines expanded from the same charge. Charges and invoice lines can each reference a production provider. Payment allocations support splits, credits and deposits; refunds reference the original payment. |
| Communications | `reminder_rule` references a product/service; `reminder` links rule, patient, recipient and due date; `message` records attempts and delivery |
| Integrations | Scoped API keys, webhook subscriptions, and per-subscription delivery logs are stored separately from internal appointments and reminder queues. |
| Compliance | One retention policy per location; checklist items, incident reviews, legal holds, and privacy requests are location-scoped. |
| Audit | `audit_event` records scope, actor, action, subject, correlation ID, time, minimal metadata, previous digest and event digest |

### Implemented onboarding and recovery relationships

Migration [056](../database/056_onboarding_and_recovery_drills.sql) introduces personal guided tour state and backup and recovery run history.

```mermaid
erDiagram
    STAFF ||--o{ STAFF_TOUR_PROGRESS : saves
    LOCATION ||--o{ BACKUP_RUN : records
    LOCATION ||--o{ RECOVERY_DRILL : records
    STAFF o|--o{ BACKUP_RUN : triggers
    STAFF o|--o{ RECOVERY_DRILL : triggers
    BACKUP_RUN o|--o{ RECOVERY_DRILL : supplies_snapshot
```

Tour definitions and contextual help live in `shared/onboarding.ts`; `identity.staff_tour_progress` stores the step index, completed steps, status, and timestamps per tenant, location, staff member, and tour. The API checks step permissions and audits completions. The browser reloads saved progress and routes the floating stepper to the relevant pages.

`ops.backup_run` records dump size, SHA-256, WAL LSN, and attachment counts and bytes. The paired manifest also captures the snapshot time used by the drill. `ops.recovery_drill` records measured RPO/RTO, estimated row loss, and outcomes for charts, audit, billing, attachments, and duplicate prevention. The database-wide `ops.recovery_fence` has no location link: held databases reject new billing records, most API writes, reminder processing, and outbound webhook dispatch. Operator reconciliation and sign-off precede release.

### Implemented measured recovery sequence

```mermaid
sequenceDiagram
    actor Operator
    participant Runner as API or CLI drill runner
    participant Source as Clinic PostgreSQL
    participant Storage as Private dump and manifest
    participant Scratch as Isolated PostgreSQL
    Operator->>Runner: Start a measured drill
    Runner->>Source: Acquire operations lock and export snapshot
    Runner->>Storage: Save pg_dump archive and manifest
    Runner->>Runner: Record simulated outage and start restore timer
    Runner->>Storage: Verify archive size and digest
    Runner->>Scratch: Restore using pg_restore and activate hold
    Runner->>Scratch: Check charts, audit, billing, attachments and duplicate prevention
    Runner->>Scratch: Drop scratch database
    Runner->>Source: Save outcome, RPO, RTO, row loss and checks
    Runner-->>Operator: Return passed or failed result
```

This is a logical restore test, not physical WAL replay or promotion. See the [operator runbook](../docs/wiki/Admin-Deployment.md#backups-and-upgrades) for backup scheduling, PITR, and the checks required before reopening a recovered clinic.

### Implemented compliance relationships

Migration [`050_compliance_retention_privacy.sql`](../database/050_compliance_retention_privacy.sql) seeds one retention policy and six checklist items for each existing and new location. Holds reference a client or patient for those scopes; a clinic hold has neither subject foreign key. Privacy requests always reference the client. The clinic location and actor references use tenant-scoped composite keys.

```mermaid
erDiagram
    LOCATION ||--|| RETENTION_POLICY : configures
    LOCATION ||--o{ CHECKLIST_ITEM : tracks
    LOCATION ||--o{ LEGAL_HOLD : registers
    LOCATION ||--o{ INCIDENT : logs
    LOCATION ||--o{ PRIVACY_REQUEST : tracks
    CLIENT o|--o{ LEGAL_HOLD : "client scope"
    PATIENT o|--o{ LEGAL_HOLD : "patient scope"
    CLIENT ||--o{ PRIVACY_REQUEST : concerns
    STAFF o|--o{ RETENTION_POLICY : updates
    STAFF o|--o{ CHECKLIST_ITEM : reviews
    STAFF ||--o{ LEGAL_HOLD : places
    STAFF o|--o{ LEGAL_HOLD : releases
    STAFF ||--o{ INCIDENT : reports
    STAFF o|--o{ INCIDENT : reviews
    STAFF ||--o{ PRIVACY_REQUEST : creates
    STAFF o|--o{ PRIVACY_REQUEST : completes
```

Client merges move hold and privacy request references to the surviving client. Patient merges move hold references to the surviving patient.

### Implemented integration relationships

Migration [`048_public_api_webhooks.sql`](../database/048_public_api_webhooks.sql) adds the three `integrations` tables. Composite keys include tenant and location. API keys and subscriptions have no foreign key to one another. Deleting a subscription cascades to its delivery rows; a delivery is unique for its subscription and event ID within the tenant and location.

```mermaid
erDiagram
    STAFF ||--o{ API_KEY : creates
    STAFF o|--o{ API_KEY : revokes
    API_KEY o|--o{ API_KEY : "is predecessor of"
    STAFF ||--o{ WEBHOOK_SUBSCRIPTION : creates
    WEBHOOK_SUBSCRIPTION ||--o{ WEBHOOK_DELIVERY : queues
    API_KEY {
        uuid tenant_id PK, FK
        uuid location_id PK, FK
        uuid id PK
        text key_prefix
        text key_hash UK
        text_array scopes
        timestamptz expires_at
        timestamptz revoked_at
        uuid rotated_from_id FK
    }
    WEBHOOK_SUBSCRIPTION {
        uuid tenant_id PK, FK
        uuid location_id PK, FK
        uuid id PK
        text target_url
        text signing_secret
        text_array events
        boolean active
        int max_retries
    }
    WEBHOOK_DELIVERY {
        uuid tenant_id PK, FK
        uuid location_id PK, FK
        uuid id PK
        uuid subscription_id FK
        uuid event_id
        jsonb payload
        text status
        int attempt_count
        int max_attempts
        timestamptz next_attempt_at
    }
```

### Implemented purchasing relationships

Migration `033_vendors_purchase_orders.sql` adds these inventory tables and the optional `inventory.movement.purchase_order_line_id` link:

```mermaid
erDiagram
    VENDOR ||--o{ VENDOR_ITEM : supplies
    CATALOG_ITEM ||--o{ VENDOR_ITEM : maps
    VENDOR o|--o{ REORDER_RULE : preferred_by
    CATALOG_ITEM ||--o{ REORDER_RULE : configured_by
    STOCK_LOCATION ||--o{ REORDER_RULE : sets
    VENDOR ||--o{ PURCHASE_ORDER : supplies
    STOCK_LOCATION ||--o{ PURCHASE_ORDER : receives
    PURCHASE_ORDER ||--|{ PURCHASE_ORDER_LINE : contains
    CATALOG_ITEM ||--o{ PURCHASE_ORDER_LINE : identifies
    PURCHASE_ORDER_LINE o|--o{ MOVEMENT : receipts
    LOT ||--o{ MOVEMENT : records
```

Vendors are tenant-wide; vendor-item mappings belong to a catalog location. Reorder rules and purchase orders keep the catalog location and stock location distinct. Reorder suggestions derive from usable lots at the stock location and the unreceived balance of ordered or partially received lines. Draft lines snapshot vendor SKU, cost, purchase unit, and conversion; ordering rechecks the conversion. Receipt transactions lock stock and the order, convert received purchase units using the snapshot, and update the lines and order status alongside append-only movements. A failed receipt leaves both order and ledger unchanged. Supplier submission is outside the app.

### Implemented staff workforce relationships

Migration `034_staff_credentials_swaps_timeclock.sql` adds staff credentials, skills, requests, and time entries. The diagram shows the staff and shift references within a tenant and location.

```mermaid
erDiagram
    STAFF ||--o{ STAFF_CREDENTIAL : holds
    STAFF ||--o{ STAFF_SKILL : has
    STAFF ||--o{ TIME_OFF_REQUEST : requests
    STAFF o|--o{ TIME_OFF_REQUEST : reviews
    STAFF ||--o{ SHIFT_SWAP_REQUEST : initiates
    STAFF ||--o{ SHIFT_SWAP_REQUEST : receives
    STAFF o|--o{ SHIFT_SWAP_REQUEST : reviews
    STAFF_SHIFT o|--o{ SHIFT_SWAP_REQUEST : offered_shift
    STAFF_SHIFT o|--o{ SHIFT_SWAP_REQUEST : return_shift
    STAFF ||--o{ TIME_ENTRY : clocks
    SHIFT_ROTATION_TEMPLATE ||--|{ SHIFT_ROTATION_SLOT : defines
    LOCATION ||--o{ COVERAGE_RULE : sets
    LOCATION ||--o{ ON_CALL_ROTATION : defines
    ON_CALL_ROTATION o|--o{ ON_CALL_ASSIGNMENT : generates
    STAFF_SHIFT ||--o| ON_CALL_ASSIGNMENT : backs
    STAFF o|--o{ ON_CALL_ASSIGNMENT : acknowledges
    STAFF ||--o{ SHIFT_NOTIFICATION : receives
    STAFF_SHIFT o|--o{ SHIFT_NOTIFICATION : references
```

`identity.staff_credential` stores optional issue and expiry dates; the API computes alerts from the location's date. `identity.staff_skill` stores normalized tags. The two `scheduling` request tables retain the decision, reviewer, and note. Approval commits roster changes and appointment review flags together. Swap requests retain original dates and times even if a referenced shift is deleted; a stale shift cannot be approved. The database exclusion constraint prevents overlapping working or on-call shifts for the same staff member.

`scheduling.time_entry` stores one open clock-in per staff member and location, an optional active break timestamp, and accumulated break seconds. Timesheets subtract breaks from elapsed time and group entries by the clinic-local clock-in date. The payroll endpoint audits exports and excludes open entries.

Migration [058](../database/058_staff_rotations_coverage_oncall_notifications.sql) adds `scheduling.shift_rotation_template` and `shift_rotation_slot` for reusable cycles, `coverage_rule` for weekday role and skill thresholds, `on_call_rotation` and `on_call_assignment` for tiered duties, and `shift_notification` for recipient-scoped in-app notices. A rule's skill names match `identity.staff_skill` tags; they are not foreign keys. Coverage evaluates the location's distinct available staff before the staff or role filter is applied. A duty has one backing `staff_shift`; deleting a rotation preserves its assignments, while deleting the shift removes the assignment but preserves notices.

#### Roster changes and personal notices

```mermaid
sequenceDiagram
    actor Manager
    participant API as Staff API
    participant DB as PostgreSQL
    actor Staff
    Manager->>API: Apply rotation or hand off an on-call duty
    API->>DB: Begin transaction and lock affected staff
    API->>DB: Check overlaps, write shifts and assignments as applicable
    API->>DB: Record notices, audit events and appointment review flags
    API->>DB: Commit
    API-->>Manager: Return result and flagged appointments
    Staff->>API: GET /api/v1/my-roster
    API->>DB: Read shifts, duties and notices for signed-in staff
    API-->>Staff: Return personal roster and unread count
    Staff->>API: Acknowledge own duty or mark own notices read
    API->>DB: Update acknowledgement or read timestamp
```

### Implemented scheduling workflows

Migration `030_waitlist_recurring_triage_noshow.sql` adds the following clinic-location-scoped records in `scheduling`:

| Table | Responsibility |
|---|---|
| `appointment_series` | Groups appointments by `series_id` and `occurrence_index`. The API commits all occurrences in one transaction or rolls back on a conflict. Series cancellation touches only future booked or confirmed visits without an active inpatient admission. |
| `waitlist_entry`, `waitlist_offer` | Store patient preferences and optional linked appointment, plus offered slot, delivery state, and response. Eligible openings can queue an offer, but never hold a slot. The worker rechecks contact eligibility; the acceptance transaction revalidates the slot, books or moves the visit, and records acceptance. |
| `triage_entry` | Stores patient, optional appointment, priority, arrival, and versioned state. Reads preserve the chief complaint and redact vitals and triage notes without `clinical.read`. The board polls the triage queue for waiting counts. |
| `attendance_policy`, `attendance_event` | Store the location's late-cancel window and fee amounts and record qualifying no-shows and late cancellations. A unique key prevents duplicate events of the same kind for an appointment. Waivers are audited; fees do not automatically write invoices. |

The migration also adds `appointment_type.is_procedure` and `appointment.drop_off_at`, `pick_up_at`, `pre_op_instructions`, and `fasting_hours`. Per-type `reminder_rule` settings add email and SMS opt-ins, lead times, and templates for the `pre_op` and `fasting` reminder kinds. Rescheduling suppresses obsolete reminders and queues messages for the new visit details.

### Implemented online booking, multi-pet, and telemedicine relationships

Migration [049](../database/049_online_booking_multipet_telemedicine.sql) adds the relationships below. A tenant-wide appointment type can enable online booking or telemedicine and set new-client eligibility, minimum lead time, maximum days ahead, and the deposit in cents. A location-specific `scheduling.appointment_type_provider` allowlist links that type to eligible staff.

```mermaid
erDiagram
    APPOINTMENT_TYPE ||--o{ APPOINTMENT : classifies
    APPOINTMENT_TYPE ||--o{ APPOINTMENT_TYPE_PROVIDER : limits
    STAFF ||--o{ APPOINTMENT_TYPE_PROVIDER : eligible
    APPOINTMENT ||--|{ APPOINTMENT_PATIENT : includes
    PATIENT ||--o{ APPOINTMENT_PATIENT : attends
    PATIENT ||--o{ APPOINTMENT : primary
```

`scheduling.appointment_patient` includes the primary pet plus any additional pets. `scheduling.appointment.patient_id` still selects the clinical notes and checkout patient. The booking API validates a common client, rejects deceased pets, and checks overlapping visits for every selected pet. An online appointment sets `booked_online` and stores `deposit_required_cents`. A telemedicine appointment stores an HTTPS `video_link`; the meeting provider is outside the application boundary.

`portal.booking_verification` is independent of the appointment: it stores a clinic-scoped challenge with channel/contact, keyed code hash, attempts, expiry, and use timestamp. A portal session instead identifies the existing household.

### Implemented online booking sequence

```mermaid
sequenceDiagram
    actor Client
    participant UI as Online booking page
    participant API as Clinic API
    participant DB as PostgreSQL
    participant Delivery as Email or SMS provider
    Client->>UI: Open booking page and choose a visit type and date
    UI->>API: GET online-booking/config and slots
    API->>DB: Read eligible types, providers and open times
    API-->>UI: Return clinic-local availability
    Client->>UI: Choose a time and enter or select pets
    opt Guest booking
        UI->>API: POST online-booking/request-code
        API->>DB: Save expiring challenge
        API->>Delivery: Send six-digit code
        Delivery-->>Client: Deliver code
    end
    Client->>UI: Confirm visit
    UI->>API: POST online-booking/book (portal session or guest proof)
    API->>DB: Validate session or code and recheck slot and pets in a transaction
    alt Checks pass
        API->>DB: Save appointment, primary and additional pets, deposit and optional video link
        API-->>UI: Return booking confirmation
        UI-->>Client: Show visit, recorded deposit and external meeting link if applicable
    else Checks fail
        API-->>UI: Return booking error
    end
```

The page does not reserve a slot before confirmation, collect a deposit, or carry video call media. See the [API reference](../docs/wiki/API.md#online-booking) and [booking guide](../docs/wiki/Online-Booking.md).

### Implemented clinic hours and resource relationships

Migration `036_clinic_hours_rooms_resources.sql` stores recurring local hours in `scheduling.clinic_hours` and full-day or timed closures in `scheduling.clinic_closure`. `scheduling.resource` holds both rooms and equipment. A tenant's appointment type can require a room category and link to equipment at a location via `appointment_type_equipment`. An appointment stores its optional `room_id` and links to equipment through `appointment_resource`.

```mermaid
erDiagram
    LOCATION ||--o{ CLINIC_HOURS : "configures by weekday"
    LOCATION ||--o{ CLINIC_CLOSURE : "schedules"
    LOCATION ||--o{ RESOURCE : "has rooms and equipment"
    LOCATION ||--o{ APPOINTMENT : "hosts"
    APPOINTMENT_TYPE ||--o{ APPOINTMENT : "classifies"
    APPOINTMENT_TYPE ||--o{ APPOINTMENT_TYPE_EQUIPMENT : "requires"
    APPOINTMENT_TYPE ||--o{ APPOINTMENT_TYPE_ELIGIBLE_PROVIDER : "limits"
    STAFF ||--o{ APPOINTMENT_TYPE_ELIGIBLE_PROVIDER : "is eligible"
    RESOURCE ||--o{ APPOINTMENT_TYPE_EQUIPMENT : "is required equipment"
    RESOURCE o|--o{ APPOINTMENT : "is assigned room"
    APPOINTMENT ||--o{ APPOINTMENT_RESOURCE : "reserves equipment"
    RESOURCE ||--o{ APPOINTMENT_RESOURCE : "is reserved equipment"
```

Scheduling transactions take a shared location row lock; settings edits take a conflicting lock. Resource row locks serialize scheduling writes that could reserve the same room or equipment. The `appointment_room_overlap` GiST constraint rejects overlapping assignments to the same room, excluding canceled and no-show visits. Equipment conflicts are checked in the API under lock. Hours and closures are evaluated in the clinic's time zone. Booking, recurring booking, and rescheduling allow an hours or closure override only with `schedules.manage` and an audited reason; waitlist acceptance revalidates without overrides. Adding a closure flags overlapping booked or confirmed visits in the same transaction and leaves their times unchanged.

Migration `065_ar_payment_plans_late_fees_and_provider_allowlists.sql` adds the location-scoped eligible staff list per appointment type. Booking and rescheduling apply it when selecting primary and assisting staff; waitlist offers use the same eligibility rules. Online booking additionally applies the separate online primary provider list.

The single-location calendar uses inclusive date ranges of up to 14 days. The UI offers list, provider and room day views and a Monday–Sunday week view. Resizing is form-based; pointer resizing and a multi-location calendar are not implemented.

### Implemented communications and intake relationships

Migration `037_communications_status_intake.sql` creates the tenant- and location-scoped tables `clinical.patient_communications` and `clinical.intake_form_requests`.

```mermaid
erDiagram
    PATIENT ||--o{ PATIENT_COMMUNICATIONS : has
    CLIENT ||--o{ PATIENT_COMMUNICATIONS : contacts
    VISIT o|--o{ PATIENT_COMMUNICATIONS : contextualizes
    APPOINTMENT o|--o{ PATIENT_COMMUNICATIONS : contextualizes
    INPATIENT_ADMISSION o|--o{ PATIENT_COMMUNICATIONS : contextualizes
    PATIENT ||--o{ INTAKE_FORM_REQUESTS : has
    CLIENT ||--o{ INTAKE_FORM_REQUESTS : receives
    APPOINTMENT ||--o{ INTAKE_FORM_REQUESTS : requests
    VISIT o|--o{ INTAKE_FORM_REQUESTS : attaches
```

Manual logs and outbound send outcomes share the communications table, with channel, direction, category, content, delivery state, occurrence time, and author. Communications appear in the chart timeline as `communication`. Scope-specific history keeps admission updates out of the Status board's appointment update history. Client and patient merges relink both tables; client merges revoke outstanding requests from the source client.

Intake stores request type, expiry, channel, status, and on submission the submitter name, structured answers, and summary. The public endpoint verifies an expiring HMAC-SHA256 token and locks the active request when accepting a submission. There is no client session. The chart can show submitted summaries before a visit exists; check-in attaches the request to the new visit in the same transaction.

### Implemented client outreach relationships

Migration `043_sms_inbox_surveys_marketing.sql` adds `clinical.sms_threads`, `clinical.sms_messages`, `clinical.sms_templates`, `clinical.survey_settings`, `clinical.visit_surveys`, `clinical.marketing_campaigns`, and `clinical.marketing_campaign_recipients`. It adds separate `marketing_email` and `marketing_sms` consent flags and consent metadata to `registry.client`.

```mermaid
erDiagram
    LOCATION ||--o{ SMS_THREADS : scopes
    LOCATION ||--o{ SMS_TEMPLATES : scopes
    STAFF o|--o{ SMS_THREADS : assigned_to
    CLIENT o|--o{ SMS_THREADS : linked_to
    PATIENT o|--o{ SMS_THREADS : linked_to
    SMS_THREADS ||--o{ SMS_MESSAGES : contains
    LOCATION ||--o| SURVEY_SETTINGS : configures
    LOCATION ||--o{ VISIT_SURVEYS : scopes
    APPOINTMENT o|--o{ VISIT_SURVEYS : follows
    VISIT o|--o{ VISIT_SURVEYS : references
    PATIENT ||--o{ VISIT_SURVEYS : concerns
    CLIENT ||--o{ VISIT_SURVEYS : receives
    LOCATION ||--o{ MARKETING_CAMPAIGNS : scopes
    MARKETING_CAMPAIGNS ||--o{ MARKETING_CAMPAIGN_RECIPIENTS : records
    CLIENT o|--o{ MARKETING_CAMPAIGN_RECIPIENTS : linked_to
    PATIENT o|--o{ MARKETING_CAMPAIGN_RECIPIENTS : matched_by
```

An SMS thread is unique per location and phone, and inbound provider message IDs are deduplicated. A survey stores its expiry and submission state. Each campaign records one outcome per audience client, including suppression reasons or provider errors. Recipient outcomes survive removal of linked client or patient records. See the [outreach sequence diagram](../docs/wiki/Architecture.md#client-outreach).

### Implemented registry relationships

Migration `029_client_households_merge_transfers_bereavement.sql` adds the core relationships. Migration `045_species_and_grooming.sql` adds grooming and the species and breed lists. Medical and grooming appointments, boarding reservations, and admissions reference the patient and responsible client independently; older records can still reference the former owner.

```mermaid
erDiagram
    CLIENT ||--o{ HOUSEHOLD_MEMBER : lists
    CLIENT ||--o{ PATIENT : "currently owns"
    CLIENT ||--o{ APPOINTMENT : "booking client"
    PATIENT ||--o{ APPOINTMENT : attends
    CLIENT ||--o{ BOARDING_RESERVATION : "reservation client"
    PATIENT ||--o{ BOARDING_RESERVATION : boards
    CLIENT ||--o{ GROOMING_APPOINTMENT : "booking client"
    PATIENT ||--o{ GROOMING_APPOINTMENT : attends
    GROOMING_SERVICE ||--o{ GROOMING_APPOINTMENT : offers
    STAFF ||--o{ GROOMING_APPOINTMENT : grooms
    SPECIES ||--o{ BREED : groups
    CLIENT ||--o{ INPATIENT_ADMISSION : "admission client"
    PATIENT ||--o{ INPATIENT_ADMISSION : admitted
    PATIENT ||--o{ OWNERSHIP_EVENT : has
    PATIENT ||--o{ SYMPATHY_CARD : has
    AUDIT_EVENT ||--o{ OWNERSHIP_EVENT : records
    AUDIT_EVENT ||--o{ SYMPATHY_CARD : records
    AUDIT_EVENT ||--o{ RECORD_MERGE : records
```

- `registry.ownership_event` stores from/to owner IDs and name snapshots, the reason, and an audit reference. Transfer moves booked or confirmed medical appointments, reserved boarding stays with a check-in date of today or later, and future scheduled grooming appointments. It cancels eligibility of old estimate approvals on moved medical appointments without removing those approvals from history. Older records retain the previous owner. Entering deceased status cancels future scheduled grooming appointments and audits the cancellation.
- `registry.record_merge` is append-only. It stores the source ID and snapshot, destination ID, record kind, and audit reference. Merges take locks on both records and relink dependents before removing the source in one transaction. Patient merge requires a common owner and agreement on deceased status and any nonempty microchips on both records. Deferrable constraints let related visit, lab and clinical rows be relinked together. Guards on posted records permit only a source-to-target ID relink backed by the merge history, not edits to the posted content.
- `registry.patient.status` is `active`, `inactive`, `deceased`, or `transferred`; the legacy `deceased` flag must agree, and `deceased_on` and `deceased_cause` are only recorded for deceased patients. `registry.sympathy_card` stores the method (`logged` or `email`), message and audit reference.

- `registry.species` and `registry.breed` store tenant-scoped suggestions with active flags and sort order. A breed references its species, but patients store independent species and breed text. The migration seeds defaults for existing tenants and adds an insert trigger for new tenants.

### Implemented grooming and kennel matching

`grooming.service` is tenant-scoped; `grooming.appointment` is location-scoped and links a patient, responsible client, service, and local staff member. Grooming does not use boarding reservations or medical scheduling rows. GiST exclusions guard half-open time ranges for the groomer and patient, excluding cancelled and picked-up bookings. Edits and transitions check the version and write audit events; pickup readiness and completion record timestamps.

The boarding match query derives a size tier from the patient's species and latest locally charted weight, filters out size and species mismatches, and checks overlapping stays and kennel blocks in the requested half-open date range. It ranks available matches without holding a kennel. Reservation writes revalidate under a kennel lock, and database exclusions guard overlapping reservations. Inpatient blocks preserve future availability beyond their scheduled end, while active occupancy still prevents boarding check-in.

### Implemented client portal and refill relationships

Migration `041_client_portal_refills.sql` adds `portal.magic_link`, `portal.session`, `portal.appointment_request`, and `clinical.prescription_refill_request`. Links and sessions carry tenant, location, and client scope and can reference a household member. Link tokens and session tokens are stored as hashes; a link is consumed in the same transaction that creates a session. The portal rechecks access against current account email and Primary contact records.

```mermaid
erDiagram
    CLIENT ||--o{ MAGIC_LINK : requests
    CLIENT ||--o{ PORTAL_SESSION : signs_in
    HOUSEHOLD_MEMBER |o--o{ MAGIC_LINK : receives
    HOUSEHOLD_MEMBER |o--o{ PORTAL_SESSION : uses
    CLIENT ||--o{ APPOINTMENT_REQUEST : submits
    PATIENT ||--o{ APPOINTMENT_REQUEST : concerns
    APPOINTMENT_TYPE ||--o{ APPOINTMENT_REQUEST : requests
    APPOINTMENT |o--o| APPOINTMENT_REQUEST : fulfills
    STAFF |o--o{ APPOINTMENT_REQUEST : reviews
    CLIENT ||--o{ PRESCRIPTION_REFILL_REQUEST : submits
    PATIENT ||--o{ PRESCRIPTION_REFILL_REQUEST : concerns
    PRESCRIPTION ||--o{ PRESCRIPTION_REFILL_REQUEST : authorizes
    STAFF |o--o{ PRESCRIPTION_REFILL_REQUEST : reviews
    CLIENT ||--o{ PORTAL_MESSAGE : exchanges
    PATIENT o|--o{ PORTAL_MESSAGE : concerns
    STAFF o|--o{ PORTAL_MESSAGE : replies
    CLIENT o|--o{ ATTACHMENT : uploads
    PATIENT ||--o{ ATTACHMENT : has
```

Migration `063_portal_messaging_and_uploads.sql` adds household messages with an optional pet link and staff sender, and allows a clinical attachment to name a portal client instead of a staff uploader. The portal lists the household's own uploads only; staff use the clinical attachment routes.

- Appointment requests and refills start pending. A partial unique index allows one pending refill per prescription in tenant/location scope. A separate unique index prevents a booking from fulfilling two appointment requests.
- Refill approval checks current ownership, living status, and the remaining allowance under a prescription lock, then records a numbered refill and audit event without changing the original prescription or dispensing stock. Denial requires a note. Staff appointment decisions audit the chosen booking or the decline.
- Client merges relink request records and delete the source account's magic links and sessions. Patient ownership transfers cancel pending requests; earlier invoices remain with their billed client. A signed vaccine certificate is not available to a new owner if it predates the transfer.

See the [portal sign-in and request sequence](../docs/wiki/Architecture.md#client-portal-and-staff-request-queues) and [API reference](../docs/wiki/API.md#client-portal).

### Implemented wellness plans and pet insurance

Migrations `038_wellness_plans.sql` and `039_pet_insurance.sql` add these location-scoped billing tables:

```mermaid
erDiagram
    WELLNESS_PLAN ||--o{ WELLNESS_PLAN_SERVICE : includes
    CATALOG_ITEM ||--o{ WELLNESS_PLAN_SERVICE : defines
    WELLNESS_PLAN ||--o{ WELLNESS_ENROLLMENT : governs
    PATIENT ||--o{ WELLNESS_ENROLLMENT : enrolls
    CLIENT ||--o{ WELLNESS_ENROLLMENT : consents
    WELLNESS_ENROLLMENT ||--o{ WELLNESS_TRANSACTION : records
    WELLNESS_ENROLLMENT ||--o{ WELLNESS_REDEMPTION : uses
    CATALOG_ITEM ||--o{ WELLNESS_REDEMPTION : identifies
    INVOICE_LINE ||--o| WELLNESS_REDEMPTION : tracks
    PATIENT ||--o{ INSURANCE_POLICY : holds
    INSURANCE_POLICY ||--o{ INSURANCE_CLAIM : covers
    INVOICE ||--o{ INSURANCE_CLAIM : documents
```

`billing.wellness_enrollment` records consent and a half-open date range. An exclusion constraint prevents overlapping uncancelled enrollments for the same patient and client at a location. `billing.wellness_transaction` records plan payments and refunds independently of invoices. `billing.wellness_redemption` records the covered catalog item, quantity and savings for an invoice line; remaining benefits count only redemptions from non-void invoices.

`billing.insurance_policy` stores patient coverage dates and a version. The migration copies complete legacy insurer/number pairs to a policy at the tenant's first location by ID. `billing.insurance_claim` stores the policy ID and a snapshot of insurer, number, and holder. The schema makes the invoice/policy ID pair unique; the API also serializes claim creation per invoice and blocks equivalent insurer/number snapshots. Submitted claims keep their snapshot after policy edits; eligible drafts refresh only if coverage still applies and the snapshot would remain unique.

### Implemented clinic cutover CSV import and export

`040_csv_registry_import.sql` adds batch and provenance tables. `068_clinic_cutover_import_export.sql` extends them to clients, pets, pricing catalog, opening balances, appointments, and reminders, and adds `billing.opening_balance`. Each batch stores the staff actor and created count for each dataset. Each provenance row holds a record ID interpreted by kind, not a foreign key to the target table.

```mermaid
erDiagram
    STAFF ||--o{ CSV_IMPORT_BATCH : applies
    CSV_IMPORT_BATCH ||--|{ CSV_IMPORT_RECORD : records
    STAFF ||--o{ OPENING_BALANCE : records
    LOCATION ||--o{ OPENING_BALANCE : scopes
    CLIENT ||--o{ OPENING_BALANCE : holds
```

`registry.csv_import_record` keys reruns by normalized source name, record kind, and source ID within the tenant for clients and pets and within the location for the other datasets. Registry merges relink client or pet provenance to the retained record; client merges also move opening balances. Opening balances are not part of the live A/R ledger.

Preview is a repeatable-read, read-only transaction. Apply locks the cutover tables, revalidates, and atomically commits new rows, provenance, and `registry.csv_import_applied`. A duplicate or rejected row blocks the whole apply. The [cutover API](../docs/wiki/API.md#clinic-cutover-csv-import-and-export) requires staff management and dataset-specific access. Export reads the selected dataset, escapes formula-like text, and appends `registry.csv_export_downloaded` before returning the CSV attachment. See the [CSV cutover runbook](clinic-csv-import.md) for snapshot limits and recovery.

### Shipped inpatient relationships

```mermaid
erDiagram
    PATIENT ||--o{ ADMISSION : is_admitted
    APPOINTMENT ||--o{ ADMISSION : anchors
    KENNEL ||--o{ ADMISSION : houses
    KENNEL_BLOCK |o--o| ADMISSION : reserves
    ESTIMATE_REVISION |o--o{ ADMISSION : links
    DEPOSIT |o--o{ ADMISSION : links
    ADMISSION ||--o{ TREATMENT_ORDER : schedules
    ADMISSION ||--o{ TREATMENT_ENTRY : charts
    TREATMENT_ORDER ||--o{ TREATMENT_ENTRY : has
    CATALOG_ITEM |o--o{ TREATMENT_ORDER : prices
    TREATMENT_ENTRY |o--o| CHARGE : records
```

Migration `027_inpatient_flowsheet.sql` scopes these links by tenant and location where applicable. Partial unique indexes allow only one active admission per patient and kennel at a location. An entry is unique by order and scheduled timestamp within that scope. Unrecorded slots are derived from the order's local hours; they are not pre-inserted into the database.

### Shipped clinical workflow schema

The demo's clinical workflow tables are scoped by `tenant_id` and `location_id`:

| Table | Shipped relationships and state |
|---|---|
| `clinical.document_template` | One override per location and `kind`, with `title` and `body`; built-in content fills gaps. |
| `clinical.consent_form` | Linked by `visit_id`; stores the issued `title` and `body`, `issued_by`, and, on signing, `signer_name`, `signer_capacity`, `witnessed_by`, `signed_at`, and `pdf` (`bytea`). |
| `clinical.discharge_instruction` | Immutable visit copy with `title`, `body`, `created_by`, and `created_at`. |
| `clinical.discharge_delivery` | At most one row per `instruction_id`; stores `recipient`, optional `token_hash`, `expires_at`, `requested_by`, `status` (`pending`, `sent`, or `unconfirmed`), and `sent_at`. |
| `clinical.staff_task` | Visit-linked task with `title`, `notes`, `assignee_id`, `due_on`, `created_by`, and optional `completed_at` / `completed_by`; a partial index supports open tasks by due date. |

### Implemented visit actions and alert records

Migration [052](../database/052_visit_actions_and_clinical_alerts.sql) adds `clinical.visit_action` for the note section and text, linked charge and clinical records, and `stock_summary` of lot movements. `clinical.alert_event` records shown, blocked, fixed, and overridden outcomes with the effective tier, actor, and override reason where applicable. `clinical.alert_rule_state` stores per-location changes to the built-in rule catalog. Migration [053](../database/053_merge_visit_actions_and_alert_events.sql) permits relinking these histories in patient merges, without rewriting alert outcomes.

```mermaid
erDiagram
    VISIT ||--o{ VISIT_ACTION : records
    APPOINTMENT ||--o{ VISIT_ACTION : groups
    PATIENT ||--o{ VISIT_ACTION : receives
    CHARGE o|--o{ VISIT_ACTION : links
    VACCINATION o|--o{ VISIT_ACTION : links
    PRESCRIPTION o|--o{ VISIT_ACTION : links
    PATIENT ||--o{ ALERT_EVENT : concerns
    APPOINTMENT o|--o{ ALERT_EVENT : contextualizes
    STAFF ||--o{ ALERT_EVENT : triggers
    STAFF ||--o{ ALERT_RULE_STATE : configures
```

### Implemented one-step visit action sequence

```mermaid
sequenceDiagram
    actor Staff
    participant API as Visit actions API
    participant Safety as Prescription safety
    participant DB as PostgreSQL
    Staff->>API: POST clinical action for appointment
    API->>DB: Lock visit and note and resolve primary patient
    opt Prescription
        API->>Safety: Evaluate final directions and location rules
        Safety->>DB: Record shown alerts and relevant block or override
    end
    alt Safety blocks or needs a warning reason
        API-->>Staff: Return alerts without saving a clinical action
    else Action can proceed
        API->>DB: Save vaccination or prescription if applicable
        API->>DB: Reuse converted treatment charge or add applicable charge and use stock
        API->>DB: Append SOAP text or signed addendum and record action with stock summary
        API->>DB: Commit clinical, billing and inventory changes together
        API-->>Staff: Return saved action
    end
```

A tracked vaccination deducts one dose when saved; the matching charge links that recorded deduction rather than consuming the dose again. A new catalog bundle charge snapshots and consumes tracked components, which checkout itemizes without a second deduction. Charge capture reuses an existing included charge on an identical source-linked replay in the billing API; posting a new one-step action is not an idempotent API operation. An authorized user can retune or retire eligible alert rules in [Clinical reports](../docs/wiki/Reports.md#clinical-alert-overrides); rate flags are for review, not automatic rule changes.

### Implemented prescribing and controlled-drug schema

Migration `026_prescriptions_controlled_drugs.sql` adds location-scoped prescriptions, bottle receipts and bottle entries to the `clinical` schema. The diagram shows the relationships added for these workflows.

```mermaid
erDiagram
    PATIENT ||--o{ PRESCRIPTION : "receives"
    STAFF ||--o{ PRESCRIPTION : "issues"
    STAFF ||--o{ CONTROLLED_BOTTLE : "registers"
    CONTROLLED_BOTTLE ||--o{ CONTROLLED_ENTRY : "contains"
    PRESCRIPTION o|--o{ CONTROLLED_ENTRY : "authorizes dispense"
    PATIENT o|--o{ CONTROLLED_ENTRY : "receives dispense"
    STAFF ||--o{ CONTROLLED_ENTRY : "records"
    STAFF o|--o{ CONTROLLED_ENTRY : "witnesses"
```

`clinical.prescription` stores structured directions, prescriber attribution and the safety assessment. The issuance transaction locks the patient, rechecks the final dose and active allergies, and writes the prescription and its audit event together. Database triggers reject updates and deletes. The API serves prescription labels and includes the issued records in clinical PDF and JSON exports on demand.

`clinical.controlled_bottle` stores an immutable receipt with the opening quantity, lot, inventory unit, supplier and registrant. `clinical.controlled_entry` stores dispensing, waste and physical counts with exact `numeric(14,6)` quantities and before/after ledger balances. Dispensing also references the issued prescription. The inspection CSV is generated by the API for one bottle and includes pending, witnessed and cancelled entries; it is separate from general stock and scheduled reports.

### Shipped lab and attachment schema

[`028_labs_and_attachments.sql`](../database/028_labs_and_attachments.sql) adds four clinical tables. Each has a composite primary key of `(tenant_id, location_id, id)`. This diagram shows their patient, visit, appointment, and order links; staff attribution is described below.

```mermaid
erDiagram
    PATIENT ||--o{ LAB_ORDER : has
    APPOINTMENT o|--o{ LAB_ORDER : contextualizes
    VISIT o|--o{ LAB_ORDER : contextualizes
    LAB_ORDER ||--o{ LAB_RESULT : contains
    LAB_ORDER ||--o{ LAB_FOLLOWUP : records
    PATIENT_COMMUNICATION o|--o{ LAB_FOLLOWUP : links
    PATIENT ||--o{ ATTACHMENT : has
    APPOINTMENT o|--o{ ATTACHMENT : contextualizes
    VISIT o|--o{ ATTACHMENT : contextualizes
    LAB_ORDER o|--o{ ATTACHMENT : supports
```

| Table | Contents and access paths |
|---|---|
| `clinical.lab_order` | Destination/provider, panel, accession, specimen, status, and optional appointment/visit links. Stores ordering staff, assigned doctor, reviewer, review notes, and the latest client follow-up. Indexed by patient and by assigned doctor/status. |
| `clinical.lab_result` | Analyte code/name, numeric and/or text value, unit, reference limits/text, flag, observation time, and recording staff. The order foreign key includes the patient ID. Indexed by order and by patient/analyte/time for trends. |
| `clinical.lab_followup` | One row per contact log entry, indexed by order, with staff, channel, summary, and timestamp. Migration `064_lab_followup_communication.sql` adds the optional link to an outbound communication. |
| `clinical.attachment` | Base64 bytes, MIME type, decoded size, label/category, and staff or portal uploader attribution. May link to a same-patient lab order; indexed by patient and, when linked, by appointment. |

### Shipped dental, anesthesia, and production relationships

[`031_dental_anesthesia_provider_charges.sql`](../database/031_dental_anesthesia_provider_charges.sql) adds these tenant- and location-scoped records and provider links. The staff links shown represent production attribution, not who recorded the clinical entry.

```mermaid
erDiagram
    VISIT ||--o| DENTAL_CHART : has
    DENTAL_CHART ||--o{ DENTAL_TOOTH_ENTRY : contains
    VISIT ||--o| ANESTHESIA_RECORD : has
    ANESTHESIA_RECORD ||--o{ ANESTHESIA_MONITORING : contains
    CATALOG_ITEM o|--o{ DENTAL_TOOTH_ENTRY : prices
    CATALOG_ITEM o|--o{ ANESTHESIA_RECORD : prices
    STAFF o|--o{ DENTAL_TOOTH_ENTRY : provides
    STAFF o|--o{ ANESTHESIA_RECORD : provides
    APPOINTMENT ||--o{ CHARGE : has
    APPOINTMENT ||--o{ CLINICAL_ORDER : plans
    PATIENT ||--o{ CLINICAL_ORDER : receives
    STAFF o|--o{ CLINICAL_ORDER : provides
    CATALOG_ITEM o|--o{ CLINICAL_ORDER : maps
    ESTIMATE_REVISION o|--o{ CLINICAL_ORDER : authorizes
    CHARGE o|--o{ CLINICAL_ORDER : captures
    VISIT ||--o| INVOICE : has
    INVOICE ||--o{ INVOICE_LINE : contains
    CHARGE o|--o{ INVOICE_LINE : sources
    STAFF o|--o{ CHARGE : attributed_to
    STAFF o|--o{ INVOICE_LINE : attributed_to
```

| Table | Contents and access paths |
|---|---|
| `clinical.dental_chart` | One header per visit, keyed by appointment, with adult canine/feline chart species, notes, recorder, and update time. |
| `clinical.dental_tooth_entry` | Multiple entries per tooth: Modified Triadan number, finding, procedure code and label, notes, optional catalog item and provider, recorder, and time. Indexed by chart and tooth number. |
| `clinical.anesthesia_record` | One record per visit, keyed by appointment, with ASA 1–5, pre-medication, induction, and maintenance drug rows in JSONB, airway notes, fluid rate, recovery status, extubation time, recovery notes, optional catalog item and provider, recorder, and update time. |
| `clinical.anesthesia_monitoring` | Timed observations with heart and respiratory rates, SpO₂, EtCO₂, temperature, systolic/diastolic/mean BP, vaporizer percentage, oxygen flow, plane, notes, and recorder. Indexed by record, observation time, and ID. |
| `billing.charge`, `billing.invoice_line` | Each adds a nullable `provider_id` FK to location staff. `included_charge_source` is unique on `(tenant_id, location_id, appointment_id, source_action)` only where `excluded_at IS NULL`, allowing an excluded action to be recaptured without creating two included charges. |

The visit keys reference `clinical.visit`; clinical catalog links reference `billing.catalog_item`, and `recorded_by` and `provider_id` reference `identity.staff`. `source_action` is an identifier used for matching, not a foreign key to one clinical table. Removing a tooth entry also excludes its included source charge and reverses that charge's stock usage transactionally.

`shared/dental-anesthesia.ts` defines the adult Modified Triadan maps and monitoring fields. `web/dental-anesthesia.tsx` renders the visit workspaces; `server/dental-anesthesia.ts` validates scoped writes under an appointment lock and detects stale anesthesia updates when `expected_updated_at` is supplied. `server/missed-charges.ts` computes unmatched clinical actions for the charge review and checkout routes.

### Scope, types and integrity

- Seed one tenant and one location. Carry `tenant_id` on all clinic-owned rows and `location_id` on site-scoped rows (appointments, visits, stock, invoices, shifts); keep clients and patients tenant-wide. Composite tenant-aware foreign keys prevent cross-tenant references; location-aware constraints apply where the association must be site-local. Resolve scope from the authenticated actor, never just the request body.
- MVP hosts one clinic per deployment/database. Keep application-level authorization mandatory; PostgreSQL row-level security (RLS) is optional for MVP. Before any pooled SaaS launch, require RLS or an equivalently tested isolation design, including jobs, storage prefixes, exports and support tooling.
- Use UUIDs for immutable entity identifiers, minor units and currency codes for money, and `numeric` where fractional precision is needed (for example, weights in kg). Inventory uses integer dispense quantities and whole-number purchase-to-dispense conversions. Define tax rounding centrally and snapshot final amounts/rates on posted lines. Store events as `timestamptz`; retain the location's IANA time zone for calendar recurrence and local business days.
- Validate staff availability and book reservations in one transaction. Use overlap constraints on exclusive resources; any permitted double-booking or off-hours override must be permissioned, explicit and audited (AP-4). Test rescheduling across daylight-saving changes.
- Unique constraints guard the vaccination-to-charge link, processor event IDs and invoice numbers within their numbering scope. Use aggregate versions for editable documents and row-level concurrency controls for invoice finalization and payment allocations. Inventory writers serialize with a transaction-scoped PostgreSQL advisory lock keyed by tenant and active catalog location.
- For RX-4, lock the bottle row while staging or attesting an entry. A partial unique index allows one pending entry per bottle. The database only allows a pending entry to transition once, to witnessed or cancelled; a different staff member must witness it. Witnessed dispense and waste update the recorded balance; a witnessed count preserves it and a mismatch adds a discrepancy audit event. Validate inspection reports, retention and filing with clinic/legal reviewers; the implemented ledger is partial compliance support, not certification.

### Search and reporting

The shipped palette (UX-18) filters permitted navigation and quick actions locally. It debounces nonblank `GET /api/v1/search?q=…` requests by 180 ms and cancels superseded requests. The controller queries tenant-scoped registry data and location-scoped invoices and returns separate, bounded groups. Registry lookup (CL-3) reuses invoice-number parsing; with `billing.read`, it follows invoice → visit → appointment to find the billed client, ranking the exact invoice match ahead of other client matches.

```mermaid
flowchart LR
    Palette["Command palette (Ctrl+K / Cmd+K)"] -->|"Local filter"| Commands["Permitted screens and quick actions"]
    Palette -->|"Debounced query"| Search["GET /api/v1/search"]
    Registry["Clients & pets"] --> Clients["GET /api/v1/clients"]
    Search -->|"clients.read; Accounting restrictions"| Contacts[("Registry contacts and patients")]
    Search -->|"billing.read; location scope"| Billing[("Invoices linked to visit and appointment")]
    Clients -->|"clients.read"| Contacts
    Clients -->|"billing.read; exact invoice number"| Billing
```

For search performance, use indexed lookup fields for normalized identifiers, tenant-scoped trigram indexes for partial names, and full-text indexes where appropriate.

Start with reporting views over approved read models; use materialized views for heavier aggregates with explicit freshness timestamps. Keep cash-drawer and payment reconciliation on current transactional data. Export large reports via the worker; if measured report load competes with clinic queries, move latency-tolerant reads to a replica. Benchmark search <300 ms p95, page loads <1.5 s p95 and a 15-provider calendar <1 s at 50 concurrent users with realistic clinic history (NF-2, NF-11).

#### Shipped daily reporting

The following describes the current implementation (RP-1–RP-4, RP-6, BL-15), not the proposed materialized views and queued exports above. **Overview** and **Reports** use the same clinic-scoped daily metrics. REST report reads and on-demand CSV exports query PostgreSQL directly in a repeatable-read transaction. Live patient counts, overdue tasks, receivables aging, unsigned records, and open controlled-drug discrepancies are current-state reads; period-based metrics use clinic-local dates.

```mermaid
flowchart LR
    Web["Overview and Reports"] -->|"Read, export reports or accounting CSVs, or manage own schedule"| API["NestJS reporting API"]
    API -->|"Permission-filtered JSON or CSV"| Web
    API -->|"Query metrics and ledger, store schedules and audit exports"| DB[("PostgreSQL")]
    Worker["Reminder worker"] -->|"Claim due schedules, recheck access and query metrics"| DB
    Worker -->|"Send CSV attachment"| SMTP["SMTP"]
    SMTP --> Staff["Staff email"]
```

Migration `021_reporting.sql` adds personal subscriptions keyed by clinic location, staff member and report kind, records reminder responses by appointment booking revision, and adds the invoice-line category snapshot. The separate `npm run reminders:work` process claims scheduled reports in clinic time once SMTP is configured. It generates each attachment with the recipient's current permissions, omits patient-level clinical rows, and records the outcome. Clinical report views, CSV downloads, and schedule changes are also audited. See the [wiki reporting API](../docs/wiki/API.md#reporting) and [local report email setup](../docs/wiki/Development.md#local-report-email).

Clinical compliance uses the latest dose per living patient and antigen (or vaccine name) through the earlier of the range end and today. The controlled-drug aggregates read `clinical.controlled_bottle` for receipts and `clinical.controlled_entry` for witnessed dispensing, waste and physical counts; quantities are grouped by activity, drug and unit. The latest witnessed count per bottle determines open discrepancies regardless of the selected period.

Accounting CSVs are generated on demand by `server/accounting-export.ts` via `GET /api/v1/reports/accounting/export`. The endpoint requires both `reports.financial` and `reports.export`; it reads location-scoped billing data and audits `report.exported` with the format and dates. The shared CSV escaping neutralizes formula-like text without changing signed numeric amounts. There is no vendor API connection or scheduled accounting export.

### State and history

| Record | Transition and concurrency rule |
|---|---|
| Appointment | A command moves the appointment through explicit status transitions (AP-5). Keep the current state for board reads and append transitions with actor/time and any required reason. Check-in and room changes update the board revision in the same transaction. |
| Grooming appointment | Scheduled → checked in → bathing → drying → styling → ready for pickup → picked up. Cancellation requires a reason and is allowed before pickup. Updates require the current version; only scheduled bookings can be edited. |
| Inpatient admission | A checked-in appointment can be admitted to an available, compatible kennel. Admission creates a kennel block through the expected discharge date, inclusive. Discharge removes the block and retains the historical admission and treatment records. Cancellation and final invoice posting return a conflict while an admission is active. |
| Clinical note | Draft writes check the expected version; an acknowledged write advances it, and a repeated write ID can reconcile a lost response. Signing freezes the note with the signer's identity, name and time. Corrections append independently attributed and timestamped addenda. Database triggers require a signed parent and prevent changes or deletions of signed notes and addenda. |
| Consent and discharge | Signing locks the form row, creates and stores the PDF, and records the audit event in the same transaction. Database triggers reject updates/deletes of signed consent and saved discharge instructions. The API commits a discharge delivery attempt before calling SMTP or Twilio and does not retry that copy on the same channel. |
| Staff task | Completion records the actor and time once. Today's daily dashboard counts open tasks whose due date is earlier than the clinic-local date; historical daily reports omit the metric. |
| Inventory | Sum immutable movement rows for a lot at a stock location; no mutable balance row. Convert purchase quantities to dispense units on receipt. Counts append the difference; adjustments append a signed delta; transfers append paired deltas with a common ID. Reject negative resulting balances and reverse charge usage with compensating entries. |
| Estimate and invoice | Preserve the client-approved estimate version for checkout variance. Finalization freezes prices, tax and discounts; corrections post a reversal or credit note against the original. |
| Payment | Separate processor attempt status from allocations to an invoice. Lock the invoice or credit balance when allocating deposits or split payments so concurrent requests cannot apply the same funds twice. |
| Reminder | Persist eligibility, due time and delivery outcome separately. Use uniqueness for each reminder/rule/delivery stage, and let staff see failed or suppressed messages without re-sending on page refresh. |

## 5. Key flow: wellness visit and checkout

### Implemented checkout: local payment ledger and optional BYO Stripe Checkout

The clinic ledger records external payments and refunds (cash, check, external terminal/card, gift card, and account credit). Client deposits add available account credit, which can be applied as one tender at checkout. Estimate revisions and posted invoices snapshot client tax exemption. When the clinic configures optional BYO Stripe Checkout (`database/071_stripe_checkout.sql`), households can pay open invoices and save tokenized cards in the Client Portal, staff can generate expiring 24-hour text-to-pay links (`/#pay/<token>`) to copy manually into SMS, and signed Stripe webhooks reconcile `card_not_present` payments idempotently into the ledger. Refunds remain external in Stripe and must be recorded in the clinic ledger. See the [Checkout guide](../docs/wiki/Checkout.md) and [Stripe Checkout API](../docs/wiki/API.md#stripe-checkout-and-text-to-pay).

```mermaid
sequenceDiagram
    actor Staff
    participant API as Clinic API
    participant PG as PostgreSQL

    opt Deposit received
        Staff->>API: Record client deposit
        API->>PG: Lock client, then append deposit and audit
    end
    Staff->>API: Post invoice after discharge if inpatient (zero or more payments)
    API->>PG: Lock appointment and client, then validate balance and credit
    opt Staff selected wellness benefits
        API->>PG: Lock enrollment and recheck remaining units and selected lines
    end
    API->>PG: Commit invoice lines, redemptions, payments, applicable recalls, checkout status, and audit
    API-->>Staff: Receipt and balance due
    opt Authorized follow-up on posted invoice
        Staff->>API: Record payment, refund, credit note, or void
        API->>PG: Lock client, then validate and append entry and audit
        Staff->>API: Reload receipt with current ledger and balance
    end
```

The `billing.invoice_account` view derives invoice balances from the posted invoice and its ledger. Audited client merges may relink ledger rows to the surviving account without changing their amounts or history. Refunds reverse payment entries; credit notes reduce the adjusted amount due and apply any excess to client credit. A void closes the invoice after any remaining net payment is returned and restores wellness units without removing redemption history. End-of-day reconciliation groups invoice and plan payments, client deposits, and refunds by method and clinic-local business date.

After posting, billing staff can create and track external insurance claims. Claim forms combine invoice lines with any signed SOAP text, recorded exam findings, and signed addenda. A paid claim is a workflow status, not an invoice payment.

### Implemented receivables, statements and collections

`server/ar.ts` ages positive balances from `billing.invoice_account` into `0-30`, `31-60`, `61-90`, and `91+` day buckets from the original posting date in clinic time. Statement PDFs use the same open invoices, with available credit and net amount due shown separately. The API generates the PDF on request and sends it directly through SMTP for email requests.

Migration `035_ar_collections_statements.sql` adds `billing.collections_flag` (one flag per location and client), `billing.collections_log` (channel, outcome, note, optional follow-up date and actor), and `billing.statement_log` (actor, as-of date, delivery method, email recipient if applicable and net total due). Downloads and SMTP-accepted sends append statement events; the database protects both logs from mutation except client relinking. The audited client merge moves the logs and ledger history to the retained account and preserves either account's collections flag at each location. See the [Accounts Receivable guide](../docs/wiki/Accounts-Receivable.md) and [API reference](../docs/wiki/API.md#accounts-receivable).

Migration `065_ar_payment_plans_late_fees_and_provider_allowlists.sql` adds installment plans and manually assessed fees. Both may link to an invoice or the client balance. Installment payments and fee payments or waivers are audited separately from invoice payments.

```mermaid
erDiagram
    LOCATION ||--o| AR_LATE_FEE_POLICY : configures
    CLIENT ||--o{ PAYMENT_PLAN : arranges
    INVOICE o|--o{ PAYMENT_PLAN : links
    PAYMENT_PLAN ||--|{ PAYMENT_PLAN_INSTALLMENT : schedules
    CLIENT ||--o{ AR_LATE_FEE : incurs
    INVOICE o|--o{ AR_LATE_FEE : links
```

### Shipped BYO Stripe Checkout and text-to-pay relationships and flow

[`071_stripe_checkout.sql`](../database/071_stripe_checkout.sql) adds location-scoped Stripe customer, tokenized saved card, payment link, checkout session, and webhook idempotency tables, and permits `recorded_by IS NULL` on webhook-credited `card_not_present` deposits in `billing.deposit`.

```mermaid
erDiagram
    LOCATION ||--o{ STRIPE_CUSTOMER : scopes
    CLIENT ||--o{ STRIPE_CUSTOMER : maps_to
    CLIENT ||--o{ SAVED_PAYMENT_METHOD : saves
    INVOICE ||--o{ PAYMENT_LINK : shares
    CLIENT ||--o{ PAYMENT_LINK : owes
    STAFF ||--o{ PAYMENT_LINK : creates
    INVOICE o|--o{ STRIPE_CHECKOUT_SESSION : settles
    CLIENT ||--o{ STRIPE_CHECKOUT_SESSION : initiates
    PAYMENT_LINK o|--o{ STRIPE_CHECKOUT_SESSION : opens
    PAYMENT o|--o| STRIPE_CHECKOUT_SESSION : reconciles
    STRIPE_WEBHOOK_EVENT {
        text event_id PK
        text event_type
        timestamptz processed_at
    }
```

```mermaid
sequenceDiagram
    actor Staff
    actor Client
    participant API as Clinic API
    participant PG as PostgreSQL
    participant Stripe as Stripe

    opt Staff text-to-pay link (manual SMS copy)
        Staff->>API: POST /api/v1/payments/invoices/:invoiceId/text-to-pay
        API->>PG: Insert billing.payment_link (SHA-256 token_hash, 24h expiry)
        API-->>Staff: Return /#pay/<token> URL to copy into SMS
    end
    Client->>API: POST /api/v1/portal/invoices/:id/checkout or /api/v1/pay/:token/checkout
    API->>PG: Lock client settings, verify open invoice and reuse/create session
    API->>Stripe: POST /v1/checkout/sessions (31m expiry)
    API->>PG: Insert billing.stripe_checkout_session
    API-->>Client: Return hosted checkout_url
    Client->>Stripe: Complete payment or card setup on Stripe Checkout
    Stripe->>API: POST /api/v1/webhooks/stripe (raw JSON + Stripe-Signature)
    API->>API: Verify HMAC-SHA256 signature within 300s replay window
    API->>PG: Insert billing.stripe_webhook_event ON CONFLICT DO NOTHING
    API->>PG: Record card_not_present payment (or deposit) or saved_payment_method
    API-->>Stripe: 200 { received: true }
```

### Proposed wellness flow with processor integration

The sequence starts after staff or a client books the visit. Staff can share an optional pre-visit form (CM-5). The flow distinguishes implemented booking, intake, SOAP, inventory, and preventive care from the proposed processor integration.

```mermaid
sequenceDiagram
    actor CSR as Receptionist
    actor Staff as Clinic staff
    actor DVM as Signing clinician
    actor Owner
    participant API as Clinic API
    participant PG as PostgreSQL
    participant W as Reminder worker
    participant Comms as Email / SMS providers
    participant PSP as Proposed payment processor

    opt Pre-visit intake
        CSR->>API: Create expiring intake link for the appointment
        API->>PG: Save request and log invitation
        Owner->>API: Open link and submit answers once
        API->>PG: Save answers for the patient and appointment
    end
    CSR->>API: Check in appointment (version and request ID)
    API->>PG: Create visit, attach intake requests, and signal board revision
    DVM->>API: Get visit-type SOAP template
    API-->>DVM: Location-specific template or built-in starter
    loop While editing
        DVM->>API: Autosave SOAP, vitals and exam (expected version and write ID)
        API->>PG: Save draft if version matches and note is unsigned
    end
    Staff->>API: Record vaccine administration in patient chart
    API->>PG: Save vaccination, eligible rabies tag and recall if due date known
    opt Stock-tracked vaccine
        API->>PG: Use one dose from the selected stock lot in the same transaction
    end
    DVM->>API: Sign vaccination
    API->>PG: Lock vaccination and save certificate details
    Staff->>API: Download signed certificate
    API->>PG: Read certificate snapshot
    API-->>Staff: Render vaccine or rabies PDF
    DVM->>API: Record completed catalog work
    API->>PG: Commit charge and stock usage or link prior vaccination
    opt Dental or anesthesia care
        DVM->>API: Save tooth entries, anesthesia record, or timed observations
        API->>PG: Save charted care without creating charges
    end
    opt Review charges in Visit notes
        DVM->>API: GET /appointments/:appointmentId/charge-reconciliation
        API-->>DVM: Pending orders, misses, exclusions and possible duplicates
    end
    opt Plan work from the approved estimate
        DVM->>API: POST /appointments/:appointmentId/orders/from-estimate
        API->>PG: Store pending orders with approved component prices
        DVM->>API: Complete a mapped order
        API->>PG: Lock appointment and commit order status, draft charge and any stock use
    end
    DVM->>API: Sign SOAP note with expected version
    API->>PG: Freeze note and signer/time and append signing audit
    opt Issue a prescription from the patient chart
        DVM->>API: Check dose and submit final prescription directions
        API->>PG: Recheck active allergies and commit issued prescription and audit
        DVM->>API: Open printable PDF label
    end
    CSR->>API: GET /appointments/:appointmentId/checkout
    API->>PG: Reconcile orders, charted care and draft charges
    API-->>CSR: Checkout state, pending orders, misses, exclusions and possible duplicates
    opt Capture a flagged procedure
        CSR->>API: POST /appointments/:appointmentId/charges with source and provider
        API->>PG: Record included draft charge and applicable stock usage
    end
    CSR->>API: POST /appointments/:appointmentId/checkout after variance review
    API->>PG: Lock appointment and recheck pending orders and missed charges
    alt Orders remain pending
        API-->>CSR: 409 Complete or cancel pending orders
    else Misses remain and acknowledge_missed_charges is false or absent
        API-->>CSR: 409 Add or acknowledge missed charges
    else Misses resolved or acknowledged
        API->>PG: Post provider-attributed lines without deducting stock again
        API->>PG: Save qualifying recalls without duplicating vaccination follow-up
        opt Unmatched actions acknowledged
            API->>PG: Audit invoice.missed_charges_acknowledged with source_actions
        end
        opt Proposed processor integration
            API->>PG: Save payment attempt
            CSR->>PSP: Pay via terminal or hosted fields
            PSP->>API: Verified payment event
            API->>PG: Persist incoming event and acknowledge receipt
            W->>PG: Deduplicate, post allocation and queue receipt
        end
        W->>PG: Claim receipt, vaccine certificate and reminder jobs
        CSR->>API: Refresh checkout status and receipt link
        API-->>CSR: Posted payment and receipt when ready
    end

    opt Correction to a signed note
        DVM->>API: Sign addendum (submission ID and correction)
        API->>PG: Append attributed addendum and audit without changing note
    end
    W->>PG: Check due stage, consent and patient eligibility
    opt Eligible email or SMS notice
        W->>Comms: Send notice
    end
    W->>PG: Record delivery outcome by recall, stage and channel
    Staff->>API: Export due postcards
    API->>PG: Mark eligible rows exported once per recall and stage
    API-->>Staff: Download postcard CSV
```

- **One deduction per use (IN-2–IN-3, BL-1):** A completed charge consumes eligible stock in the charge transaction, earliest expiry first. Saving a tracked vaccination separately consumes one dispense unit from the selected lot in the vaccination transaction. Record administration before billing: the charge links an eligible vaccination once and deducts only any remaining charge quantity. Excluding a charge reverses only its own stock movement, never vaccination usage. Checkout does not use stock. The broader goal of recording notes, orders and charges through a single clinical action remains a proposal (UX-7, PS-4).
- **Prescribing and controlled dispensing (RX-1, RX-4):** Issuing a prescription neither bills nor dispenses. A controlled dispense affects the separate bottle ledger only after witnessing.
- **Prospective orders (MR-7, BL-16):** `067_prospective_clinical_orders.sql` creates `clinical.clinical_order` with appointment and patient references, type, status, quantity, catalog and staff references, lifecycle actors and timestamps, estimate revision/line/bundle provenance, price snapshot, and charge link. `068_order_charge_source_uniqueness.sql` keeps legacy direct-charge uniqueness without collapsing distinct orders for the same item. Standalone orders and approved estimate components are charge-free until completion. Completion runs under the appointment lock, reuses an included order charge or compatible estimate bundle component when available, and otherwise creates a draft charge with source `order:<id>` and any stock movement in one transaction. Replaying completion is a no-op; cancellation never charges.
- **Charge reconciliation (BL-12, BL-16):** `missedCharges()` adds completed orders without an included charge to unmatched dental procedures, anesthesia activity, and vaccinations. A missing mapping is distinguished from a mapped but uncharged record. Fix orders through their mapping endpoint and capture charted misses through the regular charge route. The [reconciliation API](../docs/wiki/API.md#prospective-clinical-orders-and-charge-reconciliation) also reports pending orders, excluded charges, and possible duplicates, and provides CSVs for orders and reconciliation. Checkout blocks pending orders regardless of acknowledgement. Remaining misses require `acknowledge_missed_charges: true`; successful posting audits `invoice.missed_charges_acknowledged` with the unmatched source IDs. Free-text SOAP is outside this check.
- **Provider production (BL-14, shipped):** Posted invoice lines inherit the draft provider, including each expanded bundle component, or use an explicit provider on a custom line. Unattributed lines fall back to the appointment provider at posting. The financial report groups net revenue by line provider, falls back to the appointment provider for uncoded lines, and allocates invoice credits in proportion to pre-tax line amounts.
- **External settlement (BL-5–BL-7, BL-13, NF-5):** Keep a durable local attempt before provider calls; never hold a database transaction open across the network. Verify webhook signatures with the provider library, dedupe deliveries and verify amount/currency and payment state before allocating funds. Do not infer settlement from a browser redirect or a terminal timeout. Reconcile uncertain attempts with the processor; record cash/check locally. Refunds and voids are permissioned reversals, not deletions. Hosted fields/terminals handle card data; store only needed provider references and allowed display metadata.
- **Implemented follow-through (PT-6, CM-1–CM-2):** `clinical.vaccination` stores administration and certificate details; the PDF is rendered at download rather than generated by a worker or stored as an object. `scheduling.recall_rule` references a catalog item, `scheduling.patient_recall` stores patient due dates and status, and `scheduling.recall_delivery` tracks the outcome per stage and channel. The standalone reminder worker or a privileged API action can process due notices, rechecking eligibility and using the current clinic-local stage. Postcard export is a staff-initiated CSV download, not a postal service integration. Tracked vaccinations retain the lot and expiry for traceability; broader lot recall reporting remains planned (IN-3).

### Implemented stock reporting

Migrations `024_inventory.sql` and `025_vaccination_charge.sql` add the stock ledger and the links to billing and vaccinations. `server/inventory.ts` exposes location stock, movements, clinical lot lookup, and the stock report. The report reads a repeatable snapshot of movements using the stock location's local calendar date. It derives opening and closing balances, values closing stock and negative counts/adjustments at current catalog purchase cost per dispense unit, computes turnover as net use divided by average opening and closing units, and flags positive-balance lots expired or due within 30 days of the closing date.

For surgery, approval and deposit can precede admission. The shipped admission can reference an estimate revision and a client deposit, but neither is required or applied as part of admission. Inpatient completion uses the treatment entry ID as `billing.charge.source_action` and stores the charge ID on the entry. Marking a catalog-linked slot done commits the entry, draft charge and any applicable stock movement together. Re-saving that slot reuses the charge; scheduled and skipped slots are not charged.

From the Status board or an active Inpatient Flowsheet, staff can send an owner SMS or email independently of visit transitions and treatment entries. The API rechecks ownership, deceased status, channel opt-in and contact eligibility, sends directly through the reminder providers (or simulates an unconfigured channel), and records the outcome in `clinical.patient_communications`. These sends are not jobs in the reminder worker.

The demo's lab workflow is separate from the visit action coordinator: staff manually record in-house or reference orders, then enter analytes on the original order. Neither operation creates a charge. Results enter the assigned doctor's review queue (LB-1–LB-2); client follow-up is logged after review, not dispatched by an integration.

When staff first set a patient's status to deceased, the registry transaction cancels future booked or confirmed visits, suppresses pending appointment messages and queued recall deliveries, and resolves open recalls as suppressed (PT-4, CM-8, UX-32). Staff can optionally record or email a sympathy card to the current owner's opted-in primary email from the API.

### Shipped clinical workflow

```mermaid
sequenceDiagram
    actor Staff
    actor Client
    participant API as Clinic API
    participant PG as PostgreSQL
    participant SMTP
    Staff->>API: Prepare visit consent
    API->>PG: Store visit-specific text
    Client->>Staff: Type name and accept exact text in clinic
    Staff->>API: Sign as staff witness
    API->>PG: Save signature metadata, PDF and audit event
    Staff->>API: Download archived PDF
    API-->>Staff: Return stored bytes
    Staff->>API: Save discharge copy and confirm client email
    API->>PG: Commit immutable copy, then unique delivery attempt
    API->>SMTP: Send instructions with optional 30-day link
    API->>PG: Record sent or unconfirmed outcome
    opt Link included
        Client->>API: Open discharge link
        API->>PG: Look up scoped token hash and expiration
        API-->>Client: Show saved instructions only
    end
    Staff->>API: Assign or complete a visit task (task access)
    API->>PG: Save task and audit event
    Staff->>API: Request date-filtered patient record (read and export access)
    API->>PG: Read exportable history and audit the request
    API-->>Staff: Download PDF or JSON
    opt Direct record sharing
        Staff->>API: Select recipient, dates, attachments and expiry
        API->>PG: Save summary PDF snapshot, share and attachment links
        API-->>Staff: Return expiring link and delivery status
        Client->>API: Open share link and request downloads
        API->>PG: Validate active share and retrieve allowed files
        API-->>Client: Download summary PDF or selected attachment
    end
```

## 6. Staff UX, offline behavior and access

**Clinical safety.** Build shared components for the persistent identity banner, recent patient-switch confirmation and unit-aware input (UX-1–UX-5). Enforce permissions, ranges and alert tiers server-side as well as in the UI; audit overrides with a reason (UX-11–UX-13). Use signed revisions, templates and conflict-aware autosave (MR-2, MR-5). Keep chart tabs pinned by patient ID; never redirect a pending action to the newly selected patient. Show draft/saved/conflict state, keyboard shortcuts and recoverable errors. Test the top ten workflows with representative staff, current Chrome/Edge/Safari and tablets; WCAG 2.1 AA, 44×44 px targets and visual status cues not based on color alone (NF-1, NF-9, NF-10, UX-10, UX-17, UX-19, UX-21).

**Shipped palette and appearance (UX-18, UX-24).** Header **Search** or **Ctrl+K** / **Cmd+K** opens the modal. Arrow keys move through results, Enter activates one, and Escape closes the modal and restores previous focus when its target is still present. Palette navigation uses the workspace confirmation guard for unsaved chart entries. Staff can choose light or dark in the sidebar or palette. Login and `GET /api/v1/auth/me` load the saved preference; `PATCH /api/v1/auth/preferences` updates only the signed-in staff record.

```mermaid
flowchart LR
    UI["Staff theme toggle"] -->|"PATCH /api/v1/auth/preferences"| Auth["Auth controller"]
    Auth -->|"Updates current staff only"| Staff[("identity.staff.theme_preference")]
    Staff -->|"Read at sign-in and session checks"| Auth
    Auth -->|"user.themePreference in login and GET /api/v1/auth/me"| UI
    UI -->|"Root data-theme"| CSS["Light / dark surfaces"]
    Branding["applyBranding()"] -->|"Clinic brand variables"| CSS
```

**Shipped SOAP draft recovery (UX-8).** The editor keeps unsynced SOAP and addendum drafts in plaintext browser `localStorage`, keyed by staff account, tenant, location and visit. With browser storage available, edits survive network loss, idle timeout or tab close. The open SOAP editor retries after reconnect; otherwise the same staff account must reopen the visit in the same browser once the server is reachable. A note version mismatch or server-side signature stops autosave and leaves the local text available to copy. Deliberate sign-out clears unsynced drafts for that account. Recovery does not provide offline chart access or offline signing.

**Shipped dictation and AI SOAP drafts (UX-9, MR-14).** The browser Web Speech API inserts text into an editable field without calling the clinic AI integration; the browser's service may process audio remotely. Generation is a separate, explicit request. The API sends transcript text and limited visit context to the configured provider, then saves its structured output separately from the unsigned note.

`070_ai_soap_drafts.sql` adds location-scoped `integrations.ai_scribe_config` (provider, model, base URL, encrypted key, and masked hint) and `clinical.ai_soap_draft` (visit, transcript, generated sections, provider/model, author, status, and review metadata). The provider key is encrypted with AES-256-GCM. See [deployment rules](admin-deployment.md#configure-ai-soap-scribe) for endpoint restrictions and [API and audits](../docs/wiki/API.md#ai-soap-scribe-and-drafts) for permissions and events.

```mermaid
erDiagram
    LOCATION ||--o| AI_SCRIBE_CONFIG : configures
    STAFF o|--o{ AI_SCRIBE_CONFIG : updates
    VISIT ||--o{ AI_SOAP_DRAFT : has
    STAFF ||--o{ AI_SOAP_DRAFT : authors
    STAFF o|--o{ AI_SOAP_DRAFT : reviews
```

```mermaid
stateDiagram-v2
    [*] --> pending_review: Generate
    pending_review --> accepted: Review and append or replace unsigned text
    pending_review --> discarded: Review and discard
```

Accept updates the unsigned note and marks the draft reviewed in one transaction. Discard changes the draft status without changing the note. The note-signing endpoint checks for any pending draft under the visit lock and returns 409 until all are resolved. Without an enabled key, manual charting and supported browser dictation still work.

**Shipped staff offline mode (NF-3).** The built app registers `public/sw.js` to cache the shell and built assets. It does not cache authenticated API responses, which use `Cache-Control: no-store`. The app explicitly copies previously loaded schedule and board data and limited patient summaries into `sessionStorage`, scoped to staff account, tenant, and location. Reads are limited by the cached session's absolute and idle expiry; patient summaries require `clinical.read`. This is not full chart, lab, or attachment access. On deliberate sign-out the app clears local snapshots and the staff account's persistent `localStorage` check-in queue.

```mermaid
sequenceDiagram
    actor Staff
    participant App as Staff workspace
    participant Queue as Browser check-in queue
    participant API as Staff API
    participant DB as PostgreSQL
    Staff->>App: Check in from a cached appointment
    App->>Queue: Store appointment, version, arrival time and early arrival acknowledgement
    App-->>Staff: Show Queued offline
    App->>API: On reconnect, GET /api/v1/auth/me
    API-->>App: Current staff session and scope
    loop Each pending entry in the matching staff scope
        App->>API: POST /api/v1/appointments/:appointmentId/status
        API->>DB: Check version and transition, open visit on success
        alt Check-in succeeds
            API-->>App: Updated appointment status and version
            App->>Queue: Remove confirmed entry
        else Conflict (409)
            App->>API: GET /api/v1/appointments/:appointmentId
            alt Visit exists and appointment is not cancelled or a no-show
                App->>Queue: Remove reconciled entry without creating a visit
            else Conflict remains
                App->>Queue: Keep failed entry and continue to other items
                App-->>Staff: Display failure for review
            end
        end
    end
```

Check-in is the only queued write and has an optimistic status indicator. The workspace, schedule, status board, and chart show loading skeletons (UX-20). Use managed devices and test local expiry, storage eviction, and sign-out before rollout; offline clients cannot immediately learn of server revocation. See the [staff guide](../docs/wiki/Offline-Check-In.md) and [deployment checks](admin-deployment.md#verify-offline-operation).

**Local performance verification (NF-2, UX-10).** The [benchmark](../docs/wiki/Development.md#performance-and-workflow-benchmarks) uses a disposable PostgreSQL database and a single local browser with caching disabled. It enforces p95 budgets below 300 ms for global search, 1,500 ms for cold workspace load, and 1,000 ms for a calendar grid with 15 doctors and 120 appointments. It also checks the three-click limit for ten staff workflows. It does not establish performance at 50 concurrent users or 99.9% uptime.

**Access (R-ROLE-1, R-ROLE-3, NF-4, UX-31).** The shipped staff sign-in supports local email and password accounts, authenticator-app TOTP with one-time recovery codes, per-account enrollment policy, HTTP-only session cookies (secure over HTTPS), inactivity timeout, server-side permission checks, and optional BYO OIDC Single Sign-On (`database/072_staff_oidc_sso.sql`). Local email/password and TOTP sign-in remain available as a fallback when OIDC is unconfigured or unavailable. Apply explicit toggles to signing/addenda, refunds, controlled drug writes and financial reports. Portal sign-in uses short-lived, single-use magic links; guest booking also supports SMS verification. No account creation is required for booking, and household permissions do not follow from possession of a patient URL. Clinical record share links separately grant time-limited access only to a saved summary and selected attachments. See the [staff authentication and OIDC flow](../docs/wiki/Architecture.md#staff-sign-in-mfa-and-oidc-sso) and [record sharing API](../docs/wiki/API.md#direct-clinical-record-sharing).

**Shipped staff OIDC SSO schema and flow (`072_staff_oidc_sso.sql`).** `identity.oidc_provider` stores one location-scoped configuration with an AES-256-GCM encrypted optional client secret (`OIDC_ENCRYPTION_KEY` or `SESSION_SECRET`). `identity.staff_oidc_identity` maps `(issuer_url, subject)` to `identity.staff` (populated manually by `staff.manage` or on first sign-in when `auto_link_by_email` and `email_verified === true` hold). `identity.oidc_auth_state` stores single-use 10-minute PKCE `S256`, `state_hash`, and `nonce_hash` records bound to an HttpOnly `ovc_oidc_state` cookie. On callback, the API verifies the ID token against the provider's JWKS (`RS256`, `PS256`, or `ES256`) and falls back to a local TOTP challenge (`ovc_oidc_mfa` cookie, `/?sso_mfa=1`) when the staff account has local MFA enrolled and the token's `amr` claim does not assert MFA.

```mermaid
erDiagram
    LOCATION ||--o| OIDC_PROVIDER : configures
    LOCATION ||--o{ OIDC_AUTH_STATE : tracks
    STAFF ||--o{ STAFF_OIDC_IDENTITY : links
    OIDC_PROVIDER {
        uuid tenant_id PK
        uuid location_id PK
        boolean enabled
        text issuer_url
        text client_id
        text client_secret_encrypted
    }
    STAFF_OIDC_IDENTITY {
        uuid tenant_id PK
        uuid location_id PK
        text issuer_url PK
        text subject PK
        uuid staff_id
    }
    OIDC_AUTH_STATE {
        text state_hash PK
        uuid tenant_id
        uuid location_id
        text nonce_hash
        timestamptz expires_at
        timestamptz used_at
    }
```

```mermaid
sequenceDiagram
    actor Staff
    participant API as Clinic API
    participant PG as PostgreSQL
    participant IdP as OIDC Provider

    Staff->>API: GET /api/v1/auth/oidc/start
    API->>IdP: Discover .well-known/openid-configuration (public HTTPS)
    API->>PG: Insert identity.oidc_auth_state (PKCE S256, state_hash, nonce_hash)
    API-->>Staff: Set ovc_oidc_state cookie and redirect to authorization_endpoint
    Staff->>IdP: Authenticate at IdP
    IdP-->>Staff: Redirect to /api/v1/auth/oidc/callback?code=...&state=...
    Staff->>API: GET /api/v1/auth/oidc/callback with ovc_oidc_state cookie
    API->>PG: Verify cookie and consume oidc_auth_state atomically
    API->>IdP: Exchange code with PKCE verifier and fetch JWKS
    API->>API: Verify RS256/PS256/ES256 ID token signature and claims
    API->>PG: Resolve staff_oidc_identity (or auto-link verified email)
    alt Local MFA enrolled and amr lacks MFA
        API->>PG: Create local MFA challenge
        API-->>Staff: Set ovc_oidc_mfa cookie and redirect to /?sso_mfa=1
    else MFA satisfied or not enrolled
        API->>PG: Create session and audit auth.oidc_login
        API-->>Staff: Set ovc_session cookie and redirect to /?sso_login=1
    end
```

The shipped SOAP API checks `clinical.read` for reads, `clinical.write` for draft saves, both `clinical.write` and `clinical.sign` for signing and addenda, and `clinical.templates.manage` for template writes. The default Admin role can manage templates; Admins and veterinarians can sign, and technicians can draft.

Inpatient census and flowsheets require `clinical.read`; admission, discharge and treatment writes require `clinical.write`. A new auto-charge additionally requires `charges.write`, and recording a new deposit on admission requires `billing.write`. Listing existing deposits in the admit dialog requires `billing.read` in addition to `clinical.write`.

The shipped clinical document API uses `clinical.read` for visit document reads and archived PDF downloads, `clinical.write` for witnessing consent and saving or emailing discharge instructions, and `clinical.templates.manage` for editing the shared document templates. `clinical.tasks` protects the queue and task-only visit route independently of chart access. Clinical record downloads require both `clinical.read` and `clinical.export`; they are audited and omit drafts, billing, tasks, communications, and attachment files. Discharge links are limited to one saved copy and do not establish a client session.
The shipped lab and attachment API uses `clinical.read` for reads and `clinical.write` for order creation, progress, result entry, client follow-up, attachment uploads, and deletion. Lab sign-off requires `clinical.sign` and an Admin or Veterinarian role. It locks the order and compares the submitted result IDs with those currently recorded before marking it reviewed. Follow-up appends a history row and updates the order's latest-contact fields in the same transaction. See the [API reference](../docs/wiki/API.md#lab-orders-and-results).

Keep staff and portal sessions separate, with same-origin API routing and CSRF protection for session-backed mutations. Audit permission grants and retire sessions when staff access is revoked. The worker acts as a service identity and carries the initiating actor in event metadata for traceability.

### When the app cannot complete a request

| Situation | Staff or client sees |
|---|---|
| No network | A dated schedule/summary view and a clear queued indicator on check-in. Actions requiring online validation are disabled with a reason. |
| SOAP draft changed or signed elsewhere | The editor keeps the local text available to copy before the user discards that draft and loads the saved record. It does not overwrite the server version or sign stale content. |
| Terminal timeout or delayed webhook | Payment pending, not paid. Reconcile the original attempt before offering a retry; staff can continue unrelated work. |
| Message provider unavailable | Checkout can finish and staff can provide the certificate directly. The delivery status remains queued or failed in the communication log. |
| Booking race | Return the conflict with alternatives; keep patient, reason and appointment type populated rather than requiring re-entry. |

## 7. Privacy, audit and recovery

- **Transport and storage:** TLS everywhere, encryption at rest for PostgreSQL, object storage and backups; separate least-privilege runtime, worker, reporting and migration credentials. Keep secrets in deployment secret storage. In the demo, attachment reads and writes are scoped to the patient and audited. Uploads validate base64, declared MIME type against the file signature, and a 4 MB decoded file limit (6 MB JSON body limit). Downloads use the authenticated API, not signed object URLs. For production, use short-lived object URLs and quarantine uploads pending scan.
- **Audit and immutability (AD-4, MR-5, NF-12):** Record clinical/financial/permission writes and medical record views with actor ID, scope and correlation ID. Record writes with their domain transaction and do not serve an audited view if its audit write fails. Database permissions and write guards prohibit runtime updates/deletes to signed note revisions, posted invoice snapshots and controlled drug movements; future changes are addenda or compensating events.
- **Tamper evidence:** Append audit records in per-tenant sequence using a serialized chain head, hashing a canonical representation and prior digest with a standard library. Restrict the writer to append and periodically export chain checkpoints to separately controlled immutable storage. Verify continuity periodically and after restores. A hash chain detects tampering against a trusted checkpoint; it does not make events immune to privileged database changes.
- **Retention and privacy (AD-8, NF-6, NF-7):** The shipped [Compliance & Privacy workspace](../docs/wiki/Compliance-and-Privacy.md) manages the location checklist, retention policy, holds, incident reviews, and audited privacy requests. Policy bounds are 3–25 years for medical and billing records and 2–25 for controlled drugs. Policy expiry does not schedule purges; signed or otherwise immutable records remain protected. Operators must account for privacy actions when handling exports and restored backups.
- **Recovery (NF-8):** Take automated daily backups and continuously archive PostgreSQL WAL for point-in-time recovery. Use object versioning and backups with coordinated recovery windows; protect them with separate credentials. Run timed restore drills, including attachments, audit chain verification and payment/outbox reconciliation before enabling workers. Meet RPO ≤15 minutes and RTO ≤4 hours against measured archive lag and timed restore, not just service settings.

## 8. Deployment and operations

| Environment | Shape |
|---|---|
| Development | Docker Compose for API, worker, PostgreSQL and S3-compatible storage; test provider adapters and seed data |
| Hosted production | Containerized API and worker behind TLS ingress; managed PostgreSQL with PITR and failover, private object storage, OIDC, alerting and health checks. Use rolling API deployment and migration compatibility. Validate the 99.9% target in NF-3 against staff-facing availability |
| Self-host evaluation | Same images, migrations and Compose reference deployment; operator supplies TLS, OIDC, backup/WAL archive monitoring, storage and update ownership. A single-node Compose install does not by itself satisfy NF-3 or NF-8 |

Use OpenTelemetry traces and metrics plus structured logs with request/event IDs and patient/client text redacted. Alert on database saturation, backup/WAL lag, outbox age, retry/dead-letter growth, payment mismatches, reminder failures and unsigned-record backlog. Maintain runbooks for restores, vendor outages and safe replays. Capacity-test the board and audit writes alongside chart reads, clinic searches and worker jobs; keep observability separate from the legal audit store.

### Implemented subject-data request flow

Staff overview access requires `compliance.read`; export and deletion require `compliance.manage`. Export generates JSON for the selected client, marks the request fulfilled, and audits generation; secure delivery is a separate staff action. Registry fields are tenant-scoped and the export’s clinical and billing queries use the request location.

Deletion and hold changes serialize on the tenant row because registry identities are shared across clinic locations. A clinic-wide, client, or related patient hold anywhere in the tenant can block anonymization. Patient matching includes current ownership, past bookings, and ownership history. The retention query applies the record location’s policy and returns category counts, immutable counts, and any future retention date; it does not delete those records.

```mermaid
sequenceDiagram
    actor Staff as Staff with compliance.manage
    participant API as Compliance API
    participant DB as PostgreSQL
    Staff->>API: Execute an open deletion request
    API->>DB: Lock tenant and validate the client and request
    API->>DB: Check applicable active holds
    alt Active hold
        API->>DB: Set in_review and audit denial, then commit
        API-->>Staff: 409 Conflict (request remains open)
    else No active hold
        API->>DB: Compute retained exceptions
        API->>DB: Redact contact data and remove household and portal access
        API->>DB: Save result and audit the action, then commit
        API-->>Staff: 200 with fulfilled or partially_fulfilled
    end
```

Anonymization keeps the client record and clinical, controlled-drug, and billing history intact while removing contact and account access data. A request is `partially_fulfilled` when its `retained_exceptions` list is nonempty, otherwise it is `fulfilled`. See the [compliance API](../docs/wiki/API.md#compliance-and-privacy).

### Operational checks

| Signal | Interpretation and response |
|---|---|
| Staff API success and latency | Use synthetic schedule/search probes plus measured request percentiles; measure hosted availability separately from degraded-site operation. |
| Oldest job age by kind | Surface unanswered payment events and late reminders even when the API is healthy; isolate heavy exports and bulk imports from time-sensitive jobs. |
| Restore age and duration | Check the age of the latest recoverable point continuously. At a drill, record the time to restore PostgreSQL and attachments and to resume safe external dispatch. |
| Transactional mismatches | Compare unpaid or pending invoices, processor settlement and drawer totals without including sensitive details in telemetry. Apply corrections through authorized, audited commands. |

Apply schema migrations separately from API startup. Use additive migrations and backfills before tightening constraints or removing old fields, and keep API and worker compatible while old jobs drain. Pause workers during recovery and verify provider state before replaying restored payment or notification jobs.

## 9. Release plan and service extraction

| Phase | Architectural scope |
|---|---|
| **MVP / P0** | Clinic settings, clients and patients, staff schedule and appointment calendar, status board, SOAP/vitals/signing, chart attachments, basic Rx, invoice/payment/tax/deposit/reconciliation, reminders, core reports, audit and RBAC. The demo also includes lot-based stock, bundles and stock reports. Validate offline check-in and restore targets before rollout. |
| **v1 / P1** | [Online booking (implemented)](#implemented-online-booking-sequence), portal/forms, further roster enhancements, inpatient sheets and TV board, controlled-drug compliance and filing validation, analyzer/reference lab integrations, two-way SMS, AR/statement workflows, accounting, broader PIMS migration, and [public REST/webhooks (implemented)](#implemented-public-api-authorization-and-webhook-delivery). |
| **Later / P2** | Multi-location and per-location roles, language translation, imaging/PACS, AI drafts, insurer integrations, financing and other deferred workflows. Location-level display formats and units have shipped, as have telemedicine links to an external video service. Keep AI drafting outside the signed-note boundary. |

Boarding kennel matching, separate grooming booking and pickup, and configurable species and breed suggestions are in the demo (PS-6, PS-9, PT-7).

Clinic settings persist location-level locale, currency, time zone, date and time formats, and weight units (migration `062_clinic_locale_and_units.sql`). Branding writes reject checked color pairs below the WCAG AA text contrast threshold; this is not a full accessibility audit.

The demo includes the mobile client portal, direct online booking, staff review of appointment and refill requests, two-way portal messaging, uploads to clinical attachments, and optional BYO Stripe Checkout for portal invoice payments, saved cards, and staff-generated text-to-pay links (BL-9, CM-4, RX-3 done). Online payments are disabled by default until Stripe (or local `STRIPE_MOCK_MODE=true`) is configured.

Wellness enrollment and redemption, manual insurance claim tracking and PDFs, and six-dataset CSV cutover import and audited exports are already in the demo (PT-8, BL-10, AD-3).

Adult canine/feline dental charts, anesthesia records and monitoring, structured missed-charge flags, and provider production reporting are already in the demo (MR-9, MR-10, BL-12, BL-14).

Recurring appointments, staff-managed waitlist offers, procedure windows and messages, walk-in triage, and attendance tracking are also shipped (AP-6–AP-8, AP-11, AP-13). See the [Schedule guide](../docs/wiki/Schedule.md). Waitlist offers do not provide public booking, and attendance fees do not automatically enter billing.

Vendor catalogs, per-location reorder suggestions, and purchase orders with lot receiving are shipped (IN-4). See the [Inventory guide](../docs/wiki/Inventory.md).

Staff credential and skill records with in-app expiry alerts, manager-reviewed time off and shift swaps, and time clock with payroll CSV export are shipped (ST-1, ST-4, ST-6, ST-7, ST-9). See [Team & roles](../docs/wiki/Team-and-Roles.md#credentials-and-skills) and [Staff roster](../docs/wiki/Schedule.md#staff-roster).

### MVP build order

1. **Book and find a patient.** Seed a clinic, assign permissions and configure bookable staff and resources. Deliver client/patient search, calendar, check-in and the board with audit events.
2. **Document and charge a visit.** Add the chart, vitals, draft/signing and prescriptions. Exercise completed-charge stock use, separate tracked vaccination use, and charge corrections before adding a live payment adapter.
3. **Close the visit and the day.** Finalize and reconcile invoices, integrate the pilot terminal/hosted processor, and deliver receipts, certificates and reminders independently of checkout.
4. **Prove degraded operation.** Test offline check-in, unsynced drafts, restore, vendor failure, authorization and accessibility on pilot devices using the full visit flow.

### When to split a service

Split out a service only when instrumentation shows a boundary needs independent scaling, a vendor failure or compliance boundary needs independent isolation, or an independently owned release cadence repeatedly blocks clinic releases. First test cheaper measures such as worker concurrency limits and a read replica. Before extraction define a versioned contract, data ownership, replay/idempotency, authorization and support ownership.

| First candidates | Evidence that would justify extraction |
|---|---|
| Communications | Provider delays or campaign spikes make reminder queue age miss targets despite separate job concurrency; run delivery independently against versioned events |
| Integrations gateway | Lab, imaging or payment webhook traffic or vendor release cadence threatens API availability; isolate intake and retry but keep order, stock and invoice writes under domain ownership |
| Reporting / analytics | Sustained report scans hurt NF-2 under realistic load; first route eligible reads to a replica, then consider a projection store if replica lag or analytics workload warrants it |

Keep clinical action, billing and inventory transaction boundaries together unless the product explicitly accepts asynchronous reconciliation and redesigns that workflow.

## 10. Main risks and validation gates

| Risk | Mitigation / validation before release |
|---|---|
| Duplicate charge, stock decrement or payment after retry | Inject network failures and duplicate/reordered webhooks; verify atomic action rollback, stock and invoices, and end-of-day reconciliation |
| Wrong patient, wrong units or lost draft | Observe representative staff completing check-in, SOAP and checkout; test A→B chart switch, kg/lb entry, reconnect and conflicting draft versions |
| Private data on a tablet or wall display | Review exposed fields and roles; test multi-user logout/login, lost devices, expiry and revoked sessions |
| Reminder sent after a deceased flag | Exercise consent revocation, deceased status and outstanding jobs; revalidate before dispatch and suppress inappropriate templates |
| Vendor or backup failure disrupts care | Exercise SMS, payment and lab outages independently; time a complete restore and confirm latest recoverable data |
| One-clinic assumptions leak into future multi-location | Test site-local resource and stock scoping with seeded additional location data, without exposing multi-location workflows |

### Pilot measurements (§5.3 and §10)

| Measure | Target / evidence |
|---|---|
| Checkout | Median <2 minutes, measured from opening checkout to posting the payment or completing an unpaid checkout |
| Signing | ≥95% of records signed within 24 hours, using visit and note revision timestamps |
| Reminder impact | ≥25% reduction in no-shows against the pilot clinic's pre-reminder baseline |
| Missed charges | Target ≥50% reduction vs. the previous system. Review BL-12 flags and acknowledgement audits, then classify intentional omissions separately from confirmed missed charges. |
| Online bookings | ≥30% of appointments within six months of enabling self-serve booking |
| Staff usability | SUS ≥75 per role, ≤3 clicks for the top ten tasks, and time on critical tasks within 10% of the previous benchmark |

## 11. Decisions still open (§11 of requirements)

| Question | Architectural recommendation and decision needed |
|---|---|
| Generic vs. veterinary payment processor | Pilot one adapter. Decide based on terminal reliability, refunds and reconciliation, token portability, fees, and clinic support. Require hosted entry, verified events and an integration sandbox; no custom card handling. |
| Self-hostable community edition plus SaaS? | Start with a hosted single-clinic pilot and portable containers/data exports; keep Compose viable for evaluation. The project is [MIT-licensed](../LICENSE); product must still decide distribution, upgrades and support ownership. Self-hosting can preserve LAN access during a WAN outage but does not replace PWA offline behavior for LAN/device outages, and external auth/payment/SMS may still fail without internet. Do not promise pooled SaaS or supported self-hosting until isolation and operational requirements are validated separately. |
| Which labs first? | Choose the pilot clinic's highest-volume lab/analyzer after validating partner access, hardware/connectivity and sandbox data. Normalize orders/result codes and ranges at the adapter edge; retain source reports and never build a full LIS or PACS. |
| US vs. Canada/UK at launch? | Recommend US first; keep currency, time zone, units, tax and retention configurable. Validate jurisdiction-specific privacy, prescribing, controlled-drug reporting and tax before entering another market. |
