# Roles and permissions

These are the default permissions. Accounting can look up clients and pets but cannot view the schedule or board or change appointment status.

| Role | Edit clients/pets | Book and reschedule | SOAP notes | Billing | Team and branding |
| --- | --- | --- | --- | --- | --- |
| Admin | Yes | Yes | Read, edit, sign | Read, record payments and deposits, override, correct, and reconcile | Manage |
| Practice Manager | Yes | Yes | Read | Read, record payments and deposits, override, correct, and reconcile | Manage, except Admin accounts |
| Veterinarian (DVM) | Yes | Yes | Read, edit, sign | Read | — |
| Veterinary Technician | Yes | — | Read and edit drafts | — | — |
| Receptionist / CSR | Yes | Yes | — | Read and record payments and deposits | — |
| Kennel / Boarding Staff | — | — | — | — | — |
| Accounting / Read-Only | — | — | — | Read | — |

| Billing permission | Allows |
| --- | --- |
| `billing.read` | View client accounts, ledger history, checkout, and receipts |
| `billing.write` | Post invoices and record payments and deposits |
| `billing.override` | Edit client tax exemption, override prices, and add custom charges |
| `billing.refund` | Record refunds, issue credit notes, and void invoices |
| `billing.reconcile` | View daily tender totals and record end-of-day reconciliation |

The role alone does not make a status action available: the current appointment or note state also matters. Admins and practice managers can review the in-app permissions matrix in [Team & roles](Team-and-Roles).
