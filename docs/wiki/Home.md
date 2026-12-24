# OpenVetClinic

OpenVetClinic is a browser workspace for a single veterinary clinic. Use the local demo to follow a patient from booking and arrival through SOAP notes, [consent, discharge, and staff follow-up](Clinical-Workflows), checkout, and receipt, or try [Inventory](Inventory) to track stock and review the stock report.

For preventive care, use [Vaccines and recalls](Vaccines-and-Recalls) to review vaccination history, download signed certificates, and schedule or deliver follow-up.

- **Clinic staff:** [Getting started](Getting-Started), [workspace search](Getting-Started#search-the-workspace), [dark mode](Account#appearance), [roles and permissions](Roles-and-Permissions), [inpatient care](Inpatient), [labs and attachments](Labs-and-Attachments), [prescriptions and controlled drugs](Prescriptions-and-Controlled-Drugs), [Reports](Reports), and the other workflow pages in the sidebar.
- **Scheduling:** [Day and week views](Schedule#calendar-views), [clinic settings](Schedule#clinic-settings), [recurring visits](Schedule#recurring-appointments), [waitlist offers](Schedule#waitlist-and-earlier-slot-offers), [procedure windows and messages](Schedule#procedure-windows-and-messages), [emergency triage](Schedule#emergency-triage), and [attendance](Schedule#attendance-and-no-shows).
- **During an outage:** [Read the cached schedule or patient summaries and queue check-ins](Offline-Check-In) while the staff session is still valid locally.
- **Owner communication:** [Patient communication log](Clients-and-Pets#communication-log), [Status board updates](Status-Board#send-an-owner-update), [Inpatient updates](Inpatient#send-an-owner-update), and [pre-visit intake forms](Schedule#pre-visit-intake-forms).
- **Procedures:** [Dental and Anesthesia](Dental-and-Anesthesia) covers tooth charting, anesthesia records, and timed monitoring.
- **Visit actions:** [Record a treatment, vaccine, or prescription in one step](Visit-Notes#record-one-step-clinical-actions) and review [prescription alerts](Prescriptions-and-Controlled-Drugs#review-clinical-alerts).
- **Patient services:** [Boarding](Boarding) matches kennel stays to patient size and availability; [Grooming](Grooming) has its own bookings and pickup workflow. Manage [species and breed suggestions](Clients-and-Pets#species-and-breeds) in Clinic settings.
- **Client portal and booking:** Households can [sign in by email](Client-Portal#sign-in), view records, request appointments or refills for staff review, or [book an available visit online](Online-Booking) as a signed-in client or verified guest.
- **Client outreach:** Staff can [share SMS threads, collect surveys, and run opt-in campaigns](Client-Outreach).
- **Billing and reporting:** Use [Price catalog](Price-Catalog) to create items, review current fees, and schedule price changes. [Accounts Receivable](Accounts-Receivable) covers aging, client statements, and collections; [Reports](Reports) covers accounting CSV exports and clinical compliance metrics.
- **Plans, insurance, and clinic cutover:** [Wellness plan enrollment](Clients-and-Pets#wellness-plans), [benefits at checkout](Checkout#apply-wellness-benefits), [pet insurance claims](Checkout#pet-insurance-claims), and [clinic cutover CSV import and export](Clients-and-Pets#csv-clinic-import).
- **Inventory and purchasing:** [Inventory](Inventory) covers lot balances, [reorder and par levels](Inventory#reorder-and-par-levels), [vendor catalogs](Inventory#vendors-and-vendor-catalogs), and [purchase orders and receipts](Inventory#purchase-orders).
- **Staff operations:** [My roster and shift notices](Schedule#view-your-personal-roster), [multi-week rotations](Schedule#apply-a-multi-week-rotation), [coverage rules](Schedule#set-coverage-rules), [on-call duties](Schedule#plan-and-hand-off-on-call-duty), [credentials and skills](Team-and-Roles#credentials-and-skills), and the [time clock and payroll export](Schedule#use-the-time-clock-and-export-payroll).
- **New staff:** Open [Help & Tour](Role-Tours) for page-level tips and a guided tour of your role.
- **Administrators:** [Admin deployment and configuration](Admin-Deployment), [Integrations](Integrations) for scoped API keys and signed webhooks, and [Compliance & Privacy](Compliance-and-Privacy) for pre-go-live review, holds, incidents, and privacy requests.
- **Recovery operators:** See [Backups and recovery](Backups-and-Recovery) for logical dumps, timed restore drills, and reopening checks.
- **Developers:** [Development](Development), [architecture](Architecture), and [API reference](API).
- **Source:** [openvetclinic/openvetclinic](https://github.com/openvetclinic/openvetclinic)

This is a demo. Use fictional data and keep it on a trusted local machine. The [client ledger](Clients-and-Pets#account--ledger) and [checkout](Checkout) track deposits, payments, and corrections. OpenVetClinic does not process cards or move money.
