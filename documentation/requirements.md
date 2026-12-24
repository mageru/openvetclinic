# OpenVetClinic: Product Requirements

**Status:** Draft v0.4 · **Date:** 2026-12-22 · **Target repo:** openvetclinic/openvetclinic

## 1. Purpose and scope

OpenVetClinic is a practice information management system (PIMS) for a single small-animal or mixed-practice veterinary clinic. The demo seeds one location. Inventory balances, transfers, and stock reporting are location-aware; broader multi-location clinic workflows are deferred (AD-2). It covers the full clinic workflow: client and patient records, medical appointments, staff scheduling, clinical notes, inpatient tracking, inventory, billing and payments, client communication and reporting.

**Out of scope for v1:** equine/large-animal field service routing, full lab instrument (LIS) and imaging (PACS) software of our own (we integrate instead), general ledger accounting (we export to QuickBooks/Xero), payroll, multi-location groups (deferred, see AD-2).

## 2. Market analysis

### 2.1 Products reviewed

| Product | Deployment | Strengths worth matching | Common complaints to avoid |
|---|---|---|---|
| **IDEXX Cornerstone** | On-prem Windows (cloud add-ons) | Deep billing, inventory, reminders; tight IDEXX lab integration; mature reporting | Dated UI, server upkeep, slow to change, add-on costs |
| **Covetrus AVImark** | On-prem Windows | Fast keyboard-driven workflows, flexible fee setup, large install base | Steep learning curve, dated UI, unreliable updates |
| **IDEXX Neo** | Cloud | Simple setup, browser-based, built-in payments | Limited depth for large practices, weaker reporting |
| **ezyVet (IDEXX)** | Cloud | Strong multi-location, configurable workflows, inpatient whiteboard, API and integrations, specialty/referral support | Complexity, long onboarding, price |
| **Covetrus Pulse** | Cloud | Integrated pharmacy, payments and supply ordering | Vendor lock-in to Covetrus ecosystem |
| **Shepherd** | Cloud | Clinician-friendly SOAP workflow, one-screen patient chart, quick charges from notes | Younger product, fewer integrations |
| **Digitail** | Cloud | Modern UI, pet-parent app, two-way texting, telemedicine, AI-assisted notes | Reporting depth, maturity for large groups |
| **Vetspire** | Cloud | Multi-site/enterprise focus, modern scheduling, strong API, AI scribe | Built for groups; heavy for single clinics |
| **Provet Cloud** | Cloud | International (multi-currency, multi-language, tax regimes), strong configurability | Configuration burden |
| **Instinct Science** | Cloud | Best-in-class inpatient treatment sheets and whiteboard | Inpatient only; must integrate with a PIMS |
| **Add-ons: Vetstoria, PetDesk, Weave, Rhapsody, ScribbleVet** | SaaS | Online booking, client apps, two-way SMS, AI scribing | Clinics juggle 4-6 vendors and duplicate data |

### 2.2 Takeaways that shape these requirements

1. **Cloud-first, browser-based, works on tablets.** Every newer entrant is cloud; on-prem pain (servers, backups, VPN) is the top reason clinics switch.
2. **One-screen patient chart.** Shepherd and Digitail win clinicians by keeping history, notes, charges and orders on one screen.
3. **Charges flow from clinical work.** Reduce manual re-entry and missed charges. In the shipped dental, anesthesia, and vaccination workflow, checkout flags unmatched structured work so staff can capture it or acknowledge the omission. Automatic charging across all clinical workflows remains a broader goal.
4. **Built-in client communication.** Online booking, two-way SMS, reminders and a client portal are now expected, not add-ons.
5. **Inpatient whiteboard and treatment sheets** (ezyVet, Instinct) are a key differentiator for hospitals.
6. **Open API and integrations** (labs, imaging, payments, pharmacy) matter more than building everything.
7. **AI-assisted notes** (Digitail, Vetspire, ScribbleVet) are becoming standard; design notes so AI drafting is a natural add.
8. **Simplicity beats configurability for small clinics;** make advanced setup optional with good defaults.

## 3. Users and roles

| Role | Primary jobs |
|---|---|
| Veterinarian (DVM) | Examine, diagnose, prescribe, write SOAP notes, approve treatment plans, sign records |
| Veterinary technician / nurse | Triage, vitals, treatments, anesthesia monitoring, lab sample collection, inpatient care |
| Receptionist / CSR | Book appointments, check-in/out, take payments, answer calls/texts, manage waitlist |
| Practice manager | Staff schedules, inventory, pricing, refunds, reporting and day-to-day clinic settings |
| Owner / admin | Full clinic access, including users, roles, integrations and all operational permissions |
| Kennel / boarding staff | Boarding check-in/out, assigned animals, feeding and medication logs |
| Accounting / read-only | Financial reports, invoices, payments, reconciliation records and approved exports; no operational edits |
| Pet owner (client) | Book online, view records and vaccine certificates, pay, message clinic, request refills |

**R-ROLE-1** (P0) Enforce role-based access at the server for reads, writes, exports and live feeds. Deny access by default. Start with the clinic roles below and allow admins to tailor non-admin roles and grant narrowly scoped permissions (e.g. refund, sign an addendum, dispense controlled drugs, export financial reports). Keep staff and client permissions separate: portal users can access only records and actions explicitly authorized for their household (CL-2, CM-4).

**R-ROLE-2** (P2, with multi-location) Users can belong to multiple locations, with role per location.

**R-ROLE-3** (P0) Give each staff member a named account and sign-in via the staff identity provider (OIDC with MFA, optional Google/Microsoft SSO). Support first-admin setup, invitation, account recovery through the identity provider, sign-out, inactivity timeout and deactivation. Deactivation revokes active sessions; role changes take effect without waiting for the user to sign in again. Audit account and grant changes (AD-4); prevent removing or deactivating the last active admin.

**Default staff permissions**

| Capability | Admin | DVM | Technician | Reception / CSR | Kennel / boarding | Practice manager | Accounting |
|---|---|---|---|---|---|---|---|
| Manage staff accounts, role grants and integrations | Manage | — | — | — | — | — | — |
| Configure clinic settings, branding and reminder rules | Manage | — | — | — | — | Manage | — |
| Manage staff rosters and booking overrides | Manage | View own | View own | View availability | View own | Manage | — |
| Book appointments and update assigned clinical or front-desk board statuses | Manage | Care statuses | Care statuses | Booking and front-desk statuses | — | Support | — |
| Manage boarding reservations, run assignments and boarding statuses | Manage | View | View | Manage | Manage | Manage | — |
| View or edit client and patient records | Manage | Manage | View care records | Edit demographics and contacts | View boarding essentials only | View demographics and contacts | Billing contacts only |
| Chart visits, record vitals and fulfill treatment orders | Manage | Manage | Chart and fulfill authorized orders | — | Log authorized boarding care | — | — |
| Diagnose, prescribe, sign records and sign addenda | Full permission, credentials required | Manage | — | — | — | — | — |
| Maintain price catalog, tax and discount rules | Manage | — | — | — | — | Manage | View |
| Build and present estimates | Manage | Manage | Draft | Prepare and present | — | Manage | View |
| Finalize invoices, record payments and reconcile | Manage | View visit charges | View visit charges | Invoice and take payment | — | Manage | View |
| Refund, void and issue credits | Manage | — | — | — | — | Manage | View |
| Manage inventory or record ordinary stock usage | Manage | Record usage | Record usage | Record retail sales | — | Manage | — |
| View and export clinic-wide financial reports | Manage | — | — | — | — | Manage | View and export |
| Review the clinic audit log | View and export | — | — | — | — | — | — |

“Manage” grants the listed actions; “Support” permits the same ordinary board moves as the clinic team, not a workflow bypass; “—” means no default access. Admin can perform all clinic functions, but no role bypasses credential or witness requirements, record locking, required checkout steps or audit logging. Signed clinical records are corrected with addenda, not overwritten (MR-5).

## 4. Functional requirements

Priority: **P0** = MVP, **P1** = v1 release, **P2** = later.

### 4.1 Clients (pet owners)

