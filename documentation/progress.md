# Requirements progress

Tracks the numbered requirements in [Product Requirements v0.4](requirements.md). Baseline: merged code on `main` at `820adab`.

**Summary:** 165 requirements — **127 Done**, **33 Partial**, **5 Missing**, **0 In open PR**.

**Status key:** **Done** = the full requirement is evidenced in the baseline; **Partial** = some behavior is implemented but something is missing or unverified; **Missing** = no implementation of the requirement was found; **In open PR** = another open PR implements a material part, not necessarily the entire requirement. A design proposal or database field alone does not prove a workflow. File paths are relative to the repository root.

**How to keep this updated:** In each feature PR, update affected rows and the summary counts, cite the implementation and test or PR, and state any remaining gap. After merge, reassess each affected row against the full requirement before marking it Done.

## 3. Users and roles

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| R-ROLE-1 | Server RBAC and scoped grants | Partial | `shared/rbac.ts`, `server/auth.ts`, `server/admin.ts`, `server/registry.ts`, `test/identity-audit.test.mjs`: read-only accounting with a billing-contact-only registry and location-scoped per-staff overrides apply to protected routes and live feeds without re-login. `server/portal.ts` and `test/client-portal-refills.test.mjs` cover separate household-scoped portal sign-in and access checks. Portal access is limited to account emails and delegated primary contacts; more granular portal grants are not implemented. |
| R-ROLE-2 | Per-location staff membership and roles | Missing | `server/db.ts` fixes one active clinic/location; no multi-location role selection. |
| R-ROLE-3 | Named staff accounts and managed identity | Partial | `server/auth.ts`, `server/admin.ts`, `web/mfa.tsx`, `test/mfa-and-record-sharing.test.mjs`: local invitations and recovery, session controls, immediate grant changes, last-active-admin protection, and staff TOTP with one-time recovery codes, admin reset and mandatory enrollment. `server/oidc.ts`, `web/admin.tsx`, `web/login.tsx`, `test/oidc-sso.test.mjs`: optional bring-your-own OIDC SSO with admin configuration, verified-email auto-linking and manual subject linking, login and configuration audits, and unchanged local password/TOTP fallback. Staff enrolled in local MFA must complete TOTP or use a recovery code unless the provider's signed ID token asserts MFA. Set `OIDC_CALLBACK_ORIGIN` (or `APPOINTMENT_MESSAGE_ORIGIN`) to the public HTTPS origin and `OIDC_ENCRYPTION_KEY` (or `SESSION_SECRET`) for confidential clients in production. The app does not initiate provider recovery. |

## 4. Functional requirements

### 4.1 Clients

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| CL-1 | Client contact and communication preferences | Done | `server/client-profile.ts`, `web/client-profile.tsx`, `test/registry-lifecycle.test.mjs`: multiple phones, emails and mailing addresses, preferred contact, consent, notes and alerts. Automated appointment messages use the opted-in primary contact. |
| CL-2 | Household members and delegated roles | Done | `server/client-profile.ts`, `test/registry-lifecycle.test.mjs`: staff can record household members as primary contacts, authorized treatment approvers and/or authorized for pickup. Portal access is tracked separately under CM-4. |
| CL-3 | Search clients, pets and invoices | Done | `server/registry.ts`, `server/search.ts` support partial client and pet names, phone digits, microchips and posted invoice numbers; invoice matching requires billing read access. Covered in `test/command-palette-dark-mode.test.mjs`. |
| CL-4 | Client balances, credit, deposits and payment history | Done | `web/registry.tsx`, `server/payments.ts`: client account, open balances, available credit, deposits and payment history; `test/payment-ledger.test.mjs`. |
| CL-5 | Audited merge of duplicate clients and patients | Done | `server/registry-actions.ts`, `test/registry-lifecycle.test.mjs`: staff choose the survivor and give a reason; merge moves linked records transactionally and retains an immutable source snapshot and audit event. |
| CL-6 | Referral source and referring practice | Done | `server/client-profile.ts`, `test/registry-lifecycle.test.mjs`: client profiles record referral source, referring clinic and referring veterinarian. |
| CL-7 | Client tags and flags | Done | `server/registry.ts`, `web/registry.tsx`, `test/registry-lifecycle.test.mjs`: editable tags and flags with text search and exact tag filtering. |

### 4.2 Patients

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| PT-1 | Patient demographics and identifiers | Done | `server/registry.ts`, `web/registry.tsx`, `web/chart.tsx`: reproductive status, DOB or dated estimated age, markings, rabies tag, photo and policy details; `test/workflow.test.mjs`. |
| PT-2 | Weight history, chart and kg/lb conversion | Done | `server/chart.ts`, `web/chart.tsx`, `shared/weight.ts`: dated encounter weights with a trend graph, history table and kg/lb display; `test/workflow.test.mjs`. |
| PT-3 | Prominent allergies, problems, medications and alerts | Partial | `server/chart.ts`, `web/ui.tsx`: structured active lists and legacy alerts in the sticky banner on chart, note, estimate, checkout, patient editing and boarding care details; resolved entries remain in history; `test/workflow.test.mjs`. Banner coverage on every patient screen is not verified. |
| PT-4 | Patient lifecycle and deceased suppression | Done | `server/registry.ts`, `server/marketing.ts`, `test/registry-lifecycle.test.mjs`, `test/sms-surveys-marketing.test.mjs`: active, inactive, deceased and transferred states; death date and cause; deceased patients are excluded from reminders, recalls, and marketing audiences. |
| PT-5 | Transfer ownership and retain history | Done | `server/registry-actions.ts`, `test/registry-lifecycle.test.mjs`: transfer moves the patient and open bookings to the new owner, retains original owners on prior visits and stays, and exposes audited ownership history. |
| PT-6 | Vaccination history and signed certificates | Done | `server/vaccines.ts`, `server/pdf.ts`, `web/vaccines.tsx`: chart vaccination history, rabies tags, and a veterinarian-signing workflow with downloadable vaccine/rabies PDFs. Covered in `test/vaccines-recalls.test.mjs`. |
| PT-7 | Configurable species and breed lists | Done | `database/045_species_and_grooming.sql`, `server/species.ts`, `web/species.tsx`, `web/registry.tsx`: tenant-scoped lists, exotic categories, and species-filtered breed suggestions without removing custom or historical values. `test/grooming-kennel-species.test.mjs`. |
| PT-8 | Wellness plan enrollment and benefits | Done | `database/038_wellness_plans.sql`, `server/wellness.ts`, `server/visits.ts`, `web/wellness.tsx` and `test/wellness-insurance-import.test.mjs`: fixed-term tiers with manual renewal, cancellation, consent and eligibility, separate payment/refund records, and limited checkout redemption with invoice evidence. |

