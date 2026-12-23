# Roles and permissions

These are the default permissions. Accounting can look up clients and pets but cannot view the schedule or board or change appointment status.

| Role | Edit clients/pets | Book and reschedule | SOAP notes | Billing | Team and branding |
| --- | --- | --- | --- | --- | --- |
| Admin | Yes | Yes | Read, edit drafts, sign notes and addenda, manage templates | Read and record payment | Manage |
| Practice Manager | Yes | Yes | Read | Read and record payment | Manage, except Admin accounts |
| Veterinarian (DVM) | Yes | Yes | Read, edit drafts, sign notes and addenda | Read | — |
| Veterinary Technician | Yes | — | Read and edit drafts | — | — |
| Receptionist / CSR | Yes | Yes | — | Read and record payment | — |
| Kennel / Boarding Staff | — | — | — | — | — |

The role alone does not make a status action available: the current appointment or note state also matters. Admins and practice managers can review the in-app permissions matrix in [Team & roles](Team-and-Roles).

[Inventory](Inventory) and stock movements require `catalog.manage` (Admin and Practice Manager by default). The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.

## Reporting permissions

**Daily overview** is available with either `appointments.read` or `reports.financial`. Appointment and on-site metrics require the former; revenue requires the latter. The overdue-task count requires `clinical.tasks` in addition to Daily overview access. The other tabs require `reports.financial`, `reports.operational`, or `reports.clinical`, respectively. To download or schedule an accessible report, staff also need `reports.export`. Billing or clinical record access alone does not grant report access.

| Default role | Reports | CSV download and daily email |
| --- | --- | --- |
| Admin; Practice Manager | All four | Yes |
| Veterinarian (DVM) | Daily overview without revenue; Clinical & compliance | Yes |
| Veterinary Technician; Receptionist / CSR; Kennel / Boarding Staff | Daily overview without revenue | No |
| Accounting / Read-Only | Daily overview without appointment or on-site metrics; Financial | Yes |

Staff-specific grants or denials can change these defaults. Staff with no report access do not see **Reports** in the sidebar and cannot open it from a direct link. See [Reports](Reports) for how to use each tab.
