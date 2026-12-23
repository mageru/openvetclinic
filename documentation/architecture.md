# OpenVetClinic architecture proposal

**Status:** Proposed · **Scope:** Single-clinic MVP and path to v1 · **Input:** [Product requirements v0.3](requirements.md)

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
| Files | Proposed production design: private S3-compatible object storage with metadata and links in PostgreSQL. The demo stores clinical attachment content in PostgreSQL. | Object storage keeps photos, PDFs and exports out of database backups and query paths |
| Identity | Staff OIDC, clinic-managed permissions; separate passwordless client sessions in v1 | Delegate staff credential security to an identity provider without coupling clinic permissions to IdP groups |

## 2. System context and containers

```mermaid
flowchart LR
    Staff["Clinic staff and tablet users"] --> StaffWeb["Staff PWA"]
    Board["Staff wall display (#wall)"] --> StaffWeb
    Owners["Pet owners"] --> Portal["Mobile portal and booking (v1)"]
    StaffWeb -->|"HTTPS REST / SSE"| API["NestJS API"]
    Portal -->|"HTTPS REST"| API
    API <-->|"OIDC"| IdP["Staff identity provider"]
    API <-->|"SQL and LISTEN/NOTIFY"| DB[("PostgreSQL")]
    Worker["Graphile Worker process"] <-->|"Jobs, outbox and SQL"| DB
    API --> Objects[("Private object storage")]
    Worker --> Objects
    Worker --> Comms["SMS / email providers"]
    Worker --> Vendors["Lab and accounting vendors (planned)"]
    StaffWeb -->|"Hosted fields / terminal"| Pay["Payment processor"]
    Portal -->|"Hosted checkout (v1)"| Pay
    Pay -->|"Signed webhook"| API
    Comms -->|"Delivery / inbound webhook"| API
    Vendors -->|"Inbound results (planned)"| API
```

The API is authoritative for permissions, business rules and durable writes. The worker handles provider calls, PDF generation, reminders, imports and exports; provider outages must not prevent non-dependent work such as charting. Use the same deployable image with distinct API and worker entry points and a one-off migration command. No separate service is needed for an individual module at launch.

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
| Interactive write | The API validates the caller and current record version, executes a domain command, and returns the committed state. On rejection, the UI retains input and explains what to do next. |
| Long or unreliable work | The API accepts the request and records a job or outbox event. The worker performs the work and publishes a durable result; the UI shows status without holding the original request open. |
| Vendor callback | Verify the callback, durably record the provider event, and acknowledge it without retrying a vendor call inline. Process duplicates and out-of-order events against the affected aggregate's current state. Acknowledgment means accepted, not applied. |

## 3. Modules and contracts

| Module / schema | Owns | Exposes to other modules |
|---|---|---|
| Identity and clinic admin / `identity` | Clinic and location settings, staff profiles and credentials, role grants, room/resource catalog | Actor and scope resolution, authorization checks, settings |
| Clients and patients / `registry` | Expanded profiles, household roles, patient identity and lifecycle, duplicate merges, ownership and sympathy card history | Patient summary, contact and tag search; transactional booking and message updates on transfer or death |
| Scheduling / `scheduling` | Appointment types, provider shifts, bookings, room/resource reservations, check-in and on-site status | Availability, scoped state transitions, board snapshot; `BoardChanged` |
| Clinical / `clinical` | Visits, SOAP notes and templates, signed addenda, vitals, dental charts, anesthesia records and timed observations, lab orders and review, prescriptions, vaccines, tasks, attachments | Chart, doctor results queue, and clinical action commands; structured dental, anesthesia, and vaccination records for missed-charge review; `ClinicalActionRecorded` |
| Inpatient / `inpatient` | Admissions, cage assignments, recurring orders, and hourly treatment entries | Requires an open checked-in visit; coordinates boarding blocks, draft charges, and board notifications in PostgreSQL transactions |
| Inventory / `inventory` | Per-location lot balances, expiry, receiving, counts, adjustments, transfers and append-only movements; controlled drug register (planned) | Lot selection, stock consumption and reversal, and location-scoped stock reports |
| Billing / `billing` | Catalog and bundle components, price levels, estimates, provider-attributed draft charges and invoice lines, invoices, taxes, payments, credits and refunds | Component price snapshots; estimate, charge, checkout, allocation and reconciliation commands; missed-charge detection and line attribution for financial reporting |
| Communications / `comms` | Reminders, templates, messages and delivery state | Delivery requests; opt-in and patient eligibility rechecked before sending |
| Integrations / `integrations` | Provider adapters, external IDs, inbound receipt/dedupe, import staging | Payment, messaging, lab and accounting adapters; provider events normalized into domain commands |
| Reporting / `reporting` | Read models and export jobs | Clinic dashboards and authorized reports; no transactional writes |
| Audit / `audit` | Access, clinical, financial, inventory and permission history | Append and authorized read/export; no edit/delete API |