### 4.3 Medical appointments

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| AP-1 | Calendar by day, week, provider, resource and location | Partial | `server/scheduling.ts`, `web/schedule.tsx`, `test/schedule-calendar.test.mjs`: day list, day by provider, day by room with equipment usage, and a Monday–Sunday week view with hours and closures. Multi-location views remain deferred with AD-2. |
| AP-2 | Appointment type defaults and required resources | Done | `server/clinic-settings.ts`, `server/scheduling.ts`, `web/clinic-settings.tsx`, `web/schedule.tsx`, `test/clinic-settings.test.mjs`: configure defaults, required resources and eligible providers per type. Booking, rescheduling and waitlist matching enforce provider allowlists alongside role rules. |
| AP-3 | Provider booking with one or more pets | Done | `server/scheduling.ts`, `web/schedule.tsx`: book or reschedule multiple pets from the same household, including recurring bookings; the primary pet remains the patient for clinical notes and checkout. `test/online-booking-multipet-telemedicine.test.mjs`. |
| AP-4 | Reschedule/resize and enforce availability | Done | `server/clinic-availability.ts`, `server/scheduling.ts`, `web/schedule.tsx`, `test/clinic-settings.test.mjs`: form-based reschedule and resize check provider/technician shifts and overlaps, rooms, equipment, hours and closures. Authorized staff can override eligible conflicts with an audited reason. Calendar drag-and-drop resize is not implemented; the requirement allows form-based resize. |
| AP-5 | Full appointment status lifecycle | Done | `server/scheduling.ts`, `server/visits.ts`, `web/schedule.tsx`, `test/workflow.test.mjs`: statuses, transition checks, cancellation reason and checkout. |
| AP-6 | Recurring appointments | Done | `web/schedule.tsx`, `server/scheduling.ts`, `test/scheduling-workflows.test.mjs`: book recurring visits atomically and cancel remaining future bookings. |
| AP-7 | Waitlist and earlier-slot SMS offers | Done | `web/schedule-operations.tsx`, `server/waitlist-offers.ts`, `test/scheduling-workflows.test.mjs`: send consent-aware SMS/email offers manually or after a cancellation; staff can record acceptance or decline. |
| AP-8 | Procedure drop-off, pickup and pre-op messages | Done | `web/schedule.tsx`, `web/reminders.tsx`, `server/reminders.ts`, `test/scheduling-workflows.test.mjs`: procedure windows and automatic pre-op and fasting messages using configurable templates. |
| AP-9 | Rule-driven online client booking | Done | `server/online-booking.ts`, `web/online-booking.tsx`, `web/clinic-settings.tsx`: clinic rules control availability, new clients, and required deposits. Bookings record and show deposit requirements; the clinic collects payment outside this flow. `test/online-booking-multipet-telemedicine.test.mjs`. |
| AP-10 | Automated confirmation/reminder and scoped action links | Done | `server/reminders.ts`, `server/appointment-messages.ts`, `test/workflow.test.mjs`: queues configurable confirmations and reminders; signed client actions expire and are invalidated after rescheduling or cancellation. |
| AP-11 | Walk-in emergency triage queue | Done | `web/schedule-operations.tsx`, `server/triage.ts`, `test/scheduling-workflows.test.mjs`: walk-in registration, priority queue, re-triage, and treatment outcomes. |
| AP-12 | Telemedicine appointment and video link | Done | `server/scheduling.ts`, `web/schedule.tsx`, `web/portal.tsx`, `web/online-booking.tsx`: video types get a generated or staff-entered HTTPS meeting link, shown on the schedule, booking confirmation, and client portal. `test/online-booking-multipet-telemedicine.test.mjs`. |
| AP-13 | Client no-show/late-cancel tracking and fee | Done | `web/attendance.tsx`, `web/client-profile.tsx`, `server/attendance.ts`, `test/scheduling-workflows.test.mjs`: configurable late window, client history, optional fee assessments, and waivers. |

