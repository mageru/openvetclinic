# Architecture

The app serves one clinic workspace. NestJS on Node.js serves both the Vite-built React app and the same-origin REST API. React uses hash-based navigation; no separate frontend server is required to run the built application.

- **Registry:** Clients own patient records. PostgreSQL enforces uniqueness for active nonempty microchips; use the review records to investigate disputed values from a legacy database.
- **Scheduling:** The schedule uses clinic-local dates and times. Database constraints protect against overlapping appointments; updates include version checks. The board endpoint returns a snapshot, and a server-sent event prompts the UI to reload when PostgreSQL LISTEN/NOTIFY reports a change.
- **Visits and checkout:** Visit state gates note and checkout actions. SOAP notes are versioned and read-only after signing. Checkout posts an immutable invoice with its price and tax snapshots, appends any initial payments, and marks the appointment checked out in one transaction. A visit can be checked out while its invoice still has a balance due.
- **Payment ledger:** PostgreSQL retains deposits, payments, refunds, credit notes, and voids as append-only entries. The `billing.invoice_account` view derives invoice balances and status. Account credit is derived from deposits and corrections minus credit already applied. Billing writes lock the client row when allocating credit so concurrent invoices cannot spend it twice. Audits are written with the billing transaction.
- **Settlement and reconciliation:** External payments and refunds happen outside the app. End-of-day reconciliation groups the recorded payments, deposits, and refunds by method and clinic-local date; it does not query a payment processor.
- **Identity:** Staff sign in with an email and password. PostgreSQL stores sessions and staff roles; the global Nest guard checks the session and route permissions. UI actions are also permission-gated. Public branding loads before sign-in.
- **Storage:** PostgreSQL is the system of record. Unsaved SOAP and checkout edits are local to the browser tab, not a shared or offline record.

For route groups, see [API](API). The repository's [architecture proposal](https://github.com/mageru/openvetclinic/blob/main/documentation/architecture.md) and [product requirements](https://github.com/mageru/openvetclinic/blob/main/documentation/requirements.md) describe broader plans, not a list of shipped features.