```mermaid
flowchart LR
    API["API and application commands"] --> Access["Identity / clinic admin"]
    API --> Registry["Clients / patients"]
    API --> Schedule["Scheduling / status"]
    API --> Clinical["Clinical"]
    API --> Inpatient["Inpatient"]
    API --> Reporting["Reporting queries"]
    Inpatient --> Clinical
    Inpatient --> Schedule
    Inpatient --> Boarding["Boarding / kennel blocks"]
    Inpatient -->|"Completed catalog-linked treatment"| Billing
    Clinical --> Charge["Visit action coordinator"]
    API --> Stock["Inventory lots and movement ledger"]
    Clinical -->|Tracked vaccination uses selected lot| Stock
    Charge --> Billing["Billing"]
    Billing -->|Completed charge uses stock or links prior dose| Stock
    Reporting -->|Stock balances and expiry| Stock
    Charge --> Audit["Audit"]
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
    Registry -->|Relink or cancel bookings| Schedule["Appointments and boarding"]
    Registry -->|Suppress or requeue eligible jobs| Messages["Appointment messages and recalls"]
    Messages --> Worker["Reminder worker"]
    API -->|Optional staff-initiated sympathy card| SMTP["SMTP provider"]
```

- Modules own their writes. Call typed in-process commands for synchronous work, passing a shared transaction context when consistency is required. Do not write another module's tables directly; chart composition and reporting can use explicitly published read contracts.
- Keep an infrastructure outbox alongside authoritative writes. Commit event ID, tenant scope, schema version, aggregate ID and minimal payload in the same transaction. A worker dispatcher enqueues handlers, tracks delivery and retries with backoff; handlers deduplicate by event ID and use provider idempotency keys where supported. Persist failed jobs for review and replay; delivery is at least once, not exactly once.
- The shipped inpatient commands use the same PostgreSQL `LISTEN/NOTIFY` board feed as appointment changes. `GET /board/events` sends a `board` event with connection health, not patient data. The read-only `#wall` view fetches `GET /board` and `GET /inpatient/wall` when events arrive and on a 15-second timer, so the display refreshes even without SSE. These routes all require a staff session with `appointments.read`; the ward endpoint omits client, financial and detailed clinical fields (PS-1, PS-7, UX-22).
- Publish scoped, versioned API endpoints and signed outbound webhooks in v1 (AD-5). Use pagination, rate limits, idempotency keys for retriable commands and explicit error/conflict responses. External contracts do not expose storage schemas.

### Integration boundary

| Adapter | What crosses the boundary |
|---|---|
| Payments | Send the local attempt ID, amount and currency. Map the external ID back to the attempt; permissions, invoices and allocations remain in Billing. |
| Communications | Send the minimum contact and message content needed. Store provider delivery IDs and inbound events; keep patient linkage and consent in the clinic system. |
| Labs and imaging | Planned: link imported results to an existing order by verified identifiers; send unmatched results to review instead of attaching by name. The demo records orders and results manually. Keep DICOM storage/viewing in PACS (LB-3). |
| Accounting and import | Send summarized sales, tax and payment mappings to accounting, not medical records. Stage imported PIMS data for validation, duplicate review and reconciliation before applying it (AD-3, BL-15). |

Keep each adapter behind a typed interface. Develop against a simulator or a provider sandbox; contract-test payloads, retries and callbacks before enabling a provider in the pilot.

## 4. PostgreSQL data model

### Core schema sketch (§7)