### 4.4 Staff scheduling

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| ST-1 | Staff credentials, license expiry, DEA and skills | Done | Team & roles shows staff credentials and skills; managers can record license, DEA, CE and certification details and expiry dates. `web/admin.tsx`, `server/staff-workforce.ts`, `test/staff-workforce.test.mjs`. |
| ST-2 | Weekly roster, shift templates and availability blocks | Done | [#8](https://github.com/openvetclinic/openvetclinic/pull/8) added the weekly grid and availability blocks. `server/staff-rotations.ts`, `web/roster-rotations.tsx`, and `test/staff-rotations-coverage-roster.test.mjs` cover multi-week templates, repeating schedules, and overlap skips. |
| ST-3 | Eligible doctor and technician assignment | Partial | [#8](https://github.com/openvetclinic/openvetclinic/pull/8) added both roles and affected-booking review. Booking checks shifts, appointment-type staff eligibility and room/equipment availability (`server/scheduling.ts`, `server/clinic-availability.ts`). This row does not claim credential- or skill-based assignment. |
| ST-4 | Time-off requests, approvals and calendar | Done | Staff submit requests from Staff roster; manager approval places time-off blocks on the weekly roster and flags affected bookings. `web/workforce.tsx`, `server/staff-workforce.ts`, `test/staff-workforce.test.mjs`. |
| ST-5 | Configurable coverage rules and alerts | Done | `server/coverage-rules.ts`, `server/roster.ts`, `web/roster.tsx`, and `test/staff-rotations-coverage-roster.test.mjs` cover weekday DVM, technician, kennel, and skill minimums with per-day roster alerts. |
| ST-6 | Shift swaps and manager approval | Done | Staff request coverage or a two-way swap; manager approval reassigns shifts and flags affected bookings. `web/workforce.tsx`, `server/staff-workforce.ts`, `test/staff-workforce.test.mjs`. |
| ST-7 | Time clock and payroll export | Done | Staff clock in and out, record breaks and see net time; authorized staff can download completed entries by date range. `web/workforce.tsx`, `server/staff-workforce.ts`, `test/staff-workforce.test.mjs`. |
| ST-8 | On-call and emergency rota | Done | `server/on-call-rota.ts`, `web/on-call-rota.tsx`, and `test/staff-rotations-coverage-roster.test.mjs` cover primary and backup duties, generation, manual assignments, acknowledgement, and handoff. |
| ST-9 | License and CE expiry notifications | Done | In-app alerts notify staff of their own credentials and authorized managers of clinic-wide expired or soon-to-expire credentials (60 days by default). `web/staff-credentials.tsx`, `server/staff-workforce.ts`, `test/staff-workforce.test.mjs`. |
| ST-10 | View own roster on mobile and receive change notices | Done | `web/personal-roster.tsx`, `server/shift-notifications.ts`, and `test/staff-rotations-coverage-roster.test.mjs` cover a responsive personal roster, duty acknowledgement, and private in-app shift-change notices. |

### 4.5 Visit workflow and clinical records

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| MR-1 | Filterable longitudinal patient chart | Done | `server/chart.ts`, `web/chart.tsx`: filterable timeline of visits, notes, labs, attachments, prescriptions, vaccines, communications and invoices; `test/workflow.test.mjs`, `test/labs-attachments.test.mjs` and `test/prescriptions-controlled-drugs.test.mjs`. |
| MR-2 | SOAP editor with templates, macros and exam checklist | Done | `web/soap-note.tsx`, `server/visits.ts`: clinic-managed templates by visit type, quick text, and a structured body-system exam. |
| MR-3 | Full vitals capture | Done | `server/visits.ts`, `web/visit.tsx`: all eight vitals in versioned drafts and signed notes; `test/workflow.test.mjs`. |
| MR-4 | Diagnoses and coded problem list | Done | `server/chart.ts`, `web/chart.tsx`: coded active problems and visit-linked diagnoses; staff enter the VeNom code from their reference list (no local terminology catalog); `test/workflow.test.mjs`. |
| MR-5 | Signed locked notes and addenda | Done | `database/019_soap_legal_notes.sql`, `server/visits.ts`, `web/soap-note.tsx`: shows the signer/time and allows append-only signed corrections with their own author/time and audit event; `test/workflow.test.mjs`. |
| MR-6 | Clinical attachments and tablet camera capture | Partial | `server/attachments.ts`, `web/attachments.tsx`, `web/visit.tsx`, `web/chart.tsx`, `test/labs-attachments.test.mjs`: chart/visit file upload, tablet camera input, preview, download, and audited access. Radiographs can be attached as images, PDFs or DICOM (`.dcm`, up to 32 MB) files with an in-browser viewer (`web/dicom-viewer.tsx`, `test/dicom-pacs.test.mjs`); PACS integration is tracked under LB-3. |
| MR-7 | Itemized estimate, approvals and order conversion | Done | `server/billing.ts`, `server/clinical-orders.ts`, `web/billing.tsx`: approved lines and expanded bundles become prospective lab, procedure, prescription, or service orders with approved price snapshots, per-line providers, status tracking, and CSV export. Covered in `test/clinical-orders.test.mjs`. |
| MR-8 | Consent form templates and e-signatures | Done | `server/clinical-documents.ts`, `web/clinical-tools.tsx`: editable anesthesia, surgery and euthanasia templates; witnessed in-clinic e-signature on an exact form snapshot; immutable signed PDF archive. |
| MR-9 | Species-specific dental chart | Done | Canine and feline Modified Triadan charts with tooth-level findings and procedures. |
| MR-10 | Anesthesia and timed monitoring record | Done | Visit anesthesia record with phased drug dosing, recovery, and a chronological vitals log. |
| MR-11 | Templated discharge instructions with delivery | Done | `server/clinical-documents.ts`, `server/portal.ts`: saved instructions can be emailed, texted by expiring link to eligible numbers, and read in the visit household’s portal. Covered in `test/clinical-workflows.test.mjs` and `test/client-portal-refills.test.mjs`. |
| MR-12 | Patient/visit communication log | Done | `server/communications.ts`, `server/chart.ts`, `web/communications.tsx`: log and filter calls, emails, SMS and in-person notes against patients and visits; recorded messages appear in the chart timeline. `test/communications-intake.test.mjs`. |
| MR-13 | Internal notes and assigned tasks with due dates | Done | `server/clinical-tasks.ts`, `web/clinical-tools.tsx`: visit-linked internal task notes, active staff assignment, clinic-local due dates, completion and a staff queue. |
| MR-14 | Clinician-reviewed AI note drafting | Done | `database/070_ai_soap_drafts.sql`, `server/ai-scribe.ts`, `web/soap-note.tsx`, `web/integrations.tsx`, `test/ai-soap-drafts.test.mjs`: optional clinic BYO LLM API key (encrypted at rest) generates structured SOAP drafts from dictation or pasted notes; drafts are explicitly labeled, editable before acceptance, audited across generation/acceptance/discard, block signing while unreviewed, and degrade safely when unconfigured. |
| MR-15 | PDF and structured clinical record sharing | Done | `server/clinical-export.ts`, `web/clinical-tools.tsx`, `test/mfa-and-record-sharing.test.mjs`: date-filtered PDF and structured JSON downloads, plus direct email sharing of the summary PDF and selected clinical attachments via expiring, revocable links. Shares are audited and appear in the patient's communication log. |

### 4.6 Patient tracking and inpatient care

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| PS-1 | Live status board with location, staff and elapsed time | Done | `web/schedule.tsx`, `web/wall-board.tsx`, `server/scheduling.ts`: one live on-site roster across appointments, boarding and inpatient care, with location filters, staff and time in status. Staff can move appointment patients independently of visit status. Covered in `test/inpatient-flowsheet.test.mjs`. |
| PS-2 | Inpatient admission, cage, estimate and deposit | Done | Inpatient admissions reserve a cage, assign ward and staff, and link an estimate revision and client deposit; discharge releases the cage. |
| PS-3 | Hourly inpatient treatment flowsheet | Done | Clinic-local hourly orders, overdue alerts, and done/skipped entries with notes and vitals. |
| PS-4 | Auto-charge completed treatments | Done | Done treatments with a catalog item capture one charge per slot for the visit invoice; skipped treatments are not billed. |
| PS-5 | Owner SMS updates on patient status | Done | `server/communications.ts`, `web/schedule.tsx`, `web/inpatient.tsx`: send opted-in owner SMS or email from the status board and inpatient flowsheet; suppress deceased patients and record delivery outcomes. `test/communications-intake.test.mjs`. |
| PS-6 | Boarding reservations, occupancy and care | Done | [#8](https://github.com/openvetclinic/openvetclinic/pull/8) added the calendar, stays, blocks, check-in/out, intake and care logs. `server/boarding.ts` and `web/boarding.tsx` now rank available kennels by species and latest weight and reject undersized assignments. `test/scheduling-boarding.test.mjs` and `test/grooming-kennel-species.test.mjs`. |
| PS-7 | Wall-mounted TV board view | Done | Dedicated TV mode shows clinic lanes and inpatient ward with overdue alerts. |
| PS-8 | Safe pointer, touch and keyboard board moves | Done | `web/board-dnd.ts`, `web/schedule.tsx`, `server/scheduling.ts`, `test/board.test.mjs`: supported moves, acknowledgments, conflict handling and standard audited transition path. |
| PS-9 | Separate grooming booking and workflow | Done | `database/045_species_and_grooming.sql`, `server/grooming.ts` and `web/grooming.tsx`: service configuration, a daily grooming board, overlap protection and status progression through pickup. `test/grooming-kennel-species.test.mjs`. |

### 4.7 Prescriptions, pharmacy and inventory

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| RX-1 | Prescriptions and labels | Done | Patient chart prescribing with signing permissions, structured directions, prescriber attribution, and printable PDF labels. |
| RX-2 | Species- and allergy-aware dose calculator | Done | Weight-based mg/kg calculator with active chart allergy blocks, selected species contraindications, and reference min/max warnings. The starter reference set is not a complete formulary; missing ranges are flagged. |
| RX-3 | Portal refills and DVM approval queue | Done | `server/portal.ts`, `server/refills.ts`, `web/refills.tsx`, `test/client-portal-refills.test.mjs`: household refill requests, pending request cancellation, and permission-gated approval or denial with audit history and enforced refill limits. Approval does not dispense medication. |
| RX-4 | Controlled-substance witnessed log and reports | Partial | Per-bottle receipts, running balances, independently witnessed dispensing, waste and physical counts, discrepancy alerts, and a DEA-oriented CSV export. Clinic-specific compliance and filing procedures require validation. |
| RX-5 | Online pharmacy integrations | Missing | No pharmacy adapters in `server/`. |
| IN-1 | Shared service/product catalog | Done | `server/billing.ts`, `web/billing.tsx`: stable codes, barcodes, purchase-to-dispense conversion, cost-plus standard price fallback, dated fees and retirement. |
| IN-2 | Per-location inventory and automatic decrement | Done | `database/024_inventory.sql`, `server/inventory.ts`: location balances from immutable movements; tracked products decrement on completed work or vaccine administration, not again at checkout. |
| IN-3 | Lots, expiry and recall traceability | Done | `web/inventory.tsx`, `server/vaccines.ts`: lot receipts, expired and 30-day expiry alerts, earliest-expiry picking, and actual stock lot recorded on vaccination. |
| IN-4 | Reordering, purchasing and vendors | Done | Vendor catalogs, location-specific reorder points/par levels and suggestions, and draft-to-receipt purchase orders linked to stock lots. |
| IN-5 | Stock counts, adjustments and transfers | Done | `server/inventory.ts`, `web/inventory.tsx`: count reconciliation, reasoned adjustments and paired transfers between configured stock locations; multi-location staff/scheduling remains deferred. |
| IN-6 | Expandable bundles and kits | Done | `server/billing.ts`, `server/visits.ts`: flat kits with component price and quantity snapshots in estimates and charges; component lines on posted invoices. |

### 4.8 Billing and payments

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| BL-1 | Invoice from visit charges and permitted manual lines | Done | `server/visit-actions.ts` feeds service, treatment, prescription, product and bundle charges into the existing checkout in `server/visits.ts`. Bundle components expand into invoice lines; permitted manual lines remain available. See `test/visit-actions-alerts.test.mjs` and `test/inventory.test.mjs`. |
| BL-2 | Effective-dated fees and frozen prices | Done | `server/billing.ts`, `shared/billing.ts`, `server/visits.ts`: levels, effective dates, minimums, fees, discounts, override reasons and stored snapshots. |
| BL-3 | Tax categories, exemptions and consistent totals | Done | `shared/billing.ts`, `web/billing.tsx`, `web/visit.tsx`: fee rates, catalog tax categories, client exemptions, itemized totals and proportional correction tax; `test/payment-ledger.test.mjs`. |
| BL-4 | Convert approved estimates and review overages | Done | `server/billing.ts`, `shared/billing.ts`, `server/visits.ts`, `test/workflow.test.mjs`: version linking, source deduplication, variance and audited acknowledgment. |
| BL-5 | Card, cash, check, credit and split payments | Partial | `server/visits.ts`, `web/visit.tsx`: split payments across methods and payers, account credit, gift card and external terminal/hosted processor references; tested in `test/payment-ledger.test.mjs`. No money moves in the app. |
| BL-6 | Deposits and prepayments applied to invoices | Done | `server/payments.ts`, `web/registry.tsx`, `web/visit.tsx`: record client deposits and apply credit at or after checkout; concurrent over-allocation tested in `test/payment-ledger.test.mjs`. |
| BL-7 | Refunds, voids and credit notes | Done | `server/payments.ts`, `web/visit.tsx`, `database/018_payment_ledger.sql`: restricted corrections with immutable records and staff audit events; `test/payment-ledger.test.mjs`. |
| BL-8 | AR aging, statements and collections | Done | `server/ar.ts`, `web/ar.tsx`, `test/ar-accounting-compliance.test.mjs`: aging, credits, statements and collections; invoice or balance-linked payment plans track installment due dates and payments. Staff can assess optional policy-based flat fees or monthly interest and record audited waivers. |
| BL-9 | Tokenized text-to-pay and saved cards | Done | `database/071_stripe_checkout.sql`, `server/stripe-payments.ts`, `web/text-to-pay.tsx`, `test/stripe-checkout.test.mjs`: staff can generate, copy and revoke expiring payment links to share by SMS. Stripe Checkout collects payment details and saves eligible cards; the clinic stores only Stripe tokens and card descriptors. |
| BL-10 | Insurance claims and direct pay | Partial | `database/039_pet_insurance.sql`, `server/insurance.ts`, `web/insurance.tsx` and `test/wellness-insurance-import.test.mjs`: policies, invoice-linked claims, status progression, and a downloadable claim form with invoice lines and signed visit notes. Insurer-specific direct-pay integrations are not implemented. |
| BL-11 | Checkout financing | Missing | No financing integration in `server/visits.ts`. |
| BL-12 | Catch charted treatments without charges | Done | Visit and checkout flag unmatched dental procedures, anesthesia, and visit-linked vaccinations; checkout requires capture or acknowledgment. |
| BL-13 | Reconcile payment methods, cash and bank deposits | Done | `server/billing.ts`, `web/billing.tsx`, `database/005_catalog_estimates.sql`: dated method totals, cash/bank counts and immutable reconciliation. |
| BL-14 | Per-line provider production attribution | Done | Draft charges and posted invoice lines carry provider attribution used in financial reports. |
| BL-15 | QuickBooks and Xero export/sync | Partial | `server/accounting-export.ts`, `web/reports.tsx`, `test/ar-accounting-compliance.test.mjs`: permissioned QuickBooks Online and Xero CSV exports. Vendor-specific mapping/import remains manual; no direct sync. |
| BL-16 | Idempotent clinical-action charge capture and review | Done | `server/clinical-orders.ts`, `server/missed-charges.ts`, `server/visits.ts`: completed orders capture provider-attributed charges once; checkout blocks pending work and reconciles missing mappings, uncharged work, exclusions, and possible duplicates with CSV export. Covered in `test/clinical-orders.test.mjs`. |

### 4.9 Reminders and client communication

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| CM-1 | Product/service-triggered recall rules | Done | `server/recalls.ts`, `server/visits.ts`, `web/recalls.tsx`: catalog rules create follow-up after vaccination or invoice checkout; renewed care supersedes the prior open recall. Covered in `test/vaccines-recalls.test.mjs`. |
| CM-2 | Service recall escalation and postcard export | Done | `server/recall-delivery.ts`, `server/run-reminders.ts`, `web/recalls.tsx`: staged email/SMS with consent checks and delivery history, and postcard CSV with the first mailing address from the client profile. SMS status records provider acceptance. Covered in `test/vaccines-recalls.test.mjs`. |
| CM-3 | Shared two-way SMS inbox | Done | `server/appointment-messages.ts`, `server/sms-inbox.ts`, `web/sms-inbox.tsx`, `test/sms-surveys-marketing.test.mjs`: signed, deduplicated Twilio ingestion, linked client and pet threads, assignment, templates, staff replies, and STOP/START handling. |
| CM-4 | Client self-service portal | Done | `server/portal.ts`, `server/portal-messages.ts`, `web/portal.tsx`, `test/client-portal-refills.test.mjs`: mobile portal sign-in by email link, household pets, upcoming appointments, signed vaccine certificates, invoices, receipts and balance, appointment and refill requests, direct online booking, clinic messaging and household document uploads. `server/stripe-payments.ts` and `test/stripe-checkout.test.mjs` cover household-scoped invoice checkout and saved cards, with signed Stripe payment reconciliation when configured. |
| CM-5 | Pre-visit forms in the clinical record | Done | `server/intake-forms.ts`, `server/visits.ts`, `server/chart.ts`, `web/communications.tsx`: send or copy a signed, expiring new-client or history questionnaire link; attach the submission to the visit and chart. `test/communications-intake.test.mjs`. |
| CM-6 | Post-visit surveys and review requests | Done | `server/surveys.ts`, `web/surveys.tsx`, `test/sms-surveys-marketing.test.mjs`: checked-out visit invitations, signed single-use forms, optional Google review links, and clinic feedback summary. |
| CM-7 | Consent-aware segmented marketing | Done | `server/marketing.ts`, `web/marketing.tsx`, `test/sms-surveys-marketing.test.mjs`: explicit email/SMS consent separate from reminders, species/recall/visit segmentation, deceased suppression, campaign delivery logs, and email unsubscribe. |
| CM-8 | Bereavement suppression and sympathy workflow | Done | `server/registry-actions.ts`, `test/registry-lifecycle.test.mjs`: marking a patient deceased suppresses queued reminders and recalls and cancels future booked/confirmed visits. Staff can log a card or email one with configured email delivery and client email consent. |
| CM-9 | Appointment confirmation/reminder templates and preview | Done | `server/reminder-settings.ts`, `web/reminders.tsx`: both message kinds have per-type channel, timing and template controls and previews. |
| CM-10 | Channel preference, opt-out intake and send-time checks | Done | `server/registry.ts`, `server/appointment-messages.ts`, `server/reminder-worker.ts`: appointment-only channel preference and audited consent, inbound STOP and email unsubscribe, and send-time eligibility checks. |
| CM-11 | Reminder history, retries and delivery outcomes | Done | `server/reminder-worker.ts`, `server/appointment-messages.ts`, `web/reminders.tsx`: terminal failures and reasons, safe retries and signed Twilio delivery receipts in appointment history. SMTP acceptance is shown as sent. |

### 4.10 Labs, imaging and devices

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| LB-1 | Lab orders, returned results and trends | Partial | `database/028_labs_and_attachments.sql`, `server/labs.ts`, `web/labs.tsx`, `test/labs-attachments.test.mjs`: orders for in-house and reference destinations, manual result entry, abnormal flags, and chart trends. Automated order transmission and result import from lab devices/vendors are not wired. |
| LB-2 | Doctor results queue and client communication | Done | `server/labs.ts`, `web/labs.tsx`, `server/chart.ts`, `test/labs-attachments.test.mjs`: doctor-scoped review queue, DVM/admin sign-off, and attributed manual follow-up logging. After review, doctors and admins can also send opted-in email or SMS from the queue; delivery attempts are logged automatically to the chart timeline. |
| LB-3 | DICOM worklist and PACS integration | Partial | `shared/dicom.ts`, `web/dicom-viewer.tsx`, `server/imaging.ts`, `web/imaging.tsx`, `database/075_dicom_imaging_pacs.sql`, `test/dicom-pacs.test.mjs`: client-side viewing (window/level, zoom, pan, invert, metadata), optional admin-configured DICOMweb/Orthanc study search, linking and viewing with encrypted credentials, and an in-app imaging worklist. Remaining: no DICOM Modality Worklist (DIMSE MWL) service for modalities to query, so accession numbers are entered on the modality by hand; compressed transfer syntaxes other than baseline JPEG cannot be rendered from uploads; no PACS upload (STOW-RS). |
| LB-4 | Printer, scanner, terminal and scale integration | Missing | `web/visit.tsx` displays receipts, manually records external card payments and takes typed weights; no device integration. |

### 4.11 Reporting and analytics

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| RP-1 | Daily clinic dashboard | Partial | `web/reports.tsx` shows clinic-local appointments, no-shows, patients on site, checkout counts and an overdue task count linking to the staff queue on Overview. Today's revenue stays in the daily report for staff with financial report access. |
| RP-2 | Financial reports and AR aging | Done | `server/report-metrics.ts` reports net invoiced revenue by day, category and provider, average transaction value, discounts, payments by method and current AR aging. |
| RP-3 | Appointment, client and patient operational metrics | Done | `server/report-metrics.ts` reports provider utilization, booking lead time, no-show rates, new versus returning clients and patients seen in the last 18 months. |
| RP-4 | Clinical and compliance reporting | Done | `server/report-metrics.ts`, `test/reporting.test.mjs`, `test/ar-accounting-compliance.test.mjs`: latest-vaccine compliance, controlled-drug receipts and witnessed activity with quantities and open discrepancies, reminder response rate, and records unsigned for more than 24 hours. |
| RP-5 | Stock value, turnover, expiry and shrinkage | Done | `server/inventory.ts`, `web/inventory.tsx`: date and location filters, closing value at current catalog cost, turnover, expiring balances and reasoned count/adjustment shrinkage. |
| RP-6 | CSV export and scheduled reports | Done | `server/reports.ts` provides permission-gated CSV export for each report. `server/report-worker.ts` emails scheduled CSVs to eligible staff accounts; patient-level clinical details stay in the workspace. |

### 4.12 Administration and multi-location

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| AD-1 | Clinic operational and financial settings | Done | `database/036_clinic_hours_rooms_resources.sql`, `server/clinic-settings.ts`, `web/clinic-settings.tsx`, `test/clinic-settings.test.mjs`: opening hours, holidays/closures, rooms/equipment and appointment types. Existing settings cover branding, fee and tax rules, and messaging templates (`server/admin.ts`, `server/billing.ts`, `server/reminder-settings.ts`). |
| AD-2 | Multi-location operation and roll-ups | Missing | `database/001_foundation.sql` is location-aware but `server/db.ts` uses fixed scope. |
| AD-3 | Validated migration/import and cutover | Partial | `database/068_clinic_cutover_import_export.sql`, `server/clinic-import.ts`, `server/clinic-export.ts`, `web/clinic-import.tsx` and `test/wellness-insurance-import.test.mjs`: mapped CSVs, dry runs, duplicate and rejection reports, atomic apply, stable source IDs and audited exports for clients, pets, pricing catalog, opening balances, appointments and reminders. Dedicated PIMS adapters, medical history and attachments, and opening-balance reconciliation remain gaps. See [clinic cutover and recovery](clinic-csv-import.md). |
| AD-4 | Append-only, reviewable audit and export | Partial | `database/016_identity_audit_controls.sql`, `server/audit.ts`, `web/audit.tsx`, `test/identity-audit.test.mjs`: append-only events with structured outcomes and changes, clinical visit reads, denied permissions, sign-ins, filtered review and audited CSV export. Coverage beyond implemented clinical views and workflows is not verified. |
| AD-5 | Public integration API and webhooks | Done | `database/048_public_api_webhooks.sql`, `server/integrations.ts`, `server/public-api.ts`, `server/webhooks.ts`, `web/integrations.tsx`: scoped, hashed credentials with rotation, revocation and audit, plus signed outbound events with delivery logs and retries. Covered in `test/integrations-api-webhooks.test.mjs`. |
| AD-6 | Localized formats, units and languages | Done | `database/062_clinic_locale_and_units.sql`, `server/admin.ts`, `web/admin.tsx`, `web/api.ts` and `shared/weight.ts`: configurable locale, currency, time zone, date/time ordering and kg/lb with dual-unit chart and visit displays. The workspace UI text is US English; formats are localized. `test/ux-locale-contrast.test.mjs` covers settings, display formats and conversion. |
| AD-7 | Accessible clinic branding and logo | Done | `shared/branding.ts`, `server/admin.ts` and `web/admin.tsx`: WCAG AA contrast checks with live ratios, blocked invalid saves, logo validation and theme preview/reset. Staff, receipt and email branding retain their existing behavior. `test/rbac-branding.test.mjs` and `test/ux-locale-contrast.test.mjs` cover authorized updates, contrast failures and presets. |
| AD-8 | Compliance checklist, legal holds and incident review | Done | `database/050_compliance_retention_privacy.sql` seeds a pre-go-live checklist per location. `server/compliance.ts` and `web/compliance.tsx` support checklist evidence, scoped holds and releases, record requests, and documented incident reviews. Covered by `test/compliance-retention-privacy.test.mjs`. |

## 5.2 UI/UX requirements

### Patient identification and safety

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-1 | Persistent and comprehensive patient banner | Partial | `web/ui.tsx`: sticky identity and safety banner with photo, age, dated weight, sex/reproductive status and owner. Verified on the inpatient flowsheet; patient-specific lab dialogs also show identity. `test/workflow.test.mjs` covers the identity payload. The permission-restricted chart shows a reduced banner; full coverage across every clinical screen is unverified. |
| UX-2 | Confirm recent patient switches | Done | `web/patient-context.tsx`, `web/soap-note.tsx`, `web/prescriptions.tsx`, `web/visit.tsx` and `web/billing.tsx`: named, color-coded open charts and a 60-second switch confirmation for signing, issuing prescriptions and charging. |
| UX-3 | Species-aware dose and normal-range warnings | Done | Prescribing safety checks for selected drug/species combinations and SOAP rectal temperature reference ranges for dogs, cats and rabbits. |
| UX-4 | ISMP medication notation and units | Done | Prescriptions and controlled movements use leading zeros, no trailing zeros, explicit units, spelled-out directions and Tall Man lettering for recognized look-alike names. |
| UX-5 | kg units and prior-visit weight deviation | Done | `shared/weight.ts`, `web/visit.tsx`: kg-only capture and strictly >10% warning against the most recent prior-visit weight; `test/workflow.test.mjs`. |

### Reducing documentation burden

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-6 | Normal exam defaults and smart phrases | Done | `web/soap-note.tsx`: defaults body systems to Normal with exceptions and Not examined; quick text inserts patient data, weight and recorded vitals. |
| UX-7 | One-step notes, charge and stock actions | Done | `web/visit-actions.tsx` and `server/visit-actions.ts` record treatment, vaccination or prescription, append SOAP text or a signed addendum, and create the applicable draft charge and stock movements in one transaction. `test/visit-actions-alerts.test.mjs` covers rollback and single-dose vaccination deductions. |
| UX-8 | Autosave and lossless draft recovery | Partial | `web/soap-draft.ts`, `web/drafts.ts`: continuous versioned SOAP saves and account-scoped browser recovery after disconnect, timeout or tab closure. Conflicting drafts remain available instead of overwriting the record. Recovery requires browser storage if the server is unreachable. |
| UX-9 | Dictation and reviewed AI drafts | Done | `web/dictation.tsx`, `web/app.tsx`, `web/soap-note.tsx`, `server/ai-scribe.ts`, `test/ai-soap-drafts.test.mjs`: browser Web Speech API dictation into any focused text field and per-section SOAP/addendum/transcript controls, plus optional BYO LLM AI scribe drafts visually marked until reviewed and accepted. |
| UX-10 | Measure top workflows against three clicks | Done | `scripts/benchmark.mjs` and `test/performance-ux-benchmarks.test.mjs`: exercise ten staff workflows in Chrome and assert a three-click limit; report scripted time on task. |

### Alerts that are trusted

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-11 | Consistent alert tiers and override reasons | Done | `shared/clinical-alerts.ts`, `server/prescriptions.ts`, and `web/ui.tsx` share hard-stop, reason-required warning and passive information tiers in chart and visit prescription workflows. `test/visit-actions-alerts.test.mjs` covers all three. |
| UX-12 | Actionable alerts with one-click corrections | Done | Prescription alerts explain what happened, why it matters and what to do. Where a verified dose boundary is available, `web/prescriptions.tsx` can set that dose from the alert. `test/visit-actions-alerts.test.mjs` checks the fix and the corrected prescription. |
| UX-13 | Override audit and rate monitoring | Done | `server/clinical-alerts.ts` audits overrides and rule changes. The Clinical report in `web/reports.tsx` shows override rates and recent audit entries, flags rates above 90%, and lets authorized staff retire, retune or reactivate non-hard-stop rules. See `test/visit-actions-alerts.test.mjs`. |

### Information display

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-14 | Patient summary with one-click drill-down | Done | `web/chart.tsx`: summary opens by default with active lists, last visit, due reminders, recent labs and weight trend; one-click details; `test/workflow.test.mjs` covers the summary payload. |
| UX-15 | Lab reference ranges, flags and trends | Done | `shared/labs.ts`, `web/labs.tsx`, `test/labs-attachments.test.mjs`: reported reference ranges, abnormal icons with text, and numeric trend charts for repeated compatible-unit results. |
| UX-16 | Consistent unambiguous dates and relative times | Partial | Staff, the client portal and online booking share clinic-locale date/time helpers, with relative times in the schedule, recent activity and parked tasks. `test/ux-locale-contrast.test.mjs` covers the helpers and both client-facing payloads. Server-generated shift conflict text still shows raw dates and times. |
| UX-17 | Consistent accessible statuses and non-color cues | Partial | Appointment badges combine semantic color, a symbol and a text label. `test/ux-locale-contrast.test.mjs` verifies badge contrast in both themes and the light-mode sidebar focus ring and input border. App-wide status color and contrast coverage beyond appointment badges is unverified. |

### Speed and efficiency

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-18 | Global keyboard search or command palette | Done | `web/command-palette.tsx`, `web/app.tsx`, `server/search.ts`: Ctrl+K / Cmd+K, keyboard selection, permission-filtered records and commands, and direct navigation. |
| UX-19 | Discoverable shortcuts across staff actions | Done | `web/app.tsx`, `web/shortcuts.ts`, `web/schedule.tsx` and `web/undo.tsx`: keyboard shortcut cheat sheet, navigation and patient lookup, booking, parking, undo, and keyboard-accessible board moves. |
| UX-20 | Optimistic updates, skeletons and speed budgets | Partial | `web/app.tsx`, `web/schedule.tsx`, `web/chart.tsx`: optimistic check-in and workspace, schedule, board, and chart skeletons; `test/performance-ux-benchmarks.test.mjs` checks local budgets. Optimistic updates are limited to check-in. |

### Context of use

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-21 | Tablet-first touch targets and orientation | Partial | `web/style.css` sets 44 px minimum touch targets for tablet and coarse pointers, including compact actions, navigation, board handles and flowsheet cells. Sampled screens were checked in portrait and landscape in Chrome; glove and one-handed usability are unverified. |
| UX-22 | Wall-readable live board | Done | Wall mode uses large, high-contrast type, a live clinic clock, rotating overflow pages and SSE with a 15-second refresh fallback. |
| UX-23 | Park and resume front-desk tasks | Done | `web/task-tray.tsx`, `web/app.tsx` and `web/drafts.ts`: explicit park, resume and dismiss with a durable per-user tray, saved view and optional note; existing drafts remain available. |
| UX-24 | Optional overnight dark mode | Done | `web/style.css` adapts clinic branding to dark workspace surfaces; `web/app.tsx` offers the toggle and `server/auth.ts` persists it per staff user. Covered in `test/command-palette-dark-mode.test.mjs`. |

### Error prevention and recovery

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-25 | Inputs and constraints that prevent mistakes | Partial | Staff booking and rescheduling warn about slot conflicts before submission. Signed-in online booking checks only the account’s own pets for overlap. Both paths still enforce conflicts when saving. Covered by `test/scheduling-workflows.test.mjs` and `test/online-booking-multipet-telemedicine.test.mjs`; input constraints across other workflows were not audited. |
| UX-26 | Undo and patient-named destructive confirmation | Done | `web/undo.tsx`, `web/schedule.tsx`, `server/scheduling.ts`, `web/visit.tsx`, `web/soap-note.tsx` and `web/registry.tsx`: timed undo for reversible board moves, reschedules and draft invoice-line removal; patient-named invoice void, signed-note addendum and deceased confirmations. `test/ux-locale-contrast.test.mjs` covers versioned appointment reversal. |
| UX-27 | Actionable errors that preserve input | Partial | `server/validation.ts`, `web/visit.tsx` preserve drafts and explain validation/conflicts on some flows; not verified across screens. |

### Learnability and onboarding

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-28 | Working day-one defaults | Done | `database/demo.sql`, `README.md`, `test/workflow.test.mjs`: seeded clinic can book, chart and check out without extra configuration. |
| UX-29 | In-app role tours and contextual onboarding | Done | `shared/onboarding.ts`, `web/onboarding.tsx`: tours for all seven roles, contextual help, and a 25-minute check-in-to-checkout walkthrough. `server/onboarding.ts` records individual progress and exposes team completion; `test/onboarding-and-backups.test.mjs` exercises progression and reset. |
| UX-30 | Reusable design and veterinary terminology | Done | `web/ui.tsx`, `web/style.css`, `web/app.tsx`: shared controls, spacing/theme and clinic terms across implemented workspace screens. |

### Client-facing UX

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| UX-31 | Mobile-first guest client booking | Done | `web/online-booking.tsx` and `web/portal.tsx` support mobile-friendly booking in plain language, with a guest email/text code or a portal magic-link session. `test/online-booking-multipet-telemedicine.test.mjs`. |
| UX-32 | Compassionate sensitive workflows and message suppression | Partial | `server/registry-actions.ts` suppresses appointment reminders and recalls for deceased patients and supports sympathy cards; `server/clinical-documents.ts` includes euthanasia consent. Other sensitive workflows and suppression rules are not verified. |

## 6. Non-functional requirements

| ID | Requirement | Status | Evidence / remaining gap |
|---|---|---|---|
| NF-1 | Tablet-friendly web app on current major browsers | Partial | `web/style.css`, `index.html`: responsive web app; no current Chrome/Edge/Safari compatibility matrix verified. |
| NF-2 | Search, page and calendar performance budgets | Partial | `scripts/benchmark.mjs` and `test/performance-ux-benchmarks.test.mjs` enforce p95 budgets for search, workspace bootstrap, and the rendered 15-doctor calendar locally; the architecture’s 50-user load target is unverified. |
| NF-3 | Availability, offline reading and queued check-in | Partial | `public/sw.js`, `web/offline.ts`, and `test/offline.test.mjs`: cached schedule and patient summaries, persistent check-in queue, and reconnect sync. The 99.9% uptime target requires deployment monitoring. |
| NF-4 | Secure transport/storage and strong staff identity | Partial | `server/auth.ts`, `server/totp.ts`, `server/admin.ts`, `test/mfa-and-record-sharing.test.mjs`: absolute and configurable idle session expiry, secure-cookie support, scoped permissions, and staff TOTP MFA with one-time recovery codes and admin reset/enforcement. Deployed TLS and at-rest encryption are not verified; SSO remains unimplemented. |
| NF-5 | Processor separation and no stored raw card data | Partial | `server/validation.ts`, `server/payments.ts`, `server/visits.ts`: no card fields; payment entry rejects card-number-like strings and accepts external references. Rejection tested in `test/payment-ledger.test.mjs`; no embedded processor integration or PCI attestation. |
| NF-6 | Configurable medical and controlled-drug retention | Done | `database/050_compliance_retention_privacy.sql` stores location policies with a two-year controlled-drug minimum. `server/compliance-subject.ts` applies the recorded policy during privacy deletion review, using the last visit for medical records. `web/compliance.tsx` edits policy; `test/compliance-retention-privacy.test.mjs` verifies validation and record preservation. Expiration does not trigger automatic purges. |
| NF-7 | Privacy requests, exports/deletion and legal exceptions | Done | `server/compliance.ts`, `server/compliance-subject.ts`, and `web/compliance.tsx` support audited, clinic-scoped subject-data exports and client contact anonymization with portal access removal, legal-hold blocks, and clinical, controlled-drug, and billing retention exceptions. Covered by `test/compliance-retention-privacy.test.mjs`. |
| NF-8 | Backups, PITR and measured recovery drills | Done | `scripts/backup.mjs`, `scripts/restore.mjs`, `scripts/recovery-drill.mjs`: daily backup automation, isolated restore with a delivery/billing hold, and measured RPO/RTO and integrity results in Backups & Recovery. `docs/wiki/Admin-Deployment.md` documents WAL/PITR configuration and sign-off; `test/onboarding-and-backups.test.mjs` exercises real logical restore and drill behavior. |
| NF-9 | WCAG 2.1 AA staff and client UI | Partial | Staff, client portal, online booking and sign-in/reset have keyboard skip links and main landmarks. Shared dialogs link unique titles and hints; booking confirmation moves focus and updates a live region. Screen-reader announcements and full WCAG 2.1 AA conformance remain unverified. |
| NF-10 | At most three screens and full front-desk shortcuts | Partial | `web/schedule.tsx`, `web/visit.tsx`: compact flows and board keyboard moves; no task measurement or comprehensive shortcuts. |
| NF-11 | Location-aware model and measured clinic capacity | Partial | `database/001_foundation.sql`: location-scoped keys; 15 vets/50 users not validated. |
| NF-12 | Immutable clinical, billing and controlled-drug audit | Partial | `database/001_foundation.sql`, `database/018_payment_ledger.sql`, `database/019_soap_legal_notes.sql` and `database/026_prescriptions_controlled_drugs.sql` protect signed notes/addenda, billing records and controlled-drug movements. Coverage of all changes and read actions is not verified. |
