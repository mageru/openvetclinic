# Architecture

The app serves one clinic workspace. NestJS on Node.js serves both the Vite-built React app and the same-origin REST API. React uses hash-based navigation; no separate frontend server is required to run the built application.

```mermaid
flowchart LR
    Palette["React command palette"] -->|"Filter permitted commands locally"| Routes["Workspace routes and quick actions"]
    Palette -->|"Debounced GET /api/v1/search"| Search["NestJS search controller"]
    Search -->|"Permission-filtered queries"| Records[("PostgreSQL registry and billing")]
    Theme["React workspace appearance"] <-->|"GET /api/v1/auth/me · PATCH /api/v1/auth/preferences"| Auth["NestJS auth controller"]
    Auth <--> Staff[("identity.staff.theme_preference")]
    Theme -->|"data-theme"| CSS["Workspace CSS and clinic branding"]
```

- **Workspace search:** The palette filters commands in the browser and debounces nonblank record searches by 180 ms, canceling superseded requests. The API uses tenant-scoped registry queries and location-scoped invoices; each group contains at most eight results. Registry search also uses the invoice → visit → appointment relationship to find the billed client by exact invoice number when permitted. See [API](API#workspace-search).
- **Appearance:** Migration `032_staff_theme_preference.sql` persists the light/dark preference on the staff record. Login and session reads return it. React sets `data-theme` on the root element; dark surface styles preserve the separate clinic branding variables set by `applyBranding()`.

## Public API and outbound webhooks

AD-5 separates staff management from integration traffic. **Administration → Integrations** calls `/api/v1/integrations/*` using a staff session with `integrations.manage`. The `/api/v1/public/*` routes require a scoped key instead; the API looks up its SHA-256 hash and records authorized and denied decisions for recognized keys in the audit log.

```mermaid
flowchart LR
    Staff["Administration → Integrations"] -->|"Staff session and integrations.manage"| Admin["Integration management API"]
    Caller["External API caller"] -->|"Scoped API key"| Public["Public API"]
    Admin --> Store[("PostgreSQL integrations schema")]
    Public -->|"Check hash, expiry and scopes"| Store
    Public --> Audit[("Audit events")]
    Domain["Registry, scheduling and billing actions"] -->|"Enqueue before commit"| Store
    Store -->|"LISTEN/NOTIFY and periodic polling"| Dispatch["Webhook dispatch in the API process"]
    Dispatch -->|"HMAC-SHA256 signed HTTPS POST"| Receiver["External receiver"]
    Dispatch -->|"Record outcome and next attempt"| Store
```

Migration `database/048_public_api_webhooks.sql` adds `integrations.api_key`, `integrations.webhook_subscription`, and `integrations.webhook_delivery`. The API records one delivery per matching subscription and event, then sends outside the domain transaction. Automatic retries use exponential backoff; authorized staff can make failed or scheduled retries due immediately from **Delivery logs**. The separate reminder worker does not send integration webhooks.

See [Integrations](Integrations) for staff setup, [API](API#public-integrations) for routes and signature details, and the [architecture proposal](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md#implemented-integration-relationships) for the ER diagram.

## Compliance and privacy

The [Compliance & Privacy workspace](Compliance-and-Privacy) uses the staff-only [compliance API](API#compliance-and-privacy). Migration `database/050_compliance_retention_privacy.sql` creates `compliance.retention_policy`, `checklist_item`, `legal_hold`, `incident`, and `privacy_request`. The database seeds policy and checklist rows per location.

```mermaid
flowchart LR
    Staff["Compliance & Privacy workspace"] -->|"Staff session and compliance.read"| Overview["Location overview"]
    Staff -->|"Staff session and compliance.manage"| API["Compliance API actions"]
    Overview --> Store[("PostgreSQL compliance records")]
    API --> Store
    API -->|"Check tenant holds and retention before redaction"| Subject[("Registry, portal, clinical and billing")]
    API -->|"Audit changes, export and blocked deletion"| Audit[("Audit events")]
```

Active holds block anonymization without closing the request. Without a hold, the API redacts contact data, removes household and portal access, and records retention exceptions rather than deleting required records. Client merges relink holds and requests; patient merges relink holds. See the [ER diagram](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md#implemented-compliance-relationships) and [request sequence](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md#implemented-subject-data-request-flow).

## Patient services and registry lists

```mermaid
flowchart LR
    Grooming["Grooming day board"] --> GroomingAPI["Grooming API"]
    GroomingAPI --> Bookings[("Grooming services and appointments")]
    GroomingAPI --> Registry[("Patient demographics")]
    Boarding["Boarding reservation form"] --> BoardingAPI["Boarding API"]
    BoardingAPI --> Registry
    BoardingAPI --> Weights[("Visit note weights")]
    BoardingAPI --> Occupancy[("Kennels, reservations and blocks")]
    Settings["Clinic settings"] --> SpeciesAPI["Species API"]
    PatientForm["Patient form"] -->|"Read suggestions"| SpeciesAPI
    SpeciesAPI --> Lists[("Species and breed lists")]
    PatientForm -->|"Save species and breed as text"| Registry
```

- **Grooming:** Tenant-scoped services and location-scoped appointments live in the `grooming` schema. Overlap constraints protect the assigned groomer and patient on the grooming schedule, independently of boarding and medical visits. The status command checks the booking version, audits the action, and sets the ready and picked-up timestamps.
- **Boarding:** The match route uses species and the latest non-null weight in a visit note at the location, then ranks compatible kennels after removing conflicts for the dates. Reservation writes lock the kennel and recheck fit and availability; check-in also checks for active inpatient occupancy. See [Boarding and kennel matching](API#boarding-and-kennel-matching).
- **Species and breeds:** Migration `045_species_and_grooming.sql` adds `registry.species` and `registry.breed` and seeds defaults for existing and new tenants. Patient species and breed remain text, so editing or deactivating a suggestion does not update charts. See [Species and breeds](API#species-and-breeds).

## Client portal and staff request queues

The same React build serves `#portal` before staff sign-in. The portal uses the household session cookie only on portal routes; staff queue endpoints still use the staff session and staff permissions. The API sends sign-in links directly through SMTP when configured.

```mermaid
sequenceDiagram
    actor Client
    participant Portal as Portal API
    participant DB as PostgreSQL
    participant Mail as Email
    actor Staff
    participant StaffAPI as Staff APIs

    Client->>Portal: Request sign-in link
    Portal->>DB: Find one eligible household and store link token hash
    Portal-->>Client: Generic acknowledgment
    opt Eligible address and configured delivery
        Portal->>Mail: Send single-use 30-minute link
        Mail-->>Client: Sign-in link
    end
    Client->>Portal: Continue with link token
    Portal->>DB: Consume link and create separate portal session
    Portal-->>Client: Set portal session cookie
    Client->>Portal: Read household summary or submit request
    Portal->>DB: Verify session and current contact, then scope to household
    Portal-->>Client: Return records or pending request
    Staff->>StaffAPI: Read pending requests with staff session
    StaffAPI->>DB: Read location queue
    Staff->>StaffAPI: Record decision with staff permission
    StaffAPI->>DB: Validate booking or refill eligibility and audit decision
    Client->>Portal: Refresh household summary
    Portal-->>Client: Show request status and decision notes
    Client->>Portal: Send a message or upload a pet document
    Portal->>DB: Verify household scope and save message or attachment
    Staff->>StaffAPI: Read or reply to messages, or view chart attachments
    StaffAPI->>DB: Check staff permissions and read or write the record
    Client->>Portal: Refresh messages or list household uploads
    Portal->>DB: Read household-scoped records
    Portal-->>Client: Return messages or upload metadata
```

The database prevents duplicate pending refills for the same prescription. Approval locks the prescription and checks the remaining allowance before recording the next refill number. An appointment request does not create a booking; staff link an eligible existing appointment. Client merges relink requests and remove the source client's links and sessions. Ownership transfers cancel pending requests so a new household can submit its own.

See [Client portal API](API#client-portal), [staff request APIs](API#staff-portal-request-queues), and the [database relationships](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md#implemented-client-portal-and-refill-relationships).

## Registry and clinical records

- **Registry:** A patient points to its current client. Profiles store contact arrays, consent and preferences, notes and alerts, referral fields, and tags; household contacts live in `registry.household_member`. PostgreSQL enforces uniqueness for nonempty microchips regardless of lifecycle status; use the review records to investigate disputed values from a legacy database.
- **Merge and ownership:** Merges relink dependents, snapshot and remove the source, and write audit history in a single transaction. Transfers retain the patient ID and write `registry.ownership_event`. Medical and grooming appointments, boarding reservations, and inpatient admissions have independent tenant-scoped client and patient foreign keys, so earlier records can still point to a former owner. A new inpatient admission requires an appointment for the current owner.
- **Bereavement:** `registry.patient.status` is `active`, `inactive`, `deceased`, or `transferred`. A check constraint keeps `deceased` in sync and restricts `deceased_on` and `deceased_cause` to deceased patients. Recording a death cancels future booked/confirmed appointments and suppresses pending appointment messages and recall delivery. Staff can log or send a sympathy card through the API; this is separate from the reminder worker.
- **Scheduling:** The schedule uses clinic-local dates and times. Database constraints protect against overlapping appointments; updates include version checks. The board endpoint returns a snapshot, and a server-sent event prompts the UI to reload when PostgreSQL LISTEN/NOTIFY reports a change.
- **Clinical records:** Each checked-in visit has at most one SOAP note. The API resolves a template by tenant, location, and appointment type, with a built-in fallback. Draft writes check the expected note version and use a write ID for safe retries. Signing records the signer's name and time and locks the note. Database triggers reject changes to signed notes and addenda, and reject addenda for unsigned notes. Addendum creation and its audit event commit together.
- **Clinical documents:** `clinical.document_template` stores location-level overrides by document kind. The API renders a consent PDF once at signing and stores it with the signature and witness in `clinical.consent_form`; a trigger protects the signed row. `clinical.discharge_instruction` stores immutable copies, with at most one `clinical.discharge_delivery` row per copy and channel. The API records the attempt before sending by SMTP or Twilio, then records the outcome. The client link looks up a token hash and expiration and serves only the saved instructions, without a staff session.
- **Staff follow-up and exports:** `clinical.staff_task` links the visit, assignee, clinic-local due date, and completion. Task endpoints do not require chart access; the daily dashboard counts overdue tasks for users with task access. The API assembles and audits the patient export from a consistent database snapshot; PDF and JSON downloads are not background jobs and do not include internal tasks.
- **Direct record sharing:** `clinical.record_share` stores the summary PDF snapshot, original client, token hash, expiry, revocation, and delivery metadata. `clinical.record_share_attachment` links only the selected attachments. Public downloads check the link on every request and serve only the saved summary or a selected file that still exists. See [API routes](API#direct-clinical-record-sharing).
- **Prescriptions:** The chart calls the API for dose checks and issuance. Issuance locks the patient row (also locked when adding a chart allergy) and checks active allergies and safety rules against the final directions before committing an immutable `clinical.prescription` row and an audit event. The API generates PDF labels on demand; the timeline and clinical PDF/JSON exports read the issued records. The SOAP editor uses shared species reference data for rectal temperature advisories.
- **Controlled drugs:** The API keeps a separate ledger in `clinical.controlled_bottle` (receipt) and `clinical.controlled_entry` (dispense, waste, or count). Transactions lock the bottle on staging and attestation; only one entry can be pending. Exact PostgreSQL decimal balances start from the receipt and update only for witnessed dispensing or waste. A witnessed count preserves the balance and records any discrepancy. Database constraints enforce a distinct witness and protect finalized entries from changes. The API generates the inspection CSV on demand, separately from the daily reports.
- **Dental and anesthesia:** `shared/dental-anesthesia.ts` defines the Modified Triadan tooth maps, clinical options, and monitoring fields shared by `web/dental-anesthesia.tsx` and `server/dental-anesthesia.ts`. The controller scopes records to checked-in visits, locks the appointment when editing, and checks `expected_updated_at` on anesthesia updates that supply it. These records save independently of SOAP.
- **Labs and attachments:** Migration `028_labs_and_attachments.sql` adds patient-scoped lab orders, analyte results, client follow-up history, and attachments in PostgreSQL. The API locks orders during status updates, result entry, and sign-off; sign-off checks that the reviewed result IDs still match. The chart renders numeric trends as inline SVG. Attachments are stored as validated base64 and served through a permission-checked content route. The JSON parser allows 6 MB per request to fit a 4 MB file and its encoding overhead. See [API](API#lab-orders-and-results) for routes and permissions.
- **Inpatient:** Admissions link checked-in visits to boarding kennels, staff, and optional estimate revisions and client deposits. Admission and discharge create and remove the kennel block in the same transaction as the status change. The date-specific flowsheet expands recurring orders into clinic-local hourly slots. Completing a catalog-linked treatment writes its draft charge and any applicable stock movement in the same transaction as the treatment entry. The entry ID is the charge's source action, so retries do not charge the slot twice.
- **Visits and checkout:** Visit state gates note and checkout actions. Configured bundles snapshot component quantities and prices in estimates and completed charges. After any active inpatient admission is discharged, checkout expands the charge snapshots without moving stock, posts an immutable invoice with its price and tax snapshots, appends any initial payments, creates applicable recalls, and marks the appointment checked out in one transaction. A visit can be checked out while its invoice still has a balance due.
- **Payment ledger:** PostgreSQL retains deposits, payments, refunds, credit notes, and voids as append-only entries, except that an audited client merge can move ledger entries to the surviving account without changing their financial fields. The `billing.invoice_account` view derives invoice balances and status. Account credit is derived from deposits and corrections minus credit already applied. Billing writes lock the client row when allocating credit so concurrent invoices cannot spend it twice. Audits are written with the billing transaction.
- **Accounts Receivable:** `server/ar.ts` ages positive balances from `billing.invoice_account` by clinic-local invoice date. The API generates statements on demand and sends requested PDFs directly through SMTP. Migration `035_ar_collections_statements.sql` adds `billing.collections_flag`, `billing.collections_log`, and `billing.statement_log`. The logs are immutable except for client relinking during an audited merge, which also carries forward the collections flag.
- **Settlement and reconciliation:** External terminal, cash, check, gift card, and refund entries are recorded after happening outside the app. When optional BYO Stripe Checkout (`071_stripe_checkout.sql`) is configured, signed webhooks reconcile online `card_not_present` payments (and credit excess/voided-invoice payments as deposits) idempotently; refunds remain external in Stripe and must be recorded in the clinic ledger. End-of-day reconciliation groups recorded payments, deposits, and refunds by method and clinic-local date without polling a processor.
- **Vaccinations and certificates:** The patient chart reads `clinical.vaccination` and open recalls; both appear in the chart timeline. Recording a vaccination saves the administration details, updates an eligible rabies tag, and schedules follow-up when a due date is available. Signing snapshots the certificate details in PostgreSQL; the API renders the PDF from that snapshot on download.
- **Preventive care recalls:** `scheduling.recall_rule` links to a catalog item. Saving a vaccination or finalizing checkout can create a `scheduling.patient_recall` in the same transaction. The reminder worker and the on-demand API both process the current clinic-local notice stage and recheck consent and patient eligibility. `scheduling.recall_delivery` tracks outcomes per recall, stage, and channel; postcard export uses it to avoid repeat rows.
- **Dictation and AI SOAP drafts:** Web Speech API dictation is separate from server-side generation. Migration `070_ai_soap_drafts.sql` adds location-scoped provider configuration and visit-scoped `clinical.ai_soap_draft` records. Generation saves a pending draft without changing the SOAP note. Acceptance applies reviewed text to the unsigned note; discard leaves the note untouched. Signing checks for unresolved drafts under the visit lock. See [API and audits](API#ai-soap-scribe-and-drafts).
- **Prospective orders and reconciliation:** `067_prospective_clinical_orders.sql` creates `clinical.clinical_order`, scoped to the visit's appointment and patient, with lifecycle timestamps, provider, catalog mapping, approved estimate provenance and frozen prices, and a charge link. `068_order_charge_source_uniqueness.sql` preserves the legacy direct-estimate uniqueness rule while allowing separate order-sourced charges for the same item. Completion locks the appointment and captures or links the charge once; pending work blocks checkout.
- **Missed charges and production:** `server/missed-charges.ts` includes completed orders without included charges as well as unmatched dental procedures, anesthesia activity, and vaccinations. [Reconciliation](API#prospective-clinical-orders-and-charge-reconciliation) also lists pending work, excluded charges, and possible duplicates. Checkout rechecks under the appointment lock and audits acknowledged misses. Posting copies draft charge providers to invoice lines, including bundle components, with appointment-provider fallback. `server/report-metrics.ts` groups net revenue by invoice-line provider and allocates invoice credits proportionally to pre-tax line amounts.
- **Inventory:** `billing.catalog_item` holds product tracking, barcode, unit conversion, and cost fields; `billing.bundle_component` stores kit recipes. Lot metadata and signed quantity changes live in immutable `inventory.lot` and `inventory.movement` rows; balances sum movements at each stock location. Stock writers take a transaction-scoped advisory lock for the active tenant and catalog location. Usage commits with completed charges or vaccination records, and `inventory.vaccination_charge` links an already-used vaccine dose to its matching charge instead of deducting it again. Stock reports read the ledger with current catalog costs.
- **Wall TV view:** The read-only `#wall` route combines the authorized appointment board and a limited inpatient summary. It refetches on board SSE events and every 15 seconds; inpatient writes publish the same PostgreSQL board notification as appointment changes.
- **Identity:** Staff sign in with an email and password (plus optional TOTP MFA) or through optional clinic-configured [OIDC Single Sign-On](#staff-sign-in-mfa-and-oidc-sso). PostgreSQL stores sessions and staff roles; the global Nest guard checks the session and route permissions. UI actions are also permission-gated. Public branding loads before sign-in.
- **Storage:** PostgreSQL is the system of record. Unsynced SOAP and addendum drafts use plaintext browser `localStorage`, scoped to the staff account, clinic location, and visit; they are not a shared or encrypted offline chart. Recovery checks the server note version before syncing a draft. Checkout edits remain tab-local.

## Communications and intake

`037_communications_status_intake.sql` adds location-scoped `clinical.patient_communications` and `clinical.intake_form_requests`. Both link to the patient and client, with optional visit links. Communications can also reference an appointment or admission; intake always references an appointment. Client and patient merges relink both tables, and client merges revoke outstanding source-client intake links.

```mermaid
flowchart LR
    Staff["Patient chart, Visit notes, Schedule, Status board, Inpatient"] --> API["NestJS API"]
    API --> Log[("Patient communications")]
    API --> Intake[("Intake form requests")]
    API -->|"Consent-checked owner updates and invitations"| Providers["SMTP / Twilio or simulation"]
    Owner["Owner browser"] -->|"Open or submit signed intake link"| API
    CheckIn["Appointment check-in"] -->|"Link requests to visit"| Intake
    Log --> Timeline["Patient chart timeline"]
    Intake -->|"Submitted summaries"| Timeline
```

The API sends owner updates and intake invitations directly, rechecking the current owner, deceased status, contact and channel consent before sending. Send attempts record a communication outcome; they do not enqueue reminder jobs. The public intake endpoint verifies an expiring HMAC-SHA256 token and locks the active request on submission so it can be used only once. A submitted form is readable in the chart before check-in; the timeline links to the visit only after attachment. See [API](API#patient-communications-and-owner-status-updates) and [deployment configuration](Admin-Deployment#owner-updates-and-intake-links).

## Client outreach

The API handles the SMS inbox, post-visit surveys, and campaigns directly through the same SMTP and Twilio adapters as the reminder worker. The [outreach data model](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md#implemented-client-outreach-relationships) records threads and messages, survey responses, and campaign outcomes separately from reminder jobs.

```mermaid
sequenceDiagram
    participant Owner
    participant Twilio
    participant API
    participant DB as PostgreSQL
    participant Staff
    Owner->>Twilio: Text the clinic number
    Twilio->>API: Signed inbound webhook
    API->>DB: Deduplicate, link thread, and store message
    opt STOP or START
        API->>DB: Update phone block and apply STOP consent changes
    end
    API-->>Twilio: Acknowledge
    Staff->>API: Open thread and submit reply
    API->>DB: Check phone ownership, linked consent, and eligibility
    API->>Twilio: Send eligible reply
    API->>DB: Record reply and send outcome
```

```mermaid
sequenceDiagram
    participant Staff
    participant API
    participant DB as PostgreSQL
    participant Provider as SMTP or Twilio
    participant Owner
    alt Post-visit survey
        Staff->>API: Create survey for a checked-out appointment
        API->>DB: Check eligibility and store expiring survey
        API-->>Staff: Return signed link to share
        opt Email or SMS invitation
            API->>Provider: Send link using appointment consent
        end
        Owner->>API: Open signed link and submit feedback
        API->>DB: Lock active survey and record one response
        API-->>Owner: Thank-you page with review link if eligible
    else Campaign
        Staff->>API: Preview audience, save draft, and send or resume
        loop Each recipient without a recorded outcome
            API->>DB: Recheck patient, consent, and contact
            opt Eligible recipient
                API->>Provider: Send marketing message
            end
            API->>DB: Commit recipient outcome
        end
        API-->>Staff: Return campaign outcome totals
    end
```

Marketing email unsubscribe does not affect appointment email.

## Wellness, insurance, and clinic cutover CSVs

- **Wellness (`038_wellness_plans.sql`):** Location-scoped tiers define catalog service quantities. Enrollments tie the patient, consenting client, and date range to a tier. Plan payments and refunds are a separate ledger included in tender reconciliation. Checkout locks the eligible enrollment and writes redemptions per invoice line in the invoice transaction. Remaining quantities exclude redemptions from voided invoices.
- **Insurance (`039_pet_insurance.sql`):** Policies belong to patients; a claim links a policy to an invoice and snapshots insurer, policy number, and holder. The API serializes claim creation per invoice and rejects duplicate policy IDs or matching insurer/policy-number snapshots. A policy edit refreshes eligible drafts only if it does not create a duplicate. The PDF reads invoice lines and signed visit content; claim status writes do not update payment or invoice balance.
- **Clinic cutover (`040_csv_registry_import.sql`, `068_clinic_cutover_import_export.sql`):** Preview classifies rows in a read-only, repeatable-read transaction. Apply locks cutover tables, revalidates, and commits new clients, pets, catalog items, opening balances, appointments, reminders, provenance, and audit together. Source IDs are scoped by normalized source and record kind within the tenant for clients and pets and within the location otherwise. Registry merges relink provenance to retained records; client merges preserve `billing.opening_balance` rows. Exports escape formula-like text and append an audit event for each download.

See the API reference for [wellness tiers and enrollments](API#wellness-plan-tiers-and-enrollments), [insurance claims](API#pet-insurance-policies-and-claims), and [clinic cutover CSVs](API#clinic-cutover-csv-import-and-export).

## Inventory purchasing

Migration `033_vendors_purchase_orders.sql` adds clinic-wide `inventory.vendor` records and `vendor_item` mappings from the active clinic catalog to supplier SKUs and purchase costs. A `reorder_rule` ties a catalog item to its stock location; the API derives suggestions from unexpired on-hand stock and outstanding ordered quantities.

`purchase_order` identifies the vendor and receiving location. A `purchase_order_line` snapshots the SKU, cost, purchase unit, and conversion. Receiving locks the order, updates received quantities and status, and appends lot movements linked by `purchase_order_line_id` in one transaction. Marking an order ordered records a local state change, not a supplier integration. See [Inventory](Inventory#purchase-orders) and the [API reference](API#vendors-reordering-and-purchase-orders).

## Staff and roster workflows

Migration `034_staff_credentials_swaps_timeclock.sql` adds `identity.staff_credential` and `identity.staff_skill`. Both are scoped to the staff member's clinic location. Reads compute expiry status from the clinic-local date; the alert view is scoped to the caller unless they have staff read access.

`scheduling.time_off_request` and `scheduling.shift_swap_request` record pending requests and staff decisions. An approval updates the roster and flags affected appointments in the same transaction. A swap records the original shift windows and validates them before reassignment to reject stale requests.

`scheduling.time_entry` stores clock and break timestamps and accumulated break seconds. A partial unique index enforces one open entry per staff member at the location. The timesheet derives net hours after breaks; payroll export separately checks authorization and includes only completed entries. See [API](API#staff-credentials-and-skills) and [Staff roster](Schedule#staff-roster).

Migration `058_staff_rotations_coverage_oncall_notifications.sql` adds location-scoped rotation templates and slots, weekday coverage rules, tiered on-call rotations and assignments, and staff-specific notices.

```mermaid
erDiagram
    SHIFT_ROTATION_TEMPLATE ||--|{ SHIFT_ROTATION_SLOT : defines
    LOCATION ||--o{ COVERAGE_RULE : sets
    LOCATION ||--o{ ON_CALL_ROTATION : defines
    ON_CALL_ROTATION o|--o{ ON_CALL_ASSIGNMENT : generates
    STAFF_SHIFT ||--o| ON_CALL_ASSIGNMENT : backs
    STAFF ||--o{ SHIFT_NOTIFICATION : receives
    STAFF_SHIFT o|--o{ SHIFT_NOTIFICATION : references
```

Rotation application and on-call changes save roster entries, applicable notices, audit events, and appointment review flags together. A handoff changes the backing shift's staff member, resets acknowledgement, and notifies both assignees. Coverage rules count distinct active staff with qualifying shifts and match skill names against `identity.staff_skill`; no entire-shift coverage guarantee is implied. [My roster](API#on-call-rota-and-personal-roster) reads signed-in staff members' own shifts, duties, and notices without granting access to the shared schedule.

## Scheduling workflows

Migration `030_waitlist_recurring_triage_noshow.sql` extends the `scheduling` schema. Bookings in an `appointment_series` commit together after conflict checks; canceling the series leaves past visits and active inpatient admissions alone.

Migration `036_clinic_hours_rooms_resources.sql` adds location-scoped hours, closures, rooms and equipment. An appointment type specifies a room category and links to required equipment; a booking stores its room and equipment assignments. The API checks the entire slot in clinic time and locks settings and selected resources during scheduling writes. A PostgreSQL GiST exclusion constraint also blocks overlapping room reservations; equipment overlaps are checked under resource row locks. Hours or closures can be overridden only with `schedules.manage` and an audited reason. Adding a closure flags overlapping booked or confirmed appointments for review rather than moving them. See [Clinic settings](API#clinic-settings).

`waitlist_entry` tracks the patient's requested window and optional current appointment; `waitlist_offer` tracks the offered time, delivery, and response without reserving a slot. The reminder worker checks consent and contact preference again before sending. On acceptance, the API rechecks clinic hours, closures, staff and resources and atomically books or moves the appointment.

Procedure types use `is_procedure`. The appointment stores `drop_off_at`, `pick_up_at`, `pre_op_instructions`, and `fasting_hours`. Per-type rules generate opt-in `pre_op` and `fasting` messages from the visit's current schedule and details.

A `triage_entry` uses version checks independently of appointment status. The API redacts vitals and triage notes without `clinical.read`, but leaves the chief complaint visible. The board uses the queue to count waiting cases by priority.

`attendance_policy` applies per clinic location; qualifying status changes create `attendance_event` records. Assessments stay in scheduling, not the invoice ledger. Fee waivers are permission-checked and audited.

See [Schedule](Schedule) for the staff workflows and [API](API#appointments-and-procedure-reminders) for route permissions and payloads.

## Online booking and video visits

The public `/#book` page calls the [online booking API](API#online-booking) for types, slots, guest codes, and booking. It uses a portal session or a verified six-digit guest code, not a staff session or integration key. Before committing a booking, the API checks the full slot again against clinic settings, shifts, staff availability, and required resources. Staff booking and online booking share patient and scheduling checks.

Staff can preview conflicts when booking or rescheduling. The online preview is narrower: it checks only overlaps for pets and appointments on the signed-in household's account. Both previews use read-only transactions and neither reserves the slot. The write still checks for conflicts. Portal summary and booking configuration return clinic locale, date and time formats, and time zone for display; request dates and times remain clinic-local ISO dates and 24-hour times.

```mermaid
flowchart LR
    Browser["Guest or portal client at #book"] --> Booking["Online booking API"]
    Staff["Staff scheduling and clinic settings"] --> StaffAPI["Staff API"]
    Booking --> Delivery["Email or SMS code delivery"]
    Booking --> Scheduling["Shared scheduling logic"]
    StaffAPI --> Scheduling
    Scheduling --> DB[("PostgreSQL: scheduling, registry and portal")]
    Booking --> DB
    Browser --> Video["External video service"]
    Staff --> Video
```

Migration `049_online_booking_multipet_telemedicine.sql` adds `scheduling.appointment_patient` for all pets on a visit and keeps `appointment.patient_id` primary for notes and checkout. It also adds type-level booking rules and telemedicine, the location-specific `appointment_type_provider` allowlist, appointment fields `booked_online`, `deposit_required_cents`, and HTTPS `video_link`, and `portal.booking_verification` for expiring guest codes. The API sends codes directly. It records deposits without taking payment, and the external video provider hosts the call.

## Staff sign-in, MFA, and OIDC SSO

Migration `066_staff_totp_mfa_and_record_sharing.sql` adds encrypted enrolled and pending TOTP seeds and the per-account policy to `identity.staff`. `identity.staff_mfa_challenge` holds hashed, short-lived login challenges; `identity.staff_mfa_recovery_code` stores hashes and consumption timestamps for one-time recovery codes. The API rate-limits failed code attempts and prevents authenticator code reuse.

Migration `072_staff_oidc_sso.sql` adds optional BYO OIDC SSO: `identity.oidc_provider` stores location-scoped provider settings with an AES-256-GCM encrypted optional client secret, `identity.staff_oidc_identity` links provider subjects to staff accounts, and `identity.oidc_auth_state` stores 10-minute single-use PKCE `S256`, `state`, and `nonce` challenges.

```mermaid
sequenceDiagram
    actor Staff
    participant API as Staff auth API
    participant DB as PostgreSQL
    participant IdP as OIDC Provider

    alt Local password sign-in
        Staff->>API: POST /auth/login with email and password
        alt Authenticator enrolled
            API->>DB: Store five-minute challenge hash
            API-->>Staff: Challenge token, no session cookie
            Staff->>API: POST /auth/mfa/verify with token and code
            API->>DB: Consume challenge and record accepted code
            API-->>Staff: Issue ovc_session cookie
        else No authenticator enrolled
            API-->>Staff: Issue ovc_session cookie
            Note over Staff,API: If enrollment is required, workspace routes stay blocked until setup
        end
    else Optional OIDC SSO
        Staff->>API: GET /auth/oidc/start
        API->>IdP: Fetch .well-known/openid-configuration
        API->>DB: Store single-use state_hash, nonce_hash, PKCE verifier
        API-->>Staff: Set HttpOnly ovc_oidc_state cookie and redirect to IdP
        Staff->>IdP: Authenticate at identity provider
        IdP-->>Staff: Redirect to GET /auth/oidc/callback?code=...&state=...
        Staff->>API: GET /auth/oidc/callback with ovc_oidc_state cookie
        API->>DB: Verify cookie against state_hash and consume state atomically
        API->>IdP: Exchange code with PKCE verifier and fetch JWKS
        API->>API: Verify RS256/PS256/ES256 ID token signature and claims
        API->>DB: Match staff_oidc_identity or auto-link verified email
        alt Local MFA enrolled and ID token amr lacks MFA
            API->>DB: Create five-minute MFA challenge
            API-->>Staff: Set ovc_oidc_mfa cookie and redirect to /?sso_mfa=1
            Staff->>API: POST /auth/mfa/verify with TOTP or recovery code
            API-->>Staff: Issue ovc_session cookie
        else MFA satisfied or not enrolled
            API->>DB: Create staff session and write auth.oidc_login audit
            API-->>Staff: Set ovc_session cookie and redirect to /?sso_login=1
        end
    end
```

See [staff authentication routes](API#staff-authentication-and-mfa) and [OIDC deployment configuration](Admin-Deployment#configure-staff-oidc-single-sign-on).

## Stripe Checkout and text-to-pay

Migration `071_stripe_checkout.sql` adds optional BYO Stripe Checkout tables (`billing.stripe_customer`, `billing.saved_payment_method`, `billing.payment_link`, `billing.stripe_checkout_session`, and `billing.stripe_webhook_event`) and allows null `recorded_by` on webhook-credited `card_not_present` deposits. Online payments stay disabled until Stripe environment variables (or local `STRIPE_MOCK_MODE=true`) are configured. OpenVetClinic stores only Stripe tokens and card descriptors, never raw card numbers or security codes.

```mermaid
sequenceDiagram
    actor Staff
    actor Client
    participant API as OpenVetClinic API
    participant DB as PostgreSQL
    participant Stripe as Stripe Checkout & Webhooks

    opt Staff text-to-pay link (manual SMS copy)
        Staff->>API: POST /payments/invoices/:invoiceId/text-to-pay
        API->>DB: Store SHA-256 token_hash with 24h expiry
        API-->>Staff: Return /#pay/<token> URL to copy into SMS
    end
    Client->>API: POST /portal/invoices/:id/checkout or POST /pay/:token/checkout
    API->>DB: Verify open invoice (and link/household scope)
    API->>Stripe: Create Checkout Session (31m expiry)
    API->>DB: Store billing.stripe_checkout_session
    API-->>Client: Redirect to hosted Stripe checkout_url
    Client->>Stripe: Complete payment or card setup on Stripe
    Stripe->>API: POST /webhooks/stripe (raw JSON + Stripe-Signature)
    API->>API: Verify HMAC-SHA256 signature within 5-minute tolerance
    API->>DB: Record event_id in stripe_webhook_event (idempotent)
    API->>DB: Record card_not_present payment (or deposit) or saved_payment_method
    API-->>Stripe: 200 { received: true }
```

See [Stripe Checkout API](API#stripe-checkout-and-text-to-pay) and [Stripe deployment configuration](Admin-Deployment#configure-stripe-checkout).

## Staff onboarding and recovery

The Help & Tour drawer uses role tour definitions and `CONTEXTUAL_HELP` from `shared/onboarding.ts`. The staff API filters tours by role and required page permissions and saves progress in `identity.staff_tour_progress` per staff member, location, and tour. Team progress uses `staff.read`.

```mermaid
flowchart LR
    Staff["Help & Tour"] --> API["Staff API"]
    Operator["Backups & Recovery"] --> API
    API --> DB[("Clinic PostgreSQL")]
    API --> Scripts["Backup and drill scripts"]
    CLI["Operator CLI"] --> Scripts
    DB -->|pg_dump| Storage["Private dump and manifest storage"]
    Storage -->|pg_restore| Scratch[("Isolated PostgreSQL")]
    Scripts -->|Verify and record results| DB
    Scripts -->|Check restored data and hold| Scratch
```

The API and CLI share the backup and drill scripts and a database lock. Recovery uses separate scratch storage and no live connections to delivery or payment providers. In a recovered database, `ops.recovery_fence` blocks billing inserts; the API blocks most writes and the reminder worker and webhook dispatcher pause. An operator reconciles delivery and payments before releasing the hold. See [Backups and recovery](Backups-and-Recovery) and [role tours](Role-Tours).

## One-step visit actions and clinical alerts

```mermaid
flowchart LR
    Visit["One-step actions in Visit notes"] --> API["Visit actions API"]
    Chart["Chart prescriptions"] --> Safety["Shared prescription safety checks"]
    API --> Safety
    API --> Write["SOAP or signed addendum, optional charge and lot movements"]
    Write --> DB[("PostgreSQL")]
    Safety --> DB
    Reports["Clinical reports"] --> Alerts["Alert analytics and rule API"]
    Alerts --> DB
```

The visit action transaction updates charting, billing, inventory, and the action log together. Treatments can claim an existing converted estimate charge; bundled items record stock at the component level and a charged vaccination uses the selected lot once. The safety checks log alerts independently of a clinical action when a prescription is blocked. Hard stops cannot be overridden or retuned; an interruptive override requires an audited reason. See [one-step actions](Visit-Notes#record-one-step-clinical-actions) and [override analytics](Reports#clinical-alert-overrides).

## Offline staff workspace

```mermaid
flowchart LR
    Worker["Service worker"] --> Cache["Cache Storage: shell and built assets only"]
    Workspace["Staff workspace"] --> API["Staff API: no-store"]
    Workspace --> Reads["sessionStorage: loaded schedule, board, patient summaries"]
    Workspace --> Queue["localStorage: queued check-ins"]
    Queue -->|"Revalidate staff session and replay on reconnect"| Workspace
    API --> DB[("PostgreSQL: appointment, visit, and transition")]
```

The worker serves the built shell and assets without caching authenticated API responses. The workspace explicitly saves selected reads by tenant, location, and staff account for the lifetime of the cached session. The queue is persistent across reloads, but sign-out discards it. Replay uses the existing appointment status API, checks the appointment version, and can reconcile an existing visit without creating a duplicate. Permanent item failures stay visible while other items can sync.

See the [staff workflow](Offline-Check-In), [deployment checklist](Admin-Deployment#verify-offline-operation), and [performance and workflow benchmarks](Development#performance-and-workflow-benchmarks).

## Dental, anesthesia, and charge schema

`031_dental_anesthesia_provider_charges.sql` adds these tenant- and location-scoped records:

| Table | Link and fields |
| --- | --- |
| `clinical.dental_chart` | One per visit, keyed by appointment; `species`, `notes`, `recorded_by`, `updated_at`. |
| `clinical.dental_tooth_entry` | Many per chart; `id`, `tooth_number`, `finding`, `procedure_code`, `procedure_label`, `notes`, optional `catalog_item_id` and `provider_id`, `recorded_by`, `recorded_at`. The chart index includes tooth number. |
| `clinical.anesthesia_record` | One per visit, keyed by appointment; `asa_status`, JSONB drug arrays `pre_med`, `induction`, `maintenance`, `airway_notes`, `fluid_rate_ml_hr`, `recovery_status`, `extubated_at`, `recovery_notes`, optional `catalog_item_id` and `provider_id`, `recorded_by`, `updated_at`. |
| `clinical.anesthesia_monitoring` | Many observations per record; `id`, `recorded_at`, `heart_rate`, `respiratory_rate`, `spo2`, `etco2`, `temp_c`, `systolic_bp`, `diastolic_bp`, `mean_bp`, `vaporizer_pct`, `oxygen_l_min`, `plane`, `notes`, `recorded_by`. The record index includes observation time and ID. |
| `billing.charge`, `billing.invoice_line` | Nullable `provider_id` on each, with a foreign key to location staff. |

Clinical item links reference `billing.catalog_item`; providers and recorders reference `identity.staff`. The partial unique index `included_charge_source` limits each source action to one included charge per visit and permits recapture after exclusion. Deleting a tooth entry excludes any included charge sourced from it and reverses that charge's stock usage in the same transaction.

For route groups, see [API](API). The repository's [architecture proposal](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/architecture.md) and [product requirements](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/requirements.md) describe broader plans, not a list of shipped features.

## Reporting

**Overview** and **Reports** share the daily report API. The API computes clinic-scoped aggregates in PostgreSQL from scheduling, boarding, billing, clinical and reminder data. It checks report and export permissions before rendering JSON or an on-demand CSV. Checkout snapshots the category on new catalog-linked invoice lines for financial reporting. The appointment action handler records reminder responses by booking revision so a later reschedule does not erase a response from the report.

Clinical compliance aggregates `clinical.vaccination` records for living registry patients and reads receipts and witnessed movements and counts from `clinical.controlled_bottle` and `clinical.controlled_entry`. The financial accounting endpoint uses `server/accounting-export.ts` to produce QuickBooks Online or Xero CSVs directly from location-scoped billing records; it requires both financial report and export access, escapes formula-like text, and writes a `report.exported` audit event.

The API stores personal email schedules in PostgreSQL. The separate reminder worker uses clinic-local time to claim due schedules, reads the recipient's current account and permissions, and sends CSV attachments through SMTP. Clinical email omits patient-level records. Clinical report views, downloads, schedule changes and send outcomes are audited. See [Reporting routes](API#reporting) and [local report email](Development#local-report-email).