| Owner | Entities and key relationships |
|---|---|
| Identity | `tenant` 1:N `location` 1:N `room`/`resource`; `staff` attaches to tenant and location via membership and permission grants; credentials attach to staff |
| Registry | `registry.client` stores primary and additional contact details, consent/preferences, notes, alerts, referral information, and tags. `registry.household_member` links named contacts and their roles to a client. `registry.patient.client_id` identifies the current owner; a patient retains identity across transfers. |
| Scheduling | `shift` references staff/location; `appointment` belongs to a location and client, joins to one or more patients, type, provider and resource reservations; transitions timestamped |
| Clinical | `visit` references patient and location. The demo stores one versioned SOAP note per visit in `clinical.note` (including vitals and structured exam findings), zero or more `clinical.note_addendum` rows linked to that note, and one `clinical.soap_template` per tenant/location/appointment type. Dental charts and anesthesia records link separately to the visit. Structured lab orders, analyte results, follow-ups, and attachments use the tables below. Vaccine administration can reference a stock lot. |
| Inpatient | `inpatient.admission` links an open appointment and patient to a kennel, a live kennel block, the care team, and optional estimate revision and deposit. Each admission has recurring `treatment_order` rows and per-slot `treatment_entry` records. |
| Inventory | `inventory.lot` identifies a catalog product's lot number and optional expiry. `inventory.movement` records signed dispense-unit deltas per stock location, with actor, reason and optional count, transfer, charge or vaccination reference. `clinical.vaccination.stock_lot_id` records the administered lot; `inventory.vaccination_charge` links each already-consumed dose to at most one charge. |
| Billing | `billing.catalog_item` stores barcode, track-stock flag, purchase unit, conversion, cost and markup. `billing.bundle_component` links bundles to quantities of products or services. Estimates and charges snapshot prices; `billing.invoice_line.charge_component` distinguishes lines expanded from the same charge. Charges and invoice lines can each reference a production provider. Payment allocations support splits, credits and deposits; refunds reference the original payment. |
| Communications | `reminder_rule` references a product/service; `reminder` links rule, patient, recipient and due date; `message` records attempts and delivery |
| Audit | `audit_event` records scope, actor, action, subject, correlation ID, time, minimal metadata, previous digest and event digest |

### Implemented registry relationships

Migration `029_client_households_merge_transfers_bereavement.sql` adds these relationships. Appointments, reservations and admissions reference the patient and responsible client independently; previous visits and bills can still reference the former owner after the patient's current owner changes.

```mermaid
erDiagram
    CLIENT ||--o{ HOUSEHOLD_MEMBER : lists
    CLIENT ||--o{ PATIENT : "currently owns"
    CLIENT ||--o{ APPOINTMENT : "booking client"
    PATIENT ||--o{ APPOINTMENT : attends
    CLIENT ||--o{ BOARDING_RESERVATION : "reservation client"
    PATIENT ||--o{ BOARDING_RESERVATION : boards
    CLIENT ||--o{ INPATIENT_ADMISSION : "admission client"
    PATIENT ||--o{ INPATIENT_ADMISSION : admitted
    PATIENT ||--o{ OWNERSHIP_EVENT : has
    PATIENT ||--o{ SYMPATHY_CARD : has
    AUDIT_EVENT ||--o{ OWNERSHIP_EVENT : records
    AUDIT_EVENT ||--o{ SYMPATHY_CARD : records
    AUDIT_EVENT ||--o{ RECORD_MERGE : records
```

- `registry.ownership_event` stores from/to owner IDs and name snapshots, the reason, and an audit reference. Transfer moves booked or confirmed appointments and reserved boarding stays with a check-in date of today or later. It cancels eligibility of old estimate approvals on moved appointments without removing those approvals from history. Prior visits, billing, and other stays keep their previous owner.
- `registry.record_merge` is append-only. It stores the source ID and snapshot, destination ID, record kind, and audit reference. Merges take locks on both records and relink dependents before removing the source in one transaction. Patient merge requires a common owner and agreement on deceased status and any nonempty microchips on both records. Deferrable constraints let related visit, lab and clinical rows be relinked together. Guards on posted records permit only a source-to-target ID relink backed by the merge history, not edits to the posted content.
- `registry.patient.status` is `active`, `inactive`, `deceased`, or `transferred`; the legacy `deceased` flag must agree, and `deceased_on` and `deceased_cause` are only recorded for deceased patients. `registry.sympathy_card` stores the method (`logged` or `email`), message and audit reference.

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

### Shipped lab and attachment schema