| ID | Requirement | Pri |
|---|---|---|
| CL-1 | Client record: names, multiple phones/emails, addresses, preferred contact method, communication consent (SMS/email/marketing), notes, alerts (e.g. "payment required at booking") | P0 |
| CL-2 | Households: multiple people linked to one account with roles (primary, authorized to approve treatment, authorized to pick up) | P1 |
| CL-3 | Fast search by client name, phone, pet name, microchip, or exact invoice number. Invoice lookup in the registry requires billing read access and returns the billed client. | P0 |
| CL-4 | Account balance, credit, deposits and payment history on the client view | P0 |
| CL-5 | Merge duplicate clients and patients with audit trail | P1 |
| CL-6 | Referral source and referring clinic/vet tracking | P1 |
| CL-7 | Client tags/flags (VIP, aggressive pet warning, collections, discount plan) | P0 |

The demo implements expanded client profiles, household roles, referral tracking, and tags/flags with exact-tag filtering. Registry search includes additional contacts and household contacts, and staff with billing read access can search by invoice number. General contact preference and marketing consent are separate from appointment messaging preferences; bulk marketing is not part of this workflow. Household roles record authorizations, not staff access.

Duplicate merges require a retained record and reason and commit with an audit trail. Client merge requires registry write and billing override permissions because it also relinks billing records. Patient merge requires registry write, a common owner, no conflicting microchips or deceased flags, and no conflicting bookings or occupied stays. Over-limit merged profiles are rejected rather than truncated.

### 4.2 Patients (pets)

