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

[Inventory](Inventory) and stock movements require `catalog.manage` (Admin and Practice Manager by default). The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.

For [vaccines and recalls](Vaccines-and-Recalls), clinical read access includes vaccination history and signed PDF downloads. Clinical write access allows recording vaccinations and adding or resolving patient recalls. Veterinarians and Admins can sign vaccinations. Admins can also configure recall rules, process due notices, and export postcards from **Reminders & Recalls**.
