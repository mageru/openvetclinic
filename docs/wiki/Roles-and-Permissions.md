# Roles and permissions

These are the default permissions. Accounting can look up clients and pets but cannot view the schedule or board or change appointment status.

| Role | Edit clients/pets | Book and reschedule | SOAP notes | Billing | Team and branding |
| --- | --- | --- | --- | --- | --- |
| Admin | Yes | Yes | Read, edit drafts, sign notes and addenda, manage templates | Read, record payments and deposits, override, correct, and reconcile | Manage |
| Practice Manager | Yes | Yes | Read | Read, record payments and deposits, override, correct, and reconcile | Manage, except Admin accounts |
| Veterinarian (DVM) | Yes | Yes | Read, edit drafts, sign notes and addenda | Read | — |
| Veterinary Technician | Yes | — | Read and edit drafts | — | — |
| Receptionist / CSR | Yes | Yes | — | Read and record payments and deposits | — |
| Kennel / Boarding Staff | — | — | — | — | — |
| Accounting / Read-Only | — | — | — | Read | — |

| Billing permission | Allows |
| --- | --- |
| `billing.read` | View client accounts, ledger history, checkout, receipts, and generated text-to-pay link statuses |
| `billing.write` | Post invoices, record payments and deposits, and generate or revoke text-to-pay links |
| `billing.override` | Edit client tax exemption, override prices, add custom charges, and merge client accounts when combined with `clients.write` |
| `billing.refund` | Record refunds, issue credit notes, and void invoices |
| `billing.reconcile` | View daily tender totals and record end-of-day reconciliation |

Accounting can view and export financial reports, but cannot post or correct invoices or perform end-of-day reconciliation.

The role alone does not make a status action available: the current appointment or note state also matters. Admins and practice managers can review the in-app permissions matrix in [Team & roles](Team-and-Roles).

### Scheduling workflows

| Action | Permission | Default roles |
| --- | --- | --- |
| View the day and week calendars, series, waitlist, triage queue, attendance policy, and attendance history | `appointments.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| Read clinic hours, closures, resources, and types via the settings API | Any of `appointments.read`, `schedules.read`, or `branding.manage` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| Open **Clinic settings** and edit hours, closures, rooms, equipment, and appointment types, including online booking rules and telemedicine | Either `branding.manage` or `schedules.manage` | Admin, Practice Manager |
| Book or reschedule outside clinic hours or during a closure | Both `appointments.book` and `schedules.manage`; audited reason required | Admin, Practice Manager |
| Book or reschedule multi-pet or video visits, book recurring visits, add procedure details, and manage waitlist entries and offers | `appointments.book` | Admin, Practice Manager, Veterinarian, Receptionist / CSR |
| Cancel a series, register and update triage entries, and mark appointments canceled or no-show | `appointments.status` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| See vitals and triage notes when viewing the queue | `appointments.read` and `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Edit per-type pre-op and fasting reminder rules or the attendance policy | `reminders.manage` | Admin |
| Waive an assessed attendance fee | `appointments.status` and `billing.override` | Admin, Practice Manager |

Staff shift overrides still require an audited reason but do not require `schedules.manage`. An override never allows overlapping room or equipment assignments. The triage chief complaint is visible to anyone who can view the queue. Viewing an attendance fee does not grant billing or waiver access. See [Schedule](Schedule) for the workflows.

The [online booking flow](Online-Booking) does not grant staff scheduling permissions. Visit types and slots are public; confirming requires a verified guest code or a client portal session for the selected pets. Staff sessions and integration API keys do not replace those credentials.

### Boarding, grooming, and species lists

