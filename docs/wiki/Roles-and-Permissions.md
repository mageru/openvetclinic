# Roles and permissions

Every role can view the schedule and status board, change appointment status, and look up clients and pets. Other actions depend on the role:

| Role | Edit clients/pets | Book and reschedule | SOAP notes | Billing | Team and branding |
| --- | --- | --- | --- | --- | --- |
| Admin | Yes | Yes | Read, edit drafts, sign notes and addenda, manage templates | Read and record payment | Manage |
| Practice Manager | Yes | Yes | Read | Read and record payment | Manage, except Admin accounts |
| Veterinarian (DVM) | Yes | Yes | Read, edit drafts, sign notes and addenda | Read | — |
| Veterinary Technician | Yes | — | Read and edit drafts | — | — |
| Receptionist / CSR | Yes | Yes | — | Read and record payment | — |
| Kennel / Boarding Staff | — | — | — | — | — |

The role alone does not make a status action available: the current appointment or note state also matters. Admins and practice managers can review the in-app permissions matrix in [Team & roles](Team-and-Roles).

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

[Inventory](Inventory) and stock movements require `catalog.manage` (Admin and Practice Manager by default). The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.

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

For [labs and attachments](Labs-and-Attachments), the existing clinical permissions also apply:

| Permission | Actions | Default roles |
| --- | --- | --- |
| `clinical.read` | View lab orders, analyte results, trends, doctor list, and results queue; list, preview, and download attachments | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| `clinical.write` | Create lab orders, update their status, enter results, and log client follow-up after sign-off; upload or delete attachments | Admin, Veterinarian, Veterinary Technician |
| `clinical.sign` and Admin or Veterinarian role | Sign off on a resulted lab order; granting the permission to another role does not allow sign-off | Admin, Veterinarian |