[`028_labs_and_attachments.sql`](../database/028_labs_and_attachments.sql) adds four clinical tables. Each has a composite primary key of `(tenant_id, location_id, id)`. This diagram shows their patient, visit, appointment, and order links; staff attribution is described below.

```mermaid
erDiagram
    PATIENT ||--o{ LAB_ORDER : has
    APPOINTMENT o|--o{ LAB_ORDER : contextualizes
    VISIT o|--o{ LAB_ORDER : contextualizes
    LAB_ORDER ||--o{ LAB_RESULT : contains
    LAB_ORDER ||--o{ LAB_FOLLOWUP : records
    PATIENT ||--o{ ATTACHMENT : has
    APPOINTMENT o|--o{ ATTACHMENT : contextualizes
    VISIT o|--o{ ATTACHMENT : contextualizes
    LAB_ORDER o|--o{ ATTACHMENT : supports
```

| Table | Contents and access paths |
|---|---|
| `clinical.lab_order` | Destination/provider, panel, accession, specimen, status, and optional appointment/visit links. Stores ordering staff, assigned doctor, reviewer, review notes, and the latest client follow-up. Indexed by patient and by assigned doctor/status. |
| `clinical.lab_result` | Analyte code/name, numeric and/or text value, unit, reference limits/text, flag, observation time, and recording staff. The order foreign key includes the patient ID. Indexed by order and by patient/analyte/time for trends. |
| `clinical.lab_followup` | One row per contact log entry, indexed by order, with staff, channel, summary, and timestamp. |
| `clinical.attachment` | Base64 bytes, MIME type, decoded size, label/category, and uploader attribution. May link to a same-patient lab order; indexed by patient and, when linked, by appointment. |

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
- In RX-4, record per-bottle receipts, dispensing, waste, witness and corrections as movements. Lock the bottle balance while appending movements, retain the history and flag discrepancies. Verify reports and state-specific retention with clinic/legal reviewers; architecture is not a compliance certification.

### Search and reporting

Normalize phones, microchips and invoice identifiers into indexed lookup fields. Use tenant-scoped trigram indexes for partial client/patient names and full-text indexes for supported text searches. Return bounded, permission-filtered results to the Ctrl+K palette (CL-3, UX-18). Use exact identifier matches ahead of fuzzy results.

Start with reporting views over approved read models; use materialized views for heavier aggregates with explicit freshness timestamps. Keep cash-drawer and payment reconciliation on current transactional data. Export large reports via the worker; if measured report load competes with clinic queries, move latency-tolerant reads to a replica. Benchmark search <300 ms p95, page loads <1.5 s p95 and a 15-provider calendar <1 s at 50 concurrent users with realistic clinic history (NF-2, NF-11).

### State and history

| Record | Transition and concurrency rule |
|---|---|
| Appointment | A command moves the appointment through explicit status transitions (AP-5). Keep the current state for board reads and append transitions with actor/time and any required reason. Check-in and room changes update the board revision in the same transaction. |
| Inpatient admission | A checked-in appointment can be admitted to an available, compatible kennel. Admission creates a kennel block through the expected discharge date, inclusive. Discharge removes the block and retains the historical admission and treatment records. Cancellation and final invoice posting return a conflict while an admission is active. |
| Clinical note | Draft writes check the expected version; an acknowledged write advances it, and a repeated write ID can reconcile a lost response. Signing freezes the note with the signer's identity, name and time. Corrections append independently attributed and timestamped addenda. Database triggers require a signed parent and prevent changes or deletions of signed notes and addenda. |
| Inventory | Sum immutable movement rows for a lot at a stock location; no mutable balance row. Convert purchase quantities to dispense units on receipt. Counts append the difference; adjustments append a signed delta; transfers append paired deltas with a common ID. Reject negative resulting balances and reverse charge usage with compensating entries. |
| Estimate and invoice | Preserve the client-approved estimate version for checkout variance. Finalization freezes prices, tax and discounts; corrections post a reversal or credit note against the original. |
| Payment | Separate processor attempt status from allocations to an invoice. Lock the invoice or credit balance when allocating deposits or split payments so concurrent requests cannot apply the same funds twice. |
| Reminder | Persist eligibility, due time and delivery outcome separately. Use uniqueness for each reminder/rule/delivery stage, and let staff see failed or suppressed messages without re-sending on page refresh. |