| ID | Requirement | Pri |
|---|---|---|
| PT-1 | Patient record: name, species, breed, sex, reproductive status, DOB/estimated age, color/markings, microchip, rabies tag, photo, insurance policy | P0 |
| PT-2 | Weight history with chart and unit conversion (kg/lb) | P0 |
| PT-3 | Allergies, chronic conditions (problem list), current medications, alerts (bites, fear-free notes) shown prominently on every patient screen | P0 |
| PT-4 | Patient status lifecycle: active, inactive, deceased (with date and cause; suppresses appointment messages and recalls), transferred. [Marketing](../docs/wiki/Client-Outreach.md#segmented-marketing) excludes deceased patients as campaign recipients. | P0 |
| PT-5 | Patient can be transferred between owners keeping full history | P1 |
| PT-6 | Vaccination history and generated vaccine/rabies certificates (PDF, signed) | P0 |
| PT-7 | Shipped: admin-managed [species and breed suggestions](../docs/wiki/Clients-and-Pets.md#species-and-breeds), including exotics (avian, reptile, small mammal). Patient records keep their original text and accept manual entries. | P1 |
| PT-8 | Shipped: define wellness tiers with price, term, renewal/cancellation terms and included catalog service quantities. Enroll an eligible patient with current-owner consent, record plan payments and refunds separately, and apply remaining units at checkout without double redemption. Track usage on invoice lines and restore units on void. A plan is not insurance and does not renew or bill automatically. | P2 |

The demo preserves the patient's ID and chart on transfer, records the former and new owners with a reason, and reassigns booked or confirmed medical appointments, upcoming reserved boarding stays, and future scheduled grooming bookings without reassigning earlier visits or billing. Moved medical appointments require new approval to use estimates; earlier approvals stay in history.

### 4.3 Medical appointments

| ID | Requirement | Pri |
|---|---|---|
| AP-1 | Shipped for one location: day list, provider columns, room columns with an equipment usage summary, and a Monday–Sunday week view with opening hours and closures. Multi-location calendar views are deferred (AD-2). | P0 |
| AP-2 | Shipped: configurable appointment types with default duration, color, provider role, assisting technician, procedure flag, required room category and required equipment. | P0 |
| AP-3 | Done: [Book or reschedule](../docs/wiki/Schedule.md#multi-pet-and-video-visits) with client, provider, reason, and one or more pets from the same household. The primary patient remains the patient for notes and checkout. | P0 |
| AP-4 | Shipped: form-based reschedule and resize. Check DVM and technician shifts, existing bookings, required room/equipment, clinic hours and closures on save. Hours and closure overrides require schedule management permission and an audited reason; room and equipment overlaps cannot be overridden. Pointer drag-and-drop and resize are not implemented. | P0 |
| AP-5 | Appointment statuses: booked, confirmed, checked in, in room, with doctor, ready for checkout, checked out, no-show, cancelled (with reason) | P0 |
| AP-6 | Recurring appointments: daily, weekly, every two weeks, or monthly for 2–52 occurrences. Booking is all-or-nothing with normal conflict checks; series cancellation skips past visits and active inpatient admissions. | P1 |
| AP-7 | Staff-managed waitlist for new or earlier visits. Manual and automatic SMS/email offers respect appointment consent and contact preference, expire at slot start or 24 hours, and do not hold a slot. Staff record acceptance and the app books or moves the visit atomically. | P1 |
| AP-8 | Procedure scheduling with drop-off and pick-up times, instructions, and 1–72 fasting hours. Per-type opt-in email/SMS templates provide pre-op instructions and fasting reminders. | P1 |
| AP-9 | Done: [Online booking](../docs/wiki/Online-Booking.md) with clinic-selected types and providers, lead time, booking window, new-client restrictions, and recorded deposit requirements. Payment collection is outside this flow. | P1 |
| AP-10 | Send automated appointment confirmations and reminders by SMS/email using clinic-configured rules (CM-9–CM-11). Confirm/cancel links affect only the intended appointment and are invalid after cancellation or rescheduling | P0 |
| AP-11 | Walk-in emergency queue sorted by priority (critical, urgent, stable) and arrival, with waiting counts on the board, versioned state changes, and clinical-read protection for vitals and triage notes. | P1 |
| AP-12 | Done: [Telemedicine appointment types](../docs/wiki/Online-Booking.md#join-a-video-visit) use generated or staff-entered HTTPS meeting links. An external service hosts the call. | P2 |
| AP-13 | No-show and late-cancel history per client, with a configurable 0–168-hour late window (24 by default). Optional fees are tracked, not automatically invoiced. Audited waivers require appointment status and billing override permissions. | P1 |

### 4.4 Staff scheduling

| ID | Requirement | Pri |
|---|---|---|
| ST-1 | Staff profiles: role, credentials and license numbers with expiry, DEA number, skills (e.g. dental, ultrasound, exotics) | P0 |
| ST-2 | Shift templates and rotating schedules; weekly roster grid for doctors and technicians, with one-off shifts, breaks and leave blocks that update booking availability | P0 |
| ST-3 | Assign an eligible DVM for doctor-led visits and an eligible technician for technician-led visits; reserve both for types requiring both. Show available staff alongside room/equipment availability. Scheduling changes that affect an existing booking flag it for staff resolution instead of silently cancelling it | P0 |
| ST-4 | Time-off requests with approval flow and calendar visibility | P1 |
| ST-5 | Coverage rules and warnings (e.g. at least 1 DVM and 2 techs on shift; surgery days need anesthesia tech) | P1 |
| ST-6 | Shift swap requests between staff, manager approval | P2 |
| ST-7 | Time clock (clock in/out, breaks) with export for payroll | P1 |
| ST-8 | On-call / emergency rota | P2 |
| ST-9 | License/CE expiry reminders to staff and managers | P2 |
| ST-10 | Staff can view their own schedule on mobile and receive change notifications | P1 |

The demo ships credential and skill records with in-app expiry alerts (ST-1 and ST-9). Managers can approve or deny time-off requests and one-way or two-way shift swaps (ST-4 and ST-6). Approvals update the roster and flag affected booked or confirmed visits for review. Staff can clock in and out and record breaks; authorized users can export completed time entries to CSV for payroll (ST-7). This is a time export, not payroll processing. See [Team & roles](../docs/wiki/Team-and-Roles.md#credentials-and-skills) and [Staff roster](../docs/wiki/Schedule.md#staff-roster).

The roster supports [multi-week rotation templates](../docs/wiki/Schedule.md#apply-a-multi-week-rotation) (ST-2), [weekday role and skill minimums](../docs/wiki/Schedule.md#set-coverage-rules) (ST-5), [primary and backup on-call duties](../docs/wiki/Schedule.md#plan-and-hand-off-on-call-duty) (ST-8), and a mobile [personal roster with in-app shift notices](../docs/wiki/Schedule.md#view-your-personal-roster) (ST-10).

### 4.5 Visit workflow and clinical records

| ID | Requirement | Pri |
|---|---|---|
| MR-1 | Single patient chart: timeline of visits, notes, labs, images, prescriptions, vaccines, communications and invoices, filterable | P0 |
| MR-2 | SOAP note editor (Subjective, Objective, Assessment, Plan) with templates by clinic location and visit type, macros/quick text, and a body-system exam checklist (defaults to normal; mark exceptions as abnormal or not examined) | P0 |
| MR-3 | Vitals capture: weight, temperature, heart rate, respiratory rate, mucous membranes, CRT, pain score, body condition score | P0 |
| MR-4 | Problem list and diagnoses with standard coding (VeNom codes; SNOMED-CT veterinary extension optional) | P1 |
| MR-5 | Signing locks the clinical record and records the signer and time. Corrections are separate, append-only addenda with their own author and signing time; neither a signed note nor a signed addendum can be edited or deleted (legal medical record requirement) | P0 |
| MR-6 | Upload, preview and download patient chart and visit attachments: photos, PDFs, lab reports, radiographs in supported formats, consent forms and other records. Accept JPEG, PNG, WebP and PDF up to 4 MB decoded; validate the declared MIME type against the file signature. Offer camera capture on supported tablets. Direct radiograph integration is separate (LB-3). | P0 |
| MR-7 | Draft an itemized treatment estimate from catalog services, products and bundles. Display quantities, low/high lines and totals, applicable tax and discounts, optional items and expiry. Share in clinic or remotely; record approved, declined or expired status. Capture authorized approver, signature, time and exact approved version; edits create a revision and require fresh approval before treating it as approved. Convert approved lines to [prospective orders](../docs/wiki/Visit-Notes.md#prospective-clinical-orders) with frozen prices and capture charges on completion (BL-4). | P0 |
| MR-8 | Consent forms (anesthesia, euthanasia, surgery) with templates and e-signature | P1 |
| MR-9 | Shipped: adult Modified Triadan dental chart for canine (42 teeth) and feline (30 teeth), with per-tooth findings, procedures, notes, and optional catalog item and provider attribution. | P2 |
| MR-10 | Shipped: structured anesthesia record with ASA status (1–5); pre-medication, induction, and maintenance drug rows (drug, dose, route, time); airway notes and fluid rate; and recovery status, extubation time, and notes. Log timed vitals, vaporizer, oxygen flow, anesthetic plane, and notes as separate observations. | P2 |
| MR-11 | Discharge instructions from templates, emailed/texted to client and visible in client portal | P1 |
| MR-12 | Record calls, texts, emails, and in-person contact against a patient and optionally a visit. Show communications in the chart timeline and retain history when merging duplicate clients or patients. | P0 |
| MR-13 | Internal notes and tasks (e.g. "call owner with lab results") assignable to staff with due dates | P0 |
| MR-14 | Generate an optional AI SOAP draft from clinician-dictated or pasted text. The clinician must review and accept or discard the draft before signing the note separately. The shipped workflow does not record ambient audio. | P2 |
| MR-15 | Record sharing: send full or partial history to another clinic or the owner (PDF and structured export) | P1 |

The demo implements witnessed, typed in-clinic signatures and immutable consent PDFs (MR-8); it does not support remote consent. It saves templated discharge instructions, emails or texts them with an expiring link when configured, and makes them visible in the visit household's portal (MR-11). Visit tasks have an assignee, due date, completion, and a task-only view for staff without chart access (MR-13). Authorized staff can download shareable history as PDF or JSON, or email an expiring, revocable link to a date-filtered PDF summary and selected attachments (MR-15).

### 4.6 Patient tracking and inpatient care

| ID | Requirement | Pri |
|---|---|---|
| PS-1 | Live clinic status board: every patient on site with location (lobby, exam room 2, treatment, surgery, kennel 4), status, assigned DVM/tech and time in status | P0 |
| PS-2 | Hospitalization admission with cage/kennel assignment, reason, estimate and deposit | P1 |
| PS-3 | Treatment sheet / flowsheet: scheduled meds, fluids, feeding, walks and vitals on an hourly grid; techs mark done/skipped with notes; overdue items highlighted | P1 |
| PS-4 | A completed catalog-linked treatment slot records one draft visit charge, with no duplicate on retry. Scheduled or skipped treatments do not charge | P1 |
| PS-5 | Staff can send an SMS or email status update from the Status board or Inpatient Flowsheet (e.g. “Bella is out of surgery and waking up”). Verify current ownership and channel consent, suppress sends for deceased patients, and record the delivery outcome in the patient communication log. | P1 |
| PS-6 | Boarding calendar: book by patient, dates and compatible kennel/run size; show upcoming reservations, actual occupancy and blocks for cleaning/maintenance. Prevent double assignment of a run, including conflicts with inpatient use. Track check-in/out, belongings, emergency contact, vaccine requirements and feeding/medication instructions and completion | P1 |
| PS-7 | Read-only staff TV view (`#wall`) with visit lanes, ward and cage assignments, and overdue counts; refresh via SSE with a 15-second polling fallback | P1 |
| PS-8 | Drag status-board cards between allowed columns with pointer or touch; offer an equivalent keyboard-accessible move control. Show valid destinations and collect any required reason. Use the same authorization, transition and revision checks as other moves; only broadcast confirmed moves, and restore current state with an actionable message after rejection or a concurrent update. Log moves and do not bypass checkout or required clinical acknowledgments | P0 |
| PS-9 | Shipped: separate [grooming bookings and day board](../docs/wiki/Grooming.md), configurable services, groomer and patient overlap checks, and a check-in-to-pickup workflow with reasoned cancellation. | P2 |

**PS-6 in the demo:** [Boarding](../docs/wiki/Boarding.md#book-a-stay) automatically ranks available compatible kennels by patient species and size and preselects the best match for new bookings when no compatible kennel was preselected. Saving rechecks the fit and availability; staff verify fit when no size tier is available.

### 4.7 Prescriptions, pharmacy and inventory

| ID | Requirement | Pri |
|---|---|---|
| RX-1 | Prescriptions with drug, strength, dose, route, frequency, duration, quantity, refills, prescriber; label printing | P0 |
| RX-2 | Dose calculator by weight (mg/kg) with min/max warnings, species contraindication and allergy checks | P1 |
| RX-3 | Done: [client refill requests](../docs/wiki/Client-Portal.md#request-an-appointment-or-refill) route to the [DVM approval queue](../docs/wiki/Prescriptions-and-Controlled-Drugs.md#review-refill-requests). Approval consumes an authorized refill without dispensing medication; denial requires a reason. | P1 |
| RX-4 | Controlled substance log: per-bottle running balance, dispensing and waste with witness, DEA-compliant reports, discrepancy alerts | P1 |
| RX-5 | Online pharmacy integration (e.g. Vetsource, Chewy Pharmacy, Covetrus Vetsource) for home delivery scripts | P2 |
| IN-1 | Shared catalog for estimates, clinical charges and invoices: stable service codes and product SKUs, category, description, barcode, units (buy vs dispense), cost and markup rules. Retire rather than delete referenced items | P0 |
| IN-2 | Stock levels per location, automatic decrement when dispensed/used/sold | P0 |
| IN-3 | Lot numbers and expiry dates; expiry alerts; lot recorded on vaccine administration for recalls | P1 |
| IN-4 | Reorder points, purchase orders, receiving, vendor catalogs | P1 |
| IN-5 | Reasoned stock counts and adjustments; paired stock transfers between configured locations in the same clinic | P2 |
| IN-6 | Bundles / service kits (e.g. "Spay package" = surgery + anesthesia + meds + e-collar) expanding into line items | P0 |

The demo implements location stock, manual lot receiving, expiry flags, reasoned movements and transfers, including purchase-to-dispense unit conversion. It deducts tracked units when completed charges are recorded or a vaccination is saved against a lot. A later matching charge links the vaccination instead of using that dose again; estimates and checkout do not deduct stock. Bundles snapshot component pricing and produce component invoice lines. Reorder suggestions use nonexpired on-hand stock and outstanding orders at the selected location to calculate how many purchase units are needed to reach par. Vendor catalogs map clinic products to supplier SKUs and costs. Purchase orders support draft editing, ordering, cancellation before receiving, and partial or full receipts linked to stock lots.

See the [Inventory guide](../docs/wiki/Inventory.md) for the shipped IN-4 workflow. Reorder suggestions can prefill a draft; staff place the order with the supplier separately, then mark it ordered in the app.

### 4.8 Billing and payments

**Current implementation:** The client account shows balances, deposits, available credit, and payment history (CL-4). Checkout records payments, including split tenders and partial payments, and applies account credit. Authorized staff can record refunds, issue credit notes, void invoices, and reconcile daily totals by method (BL-5–BL-7, BL-13). Estimates and invoices snapshot the client's tax exemption (BL-3). Optional BYO Stripe Checkout (`database/071_stripe_checkout.sql`) supports portal invoice payments, tokenized saved cards, and staff-generated text-to-pay links copied manually into SMS, with signed webhook reconciliation and no raw card storage (BL-9, CM-4); external terminal/card entries and refunds still record transactions completed outside the app and do not constitute PCI DSS attestation (NF-5). The requirements below describe the intended scope.

| ID | Requirement | Pri |
|---|---|---|
| BL-1 | Done: [Checkout](../docs/wiki/Checkout.md) builds the invoice from visit charges, including catalog-linked treatments, vaccinations, prescriptions, and expanded bundle components. Manual lines remain permission-gated. | P0 |
| BL-2 | Effective-dated fee schedules by price level (standard, after-hours, staff, shelter/rescue), dispensing fees and minimum charges. Show the price source and apply configured discounts consistently; restrict manual overrides and require reasons. Freeze unit price, discounts and taxes when an estimate is approved or an invoice finalized; catalog changes do not reprice them | P0 |
| BL-3 | Configure tax categories, rates and exemptions. Use consistent tax and rounding rules across estimates, invoices, refunds and reconciliation; show itemized adjustments and totals on invoices and receipts | P0 |
| BL-4 | Convert approved estimates to draft invoices without duplicating existing charges. Retain the estimate version link and compare actual quantities, line amounts and totals with the approved range at checkout; flag overages for staff review before finalization | P0 |
| BL-5 | Payments: card (card-present terminal and card-not-present), cash, check, gift card, account credit; split payments across methods and across household members | P0 |
| BL-6 | Deposits and prepayments applied to invoices | P0 |
| BL-7 | Refunds, voids and credit notes with permissions and audit log | P0 |
| BL-8 | Shipped: [Accounts Receivable](../docs/wiki/Accounts-Receivable.md) shows open invoice balances aged from posting in `0-30`, `31-60`, `61-90`, and `91+` day buckets. It supports PDF and SMTP-emailed statements, a collections flag and follow-up log. Client merges retain receivables and statement and collections history. Staff can track installment plans and assess or waive late fees, including policy-based flat fees or monthly interest. | P1 |
| BL-9 | Text-to-pay / pay link and stored card on file (tokenized; PCI DSS handled by payment processor) | P1 |
| BL-10 | Shipped: store patient policies, track claims on posted invoices, and generate a claim PDF with invoice lines and available signed visit records for manual sharing. Claim status never posts an invoice payment. Insurer submission and direct-pay integrations remain future work. | P2 |
| BL-11 | Third-party financing options (CareCredit, Scratchpay) at checkout | P2 |
| BL-12 | Shipped for structured records: flag dental entries with a procedure or linked item, anesthesia records with drugs or timed monitoring, and recorded vaccinations when included draft charges do not cover them. Capture a priced catalog charge from the flag or explicitly acknowledge remaining misses before posting; record the acknowledgement in the audit log. Broader treatment sources and free-text note detection are not implemented. | P1 |
| BL-13 | End-of-day reconciliation: payments by method, cash drawer count, deposits | P0 |
| BL-14 | Shipped: capture a production provider per draft charge and custom invoice line, default to the visit provider, and carry attribution onto posted lines, including bundle components. Report net **Revenue by provider** from invoice lines, with invoice credits allocated in proportion to pre-tax line amounts. This is production reporting, not compensation calculation. | P1 |
| BL-15 | Shipped as [QuickBooks Online and Xero CSV exports](../docs/wiki/Reports.md#download-an-accounting-csv), not live sync. Date-filtered downloads escape formula-like text, require `reports.financial` and `reports.export`, and record `report.exported`. | P1 |
| BL-16 | Capture billable completed clinical actions as draft charges once, linked to patient, visit, provider, catalog code and source action. Cancelled orders do not charge, and pending orders block checkout. [Charge reconciliation](../docs/wiki/Checkout.md#missed-charge-check) shows missing mappings, uncharged work, exclusions and possible duplicates, with CSV export and audited corrections. | P0 |

### 4.9 Reminders and client communication

| ID | Requirement | Pri |
|---|---|---|
| CM-1 | Reminder rules tied to products/services (e.g. rabies vaccine creates 1- or 3-year reminder; dental creates 12-month reminder) | P0 |
| CM-2 | Reminder delivery by SMS, email and postcard export, with escalation (e.g. 4 weeks before, 1 week before, overdue) | P0 |
| CM-3 | Done: shared [two-way SMS inbox](../docs/wiki/Client-Outreach.md#two-way-sms-inbox) with client-linked threads, assignment, templates, and phone ownership and opt-out checks. | P1 |
| CM-4 | [Mobile client portal](../docs/wiki/Client-Portal.md) with email sign-in, household pets, upcoming visits, signed vaccine certificates, invoices and receipts, online invoice payment and saved cards when Stripe is configured, appointment and refill requests, and a link to direct online booking. Households can also exchange non-urgent messages with clinic staff and upload documents to the patient chart. | P1 |
| CM-5 | Staff can share a new-client form or history questionnaire before an appointment by private link, or by consent-checked SMS or email. The signed link expires, accepts one submission without sign-in, and can be revoked before use. Show answers in the patient chart and attach them to the visit at check-in. | P1 |
| CM-6 | Done: [post-visit surveys](../docs/wiki/Client-Outreach.md#post-visit-surveys) with one-time signed feedback links, an optional Google review prompt, and clinic metrics. | P2 |
| CM-7 | Done: [segmented email and SMS campaigns](../docs/wiki/Client-Outreach.md#segmented-marketing) with separate marketing consent, deceased-patient suppression, resumable sending, and per-recipient outcomes. | P2 |
| CM-8 | Bereavement workflow: on deceased status, suppress pending appointment messages and open recalls, cancel upcoming booked/confirmed appointments, and let staff optionally log or email a sympathy card | P1 |
| CM-9 | Configure appointment confirmation and reminder templates, offsets and channels by appointment type (e.g. 24h before in clinic-local time); preview changes. Include only the details needed by the recipient | P0 |
| CM-10 | Record channel-specific opt-in, opt-out and contact preference with source and timestamp; honor SMS STOP and email unsubscribe as applicable, keeping appointment messages separate from marketing. Check consent, appointment state and contact eligibility immediately before sending. Rescheduling replaces pending reminders; cancellation or deceased status suppresses them | P0 |
| CM-11 | Show reminder history on the appointment: queued, sent, delivered when reported, failed or suppressed with reason. Retry transient failures without duplicate sends; surface unresolved failures for staff follow-up | P0 |

The demo sends sympathy cards only at staff request, with SMTP configured on the API and the current owner's primary email opted in. Logging a card sent outside the app requires neither SMTP nor an email opt-in.

### 4.10 Labs, imaging and devices

| ID | Requirement | Pri |
|---|---|---|
| LB-1 | Record in-house and reference lab orders (IDEXX, Antech, Zoetis or a custom provider), assign a doctor, track order status, and enter analyte results in the patient chart with reference ranges, abnormal/critical flags, and numeric trends. Direct analyzer/provider order transmission and result import remain integration work. | P1 |
| LB-2 | Provide a pending results queue by assigned doctor, with clinic-wide, abnormal-only, and client follow-up views. Require `clinical.sign` and an Admin or Veterinarian role for sign-off. After review, allow staff with `clinical.write` to log client communication with channel, summary, author and time; logging does not send messages. | P1 |
| LB-3 | Imaging: DICOM modality worklist and links/viewer into PACS for radiographs and ultrasound | P2 |
| LB-4 | Hardware: receipt and label printers, barcode scanners, card terminals, scales (weight auto-capture) | P1 |

### 4.11 Reporting and analytics

| ID | Requirement | Pri |
|---|---|---|
| RP-1 | Overview: appointments, no-shows, patients on site, and a link to staff tasks with the count of incomplete tasks due before today's clinic-local date (task access required). Today's revenue is available in the daily report with financial report access. | P0 |
| RP-2 | Financial: revenue by period, category, provider; average transaction value; discounts given; AR aging; payments by method | P0 |
| RP-3 | Operational: appointment utilization per provider, booking lead time, no-show rate, new vs returning clients, active patients (seen in 18 months) | P1 |
| RP-4 | Clinical/compliance: vaccine compliance, reminder response rate, controlled drug reports, record unsigned > 24h | P1 |
| RP-5 | Inventory reports by location and date range: closing stock value and shrinkage at current catalog cost; net usage divided by average opening/closing stock for turnover; expired and soon-to-expire lots with stock on hand | P1 |
| RP-6 | Export any report to CSV; scheduled email reports | P1 |

**Current implementation:** The [Reports guide](../docs/wiki/Reports.md) describes the four report types. RP-1 covers clinic-local activity, live on-site patients (including boarding), and overdue staff tasks. RP-2 and RP-3 provide financial and operations reports with date filters. RP-4 now includes live vaccine compliance for living patients (latest dose per antigen or vaccine name), controlled-drug movement counts and quantities, and current discrepancies from the latest witnessed counts, alongside reminder responses and records unsigned for more than 24 hours. RP-5 is available separately in the [Inventory stock report](../docs/wiki/Inventory.md#stock-report).

RP-6 provides on-demand CSV and one daily email schedule per accessible report per staff member, with separate export permission. Daily dashboard email captures the day of sending; the other reports cover the previous clinic day, with current-state balances, unsigned records, and open controlled-drug discrepancies. Clinical email omits patient-level details. The SMTP worker rechecks the recipient's access before sending. The requirements above remain the product targets.

### 4.12 Administration and multi-location

| ID | Requirement | Pri |
|---|---|---|
| AD-1 | Clinic settings: audited administration of clinic-local weekly hours, holidays and closures, rooms and equipment, and appointment types with resource requirements. Adding a closure flags overlapping booked or confirmed visits for review. Additional settings include templates, fee schedules, tax and branding. | P0 |
| AD-2 | Multi-location (deferred): shared client/patient records across locations; per-location inventory, schedules, pricing and reporting; group roll-up reports | P2 |
| AD-3 | Clinic cutover CSVs cover clients, pets, pricing catalog, opening balances, appointments and reminders: map fields, preview ready, duplicate, rejected and already-imported rows without writes, then revalidate and apply in one transaction. Retain source IDs and provenance for safe reruns without updating existing records. Export the same datasets as audited CSVs. Follow the [CSV cutover runbook](clinic-csv-import.md) for format and recovery. Dedicated PIMS adapters (Cornerstone, AVImark, ezyVet), medical history and attachments, and opening-balance reconciliation remain future work. | P1 |
| AD-4 | Append-only audit log of access to clinical records and exports, record changes, sign-ins, permission changes and financial actions. Record actor, action, subject, timestamp, outcome and change or reason where relevant without copying unnecessary sensitive data. Allow authorized review and export; do not expose audit modification through any clinic role | P0 |
| AD-5 | Shipped: [versioned public REST API and signed outbound webhooks](../docs/wiki/API.md#public-integrations). Admins issue least-privilege, optionally expiring keys with SHA-256 hashing, rotation, revocation, and audit records for recognized-key access decisions. Staff with `integrations.manage` configure subscriptions and inspect or retry deliveries in Administration → Integrations. | P1 |
| AD-6 | Localization: currency, date/time formats, units, languages; US first | P2 |
| AD-7 | Let authorized staff upload or remove the clinic logo and select theme colors. Validate upload type/size and accessible color contrast; preview, publish or reset to defaults. Apply branding to the staff workspace, receipts and outbound email, and to the client portal as it ships. Preserve clinical status colors and non-color cues | P0 |
| AD-8 | Done: [Compliance & Privacy](../docs/wiki/Compliance-and-Privacy.md) provides a location-seeded pre-go-live checklist covering retention, controlled-substance logs, consent, access, data handling, and incident response. Staff can manage legal holds, review incidents, and handle privacy requests while preserving required records (NF-6–NF-7). Jurisdiction-specific validation remains the clinic’s responsibility. | P0 |

## 5. UI/UX best practices for medical applications

This section summarizes published research and guidance on clinical software usability and turns it into design requirements. Most of the research is on human-medicine EHRs. It applies directly to veterinary software: vet staff face the same time pressure and documentation load, with the added complication of many species.

### 5.1 Research and guidance reviewed

| Source | Key finding relevant to us |
|---|---|
| **NIST IR 7804** (Technical Evaluation, Testing and Validation of the Usability of EHRs, 2012) and **NISTIR 7741** (EHR user-centered design guide) | Usability failures cause patient-safety risks: wrong-patient selection, wrong-unit entry, and information hidden behind tabs. Use iterative user-centered design and summative usability testing on critical tasks. |
| **ONC SAFER Guides** and **ONC 2015 Certification §170.315(g)(3) Safety-Enhanced Design** | Certified EHRs must document user-centered design and run usability tests on medication ordering, allergy lists and alerts. This is a useful checklist even though vet software is not certified. |
| **ISMP** (Institute for Safe Medication Practices): error-prone abbreviations list, Tall Man lettering, guidelines for safe electronic communication of medication info | Never use a trailing zero (1.0 mg); always use a leading zero (0.5 mg). Avoid "U", "QD" and "cc". Use Tall Man lettering for look-alike drug names. Show dose and units unambiguously. |
| **Alert fatigue research** (van der Sijs et al., JAMIA 2006; Nanji et al., JAMIA 2018) | Clinicians override 49-96% of drug-safety alerts. Too many low-value alerts train users to ignore all alerts, including critical ones. |
| **Documentation burden studies** (Sinsky et al., Annals of Internal Medicine 2016; Arndt et al., Annals of Family Medicine 2017) | Physicians spend about 2 hours on the EHR for every hour of direct patient care, plus 1-2 hours after hours. EHR burden is a leading driver of burnout. |
| **Veterinary burnout and wellbeing** (Merck Animal Health Veterinary Wellbeing Study, 2018-2024 editions; AVMA) | Vet teams report high burnout and staff turnover. Inefficient software and after-hours charting add to it. Fast onboarding of new staff is a business need. |
| **IEC 62366-1** (usability engineering for medical devices) and **FDA Human Factors guidance (2016)** | Identify use-related hazards and design to prevent them. Validate critical tasks with representative users in realistic conditions. |
| **Nielsen Norman Group** (10 usability heuristics; research on enterprise and data-dense apps) | Recognition over recall, visible system status, error prevention over error messages, consistency, and support for expert accelerators. |
| **WCAG 2.1 / 2.2** | Contrast, keyboard access, target size and no colour-only signalling. This matters on busy screens and for users with colour-vision deficiency (about 8% of men). |
| **Microsoft Common User Interface (CUI) for health** and **NHS Digital design system** | Patient-banner patterns, standard date and dose formats, and consistent patient-identification layouts reduce wrong-patient errors. |
| **Market evidence** (Shepherd, Digitail, ezyVet user reviews on Capterra/G2) | Users praise one-screen charts, few clicks and fast search. They criticize dated UIs, slow load times, deep menus and hard-to-find features. |

### 5.2 Principles and resulting requirements

**Patient identification and safety**

| ID | Requirement |
|---|---|
| UX-1 | A persistent patient banner on every clinical screen shows the pet's name, photo, species and breed, age, weight with its date, sex/neuter status, owner's surname and alerts (allergies, aggression, DNR). It is never hidden by scrolling or tabs. |
| UX-2 | Before signing, prescribing or charging, show a confirmation if the user switched patients within the last 60 seconds. Show a distinct visual cue (colour band + name) when more than one patient chart is open. |
| UX-3 | Species-aware safety: dose calculator and normal ranges keyed to species. Warn on species-contraindicated drugs (e.g. permethrin in cats, NSAIDs, xylitol-containing products). |
| UX-4 | Medication display follows ISMP rules: leading zeros, no trailing zeros, no error-prone abbreviations, Tall Man lettering for look-alike names, and units always shown next to every number. |
| UX-5 | Use weight in kg internally. Show the unit next to every weight field and highlight a weight change of more than 10% since the last visit to catch lb/kg mix-ups. |

**Reducing documentation burden**

| ID | Requirement |
|---|---|
| UX-6 | Default to "normal" for exam body systems so clinicians record only exceptions. Use templates, macros and smart phrases that pull in vitals, weight and patient data. |
| UX-7 | Done: [One-step visit actions](../docs/wiki/Visit-Notes.md#record-one-step-clinical-actions) record treatment, vaccination, or prescription, update the note or signed addendum, and save applicable draft charges and stock usage together. |
| UX-8 | Autosave drafts continuously. No work is ever lost on timeout, network loss or tab close. |
| UX-9 | [Browser dictation](../docs/wiki/Visit-Notes.md#dictation-and-ai-soap-drafts) in supported editable text fields, with inline SOAP, addendum, and transcript controls. The optional clinic-configured scribe (MR-14) produces a visibly marked draft that requires review. |
| UX-10 | Target 3 clicks or fewer for the top 10 tasks. Measure clicks and time on task for each release (see 5.3). The [local browser benchmark](../docs/wiki/Development.md#performance-and-workflow-benchmarks) enforces the click budget for ten scripted workflows. |

The demo implements UX-8 for SOAP drafts when browser storage is available. Unsynced changes can be recovered in the same browser by the same staff account after reconnecting; this is not the read-only offline mode in NF-3.

**Alerts that are trusted**

| ID | Requirement |
|---|---|
| UX-11 | Done: [Prescription alerts](../docs/wiki/Prescriptions-and-Controlled-Drugs.md#review-clinical-alerts) use hard stops for blocking errors, interruptive warnings that require an override reason, and passive inline information. |
| UX-12 | Done: Alerts explain what happened, why it matters, and what to do, and offer one-click draft corrections where supported by a verified dose boundary. |
| UX-13 | Done: [Clinical alert analytics](../docs/wiki/Reports.md#clinical-alert-overrides) shows audited overrides, flags rates above 90%, and allows authorized staff to retune or retire non-hard-stop rules. |

**Information display**

| ID | Requirement |
|---|---|
| UX-14 | The patient chart opens to a summary: problems, active meds, alerts, last visit, due reminders, recent labs and weight trend. Details are one click away (progressive disclosure). |
| UX-15 | Show analyte values and reference ranges; distinguish Low, High, Critical low, Critical high, and Abnormal with icons and text, not colour alone. Show inline SVG trends for repeated numeric results of the same analyte code and unit, with a readable list of individual observations. |
| UX-16 | Use one date/time format throughout (e.g. 22 Dec 2026 14:30) and show relative times where it helps ("3 h ago"). Avoid ambiguous formats like 03/04. |
| UX-17 | Status colours are consistent app-wide and always paired with an icon or label: red = critical/overdue, amber = attention, green = done. They meet WCAG AA contrast. |

**Speed and efficiency**

| ID | Requirement |
|---|---|
| UX-18 | A global search and command palette (header Search, Ctrl+K, or Cmd+K) finds permitted clients, pets, invoices, screens and actions. Match partial names, phone digits, microchips and other supported fields, and exact invoice numbers. Arrow keys move the selection, Enter opens it, and Escape closes the palette and restores focus. |
| UX-19 | Keyboard shortcuts for all front-desk and charting actions, shown in tooltips. Expert speed and novice discoverability can coexist. |
| UX-20 | Interactions feel instant: optimistic UI updates and skeleton loaders. Keep to the performance budgets in NF-2. Shipped: optimistic check-in and workspace, schedule, board, and chart loading skeletons; broader optimistic writes are not covered. |

**Context of use**

| ID | Requirement |
|---|---|
| UX-21 | Exam-room and treatment-area screens are tablet-first. Touch targets are at least 44×44 px, usable with gloves and one hand, and controls are reachable in landscape and portrait. |
| UX-22 | The whiteboard/status board is readable from 3 m on a wall TV, with high-contrast large type and auto-refresh with no interaction. |
| UX-23 | The front-desk layout supports multitasking, such as taking a phone call while checking out another client. Users can park and resume tasks without losing state. |
| UX-24 | Optional dark mode for overnight and emergency shifts. Default to light, save the choice per staff account, and preserve clinic branding in either theme. |

**Error prevention and recovery**

| ID | Requirement |
|---|---|
| UX-25 | Prevent errors through constraints (pickers, unit-locked inputs, validated ranges) rather than error messages after submit. |
| UX-26 | Allow undo for reversible actions (move appointment, remove line item). Destructive or legal actions (void invoice, edit signed record, mark deceased) need explicit confirmation that names the patient. |
| UX-27 | Error messages are plain language, say how to fix the problem and keep the user's input. |

**Learnability and onboarding**

| ID | Requirement |
|---|---|
| UX-28 | Sensible defaults out of the box: a new clinic can book, chart and check out on day one without configuration. |
| UX-29 | Implemented: [Role tours and contextual help](../docs/wiki/Role-Tours.md) cover all seven roles, save progress, and support team tracking. Validate the pilot outcome separately: a new receptionist can complete check-in and checkout unaided after 30 minutes of training. |
| UX-30 | A consistent design system (components, spacing, terminology) is used across the whole product. Use terms vet teams use ("patient" for the pet, "client" for the owner). |

**Client-facing UX**

| ID | Requirement |
|---|---|
| UX-31 | Done: Mobile-first [online booking](../docs/wiki/Online-Booking.md) at `/#book` works at 390 px and wider, with plain-language steps. Guests book without an account using a six-digit email or SMS code; returning clients can use a magic-link portal session. |
| UX-32 | Sensitive moments (euthanasia, deceased pet) use compassionate wording and suppress all automated cheerful messaging. |

### 5.3 How we measure UX

| Measure | Target |
|---|---|
| System Usability Scale (SUS), per role, each major release | ≥ 75 (the average across products is about 68) |
| Time on task: check-in, SOAP note for a wellness visit, checkout with payment | Benchmarked each release; no regressions above 10% |
| Clicks for the top 10 tasks | ≤ 3 |
| Alert override rate | < 50% overall; no single alert > 90% |
| Charting completed after hours | Trending down; records signed within 24 h ≥ 95% (see §10) |
| Usability testing | At least 5 representative users per role on critical tasks before each major release (NIST/IEC 62366 style), plus in-clinic observation |

## 6. Non-functional requirements

| ID | Requirement |
|---|---|
| NF-1 | **Platform:** web app, responsive for tablet use in exam rooms and treatment area; current Chrome, Edge, Safari |
| NF-2 | **Performance:** search results < 300 ms p95; page loads < 1.5 s p95; calendar for 15 providers renders < 1 s p95. The [local benchmark](../docs/wiki/Development.md#performance-and-workflow-benchmarks) enforces these budgets for a single user with 120 appointments on the measured day; it does not verify concurrent-user targets. |
| NF-3 | **Availability:** 99.9% uptime; read-only offline mode for schedule and patient summaries during internet outages, with queued check-in. [Offline reads and queued arrivals](../docs/wiki/Offline-Check-In.md) are shipped; the uptime target still requires deployment monitoring. |
| NF-4 | **Security:** TLS everywhere, encryption at rest, MFA, SSO (Google/Microsoft) optional, session timeout, least-privilege roles |
| NF-5 | **Payments:** PCI DSS scope minimized by using a processor's hosted fields/terminals; never store raw card data |
| NF-6 | **Data retention — Done:** [Location policies](../docs/wiki/Compliance-and-Privacy.md#retention-policies) configure medical and billing retention (3–25 years) and controlled-drug retention (2–25 years, enforcing the US DEA minimum). Policies inform deletion review; expiry does not trigger automatic purges. |
| NF-7 | **Privacy — Done:** [Staff privacy requests](../docs/wiki/Compliance-and-Privacy.md#privacy-requests) support audited subject-data JSON export and anonymization under CCPA, GDPR, or other applicable rules. Active holds block anonymization; clinical, controlled-drug, and billing exceptions are reported and preserved. |
| NF-8 | **Backups and recovery:** [Implemented logical backup, restore, measured drills, and a recovery hold](../docs/wiki/Backups-and-Recovery.md). Drills check charts, audit, billing, attachments, and duplicate prevention. Schedule daily backups, operate physical base backups and WAL archiving for PITR, and validate the production targets separately: RPO ≤ 15 min, RTO ≤ 4 h. |
| NF-9 | **Accessibility:** WCAG 2.1 AA for staff and client-facing UI |
| NF-10 | **Usability:** common tasks (book appointment, check in, check out with payment) in ≤ 3 screens; full keyboard shortcuts for front desk |
| NF-11 | **Scalability:** support a clinic of up to 15 vets and 50 concurrent users; keep the data model location-aware so multi-location can be added later |
| NF-12 | **Auditability:** immutable audit trail for signed records, invoices, and controlled drugs |

## 7. Core data model (summary)

`Tenant` → `Location` → `Room`/`Resource`, `Staff` (account, role grants, credentials, shifts)

`Client` → `HouseholdMember`; current `Client` → `Patient` → `Visit` → `ClinicalNote` / `Vitals` / `Order` (Rx, treatment)

`Visit` → optional `DentalChart` → multiple `DentalToothEntry` rows; `Visit` → optional `AnesthesiaRecord` → timed `AnesthesiaMonitoring` rows. Tooth entries and anesthesia records can reference a catalog item and provider.

`Patient` → `LabOrder` → `LabResult` / `LabFollowup`

`Patient` → `Attachment`; lab orders and attachments may also link to an appointment or visit, and an attachment may link to a lab order.

`Patient` → `OwnershipEvent` / `SympathyCard`; `RecordMerge` → source snapshot, retained record ID and audit event. Medical and grooming appointments and boarding reservations reference patient and client separately to preserve former owners. `Species` → `Breed` provides suggestions without foreign keys from patient records.

`Visit` → `ConsentForm` (signature and archived PDF) / `DischargeInstruction` → `DischargeDelivery` (optional expiring link); `Visit` → `StaffTask` (assignee, due date, completion). Location-level `DocumentTemplate` supplies the initial text for consent and discharge.
`Appointment` (patient, DVM and/or technician, optional room and equipment links, type, status, transitions). `Location` holds `ClinicHours` per weekday, dated `ClinicClosure` rows, and rooms and equipment. `AppointmentType` defines a required room category and links to required equipment at the location.

`PatientCommunication` references the patient and client, with optional visit, appointment, and inpatient admission references. `IntakeFormRequest` references the patient, client, and appointment, with a visit reference after check-in and structured responses after submission.

`WellnessPlan` → included catalog services; patient and client → `WellnessEnrollment` → plan transactions and invoice-line redemptions. `InsurancePolicy` → `InsuranceClaim` ← `Invoice`; a claim stores its policy snapshot, not a payment. `CsvImportBatch` → `CsvImportRecord` stores source-ID provenance across all six cutover datasets. `OpeningBalance` references a client at a clinic location but does not post to the live A/R ledger.

`InpatientAdmission` (appointment, patient, ward, kennel/block, optional estimate revision and deposit) → `TreatmentOrder` → `TreatmentEntry` (hourly slot, optional draft charge)
`BoardingReservation` → `RunAssignment` / `CareLog`
`GroomingAppointment` → `GroomingService` / assigned staff, with independent workflow state and pickup timestamps.
`CatalogItem` → `PriceLevel` (effective-dated prices), `BundleComponent` (product/service and quantity), `Lot` (number and expiry) → `Movement` (stock location, signed quantity, actor, reason); tracked vaccinations reference a lot and can link to a completed charge.
`Estimate` → `EstimateVersion` / `Approval` → `Invoice` → `InvoiceLine`; an invoice line can reference a draft `Charge`, and both charge and line can reference a staff production provider. A draft charge can store a clinical source action ID. `Invoice` → `Payment` / `Refund`
`ReminderRule` → `Reminder` → `Message` (consent, delivery attempts and outcomes)
`Patient` → `Vaccination` (administration details, signed certificate snapshot)
`Product`/`Service` → `RecallRule` → `PatientRecall` → `RecallDelivery` (notice stage, channel, outcome)
`AuditEvent`

## 8. Key workflows (acceptance-level)

1. **Wellness visit:** staff book the appointment → configured confirmation and reminder → staff optionally share an intake link and the owner submits answers → CSR checks in (status board updates and answers attach to the visit) → tech records vitals and history → DVM exam and SOAP note; vaccinations recorded with lot numbers → veterinarian signs the vaccination and staff download its PDF certificate → review unmatched vaccinations and record completed charges → checkout: invoice, payment, receipt. Recording a vaccination with a due date or completing a catalog service with an active rule schedules preventive care follow-up. Client self-booking and broader automatic clinical charge capture remain goals.
2. **Surgery day:** estimate approved and deposit taken → consent signed → admit with kennel assignment → save the anesthesia record and append timed observations; chart tooth findings and procedures for dental cases → treatment sheet for recovery → staff optionally send a consent-checked owner SMS or email and review the logged result → discharge instructions → compare invoice to estimate, capture or acknowledge missed charges, and verify production providers → pick-up and payment.
3. **Sick walk-in:** added to triage queue → seen by available DVM → staff record an in-house or reference lab order and assign a doctor → staff enter returned analytes in the chart, with any abnormal or critical flags and supporting report attachment → doctor reviews and signs off → staff log client contact → diagnosis and Rx with dose calculator → label printed, inventory decremented → follow-up recheck booked.
4. **Staff week:** manager builds roster from templates → coverage warnings resolved → provider availability opens booking slots → staff view schedules on phone → time-off request approved and blocks bookings.
5. **End of day:** reconcile payments and cash drawer → unsigned records report → pending lab results reviewed → AR follow-ups.
6. **Euthanasia / deceased:** consent signed → patient marked deceased → pending appointment messages and open recalls suppressed; upcoming booked/confirmed appointments cancelled → staff optionally log a card or email one with the owner's opt-in. Cremation tracking is outside the implemented registry workflow.
7. **Boarding:** CSR selects patient and dates → app ranks compatible, available kennels → CSR verifies fit and books → kennel staff verify admission requirements and check in → log feeding and medications → check out, free the run and retain the care log.
8. **Status board:** authorized tech drags a patient into an allowed care column → another station sees the move → a stale move is rejected and displays the current status → the tech can complete the same action with the keyboard.
9. **Estimate and checkout:** staff prepare an estimate from catalog items → authorized client approves the exact low/high version → catalog pricing changes without changing the approval → staff record completed services and review variance → add flagged missing charges or acknowledge remaining misses → confirm line providers and post the invoice, then reconcile payment.
10. **Appointment reminders:** staff book and then reschedule an appointment → the old reminder is suppressed and a new one is scheduled → SMS opt-out prevents the text → an eligible email can still send, with its outcome visible to staff.
11. **Staff access and branding:** admin invites a receptionist → receptionist signs in and books an appointment but cannot grant roles or issue a refund → admin deactivates the account and the open session loses access. A manager previews and publishes the clinic logo and theme → the workspace and receipt show the new branding without changing clinical status cues → reset restores the defaults.
12. **Duplicate merge:** staff choose the retained client or same-owner patient and give a reason → conflicts are rejected without a partial merge → a successful merge moves linked records and retains the source snapshot and audit event.
13. **Ownership transfer:** staff choose the new owner and give a reason → the chart stays with the patient → open bookings move while earlier visits and billing retain the former owner → ownership history shows the change.
14. **Preventive care recall:** admin sets a catalog-linked interval and notice stages → care creates the patient recall → due email/SMS notices check client opt-in and patient eligibility → staff review delivery outcomes or export eligible postcard rows once per recall and stage.
15. **Wellness plan:** staff enroll an eligible patient with owner consent → record external plan payments in the plan ledger → apply remaining included service units at checkout → verify covered units on invoice lines → a void restores those units.
16. **Insurance claim:** staff record a policy → create a draft on a posted invoice covered on the visit date → download signed visit records and invoice lines in a claim PDF → submit externally and track the outcome → record any actual payment separately.
17. **Clinic cutover CSVs:** map headers for clients, pets, pricing catalog, opening balances, appointments, and reminders → dry-run and resolve duplicate or rejected rows → apply all ready rows atomically → rerun with the same source and IDs to skip previously imported records → download a permitted dataset and verify the audit event.
18. **Prospective orders:** convert approved estimate lines to orders → check that bundle components retain approved prices → complete or cancel pending orders → verify completion retries capture only one charge per order → review missing mappings, exclusions, and possible duplicates before checkout.

## 9. Suggested release plan

| Phase | Scope |
|---|---|
| **MVP (P0)** | Staff login, RBAC, audit log and clinic branding; clients and patients, calendar and appointment types, DVM/tech rosters and availability, status board with drag-and-drop; SOAP with templates and signing, vitals, Rx basics, chart and visit attachments; catalog, charge capture, stock decrement, estimates, invoicing, payments, deposits, taxes and EOD reconciliation; appointment and service reminders, core dashboard and pilot readiness |
| **v1 (P1)** | Online booking, further roster coverage improvements, boarding reservations and run occupancy, hospitalization and treatment sheets, controlled drugs, purchasing, two-way SMS, client portal, lab integrations, AR and statements, accounting export, broader PIMS migration, API |
| **Later (P2)** | Telemedicine, insurer integrations, financing, AI notes, imaging/PACS, marketing, localization, multi-location |

**Shipped ahead of the original priorities (MR-9, MR-10, BL-12, BL-14):** Adult canine/feline dental charting, anesthesia records and timed monitoring, structured missed-charge capture and acknowledgement, and per-line provider production reporting are available in the demo. This does not include automated detection from free-text notes, broader treatment matching, or payroll. See the [Dental and Anesthesia guide](../docs/wiki/Dental-and-Anesthesia.md) and [Checkout](../docs/wiki/Checkout.md).

**Shipped scheduling workflows (AP-3, AP-6–AP-9, AP-11–AP-13, UX-31):** The [Schedule guide](../docs/wiki/Schedule.md) covers multi-pet and video visits, recurring visits, earlier-slot offers, procedure instructions and reminders, emergency triage, and attendance tracking. Clients can also [book online](../docs/wiki/Online-Booking.md); neither flow automatically collects attendance fees or booking deposits.

**Shipped inpatient workflow (PS-2–PS-4, PS-6–PS-7, BL-16):** Check in an appointment, admit the patient to a compatible cage and ward, and optionally reference an estimate revision or client deposit. Admission blocks the cage through the expected discharge date. Staff chart care on a 24-hour clinic-local flowsheet and complete catalog-linked treatments to record draft charges. Discharge releases the cage and is required before cancellation or final invoice posting. The read-only wall board combines visit lanes with ward census and overdue treatment counts. See the [inpatient guide](../docs/wiki/Inpatient.md) for the current demo workflow.

### MVP build slices

The **built** column describes the current local demo, not production readiness. Work through the **next** column in order; the demo uses fictional data and a fixed staff actor until real access controls are in place. Boarding is the next-release extension of staff scheduling and the status board: it builds on resource availability and adds overnight occupancy and care logs without blocking the core visit MVP.

| Slice | Built in demo | Next to build and verify |
|---|---|---|
| 1. Secure the workspace | Seeded single clinic and fixed demo actor; basic write audit events | Staff sign-in, MFA and account lifecycle; default roles and server-side checks (including live board feeds); audit review and export; clinic logo and theme. Verify deactivation, denied actions and branding contrast (R-ROLE-1, R-ROLE-3, AD-4, AD-7) |
| 2. Book and coordinate care | Client/pet registry and search, expanded profiles and households, audited duplicate merges and ownership transfers, multi-pet booking and form-based rescheduling with staff and resource checks, day and week calendars, local hours and closures, and live board transitions | Pointer-based calendar moves and resizing, multi-location calendars, and status-board drag-and-drop plus keyboard control. Verify conflict and concurrent-move handling (AD-1–AD-2, AP-1–AP-5, ST-2–ST-3, PS-8) |
| 3. Document care and capture charges | Versioned SOAP notes with location/visit-type templates, quick text, default-normal body-system exam, continuous autosave and same-browser draft recovery; note signing and locking with attributed, append-only addenda; consent, discharge, staff tasks, record export, and file attachments; manually recorded lab orders and results, trends, doctor sign-off and client follow-up; prescriptions, dose checks, and a witnessed controlled-drug log; dental charting, anesthesia monitoring, provider attribution, and structured missed-charge review. Catalog stock tracking, bundle snapshots and charge capture; per-location stock ledger and reports; vaccination history, tracked vaccine lot selection and deduction, and signed vaccine/rabies PDF certificates (PT-6). | Remaining chart and vitals capabilities, pharmacy fulfillment, lab provider and imaging integrations. Verify that a completed billable action records one charge and one applicable stock movement, a failed charge rolls back stock, and a tracked vaccination recorded before its charge uses the dose only once (PT-6, MR-1–MR-6, LB-1–LB-3, IN-1–IN-3, IN-5–IN-6, BL-16, RP-5) |
| 4. Approve, collect and reconcile | Versioned, client-approved estimates and variance review; manual invoice lines, taxes, discounts, deposits, split payments, refunds and reconciliation. The app records payments but does not move funds. | Verify approved prices survive catalog changes and totals reconcile across payment methods (MR-7, BL-1–BL-7, BL-13) |
| 5. Automate follow-up | Appointment messaging; cancellation of upcoming bookings and suppression of reminders and recalls on death; staff-initiated sympathy cards; catalog-linked preventive care rules, staged email/SMS notices with consent checks and delivery history, and postcard CSV exports (CM-1–CM-2) | Validate provider delivery and opt-outs before rollout. Verify a reschedule, cancellation, opt-out and provider outage do not cause stale or duplicate messages (AP-10, CM-9–CM-11) |
| 6. Validate pilot readiness | Local fictional-data demo and registry-to-checkout integration test | Core dashboard, accessibility, broader offline mode and pilot verification of clinical draft recovery, timed restore, compliance and end-to-end sign-off before using live clinic data. Rehearse imports and reconciliation before migrating an existing clinic; full PIMS import support is P1 (RP-1–RP-2, AD-3, AD-8, NF-3, NF-8–NF-9) |

## 10. Success metrics

- Front-desk check-out time median < 2 minutes.
- Target ≥ 50% fewer missed charges vs. the clinic's previous system. Use BL-12 flags and acknowledgement audits to review the structured sources in scope, distinguishing intentional omissions from confirmed misses.
- No-show rate reduced ≥ 25% after automated reminders.
- Records signed within 24 hours ≥ 95%.
- Online bookings ≥ 30% of appointments within 6 months of enabling.

## 11. Open questions

~~Target market first~~ **Decided:** single clinic for now; multi-location (AD-2) moved to P2.

1. Build own payment processing integration (e.g. Stripe Terminal) or partner with a vet-specific processor?
2. Open source model: self-hostable community edition plus hosted SaaS? (Affects NF-3 offline mode and deployment requirements.)
3. Which reference labs and analyzers to integrate first (IDEXX vs Antech vs Zoetis)?
4. US-only at launch, or support Canada/UK (tax, units, regulations) from day one?
