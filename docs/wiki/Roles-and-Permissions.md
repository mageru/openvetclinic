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

[Inventory](Inventory) and stock movements require `catalog.manage` (Admin and Practice Manager by default). The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.