## 5. Key flow: wellness visit and checkout

MVP starts with staff booking; both phases send appointment confirmations and reminders. In v1, mobile booking creates the appointment through the same scheduling command, and pre-visit forms populate the chart before arrival (AP-9, AP-10, CM-5). The flow below begins at check-in and shows the implemented stock writes separately from the proposed processor integration.

```mermaid
sequenceDiagram
    actor CSR as Receptionist
    actor DVM as Clinician
    participant API as Clinic API
    participant PG as PostgreSQL
    participant W as Worker
    participant PSP as Payment processor

    CSR->>API: Check in appointment (version and request ID)
    API->>PG: Commit status and signal board revision
    DVM->>API: Get visit-type SOAP template
    API-->>DVM: Location-specific template or built-in starter
    loop While editing
        DVM->>API: Autosave SOAP, vitals and exam (expected version and write ID)
        API->>PG: Save draft if version matches and note is unsigned
    end
    DVM->>API: Record tracked vaccine administration and select lot
    API->>PG: Commit vaccination record and lot usage
    PG-->>API: Commit
    API-->>DVM: Refreshed vaccination history
    DVM->>API: Record completed catalog work
    API->>PG: Commit charge and stock usage or link prior vaccination
    opt Dental or anesthesia care
        DVM->>API: Save tooth entries, anesthesia record, or timed observations
        API->>PG: Save charted care without creating charges
    end
    opt Review charges in Visit notes
        DVM->>API: GET /appointments/:appointmentId/missed-charges
        API-->>DVM: Unmatched charted actions
    end
    DVM->>API: Sign note with expected version
    API->>PG: Freeze note and signer/time, then append signing audit
    CSR->>API: GET /appointments/:appointmentId/checkout
    API->>PG: Compare structured charted care with included charges
    API-->>CSR: Checkout state and missed_charges
    opt Capture a flagged procedure
        CSR->>API: POST /appointments/:appointmentId/charges with source and provider
        API->>PG: Record included draft charge and applicable stock usage
    end
    CSR->>API: POST /appointments/:appointmentId/checkout after variance review
    API->>PG: Lock appointment and recheck missed charges
    alt Misses remain and acknowledge_missed_charges is false or absent
        API-->>CSR: 409 Add or acknowledge missed charges
    else Misses resolved or acknowledged
        API->>PG: Post provider-attributed lines without deducting stock again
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
```

- **One deduction per use (IN-2–IN-3, BL-1):** A completed charge consumes eligible stock in the charge transaction, earliest expiry first. Saving a tracked vaccination separately consumes one dispense unit from the selected lot in the vaccination transaction. Record administration before billing: the charge links an eligible vaccination once and deducts only any remaining charge quantity. Excluding a charge reverses only its own stock movement, never vaccination usage. Checkout does not use stock. The broader goal of recording notes, orders and charges through a single clinical action remains a proposal (UX-7, PS-4).
- **Missed-charge check (BL-12, shipped scope):** `GET /appointments/:appointmentId/missed-charges` supports charge review in Visit notes; `GET /appointments/:appointmentId/checkout` includes the same check before posting. It compares dental entries with a procedure or catalog item, anesthesia records with drugs or timed observations, and recorded vaccinations against included draft charges and bundle quantities. Staff can capture a miss using the regular charge route. On `POST /checkout` for the appointment, remaining misses require `acknowledge_missed_charges: true`; successful posting audits `invoice.missed_charges_acknowledged` with the unmatched source IDs. This does not create a charge or record a reason for each omission. Free-text SOAP and broader treatment sources are outside the shipped check.
- **Provider production (BL-14, shipped):** Posted invoice lines inherit the draft provider, including each expanded bundle component, or use an explicit provider on a custom line. Unattributed lines fall back to the appointment provider at posting. The financial report groups net revenue by line provider, falls back to the appointment provider for uncoded lines, and allocates invoice credits in proportion to pre-tax line amounts.
- **External settlement (BL-5–BL-7, BL-13, NF-5):** Keep a durable local attempt before provider calls; never hold a database transaction open across the network. Verify webhook signatures with the provider library, dedupe deliveries and verify amount/currency and payment state before allocating funds. Do not infer settlement from a browser redirect or a terminal timeout. Reconcile uncertain attempts with the processor; record cash/check locally. Refunds and voids are permissioned reversals, not deletions. Hosted fields/terminals handle card data; store only needed provider references and allowed display metadata.
- **Follow-through (PT-6, CM-1–CM-2):** Generate the signed certificate from the vaccine record; delivery and reminders retry independently. Tracked vaccinations retain the lot and expiry for traceability; broader lot recall reporting remains planned (IN-3).

