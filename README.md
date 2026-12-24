# OpenVetClinic

OpenVetClinic is an open-source, browser-based practice management workspace for a single veterinary clinic. It brings front-desk scheduling, live patient flow, clinical SOAP charting, inpatient care, boarding and kennel occupancy, staff shift planning, appointment reminders, and catalog-backed billing into one self-hosted web application.

![Clinic overview showing today's appointments, daily metrics, and an Overdue tasks card linking to Staff tasks](docs/screenshots/overview.png)

For the reporting dashboard and Reports screens, see the [reporting screenshots](#daily-reports).

## Features

- **Clinic Overview & Live Status Board** — At-a-glance daily metrics and a real-time patient board (`Expected` → `Checked in` → `In care` → `Ready to pay` → `Checked out`) backed by PostgreSQL `LISTEN/NOTIFY` and Server-Sent Events (SSE), with drag-and-drop and keyboard lane moves, clinical alerts, and conflict handling.
- **Appointment Scheduling** — [Day list, provider and room views, and a Monday–Sunday week calendar](docs/wiki/Schedule.md#calendar-views). Configure [clinic hours, closures, rooms, equipment and appointment types](docs/wiki/Schedule.md#clinic-settings), and reschedule or change visit duration in a form. Booking checks staff and resource availability; authorized staff can override clinic hours or closures with an audited reason, but cannot double-book rooms or equipment. [Schedule](docs/wiki/Schedule.md) also supports recurring visits, earlier-slot waitlist offers, procedure reminders, walk-in triage, and attendance history.
- **Workspace Search & Command Palette** — Select **Search** or press **Ctrl+K** (**Cmd+K** on Mac) to find permitted clients, pets, invoices, screens, and quick actions. Use the arrow keys and Enter to open a result, or Escape to close and restore focus.
- **Personal Dark Mode** — Switch to a darker workspace for overnight shifts without changing the clinic's branding. The theme is saved to your staff account.
- **Clients & Pets Registry** — Search client and household contacts, patient names and microchips, or filter by client tags. Staff with billing read access can also find the billed client by exact invoice number. Manage multiple contact details, household authorizations, audited duplicate merges, and ownership transfers that preserve past visits and billing. Bereavement cancels upcoming appointments, suppresses reminders and recalls, and supports optional sympathy cards. Its **Account & Ledger** tracks balances, deposits, available credit, and tax status.
- **Clinical Visit Notes (SOAP)** — Location- and visit-type templates, quick text, and a body-system exam checklist. Drafts autosave and can be recovered in the same browser after a disconnect; signing locks the note, and corrections are recorded as attributed, append-only addenda.
- **Communications & Pre-visit Intake** — Log calls, texts, emails, and in-person conversations in the [patient chart](docs/wiki/Clients-and-Pets.md#communication-log) or visit. Send consent-checked [owner updates](docs/wiki/Status-Board.md#send-an-owner-update) from the Status Board or Inpatient Flowsheet. Share a private, expiring, single-use [intake form](docs/wiki/Schedule.md#pre-visit-intake-forms); responses appear in the chart and attach to the visit on check-in.
- **Wellness Plans & Pet Insurance** — Enroll eligible patients in [wellness plans](docs/wiki/Clients-and-Pets.md#wellness-plans), track plan payments and refunds separately, and apply remaining service benefits at checkout. Record pet insurance policies and [track claims from the invoice](docs/wiki/Checkout.md#pet-insurance-claims), with a downloadable PDF for manual submission. A claim does not post a payment.
- **Clinic Cutover CSV Import & Export** — Move clients, pets, pricing catalog, opening balances, appointments, and reminders. Map columns, preview without writing, and apply validated rows together. Reruns skip previously imported IDs, and each CSV download is audited. These snapshots are not full backups.
- **Clinical Documents & Follow-up** — Witnessed in-clinic consent with immutable signed PDFs, emailed discharge instructions with optional expiring client links, assignable staff tasks with an overdue count on **Overview**, and date-filtered PDF or JSON exports or [expiring, revocable links](docs/wiki/Clinical-Workflows.md#share-a-patient-record) to a summary PDF and selected attachments.
- **Prescriptions & Dose Calculator** — Issue prescriptions from the patient chart and print PDF labels. Check weight-based doses against active chart allergies, selected species contraindications, and available reference ranges.
- **Controlled Drug Log** — Register individual bottles and track exact running balances, independently witnessed dispensing, waste, and physical counts, plus discrepancy alerts and a per-bottle inspection CSV.
- **Dental, Anesthesia & Charge Capture** — Chart adult canine and feline teeth with Modified Triadan numbering, record anesthesia drugs and timed vitals, attribute production to providers per charge line, and review missed charges before checkout.
- **Prospective Clinical Orders** — Create standalone orders or expand approved estimate lines into orders with frozen prices. Capture a draft charge when work is completed, then reconcile pending work, missed charges, exclusions, and possible duplicates before checkout.
- **Dictation & AI SOAP Drafts** — [Dictate into supported browser text fields](docs/wiki/Visit-Notes.md#dictation-and-ai-soap-drafts) without an AI key, or enable a clinic-supplied model for optional SOAP drafts. A clinician must review and resolve pending drafts before signing.
- **Labs & Clinical Attachments** — Record in-house and reference lab orders, flag abnormal and critical analytes, and view numeric trends in the patient chart. Use the **Lab results** queue to review results and log client follow-up after sign-off. Upload, preview, or download images and PDFs up to 4 MB from the chart or visit, with camera capture on supported devices.
- **Price Catalog, Estimates & Checkout** — Use the [price catalog](docs/wiki/Price-Catalog.md) to find services, products, and bundles, set an optional Standard price on a new service or product, and preview and schedule effective-dated fees with discounts and tax. Bundles use component pricing for estimates and completed work and post as separate invoice lines. Versioned estimates support in-clinic approval and variance review; checkout supports split payments, account credit, auditable receipt corrections, and end-of-day reconciliation.
- **Inventory, Purchasing & Stock Reporting** — Track products by location, lot, and expiry; receive purchase units into dispense units and record reasoned counts, adjustments, and transfers. Catalog entries support barcodes and cost-plus pricing. Manage vendor catalogs and location-specific reorder rules, create draft purchase orders from low-stock suggestions, and receive orders by lot in one or more deliveries. Review stock value, turnover, expiry, and shrinkage in the [inventory guide](docs/wiki/Inventory.md).
- **Inpatient Care & Wall TV View** — Admit a checked-in patient to a ward and available cage, optionally link an estimate revision or deposit, and chart care on a clinic-local 24-hour flowsheet with overdue highlights. Completing a catalog-linked treatment records one draft visit charge per slot. Discharge releases the cage and is required before canceling the visit or posting the final invoice. The read-only `#wall` TV board combines visit lanes and the inpatient census, with SSE and a 15-second polling fallback.
- **Boarding & Kennels** — [Rank available kennels](docs/wiki/Boarding.md#book-a-stay) by patient size and species, then choose a compatible run. Manage multi-day occupancy, check-in/check-out, cleaning and inpatient blocks, and daily care logs.
- **Grooming** — [Book and track grooming](docs/wiki/Grooming.md) on a separate day board, from check-in through bathing, drying, styling, and pickup. Configure services, duration, price, and species restrictions.
- **Species & Breeds** — [Manage clinic-wide suggestions](docs/wiki/Clients-and-Pets.md#species-and-breeds) for the patient form, including exotics. Existing records and manually entered values are preserved.
- **Staff Roster & Coverage** — The [staff roster](docs/wiki/Schedule.md#staff-roster) supports multi-week rotations, weekday role and skill coverage alerts, primary and backup on-call duties, and a mobile personal roster with in-app shift-change notices. Managers review time off and swaps and can see flagged appointments; the time clock tracks hours and breaks with permission-gated payroll CSV export. [Team & roles](docs/wiki/Team-and-Roles.md#credentials-and-skills) tracks staff credentials, skills, and expiry alerts.
- **Appointment Reminders** — Per-appointment-type email and SMS rules with configurable lead times, message templates, and previews; opt-in consent enforcement; a standalone worker supporting SMTP (Mailpit for local demos) and Twilio SMS; and per-appointment delivery history.
- **Vaccines & Preventive Care Recalls** — Patient vaccination history and veterinarian-signed vaccine or rabies PDF certificates; catalog-linked follow-up rules, staged email/SMS notices with consent checks, delivery history, and deduplicated postcard CSV exports.
- **Role-Based Access Control & Clinic Branding** — Server-enforced permissions across seven roles, including read-only Accounting and separate permissions for payment recording, billing overrides, refunds, and reconciliation; staff account management and customizable clinic branding.
- **Public API & Webhooks** — In **Administration → Integrations**, admins issue, rotate, and revoke scoped API keys for `/api/v1/public/*`, and manage HMAC-SHA256-signed event webhooks with delivery logs and automatic or manual retries. See the [API reference](docs/wiki/API.md#public-integrations).
- **Compliance & Privacy** — Admins and Practice Managers can review the pre-go-live checklist, configure retention, track legal holds and incidents, and handle audited JSON exports or client contact anonymization with retained-record exceptions. See the [Compliance & Privacy guide](docs/wiki/Compliance-and-Privacy.md).
- **One-step Visit Actions & Clinical Alerts** — [Record treatments, vaccinations, and prescriptions](docs/wiki/Visit-Notes.md#record-one-step-clinical-actions) with the note, any draft charge, and tracked stock in one step. Prescription alerts offer supported dose corrections, and [Clinical reports](docs/wiki/Reports.md#clinical-alert-overrides) show audited overrides.
- **Help & Tour** — [Role-specific onboarding](docs/wiki/Role-Tours.md) for all seven staff roles, with page-level help, saved progress, and team tracking for authorized staff.
- **Backups & Recovery** — [Logical backup and isolated restore drills](docs/wiki/Backups-and-Recovery.md) with measured RPO/RTO, record integrity checks, and a recovery hold until an operator reconciles delivery and payments.

## Screenshots

### Workspace Search
Find a pet or invoice from any signed-in workspace screen. See the [workspace search guide](docs/wiki/Getting-Started.md#search-the-workspace) for keyboard controls.

![Command palette showing a pet match and a highlighted invoice result](docs/wiki/images/command-palette.png)

### Dark Mode
Select **Dark mode** in the sidebar or use the palette to [change your appearance preference](docs/wiki/Account.md#appearance).

![Dark mode clinic overview with custom branding and the sidebar theme toggle](docs/wiki/images/dark-mode.png)

### Live Status Board
Track arrivals, active exams, and checkouts across the clinic in real time with drag-and-drop or keyboard moves.

![Live status board with drag-and-drop workflow lanes](docs/screenshots/status-board.png)

### Wall TV Board
Display waiting, exam, treatment, and ready-for-checkout lanes alongside the inpatient ward and overdue counts. Open **Wall TV view** from **Status board** or **Inpatient**.

![Read-only wall TV board with visit lanes and a highlighted overdue inpatient](docs/screenshots/wall-board.png)

### Day Schedule
Filter visits by doctors or technicians, switch between list and provider-column views, check shift availability, and inspect reminder status.

![Daily appointment schedule view](docs/screenshots/schedule.png)

### Visit Notes (SOAP)
Record weight, vitals, and exam exceptions in a structured SOAP draft. Insert a template or quick text, then review the exam defaults before signing. See the [visit-notes guide](docs/wiki/Visit-Notes.md) for draft recovery, signed addenda, and the dog, cat, and rabbit rectal temperature advisories.

![SOAP draft with a body-system exam, quick text, and visit navigation to consent, discharge, and staff tasks](docs/screenshots/visit-notes.png)

### Dental Chart & Anesthesia
Chart findings and procedures tooth by tooth, then record anesthesia and log timed observations. See the [Dental and Anesthesia guide](docs/wiki/Dental-and-Anesthesia.md).

![Adult Modified Triadan dental chart with a selected tooth and recorded entries](docs/wiki/images/dental-chart.png)

![Anesthesia timed monitoring log with timestamped vitals and observations](docs/wiki/images/anesthesia-log.png)

### Inpatient Flowsheet
Select a date to review overdue, scheduled, and completed treatment slots. The **Charged** badge identifies a completed slot that added a draft visit charge. See the [inpatient guide](docs/wiki/Inpatient.md).

![Hourly inpatient flowsheet with overdue highlights and a completed fluid therapy slot marked Charged](docs/screenshots/inpatient-flowsheet.png)

### Prescriptions & Controlled Drugs

See [PR #24's screenshots](https://github.com/openvetclinic/openvetclinic/pull/24) for prescription entry, an allergy block, and a witnessed dispense. For step-by-step instructions, see the [prescribing and controlled-drug guide](docs/wiki/Prescriptions-and-Controlled-Drugs.md).

### Lab Results & Attachments
Review returned results with the assigned doctor's queue, compare individual analyte values over time, and add clinical files to the chart or visit.

![Lab results queue showing assigned orders, pending review and follow-up counts, and high and critical analyte flags](docs/wiki/images/lab-results-queue.png)

The [Labs and Attachments guide](docs/wiki/Labs-and-Attachments.md) also shows the [trend chart](docs/wiki/images/lab-trends.png) and [attachment upload dialog](docs/wiki/images/clinical-attachments.png).

### Checkout & Billing
Record completed catalog work with frozen fee snapshots, review any automatically recorded inpatient charges, compare against approved treatment estimates, and issue receipts. Tracked stock is deducted on the completed charge or on vaccine administration, not again at checkout.

![Checkout showing completed exam and lab charges with quantities, prices, and providers](docs/screenshots/checkout.png)

![Checkout receipt showing an itemized invoice and split payments](docs/wiki/images/checkout-ledger.jpg)

Use [Charge reconciliation](docs/wiki/Checkout.md#missed-charge-check) to complete or cancel pending orders, capture or acknowledge missed charges, and review exclusions and possible duplicates. Download order and reconciliation CSVs from [Prospective Clinical Orders](docs/wiki/Visit-Notes.md#prospective-clinical-orders).

### Inventory
Review lot balances, spot upcoming expiry, and see the reason for each manual movement.

![Inventory showing on-hand lot quantities, an expiry warning, and recent movements](docs/wiki/images/inventory.png)

### Boarding & Kennels
View kennel availability across the week, [match patients to kennels](docs/wiki/Boarding.md#book-a-stay), add cleaning or inpatient blocks, and record daily care logs. Inpatient admission creates its own block through the expected discharge date; discharge releases it.

Upcoming reserved stays move with an ownership transfer; historical stays keep their original client.

![Boarding schedule and kennel occupancy calendar](docs/screenshots/boarding.png)

### Staff two-factor authentication

Staff can [set up authenticator-app MFA](docs/wiki/Account.md#two-factor-authentication) and save one-time recovery codes; staff managers can [require enrollment or reset MFA](docs/wiki/Team-and-Roles.md#staff-mfa-policy-and-reset). Before enrolling staff in a deployed clinic, set `MFA_ENCRYPTION_KEY` to a private, stable random value (for example, generated with `openssl rand -hex 32`). Use the same key on each API instance and when restoring a database backup. If the key is lost or replaced, affected staff must use a recovery code or ask a staff manager to reset MFA and enroll again. The built-in key is for local development only.

### Staff Roster

Plan shifts, breaks, time off, and on-call duties. Use **Weekly roster** to review daily coverage or **My roster** to check your own shifts and change notices on a phone.

![Weekly staff roster with shift blocks and credential expiration alerts](docs/screenshots/staff-roster.png)

### Clients & Pets
Open **Client details** to see additional phones, emails, addresses, contact preference, notes, referrals, and household members. Use **Filter by tag…** for client flags and the pet's **More…** menu to merge a duplicate patient, transfer ownership, or review ownership and bereavement history. See the [Clients & pets guide](docs/wiki/Clients-and-Pets.md). Open **Account & Ledger** to review deposits, available credit, and invoices.

![Clients and pets registry with search, a tag filter, and client cards with their pets](docs/screenshots/clients-and-pets.png)

![Client account ledger with a deposit, available credit, and an outstanding invoice balance](docs/wiki/images/client-account-ledger.jpg)

### Vaccines & recalls

Record and sign vaccinations in the patient chart, download certificates, and track open preventive care recalls.

![Patient chart with a signed rabies vaccination, a PDF download action, and an open booster recall](docs/wiki/images/vaccines-and-recalls.png)

## Try the demo

[Try the live demo](https://demo.openvetclinic.com/) to explore OpenVetClinic with fictional clinic data. The hosted demo resets nightly, so changes are not kept.

To run the demo locally, install Node.js 22.12+ and Docker with Compose v2. From the project root:

```sh
npm ci && npm run demo
```

Open [http://localhost:3000](http://localhost:3000). The command starts PostgreSQL 17 on loopback port 55432, applies migrations, seeds Willow Creek Veterinary (including appointments for the current clinic-local day), builds the React app, and serves the SPA and NestJS API on port 3000. Existing demo records stay in the Compose volume. `Ctrl+C` stops the web/API process; `docker compose stop` stops the database without deleting records.

Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the complete workflow, or select another demo account to see its role permissions.

1. Open **Clients & pets**, add or find a client, and add or update their pet.
2. Use **Book** on the pet or **Book appointment** on the schedule. Choose an unoccupied clinic-local time.
3. On the **Status board**, check the patient in and open **Visit notes**. Insert the visit-type template, review the exam checklist, and let the draft autosave or sign it. On the signed note, use **Add addendum** to record a correction.
4. Open **Estimate** from an appointment to build an itemized range from the price catalog. Save it, then record the client's approval on that version.
5. In **Clients & pets**, open the client's **Account & Ledger** and record a fictional deposit.
6. In **Visit notes**, select approved estimate lines under **Completed work** and choose **Create clinical orders**. Complete or cancel pending orders, move the patient to **Ready to pay**, and open **Checkout**. Review charge reconciliation and estimate variance, then select **Apply credit** to use the deposit. Use **Add payment** for any other fictional payment already received, or leave a balance due.
7. Explore **Staff roster** to manage weekly shifts and coverage, **Boarding** to match a pet to a kennel and log daily care, and **Grooming** to book a separate service and track pickup.
8. In **Inpatient**, open a seeded patient's flowsheet to review hourly care, or admit a checked-in patient before checkout. Open **Wall TV view** from **Status board** or **Inpatient** to see the read-only display.

The demo sign-in is `admin@willowcreek.vet` / `demo1234`. Use **Price catalog** to manage items and effective-dated fees, or open **End-of-day reconciliation** from the catalog to compare payments, client deposits, and refunds by method with external receipts and the cash drawer. To try stock tracking, enable **Track inventory** on a product, then receive a lot in **Inventory**.

The REST API is under `/api/v1`; the route reference is at [http://localhost:3000/api/docs](http://localhost:3000/api/docs).

When upgrading a demo database with duplicate microchips, the migration clears the disputed number from every affected active record without choosing an owner. The original values and patient IDs are retained in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Client portal

[Download the client portal walkthrough (MP4)](docs/videos/client-portal-walkthrough.mp4?raw=true). The video shows magic-link sign-in, household pets and an upcoming appointment, a signed rabies certificate PDF, invoices and receipts, an appointment request, and a veterinarian approving a prescription refill in the staff queue.

Open **Client portal** from the staff sign-in page to see household pets, upcoming visits, signed vaccine certificates, invoices and receipts, or to request an appointment or refill. For the local demo without SMTP, enter `olivia@example.test` and open the demo sign-in link. The portal accepts a clinic account’s primary or additional email and household members marked **Primary contact**. Pickup or treatment authorization alone does not grant access. The same email on multiple active households cannot sign in until the clinic resolves the duplicate. See the [client portal guide](docs/wiki/Client-Portal.md) for details and limitations.

Households can also use **Messages** for non-urgent conversations with the clinic and **Documents** to upload files for a pet. Staff see uploaded files in clinical attachments.

For email delivery, configure `REMINDER_SMTP_URL`, `REMINDER_EMAIL_FROM`, and `PORTAL_ORIGIN` (the public HTTPS origin, or loopback HTTP for local testing) on the API. `APPOINTMENT_MESSAGE_ORIGIN` is the fallback. Use `NODE_ENV=production` and `PORTAL_DEV_LINKS=false` on deployed clinics: demo links are for loopback development only.

Staff can review requests from **Refill queue**. Refill approval uses the existing clinical signing permission and does not dispense medication. To approve an appointment request, create the booking in **Schedule**, then select it in **Portal appointment requests**.

## Online booking and video visits

Select **Book an appointment online** on the sign-in page. Guests can book for up to 10 pets after verifying their email or mobile number. Signed-in portal clients can choose from their pets. Only the verified guest contact is saved. A required deposit is shown and recorded on the appointment; the app does not take payment during booking.

See the [online booking guide](docs/wiki/Online-Booking.md) and [staff schedule guide](docs/wiki/Schedule.md#multi-pet-and-video-visits). A shared booking retains one primary patient for visit notes and checkout.

In **Clinic settings → Appointment Types**, enable online booking for a visit type and set its providers, minimum notice, booking window, new-client policy, and deposit. Publish clinic hours and staff shifts before opening booking. Clients only see times that fit clinic hours, closures, working shifts, and required rooms, equipment, and assisting staff.

Guest codes use the existing SMTP or Twilio settings below. Without a provider, codes are shown only in the loopback demo (never in production). Set the same randomly generated `ONLINE_BOOKING_CODE_SECRET` on all API instances in a deployed clinic so pending codes survive restarts and can be verified by any instance.

Video visit types generate a link under `TELEMEDICINE_VIDEO_BASE_URL` (HTTPS, defaults to the public Jitsi Meet service for demos). For real consultations, configure a clinic-approved video service that supports room URLs or enter the clinic's approved HTTPS meeting link when booking or rescheduling. OpenVetClinic does not host the call or control the video provider's access, moderation, or privacy settings.

## Appointment reminders

Appointment messaging consent is off by default and is separate from marketing consent and the general contact preference. In **Clients & pets**, edit a client and enable email and/or SMS only after they opt in. SMS requires a primary phone number in international format such as `+13125550100`. The default reminder is 24 clinic-local hours before the visit; an appointment booked inside its lead time is queued immediately. The schedule's **Messages** button shows delivery attempts and suppression reasons for each appointment.

Run the worker separately from the app. For a local demo with real delivery to Mailpit and simulated SMS, run this after starting the demo:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=reminders@example.test npm run reminders:work
```

Use a fictional client, opt in to appointment messaging, and book a future appointment within 24 hours. Open [Mailpit](http://localhost:8025) for the email and check the worker terminal for the simulated SMS. In **Reminders & Recalls → Appointment reminders**, an admin can enable booking confirmations per appointment type, configure each message and preview it. Confirmations are off by default; consent and preferred-channel routing apply to new bookings and reschedules.

For appointment action and email unsubscribe links, set `APPOINTMENT_MESSAGE_ORIGIN` (the exact public HTTPS origin, or `http://127.0.0.1:3000` for a local demo) and the same random `APPOINTMENT_MESSAGE_KEY` of at least 32 bytes in both the API and worker environments before startup. For example, in a local shell export the origin and `APPOINTMENT_MESSAGE_KEY="$(openssl rand -hex 32)"`, run `npm run demo`, then start the worker from a shell with the same two settings. Keep the key private and keep message URLs out of request logs. Opening a link does not change anything until the client submits the form. Booking links expire at the appointment start and stop working after cancellation or rescheduling.

Remote estimate approvals use the same origin and key on the API. Staff can share a link for the current draft with the authorized client. It expires after at most seven days, no later than the end of the estimate’s expiry day in clinic time, and stops working when the estimate is revised or decided.

Pre-visit intake links use the same origin and key. A loopback development or test server without a configured key uses a temporary key; restarting it invalidates those links. Share intake links only with the intended recipient. Each link can submit once or be revoked by staff. Owner status updates and intake invitations use the reminder delivery providers and client channel consent; an unconfigured provider simulates delivery for the demo.

Set `APPOINTMENT_CLINIC_PHONE` and/or `APPOINTMENT_CLINIC_EMAIL` in both environments to show clickable public clinic contact details on appointment pages and in emails. Use the clinic front desk’s public contact information, not a staff sign-in address.

Actual email delivery uses `REMINDER_SMTP_URL` and `REMINDER_EMAIL_FROM`. For live SMS, set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER` on the worker and API. On the Twilio number, configure incoming messages to POST to `<origin>/api/v1/appointment-messages/twilio/inbound`; the worker supplies the status callback URL on each send. Keep the public URL and form unchanged through the reverse proxy so the API can verify the Twilio signature. Verify sender registration and provider opt-out handling before connecting a live number. A signed STOP disables appointment SMS; after START clears the number block, staff must record fresh consent before messages resume.

Marking a patient **Deceased** cancels future booked or confirmed appointments and suppresses their pending appointment messages and open recalls. Sympathy cards are optional and sent by staff, not automatically. Set the same SMTP variables on the **API** to email a card to the current owner's opted-in primary address, or log a card sent outside the app without SMTP.

Without provider configuration, each channel logs only a simulation and message ID; simulations are not replayed after switching providers. “Sent” means the provider accepted the message, not that it was delivered. A signed Twilio receipt can mark SMS “Delivered” or “Failed” in appointment history; generic SMTP does not report delivery to the app. Explicit temporary rejections are retried; ambiguous outcomes are marked failed for staff follow-up rather than resent.

### Clinical documents and staff tasks

Open **Visit notes** after check-in and use **Consent forms**, **Discharge instructions**, or **Staff tasks**. Admins can edit generic document language in **Clinical templates** without opening a visit. Review example consent language with your clinic before use. The **Overdue tasks** card opens the staff queue; reception staff can also open a visit's tasks from **Schedule** without opening the clinical record. See [Clinical workflows](docs/wiki/Clinical-Workflows.md) for the steps and [Roles and permissions](docs/wiki/Roles-and-Permissions.md) for access to **Export record** in the patient chart.

Exports include issued prescriptions, structured lab orders, and analyte results. Date filters use each result's observation date in the clinic's time zone.

Discharge email is sent from the API using the same SMTP configuration as reminders. For the local Mailpit demo:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=care@example.test APPOINTMENT_MESSAGE_ORIGIN=http://127.0.0.1:3000 npm start
```

Without SMTP, staff can save instructions but cannot email them. Without `APPOINTMENT_MESSAGE_ORIGIN`, the email still contains the instructions but omits the link. Discharge SMS requires that origin, Twilio configured on the API, and a client phone number in international format that has not opted out. The links are valid for 30 days, need no sign-in, and grant access to that set of instructions only; keep them out of logs and share them only with the intended recipient. Discharge links do not require `APPOINTMENT_MESSAGE_KEY`. Each saved copy allows one delivery attempt per channel; if delivery cannot be confirmed, check with the client before saving a fresh copy to send. The visit household can also read saved instructions in the portal without an email or SMS attempt.

### Lab orders, review, and attachments

In **Patient chart → Labs**, place an in-house or reference lab order (IDEXX, Antech, Zoetis, or a custom provider), assign a doctor, and enter analyte results as they come in. Orders and results are recorded manually; the app does not send orders, import results from lab devices or providers, or create charges for lab orders. Open **Lab results** (`#labs`) to review your assigned orders or switch to **All doctors**. Admins and veterinarians can sign off with `clinical.sign`; users with `clinical.write` can log client follow-up after review. Manual logging does not send a message. After sign-off, an Admin or veterinarian with `clinical.write` can also send an email or SMS from the queue when the API has the matching provider configured.

The **Attachments** tab in a visit or patient chart accepts JPEG, PNG, WebP, and PDF. Uploads are checked against the declared MIME type and capped at 4 MB decoded; the server accepts JSON bodies up to 6 MB to accommodate base64. See the [Labs and Attachments guide](docs/wiki/Labs-and-Attachments.md) for the workflow and the [API reference](docs/wiki/API.md#lab-orders-and-results) for permissions and routes.

### Vaccines and preventive care recalls

In **Clients & pets**, open a patient's **Chart → Vaccines & Recalls**. The demo includes an unsigned rabies vaccination and a booster recall for Maple. Sign the vaccination as Alex Rivera (Admin), then use **Download PDF**. To schedule follow-up when recording a new dose, choose a catalog item with an active recall rule or enter an explicit due date.

Under **Reminders & Recalls**, use **Recall rules** to set intervals, notice timing, templates, and channels for catalog items. Recording a vaccination or finalizing checkout with a qualifying catalog charge can create a recall. In **Due recalls & delivery**, review delivery outcomes, process notices on demand, or export pending postcard rows. The standalone reminder worker also processes due email and SMS recalls, using the client's channel opt-ins and SMS block status. Run the API with the same provider settings as the worker if you want on-demand processing to use those providers.

See the [Vaccines and recalls guide](docs/wiki/Vaccines-and-Recalls.md) for setup, delivery stages, and export limits.

## Client outreach

Use **SMS Inbox** to share, assign, and reply to client text threads, and **Surveys** to collect feedback after checkout with a one-time link and an optional Google review prompt. **Marketing** previews and sends email or SMS campaigns segmented by species, open recalls, and visit recency. Marketing consent is separate from reminder consent, and campaigns never send on the basis of a deceased patient. See the [client outreach guide](docs/wiki/Client-Outreach.md).

## Daily reports

**Overview** shows today's clinic-local metrics: appointments, no-shows, patients on site (including boarding), ready for checkout, checked out, and overdue staff tasks. Metrics are shown only to staff with the corresponding permissions. Staff with financial report access can see today's net revenue in **Reports → Daily overview**.

Open **Reports** for **Daily overview**, **Financial** (sales, payments, and receivables), **Operations** (appointments, provider utilization, and client activity), or **Clinical & compliance** (reminder responses, unsigned records, live vaccine compliance for living patients, and controlled-drug movement, quantity, and discrepancy totals). The date-filtered tabs accept inclusive clinic-local date ranges. The on-site count, overdue task count, receivables aging, unsigned-record list, and open controlled-drug discrepancies reflect current state rather than a historical snapshot.

**Reports → [Accounts Receivable](docs/wiki/Accounts-Receivable.md)** shows open invoice balances in **0–30**, **31–60**, **61–90**, and **91+ days** from the invoice date, with available credit shown separately. Open a client's account details to download a statement, email its PDF to the primary address, or flag and log collections follow-ups. For statement email, configure `REMINDER_SMTP_URL` and `REMINDER_EMAIL_FROM` on the API. Statements can still be downloaded without SMTP. Account details also lets authorized staff track installment plans and assess, record payment for, or waive late fees.

On **Reports → Financial**, choose a date range and use **Export QuickBooks CSV** or **Export Xero CSV**. The files use each provider's invoice headers and include a `TransactionType` column for separating invoices, credit notes, void reversals, and (QuickBooks only) payment activity. Invoices stay in their posted period; reversals are dated when the invoice was voided. Import invoice rows with the vendor's invoice importer; process other transaction types separately so they aren't posted as sales. Map item names, and fill Xero's account and tax codes using your organization's chart of accounts and tax settings before importing. Line rates already include adjustments before tax, so don't reapply the QuickBooks discount column. These are CSV exports, not a live sync.

Accounting downloads require both `reports.financial` and `reports.export`, escape formula-like text, and record a `report.exported` audit event.

With report access and export permission, select **Export CSV** to download the selected report, or **Schedule daily email** to send a CSV to your own staff address at a clinic-local time. The dashboard email covers the day it is sent; other emails cover the previous clinic day. Patient-level clinical details are available only in the signed-in workspace and its on-demand export. The same `npm run reminders:work` process must be running with SMTP configured as above. It checks the recipient's current report access before sending; without SMTP, report schedules are not processed.

The financial report's **Revenue by provider** groups net revenue by invoice-line provider and allocates invoice credits in proportion to pre-tax line amounts.

For staff with task access, today's daily report includes **Overdue tasks**: incomplete tasks due before the current clinic-local date. Historical daily reports omit this current-state count.

See the [Reports guide](docs/wiki/Reports.md) and the [original reporting screenshots in PR #17](https://github.com/openvetclinic/openvetclinic/pull/17).

**Reports → Stock report** is a separate location- and date-filtered view for valuation at current catalog cost, unit turnover, expired and expiring stock, and shrinkage.

## Optional staff single sign-on

Clinic administrators can configure a bring-your-own OpenID Connect provider in **Team & roles → OIDC Single Sign-On**. Register the callback URL shown there with the provider and configure the issuer URL, client ID, and client secret if required. Use the discovery test before enabling SSO. Configure the provider to require MFA, and enable email auto-linking only if it verifies and controls staff addresses. Otherwise, link each staff account by its provider subject. Password sign-in and local TOTP remain available even if the provider is down.

In production, configure `OIDC_CALLBACK_ORIGIN` (or `APPOINTMENT_MESSAGE_ORIGIN`) with the public HTTPS origin and set `OIDC_ENCRYPTION_KEY` (or `SESSION_SECRET`) before saving a client secret. The OIDC provider must be reachable over HTTPS at a public address. Loopback HTTP is supported for non-production testing.

## Optional imaging PACS

Uploaded DICOM (`.dcm`) attachments up to 32 MB open in the browser viewer without any PACS. To search, link and view studies held in your own Orthanc or other DICOMweb server, an administrator can enter its DICOMweb root URL and credentials under **Integrations → Imaging PACS**. Orthanc needs its DICOMweb plugin.

The server makes all PACS requests. By default it only connects to public HTTPS addresses. For a PACS on the clinic network or over plain HTTP, set `PACS_ALLOW_PRIVATE_NETWORK=1`. In production, set `PACS_ENCRYPTION_KEY` (or `SESSION_SECRET`) before saving a password or token.

## Tests

```sh
docker compose up -d --wait
npm run build
node --test --test-concurrency=1 test/*.test.mjs
```

The integration tests, including the payment ledger suite, use temporary PostgreSQL databases and start isolated APIs on ports from 3001 through 3095 by default. Run them serially as shown above because some suites reuse offsets. The default Compose database user can create databases; if overriding `DATABASE_URL`, use a disposable test server and a role with that permission. `TEST_PORT` sets the base port; the labs and attachments suite uses the base plus 14. Run `npm run db:migrate` separately to apply migrations without seeding.

The NF-2 and UX-10 tests also need Chrome or Chromium on `PATH` (or set `CHROME_BIN`). After building, run `npm run benchmark` for the Markdown report. The benchmark creates and drops its own seeded PostgreSQL database and picks a free port by default; the standalone command accepts `TEST_PORT` to choose a specific port. It measures a single local user with cold browser caching, using synthetic clinic history and 120 appointments across 15 doctors on the measured day. Workflow timings are scripted elapsed times from a ready workspace; the report counts activation clicks, with form values entered via keyboard-equivalent input, not human typing or thinking time.

## Scope and safety

**Demo only.** The app is bound to loopback by default. Staff sign in with an email and password, and permissions are enforced by role. The seeded accounts use a shared demo password, so use fictional data and do not expose the app to an untrusted network. Authorized staff can record estimate decisions in the clinic or share an expiring remote approval link; approval is not a client portal feature. Use an external processor's terminal or hosted payment interface for card payments and refunds. OpenVetClinic records only the result and an optional processor reference, never raw card data, and does not move money or attest to PCI compliance.

Posting an invoice checks out the visit even if the client still owes a balance. A refund reverses a payment without reducing the invoice total and can leave a balance due. A credit note reduces the amount due first, then issues any excess as account credit. A void closes the invoice without deleting its ledger and requires any remaining net payment to be refunded first.

Staff record completed work directly; issuing a prescription does not record a dispense or transmit an order to a pharmacy. The dose calculator covers a limited set of drug/species references, not a full formulary. The controlled-drug CSV supports inspection preparation, but clinic-specific DEA and state compliance and filing procedures still need validation.

Eligible inpatient treatments can add draft charges automatically. Invoiced catalog items can create preventive-care recalls when a rule applies. Generalized order fulfillment and external inventory integrations are not implemented. The demo seeds one clinic location; location-specific stock and transfers do not enable multi-clinic scheduling or billing. [Offline mode](docs/wiki/Offline-Check-In.md) provides previously loaded schedule, board, and patient summaries, and queues check-ins until reconnect. Unsynced clinical drafts can also be recovered locally, but opening full visit notes and signing notes or addenda still require a connection. See [Requirements progress](documentation/progress.md) for other planned capabilities.

## Documentation

| Document | Purpose |
|---|---|
| [GitHub Wiki](https://github.com/openvetclinic/openvetclinic/wiki) · [Source pages](docs/wiki/Home.md) | Current user and developer guides |
| [Admin deployment and configuration](documentation/admin-deployment.md) | Packaging, deployment, PostgreSQL, email, and monitoring; [Railway demo IaC](documentation/admin-deployment.md#deploy-a-persistent-demo-on-railway) |
| [Integrations guide](https://github.com/openvetclinic/openvetclinic/wiki/Integrations) | Set up API keys and webhook subscriptions; inspect and retry deliveries |
| [Clinic cutover CSV runbook](documentation/clinic-csv-import.md) | File mapping, dry run, audited exports, and recovery |
| [Product requirements](documentation/requirements.md) | Draft product requirements and release priorities |
| [Requirements progress](documentation/progress.md) | Implementation status against each requirement |
| [Architecture proposal](documentation/architecture.md) | System boundaries, data model, deployment, and trade-offs |

**Implemented stack:** TypeScript, React + Vite, NestJS on Node.js, PostgreSQL, and Server-Sent Events backed by PostgreSQL `LISTEN/NOTIFY`.

## License

OpenVetClinic is licensed under the [MIT License](LICENSE).