| Action | Permission | Default roles |
| --- | --- | --- |
| View the boarding calendar, kennel matches, and grooming day board | `boarding.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| Manage boarding stays and advance, book, edit, or cancel grooming appointments | `boarding.manage` | Admin, Practice Manager, Receptionist / CSR, Kennel / Boarding Staff |
| Configure grooming services | `schedules.manage` (the Grooming screen also requires `boarding.read`) | Admin, Practice Manager |
| Manage species and breed suggestions | `branding.manage` | Admin, Practice Manager |

### Staff and roster workflows

| Action | Required permission | Default access |
| --- | --- | --- |
| View your own credential and skill records through the API and see your own expiry alerts | Signed-in staff | All staff roles |
| View the location's credentials, skills, and alerts; open Team & roles | `staff.read` | Admin, Practice Manager |
| Add, edit, or remove credentials and replace skill tags | `staff.manage` | Admin, Practice Manager |
| View OIDC SSO settings, test provider discovery, and link or unlink OIDC subjects for manageable staff accounts | `staff.manage` (and permission to manage the target staff role for linking) | Admin, Practice Manager |
| Edit and enable OIDC SSO provider configuration | `staff.manage` and the **Admin** role | Admin |
| Open the weekly roster, submit your own time-off and swap requests, and view or cancel requests where permitted | `schedules.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| View the location's rotation templates, coverage rules and on-call rota | `schedules.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| Manage or apply rotation templates, configure coverage rules, and create, generate or hand off on-call duties | `schedules.manage` (the roster management tabs also require `schedules.read`) | Admin, Practice Manager |
| View My roster, read your own shift-change notices and acknowledge a duty assigned to you | Signed-in staff, for self; no `schedules.read` required | All staff roles |
| View all location requests, submit time off for another staff member, or cancel another staff member's pending request | `schedules.read` and `schedules.manage` | Admin, Practice Manager |
| Approve or deny pending time-off requests and shift swaps | `schedules.manage` (the roster tabs also require `schedules.read`) | Admin, Practice Manager |
| Clock in/out, record breaks, and view your own time entries | Signed-in staff | All staff roles |
| View other staff time entries at the location | `schedules.manage`, `staff.manage`, or `reports.financial` | Admin, Practice Manager, Accounting / Read-Only |
| Export the location's completed time entries for payroll | `schedules.manage`, `staff.manage`, or both `reports.financial` and `reports.export` | Admin, Practice Manager, Accounting / Read-Only |