### Implemented stock reporting

Migrations `024_inventory.sql` and `025_vaccination_charge.sql` add the stock ledger and the links to billing and vaccinations. `server/inventory.ts` exposes location stock, movements, clinical lot lookup, and the stock report. The report reads a repeatable snapshot of movements using the stock location's local calendar date. It derives opening and closing balances, values closing stock and negative counts/adjustments at current catalog purchase cost per dispense unit, computes turnover as net use divided by average opening and closing units, and flags positive-balance lots expired or due within 30 days of the closing date.

For surgery, approval and deposit can precede admission. The shipped admission can reference an estimate revision and a client deposit, but neither is required or applied as part of admission. Inpatient completion uses the treatment entry ID as `billing.charge.source_action` and stores the charge ID on the entry. Marking a catalog-linked slot done commits the entry, draft charge and any applicable stock movement together. Re-saving that slot reuses the charge; scheduled and skipped slots are not charged.

The demo's lab workflow is separate from the visit action coordinator: staff manually record in-house or reference orders, then enter analytes on the original order. Neither operation creates a charge. Results enter the assigned doctor's review queue (LB-1–LB-2); client follow-up is logged after review, not dispatched by an integration.

When staff first set a patient's status to deceased, the registry transaction cancels future booked or confirmed visits, suppresses pending appointment messages and queued recall deliveries, and resolves open recalls as suppressed (PT-4, CM-8, UX-32). Staff can optionally record or email a sympathy card to the current owner's opted-in primary email from the API.

## 6. Staff UX, offline behavior and access

**Clinical safety.** Build shared components for the persistent identity banner, recent patient-switch confirmation and unit-aware input (UX-1–UX-5). Enforce permissions, ranges and alert tiers server-side as well as in the UI; audit overrides with a reason (UX-11–UX-13). Use signed revisions, templates and conflict-aware autosave (MR-2, MR-5). Keep chart tabs pinned by patient ID; never redirect a pending action to the newly selected patient. Show draft/saved/conflict state, keyboard shortcuts and recoverable errors. Test the top ten workflows with representative staff, current Chrome/Edge/Safari and tablets; WCAG 2.1 AA, 44×44 px targets and visual status cues not based on color alone (NF-1, NF-9, NF-10, UX-10, UX-17, UX-19, UX-21).

**Shipped SOAP draft recovery (UX-8).** The editor keeps unsynced SOAP and addendum drafts in plaintext browser `localStorage`, keyed by staff account, tenant, location and visit. With browser storage available, edits survive network loss, idle timeout or tab close. The open SOAP editor retries after reconnect; otherwise the same staff account must reopen the visit in the same browser once the server is reachable. A note version mismatch or server-side signature stops autosave and leaves the local text available to copy. Deliberate sign-out clears unsynced drafts for that account. Recovery does not provide offline chart access or offline signing.

**Proposed broader offline mode (NF-3).** A service worker caches the app shell; IndexedDB holds only explicitly scoped schedules, minimal patient summaries, unsynced in-progress draft text and queued check-ins. No offline signing, prescribing, billing or unrestricted chart reads. Keep unsynced drafts scoped to the same actor and reconcile against the server draft version after re-authentication. On conflicts preserve both drafts for resolution rather than silently taking the last writer.

Show cache age and pending check-ins. Replay check-ins with appointment/version and a client-generated idempotency key after re-authentication and scope validation; surface conflicts if an appointment was moved, cancelled, or already advanced. Scope data per staff user, tenant and device; use managed devices with disk encryption, short read-cache lifetime and logout cleanup, and disable offline clinical caching on shared or unmanaged devices. Unsynced drafts are not shared with another user; require a deliberate discard or protected recovery by the same actor. Offline revocation is not instantaneous: limit local exposure and test browser storage eviction, private mode and expiry before rollout.

