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

### Clinical workflows

| Action | Permission | Default roles |
| --- | --- | --- |
| View visit documents and download signed consent archives | `clinical.read` | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| Prepare and witness client consent; save and email discharge instructions | `clinical.write` (the visit screen also requires `clinical.read`) | Admin, Veterinarian, Veterinary Technician |
| Manage consent and discharge templates in **Clinical templates** | `clinical.templates.manage` | Admin |
| View, assign, and complete staff tasks | `clinical.tasks` | Admin, Practice Manager, Veterinarian, Veterinary Technician, Receptionist / CSR |
| Download a clinical record from the patient chart | `clinical.read` and `clinical.export` | Admin, Practice Manager, Veterinarian |

Witnessing a client's consent signature is not signing a SOAP note and does not require `clinical.sign`. Task access does not grant chart access: staff without `clinical.read` use the task-only visit screen. The **Overdue tasks** card requires task access and access to daily metrics (`appointments.read` or `reports.financial`). See [Clinical workflows](Clinical-Workflows).

### Labs and attachments

For [labs and attachments](Labs-and-Attachments), the existing clinical permissions also apply:

| Permission | Actions | Default roles |
| --- | --- | --- |
| `clinical.read` | View lab orders, analyte results, trends, doctor list, and results queue; list, preview, and download attachments | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| `clinical.write` | Create lab orders, update their status, enter results, and log client follow-up after sign-off; upload or delete attachments | Admin, Veterinarian, Veterinary Technician |
| `clinical.sign` and Admin or Veterinarian role | Sign off on a resulted lab order; granting the permission to another role does not allow sign-off | Admin, Veterinarian |
