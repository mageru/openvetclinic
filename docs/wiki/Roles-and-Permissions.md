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
| `billing.read` | View client accounts, ledger history, checkout, and receipts |
| `billing.write` | Post invoices and record payments and deposits |
| `billing.override` | Edit client tax exemption, override prices, add custom charges, and merge client accounts when combined with `clients.write` |
| `billing.refund` | Record refunds, issue credit notes, and void invoices |
| `billing.reconcile` | View daily tender totals and record end-of-day reconciliation |

Accounting can view and export financial reports, but cannot post or correct invoices or perform end-of-day reconciliation.

The role alone does not make a status action available: the current appointment or note state also matters. Admins and practice managers can review the in-app permissions matrix in [Team & roles](Team-and-Roles).

[Inventory](Inventory) and stock movements require `catalog.manage` (Admin and Practice Manager by default). The stock report requires `reports.financial`, independently of inventory management. Recording a tracked vaccination and reading its available lots require `clinical.write`; recording or excluding completed charges requires `charges.write`.

For [visit notes](Visit-Notes), `clinical.read` permits viewing the record and its signed addenda, and `clinical.write` permits saving drafts. Signing a note or appending a signed addendum requires both `clinical.write` and `clinical.sign`. Managing location- and visit-type templates requires `clinical.templates.manage` (Admin only by default). No permission allows editing a signed note or addendum.

For [labs and attachments](Labs-and-Attachments), the existing clinical permissions also apply:

| Permission | Actions | Default roles |
| --- | --- | --- |
| `clinical.read` | View lab orders, analyte results, trends, doctor list, and results queue; list, preview, and download attachments | Admin, Practice Manager, Veterinarian, Veterinary Technician |
| `clinical.write` | Create lab orders, update their status, enter results, and log client follow-up after sign-off; upload or delete attachments | Admin, Veterinarian, Veterinary Technician |
| `clinical.sign` and Admin or Veterinarian role | Sign off on a resulted lab order; granting the permission to another role does not allow sign-off | Admin, Veterinarian |