**Access (R-ROLE-1, NF-4, UX-31).** Staff OIDC with enforced MFA, optional Google/Microsoft SSO, secure HTTP-only session cookies, inactivity timeout and server-side permission checks. Apply explicit toggles to signing/addenda, refunds, controlled drug writes and financial reports. Portal sign-in uses short-lived, single-use magic links or SMS codes with attempt limits; authorize against explicit client-to-record relationships. No account creation required for booking; household permissions do not follow from possession of a patient URL.

The shipped SOAP API checks `clinical.read` for reads, `clinical.write` for draft saves, both `clinical.write` and `clinical.sign` for signing and addenda, and `clinical.templates.manage` for template writes. The default Admin role can manage templates; Admins and veterinarians can sign, and technicians can draft.

Inpatient census and flowsheets require `clinical.read`; admission, discharge and treatment writes require `clinical.write`. A new auto-charge additionally requires `charges.write`, and recording a new deposit on admission requires `billing.write`. Listing existing deposits in the admit dialog requires `billing.read` in addition to `clinical.write`.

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
- **Retention (NF-6, NF-7):** Make retention policy configurable by jurisdiction, including state medical-record minimums and at least two years for controlled drug logs. Support legal holds and scoped subject export, and delete/anonymize eligible data without altering signed records or audit history. Keep unnecessary personal data out of audit payloads and handle deletions across exports, attachments and restored backups.
- **Recovery (NF-8):** Take automated daily backups and continuously archive PostgreSQL WAL for point-in-time recovery. Use object versioning and backups with coordinated recovery windows; protect them with separate credentials. Run timed restore drills, including attachments, audit chain verification and payment/outbox reconciliation before enabling workers. Meet RPO ≤15 minutes and RTO ≤4 hours against measured archive lag and timed restore, not just service settings.

## 8. Deployment and operations

| Environment | Shape |
|---|---|
| Development | Docker Compose for API, worker, PostgreSQL and S3-compatible storage; test provider adapters and seed data |
| Hosted production | Containerized API and worker behind TLS ingress; managed PostgreSQL with PITR and failover, private object storage, OIDC, alerting and health checks. Use rolling API deployment and migration compatibility. Validate the 99.9% target in NF-3 against staff-facing availability |
| Self-host evaluation | Same images, migrations and Compose reference deployment; operator supplies TLS, OIDC, backup/WAL archive monitoring, storage and update ownership. A single-node Compose install does not by itself satisfy NF-3 or NF-8 |

Use OpenTelemetry traces and metrics plus structured logs with request/event IDs and patient/client text redacted. Alert on database saturation, backup/WAL lag, outbox age, retry/dead-letter growth, payment mismatches, reminder failures and unsigned-record backlog. Maintain runbooks for restores, vendor outages and safe replays. Capacity-test the board and audit writes alongside chart reads, clinic searches and worker jobs; keep observability separate from the legal audit store.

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
| **v1 / P1** | Online booking/portal/forms, waitlist, roster enhancements and time off, inpatient sheets and TV board, purchase orders and vendor catalogs, controlled drugs, analyzer/reference lab integrations, two-way SMS, AR/statement workflows, accounting, data import, and public REST/webhooks. |
| **Later / P2** | Multi-location and per-location roles, localization, imaging/PACS, AI drafts, boarding, telemedicine, insurance, financing and other deferred workflows. Keep AI drafting outside the signed-note boundary. |

Adult canine/feline dental charts, anesthesia records and monitoring, structured missed-charge flags, and provider production reporting are already in the demo (MR-9, MR-10, BL-12, BL-14).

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
| Self-hostable community edition plus SaaS? | Start with a hosted single-clinic pilot and portable containers/data exports; keep Compose viable for evaluation. Product must decide license, distribution, upgrades and support ownership. Self-hosting can preserve LAN access during a WAN outage but does not replace PWA offline behavior for LAN/device outages, and external auth/payment/SMS may still fail without internet. Do not promise pooled SaaS or supported self-hosting until isolation and operational requirements are validated separately. |
| Which labs first? | Choose the pilot clinic's highest-volume lab/analyzer after validating partner access, hardware/connectivity and sandbox data. Normalize orders/result codes and ranges at the adapter edge; retain source reports and never build a full LIS or PACS. |
| US vs. Canada/UK at launch? | Recommend US first; keep currency, time zone, units, tax and retention configurable. Validate jurisdiction-specific privacy, prescribing, controlled-drug reporting and tax before entering another market. |