The other participant can view a swap but cannot cancel it unless they manage schedules. Financial report access alone permits reading location time entries, not exporting payroll. See [Staff roster](Schedule#staff-roster) and [Credentials and skills](Team-and-Roles#credentials-and-skills).

### Registry and bereavement

| Action | Required permission | Default staff roles |
| --- | --- | --- |
| Search and view clients, patients, profiles, and household contacts | `clients.read` | All staff roles; Accounting is limited to billing contacts by default |
| Edit profiles or household members, update patient lifecycle, merge same-owner patients, transfer ownership, or view ownership and bereavement history and log/email a sympathy card | `clients.write` | Admin, Practice Manager, DVM, Veterinary Technician, Receptionist / CSR |
| Merge duplicate clients (including linked billing records) | `clients.write` and `billing.override` | Admin, Practice Manager |

Household roles record the client's contacts and authorizations; they are not staff permissions. Sympathy card email also requires a deceased patient and the current owner's email opt-in. See [Clients & pets](Clients-and-Pets).

### Workspace search

The [command palette](Getting-Started#search-the-workspace) only offers screens and quick actions available to the current staff member. Search results do not grant extra access:

- `clients.read` allows client matches and, except for billing-contact-only Accounting users, pet matches. A pet result opens the chart if you have `clinical.read`; otherwise it opens the client's registry record.
- `billing.read` allows invoice results in the palette and, with `clients.read`, invoice-number lookup in **Clients & pets**. Neither grants billing write access.
- Accounting users without a patient-registry permission can search primary billing contacts only for client matches. They receive no pet results; their invoice results omit pet names and cannot match on them.

Any signed-in staff member can change their own [appearance preference](Account#appearance), regardless of branding permissions.

[Inventory](Inventory) requires `catalog.manage` (Admin and Practice Manager by default). This covers viewing stock and recording movements, reading and managing vendor records and catalogs, configuring reorder rules and viewing suggestions, and creating, ordering, canceling, or receiving purchase orders. `catalog.read` alone does not grant access to purchasing. The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.

For [AI SOAP drafts](Visit-Notes#dictation-and-ai-soap-drafts), `clinical.read` permits listing saved drafts and transcripts, and `clinical.write` permits generating, accepting, or discarding drafts. Acceptance does not sign the note. Even a staff member with signing access must resolve every pending draft before signing. Browser dictation does not grant additional record access or require an AI configuration permission.

For [vaccines and recalls](Vaccines-and-Recalls), clinical read access includes vaccination history and signed PDF downloads. Clinical write access allows recording vaccinations and adding or resolving patient recalls. Veterinarians and Admins can sign vaccinations. Admins can also configure recall rules, process due notices, and export postcards from **Reminders & Recalls**.

### Clinical workflows

| Action | Permission | Default roles |
| --- | --- | --- |
| View visit documents and download signed consent archives | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Prepare and witness client consent; save and email discharge instructions | `clinical.write` (the visit screen also requires `clinical.read`) | Admin, Veterinarian, Veterinary Technician |
| Manage consent and discharge templates in **Clinical templates** | `clinical.templates.manage` | Admin |
| View, assign, and complete staff tasks | `clinical.tasks` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR |
| Download a clinical record; create, view, or revoke record shares from the patient chart | `clinical.read` and `clinical.export` | Admin, Practice Manager, Veterinarian |

Witnessing a client's consent signature is not signing a SOAP note and does not require `clinical.sign`. Task access does not grant chart access: staff without `clinical.read` use the task-only visit screen. The **Overdue tasks** card requires task access and access to daily metrics (`appointments.read` or `reports.financial`). See [Clinical workflows](Clinical-Workflows).

### Clinical actions and alerts

| Action | Permission |
| --- | --- |
| View [one-step visit actions](Visit-Notes#record-one-step-clinical-actions) and available catalog items and lots | `clinical.read` |
| Record an action or record a one-click alert fix | `clinical.write`; an action with a catalog charge additionally requires `charges.write`, and issuing a prescription or appending a signed addendum also requires `clinical.sign` |
| View [clinical alert analytics](Reports#clinical-alert-overrides) | `reports.clinical` for the Clinical report; the analytics API accepts either `reports.clinical` or `audit.read` |
| Retune, retire, or reactivate non-hard-stop rules | Any of `clinical.templates.manage`, `compliance.manage`, or `staff.manage`; report controls also require access to the Clinical report |

### Communications, status updates, and intake

| Action | Permission | Default roles |
| --- | --- | --- |
| View the communication log, submitted intake answers, and admission update history | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Log a communication or send an inpatient owner update | `clinical.write` (the chart and flowsheet also require `clinical.read`) | Admin, Veterinarian, Veterinary Technician |
| View or send appointment owner updates on the Status board | `appointments.status` | All six clinic roles |
| Send or revoke an intake link, or view an appointment's request status | `appointments.book` | Admin, Practice Manager, Veterinarian, Receptionist / CSR |

Booking access by itself does not expose intake answers or the communication log. The owner opens and submits an active intake link without signing in. Staff permission to send does not override consent or deceased-patient suppression.

### Client outreach

| Action | Permission | Default roles |
| --- | --- | --- |
| Read, link, assign, close, or reply to SMS threads; manage reply templates; edit client marketing consent | `clients.write` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR |
| Create or revoke survey links; view survey settings, history, and metrics | `appointments.book` | Admin, Practice Manager, Veterinarian, Receptionist / CSR |
| Change survey settings; preview, draft, send, or resume marketing campaigns and view delivery outcomes | `reminders.manage` | Admin |

Owners submit feedback or unsubscribe from marketing email using a signed link without staff or portal access. Staff access does not bypass contact, consent, or deceased-patient checks.

## Integration management

The [Integrations](Integrations) screen and `/api/v1/integrations/*` require `integrations.manage` (**Manage API keys & webhooks**). Admin has it by default; the default Practice Manager role does not. This permission allows staff to issue, rotate, and revoke API keys, manage webhook subscriptions, signing secrets, and delivery retries, and configure and test the [AI SOAP Scribe](Integrations#configure-ai-soap-scribe). It does not substitute for a scoped API key on [public integration routes](API#public-integrations).

## Compliance and privacy

| Permission | Allows | Default roles |
| --- | --- | --- |
| `compliance.read` (**View compliance records**) | Open [Compliance & Privacy](Compliance-and-Privacy) and view its overview, checklist, policy, holds, incidents, and request records. | Admin, Practice Manager |
| `compliance.manage` (**Manage compliance and privacy requests**) | Create or review checklist items, edit policy, place and release holds, report and review incidents, create privacy requests, generate subject-data JSON, or execute anonymization. | Admin, Practice Manager |

Opening the workspace still requires `compliance.read`; the API separately gates management operations with `compliance.manage`. These are staff permissions, not public API key scopes.

## Role tours and recovery

| Action | Permission | Default roles |
| --- | --- | --- |
| View contextual help and update personal [tour progress](Role-Tours) | Staff session; tours require access to their pages | All seven staff roles |
| View Team Onboarding Progress | `staff.read` | Admin, Practice Manager |
| View [Backups & Recovery](Backups-and-Recovery) and status | `compliance.read` | Admin, Practice Manager |
| Start a manual backup or measured recovery drill | `compliance.manage` | Admin, Practice Manager |

Admin and Practice Manager can browse other role tours when they have access to the required pages. Running a backup or drill does not grant access to restore or release the recovery hold; those are operator procedures outside the UI.

## Wellness plans and insurance

| Action | Permission | Default roles |
| --- | --- | --- |
| View wellness plan tiers | Any of `billing.read`, `billing.write`, `catalog.manage` | Admin, Practice Manager, Veterinarian, Receptionist / CSR, Accounting |
| Create or archive a wellness plan tier | `catalog.manage` | Admin, Practice Manager |
| View patient enrollments, insurance policies, or invoice claims via the API | Either `billing.read` or `billing.write` | Admin, Practice Manager, Veterinarian, Receptionist / CSR, Accounting |
| Enroll or cancel, record plan payments, apply checkout benefits, or create and update policies and claims | `billing.write` | Admin, Practice Manager, Receptionist / CSR |
| Record a plan refund | Both `billing.write` and `billing.refund` | Admin, Practice Manager |
| View insurer and policy number in chart demographics | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Download the claim PDF with signed records | All of `billing.read`, `clinical.read`, `clinical.export` | Admin, Practice Manager, Veterinarian |

The patient actions live under **More…** in **Clients & pets** and require access to the patient registry in the workspace. Accounting sees billing contacts rather than patient cards; view invoice claims from a receipt.

## Clinic cutover CSV import and export

Opening **CSV clinic import** requires `staff.manage`. Preview and apply require all write permissions shown for every nonblank CSV supplied. Downloads require the read permission for the selected dataset. By default, Admin can import and export all six datasets. Practice Manager can export all six and import all except reminders, which requires a separate `reminders.manage` grant.

| Dataset | Preview and apply (in addition to `staff.manage`) | Download (in addition to `staff.manage`) |
| --- | --- | --- |
| Clients and pets | `clients.write` | `clients.read` |
| Pricing catalog | `catalog.manage` | `catalog.read` |
| Opening balances | `billing.write` | `billing.read` |
| Appointments | Both `appointments.book` and `appointments.status` | `appointments.read` |
| Reminders | `reminders.manage` | `appointments.read` |

## Prescriptions and controlled drugs

| Action | Required permissions | Default roles |
| --- | --- | --- |
| View prescriptions, use the dose calculator, or open PDF labels | `clinical.read` | Admin, Practice Manager, DVM, Technician |
| Issue a prescription | `clinical.sign` (the chart also requires `clinical.read`) | Admin, DVM |
| Export the clinical record, including issued prescriptions | `clinical.read` and `clinical.export` | Admin, Practice Manager, DVM |
| View the controlled-drug log | `controlled.read` | Admin, Practice Manager, DVM, Technician |
| Register a bottle | `controlled.read`, `controlled.record`, and `clinical.sign` | Admin, DVM |
| Record or witness an entry | `controlled.read` and `controlled.record`; also `clinical.read` to record a dispense | Admin, DVM, Technician |
| Export a bottle's inspection CSV | `controlled.read` and `reports.export` | Admin, Practice Manager, DVM |

A witness must be a different staff member from the recorder. Staff with `controlled.read` and `controlled.record` can cancel their own pending entries; cancelling another staff member's pending entry also requires `clinical.sign`. See [Prescriptions and controlled drugs](Prescriptions-and-Controlled-Drugs) for the workflow.

## Dental, anesthesia, and charge capture

| Action | Permission | Default roles |
| --- | --- | --- |
| View dental charts, anesthesia records, and monitoring | `clinical.read` | Admin, Practice Manager, DVM, Veterinary Technician |
| Save dental and anesthesia records, and add or delete tooth and monitoring entries | `clinical.write` | Admin, DVM, Veterinary Technician |
| View the missed-charge list | Any of `billing.read`, `billing.write`, `charges.write` | Admin, Practice Manager, DVM, Veterinary Technician, Receptionist / CSR, Accounting / Read-Only |
| Read clinical orders and charge reconciliation or download their CSVs via the API | Any of `billing.read`, `billing.write`, `charges.write`, `estimate.read`; also `clinical.read` to see order notes | Admin, Practice Manager, DVM, Veterinary Technician, Receptionist / CSR, Accounting / Read-Only |
| Create standalone or estimate orders, edit mapping or provider, start, complete, or cancel orders | `charges.write` | Admin, Practice Manager, DVM, Veterinary Technician, Receptionist / CSR |
| Capture missed charges and set or change the production provider on draft charges | `charges.write` | Admin, Practice Manager, DVM, Veterinary Technician, Receptionist / CSR |
| Override a draft charge price or enter custom invoice lines | `billing.override` in addition to `charges.write` for price overrides or `billing.write` for custom lines | Admin, Practice Manager |
| Acknowledge remaining missed charges and post checkout | `billing.write` | Admin, Practice Manager, Receptionist / CSR |
| View the financial report, including **Revenue by provider** | `reports.financial`; also `reports.export` to export CSV | Admin, Practice Manager, Accounting / Read-Only |

Order and reconciliation access does not grant clinical chart access or authority to post the invoice. Opening **Checkout** itself requires `billing.read` or `billing.write`. The **Visit notes** charge controls also require access to that workspace. The catalog picker uses `catalog.read`, and the approved-estimate controls require access to the approved estimate (`estimate.read`). See [Prospective Clinical Orders](Visit-Notes#prospective-clinical-orders) and [Checkout](Checkout).

## Inpatient and wall TV view

| Action | Permission | Default roles |
| --- | --- | --- |
| Open Wall TV view | `appointments.read` | All six clinic roles |
| View census, admission history, and flowsheets | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Admit, discharge, add or stop orders, and record treatments | `clinical.write` | Admin, Veterinarian, Veterinary Technician |
| Complete a catalog-linked slot that does not yet have a charge | `clinical.write` and `charges.write` | Admin, Veterinarian, Veterinary Technician |
| Find and select an existing client deposit in the admit dialog | `clinical.write` and `billing.read` | Admin, Veterinarian |
| Record a new client deposit during admission | `clinical.write` and `billing.write` | Admin |

The treatment-order dialog uses `catalog.read` to list catalog items. Opening the linked estimate from the census requires `estimate.read`. Access to the read-only TV view does not grant access to the flowsheet.

## Labs and attachments

For [labs and attachments](Labs-and-Attachments), the existing clinical permissions also apply:

| Permission | Actions | Default roles |
| --- | --- | --- |
| `clinical.read` | View lab orders, analyte results, trends, doctor list, and results queue; list, preview, and download attachments | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| `clinical.write` | Create lab orders, update their status, enter results, and log client follow-up after sign-off; upload or delete attachments | Admin, Veterinarian, Veterinary Technician |
| `clinical.sign` and Admin or Veterinarian role | Sign off on a resulted lab order; granting the permission to another role does not allow sign-off | Admin, Veterinarian |
| `clinical.write` and Admin or Veterinarian role | Send email or SMS follow-up after sign-off | Admin, Veterinarian |

## Accounts Receivable permissions

| Action | Permission | Default roles |
| --- | --- | --- |
| View aging and open invoices; download statement PDFs | Either `billing.read` or `reports.financial` | Admin, Practice Manager, DVM, Receptionist / CSR, Accounting / Read-Only |
| Read the collections follow-up log, payment plans, late fees, and the late fee policy | `billing.read` | Admin, Practice Manager, DVM, Receptionist / CSR, Accounting / Read-Only |
| Email statements, change the collections flag, log a follow-up, manage payment plans and installment records, or manage the late fee policy and fee records | `billing.write` | Admin, Practice Manager, Receptionist / CSR |

PDF statements do not require `reports.export`. See [Accounts Receivable](Accounts-Receivable) for the workflow.

## Portal requests and messages

Client portal access is separate from staff permissions. Sign-in accepts the account's primary or additional email or an authorized household **Primary contact**.

| Staff action | Permission | Default roles |
| --- | --- | --- |
| View prescription refill requests, including decided requests | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Read household messages in the client profile | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Reply to household messages | `clinical.write` | Admin, Veterinarian, Veterinary Technician |
| Approve or deny a pending refill request | `clinical.sign` | Admin, Veterinarian |
| View pending portal appointment requests | `appointments.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR, Kennel / Boarding Staff |
| Mark an appointment request scheduled or declined | `appointments.book` | Admin, Practice Manager, Veterinarian, Receptionist / CSR |

## Reporting permissions

**Daily overview** is available with either `appointments.read` or `reports.financial`. Appointment and on-site metrics require the former; revenue requires the latter. The overdue-task count requires `clinical.tasks` in addition to Daily overview access. The other tabs require `reports.financial`, `reports.operational`, or `reports.clinical`, respectively. To download or schedule an accessible report, staff also need `reports.export`. Billing or clinical record access alone does not grant report access.

| Default role | Reports | CSV download and daily email |
| --- | --- | --- |
| Admin; Practice Manager | All four | Yes |
| Veterinarian (DVM) | Daily overview without revenue; Clinical & compliance | Yes |
| Veterinary Technician; Receptionist / CSR; Kennel / Boarding Staff | Daily overview without revenue | No |
| Accounting / Read-Only | Daily overview without appointment or on-site metrics; Financial | Yes |

QuickBooks Online and Xero CSV downloads require both `reports.financial` and `reports.export` (Admin, Practice Manager, and Accounting / Read-Only by default). Clinical & compliance shows aggregate controlled-drug metrics under `reports.clinical`; it does not grant access to the bottle log.

Staff-specific grants or denials can change these defaults. **Reports** is visible to staff with access to any report or to Accounts Receivable; direct links still enforce the destination's permissions. See [Reports](Reports) for how to use each tab.
