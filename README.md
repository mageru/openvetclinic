# OpenVetClinic

OpenVetClinic is an open-source, browser-based practice management workspace for a single veterinary clinic. It brings front-desk scheduling, live patient flow, clinical SOAP charting, boarding and kennel occupancy, staff shift planning, appointment reminders, and catalog-backed billing into one self-hosted web application.

![Clinic overview showing daily metrics, navigation sidebar, and today's appointments](docs/screenshots/overview.png)

## Features

- **Clinic Overview & Live Status Board** — At-a-glance daily metrics and a real-time patient board (`Expected` → `Checked in` → `In care` → `Ready to pay` → `Checked out`) backed by PostgreSQL `LISTEN/NOTIFY` and Server-Sent Events (SSE), with drag-and-drop and keyboard lane moves, clinical alerts, and conflict handling.
- **Appointment Scheduling** — Day schedule with list and provider-column views, doctor (DVM) and technician assignment, overlap and shift-availability checks (with audited overrides), rescheduling, and full appointment status lifecycle tracking.
- **Clients & Pets Registry** — Searchable client and patient records (name, phone, or microchip), unique microchip enforcement with conflict review, patient alerts, communication opt-ins, and deceased-patient reminder suppression.
- **Clinical Visit Notes (SOAP)** — Location- and visit-type templates, quick text, and a body-system exam checklist. Drafts autosave and can be recovered in the same browser after a disconnect; signing locks the note, and corrections are recorded as attributed, append-only addenda.
- **Price Catalog, Estimates & Checkout** — Services, products, and bundles with effective-dated fees, discounts, taxes, and frozen prices. Bundles use component pricing for estimates and completed work and post as separate invoice lines. Versioned estimates support in-clinic approval and variance review; checkout produces receipts and supports end-of-day reconciliation.
- **Inventory & Stock Reporting** — Track products by location, lot, and expiry; receive purchase units into dispense units and record reasoned counts, adjustments, and transfers. Catalog entries support barcodes and cost-plus pricing. Review stock value, turnover, expiry, and shrinkage in the [inventory guide](docs/wiki/Inventory.md).
- **Boarding & Kennels** — Kennel and run configuration, multi-day occupancy calendar, boarding reservations with check-in/check-out and double-booking prevention, cleaning/inpatient blocks, and daily feeding/medication care logs.
- **Staff Roster & Coverage** — Weekly shift calendar for doctors, technicians, and kennel staff with weekday templates, breaks, time-off and on-call blocks, low-coverage warnings, and conflict flagging when shift changes affect booked appointments.
- **Appointment Reminders** — Per-appointment-type email and SMS rules with configurable lead times, message templates, and previews; opt-in consent enforcement; a standalone worker supporting SMTP (Mailpit for local demos) and Twilio SMS; and per-appointment delivery history.
- **Vaccines & Preventive Care Recalls** — Patient vaccination history and veterinarian-signed vaccine or rabies PDF certificates; catalog-linked follow-up rules, staged email/SMS notices with consent checks, delivery history, and deduplicated postcard CSV exports.
- **Role-Based Access Control & Clinic Branding** — Server-enforced permissions across six roles (`Admin`, `Practice Manager`, `Veterinarian (DVM)`, `Veterinary Technician`, `Receptionist / CSR`, and `Kennel / Boarding Staff`), staff account management, and customizable clinic name, tagline, logo, and theme color.

## Screenshots

### Live Status Board
Track arrivals, active exams, and checkouts across the clinic in real time with drag-and-drop or keyboard moves.

![Live status board with drag-and-drop workflow lanes](docs/screenshots/status-board.png)

### Day Schedule
Filter visits by doctors or technicians, switch between list and provider-column views, check shift availability, and inspect reminder status.

![Daily appointment schedule view](docs/screenshots/schedule.png)

### Visit Notes (SOAP)
Record weight, vitals, and exam exceptions in a structured SOAP draft. Insert a template or quick text, then review the exam defaults before signing. See the [visit-notes guide](docs/wiki/Visit-Notes.md) for draft recovery and signed addenda.

![Autosaved SOAP draft with a visit-type template, body-system exam, and quick text](docs/screenshots/visit-notes.png)

### Checkout & Billing
Record completed catalog work with frozen fee snapshots, compare against approved treatment estimates, and issue receipts. Tracked stock is deducted on the completed charge or on vaccine administration, not again at checkout.

![Checkout showing a completed bundle charge and its component quantities](docs/screenshots/checkout.png)

### Inventory
Review lot balances, spot upcoming expiry, and see the reason for each manual movement.

![Inventory showing on-hand lot quantities, an expiry warning, and recent movements](docs/wiki/images/inventory.png)

### Boarding & Kennels
View kennel availability across the week, book boarding stays, add cleaning or inpatient blocks, and record daily care logs.

![Boarding schedule and kennel occupancy calendar](docs/screenshots/boarding.png)

### Staff Roster
Plan weekly shifts, breaks, and time off for doctors, technicians, and kennel staff with daily coverage indicators.

![Weekly staff roster with shift blocks and coverage warnings](docs/screenshots/staff-roster.png)

### Clients & Pets
Search clients and patients by name, phone, or microchip, view clinical alerts, and jump straight into booking.

![Clients and pets registry](docs/screenshots/clients-and-pets.png)

### Vaccines & recalls

Record and sign vaccinations in the patient chart, download certificates, and track open preventive care recalls.

![Patient chart with a signed rabies vaccination, a PDF download action, and an open booster recall](docs/wiki/images/vaccines-and-recalls.png)

## Try the demo

Install Node.js 22.12+ and Docker with Compose v2. From the project root:

```sh
npm ci && npm run demo
```

Open [http://localhost:3000](http://localhost:3000). The command starts PostgreSQL 17 on loopback port 55432, applies migrations, seeds Willow Creek Veterinary (including appointments for the current clinic-local day), builds the React app, and serves the SPA and NestJS API on port 3000. Existing demo records stay in the Compose volume. `Ctrl+C` stops the web/API process; `docker compose stop` stops the database without deleting records.

Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the complete workflow, or select another demo account to see its role permissions.

1. Open **Clients & pets**, add or find a client, and add or update their pet.
2. Use **Book** on the pet or **Book appointment** on the schedule. Choose an unoccupied clinic-local time.
3. On the **Status board**, check the patient in and open **Visit notes**. Insert the visit-type template, review the exam checklist, and let the draft autosave or sign it. On the signed note, use **Add addendum** to record a correction.
4. Open **Estimate** from an appointment to build an itemized range from the price catalog. Save it, then record the client's approval on that version.
5. Move the patient through **In care** to **Ready to pay**, then open **Checkout**. Record completed catalog items (including items from the approved estimate), review any variance, and record a payment already received. The receipt shows the frozen amounts and adjustments.
6. Explore **Staff roster** to manage weekly shifts and coverage, and **Boarding** to reserve kennels and log daily care.

The demo sign-in is `admin@willowcreek.vet` / `demo1234`. Use **Price catalog** to manage items and fees or to open **End-of-day reconciliation**. To try stock tracking, enable **Track inventory** on a product, then receive a lot in **Inventory**.

The REST API is under `/api/v1`; the route reference is at [http://localhost:3000/api/docs](http://localhost:3000/api/docs).

When upgrading a demo database with duplicate microchips, the migration clears the disputed number from every affected active record without choosing an owner. The original values and patient IDs are retained in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Appointment reminders

Consent is off by default. In **Clients & pets**, edit a client and enable email and/or SMS only after they opt in. SMS requires an international number such as `+13125550100`. The default reminder is 24 clinic-local hours before the visit; an appointment booked inside its lead time is queued immediately. The schedule's **Messages** button shows delivery attempts and suppression reasons for each appointment.

Run the worker separately from the app. For a local demo with real delivery to Mailpit and simulated SMS, run this after starting the demo:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=reminders@example.test npm run reminders:work
```

Use a fictional client, opt in to appointment messaging, and book a future appointment within 24 hours. Open [Mailpit](http://localhost:8025) for the email and check the worker terminal for the simulated SMS. In **Reminders & Recalls → Appointment reminders**, an admin can enable booking confirmations per appointment type, configure each message and preview it. Confirmations are off by default; consent and preferred-channel routing apply to new bookings and reschedules.

For appointment action and email unsubscribe links, set `APPOINTMENT_MESSAGE_ORIGIN` (the exact public HTTPS origin, or `http://127.0.0.1:3000` for a local demo) and the same random `APPOINTMENT_MESSAGE_KEY` of at least 32 bytes in both the API and worker environments before startup. For example, in a local shell export the origin and `APPOINTMENT_MESSAGE_KEY="$(openssl rand -hex 32)"`, run `npm run demo`, then start the worker from a shell with the same two settings. Keep the key private and keep message URLs out of request logs. Opening a link does not change anything until the client submits the form. Booking links expire at the appointment start and stop working after cancellation or rescheduling.

Set `APPOINTMENT_CLINIC_PHONE` and/or `APPOINTMENT_CLINIC_EMAIL` in both environments to show clickable public clinic contact details on appointment pages and in emails. Use the clinic front desk’s public contact information, not a staff sign-in address.

Actual email delivery uses `REMINDER_SMTP_URL` and `REMINDER_EMAIL_FROM`. For live SMS, set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER` on the worker and API. On the Twilio number, configure incoming messages to POST to `<origin>/api/v1/appointment-messages/twilio/inbound`; the worker supplies the status callback URL on each send. Keep the public URL and form unchanged through the reverse proxy so the API can verify the Twilio signature. Verify sender registration and provider opt-out handling before connecting a live number. A signed STOP disables appointment SMS; after START clears the number block, staff must record fresh consent before messages resume.

### Clinical documents and staff tasks

Open a checked-in visit to prepare consent, collect a witnessed in-clinic signature, download its archived PDF, email home care instructions, or assign a staff follow-up. Review example consent language with your clinic before use. Staff can find open and overdue tasks in **Staff tasks**. Authorized staff can use **Export record** in the patient chart to download a date-filtered PDF or JSON for manual sharing.

Discharge email is sent from the API using the same SMTP configuration as reminders. For the local Mailpit demo:

```sh
REMINDER_SMTP_URL=smtp://127.0.0.1:1025 REMINDER_EMAIL_FROM=care@example.test APPOINTMENT_MESSAGE_ORIGIN=http://127.0.0.1:3000 npm start
```

If the public origin is configured, each discharge email includes a private, 30-day link to that set of instructions. Without SMTP configured, the instructions can be saved but not emailed. If delivery cannot be confirmed, check with the client before creating a fresh copy to send.

Without provider configuration, each channel logs only a simulation and message ID; simulations are not replayed after switching providers. “Sent” means the provider accepted the message, not that it was delivered. A signed Twilio receipt can mark SMS “Delivered” or “Failed” in appointment history; generic SMTP does not report delivery to the app. Explicit temporary rejections are retried; ambiguous outcomes are marked failed for staff follow-up rather than resent.

## Vaccines and preventive care recalls

In **Clients & pets**, open a patient's **Chart → Vaccines & Recalls**. The demo includes an unsigned rabies vaccination and a booster recall for Maple. Sign the vaccination as Alex Rivera (Admin), then use **Download PDF**. To schedule follow-up when recording a new dose, choose a catalog item with an active recall rule or enter an explicit due date.

Under **Reminders & Recalls**, use **Recall rules** to set intervals, notice timing, templates, and channels for catalog items. Recording a vaccination or finalizing checkout with a qualifying catalog charge can create a recall. In **Due recalls & delivery**, review delivery outcomes, process notices on demand, or export pending postcard rows. The standalone reminder worker also processes due email and SMS recalls, using the client's channel opt-ins and SMS block status. Run the API with the same provider settings as the worker if you want on-demand processing to use those providers.

See the [Vaccines and recalls guide](docs/wiki/Vaccines-and-Recalls.md) for setup, delivery stages, and export limits.

## Daily reports

Open **Reports** to switch between the daily dashboard, financial, operational, and clinical reports and export the current view to CSV. Date ranges use clinic time. The dashboard's on-site count, financial AR aging, and clinical unsigned-record list reflect current state.

Use **Schedule daily email** on a report to send a CSV to your staff account at a clinic-local time. The dashboard email covers the day it is sent; other emails cover the previous clinic day. Patient-level clinical details are available only in the signed-in workspace and its on-demand export. Run the same `npm run reminders:work` process with SMTP configured as above to send scheduled reports. The worker checks report access before sending; without SMTP, report schedules are not processed.

**Reports → Stock report** is a separate location- and date-filtered view for valuation at current catalog cost, unit turnover, expired and expiring stock, and shrinkage.

## Tests

```sh
docker compose up -d --wait
npm run build
npm test
```

The integration tests use temporary PostgreSQL databases and start isolated APIs on ports 3001 and 3002. The default Compose database user can create databases; if overriding `DATABASE_URL`, use a disposable test server and a role with that permission. `TEST_PORT` overrides the first port; the second is one higher. Run `npm run db:migrate` separately to apply migrations without seeding.

## Scope and safety

**Demo only.** The app is bound to loopback by default. Staff sign in with an email and password, and permissions are enforced by role. The seeded accounts use a shared demo password, so use fictional data and do not expose the app to an untrusted network. Authorized staff record client approval in-clinic, not through a client portal. Use an external processor's terminal or hosted payment interface for card payments and refunds. OpenVetClinic records only the result and an optional processor reference, never raw card data, and does not move money or attest to PCI compliance.

Billing includes client balances and deposits, split and partial payments, refunds, credit notes, voids, and reconciliation. A refund reverses a payment; it does not reduce the invoice amount. A credit note reduces the amount due first, then issues any excess as account credit. Voiding closes a duplicate or cancelled invoice while preserving its ledger.

Staff record completed work directly; external order fulfillment and inventory integrations are not implemented. The demo seeds one clinic location; location-specific stock and transfers do not enable multi-clinic scheduling or billing. Offline support is limited to local recovery of unsynced clinical drafts; opening a visit after closing the tab and signing notes or addenda require a connection. Other planned capabilities—including room and equipment scheduling, multi-patient bookings, full charts/vitals, broader offline workflows, OIDC, and audit export—remain future work (see [Requirements progress](documentation/progress.md) for current status).

## Documentation

| Document | Purpose |
|---|---|
| [GitHub Wiki](https://github.com/mageru/openvetclinic/wiki) · [Source pages](docs/wiki/Home.md) | Current user and developer guides |
| [Product requirements](documentation/requirements.md) | Draft product requirements and release priorities |
| [Requirements progress](documentation/progress.md) | Implementation status against each requirement |
| [Architecture proposal](documentation/architecture.md) | System boundaries, data model, deployment, and trade-offs |

**Implemented stack:** TypeScript, React + Vite, NestJS on Node.js, PostgreSQL, and Server-Sent Events backed by PostgreSQL `LISTEN/NOTIFY`.

## License

TBD
