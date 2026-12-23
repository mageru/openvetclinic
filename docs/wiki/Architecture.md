# Architecture

The app serves one clinic workspace. NestJS on Node.js serves both the Vite-built React app and the same-origin REST API. React uses hash-based navigation; no separate frontend server is required to run the built application.

- **Registry:** Clients own patient records. PostgreSQL enforces uniqueness for active nonempty microchips; use the review records to investigate disputed values from a legacy database.
- **Scheduling:** The schedule uses clinic-local dates and times. Database constraints protect against overlapping appointments; updates include version checks. The board endpoint returns a snapshot, and a server-sent event prompts the UI to reload when PostgreSQL LISTEN/NOTIFY reports a change.
- **Clinical records:** Each checked-in visit has at most one SOAP note. The API resolves a template by tenant, location, and appointment type, with a built-in fallback. Draft writes check the expected note version and use a write ID for safe retries. Signing records the signer's name and time and locks the note. Database triggers reject changes to signed notes and addenda, and reject addenda for unsigned notes. Addendum creation and its audit event commit together.
- **Billing:** Visit state gates payment actions. Checkout writes the invoice, payment, and completed appointment state in a single transaction.
- **Identity:** Staff sign in with an email and password. PostgreSQL stores sessions and staff roles; the global Nest guard checks the session and route permissions. UI actions are also permission-gated. Public branding loads before sign-in.
- **Storage:** PostgreSQL is the system of record. Unsynced SOAP and addendum drafts use plaintext browser `localStorage`, scoped to the staff account, clinic location, and visit; they are not a shared or encrypted offline chart. Recovery checks the server note version before syncing a draft. Checkout edits remain tab-local.

For route groups, see [API](API). The repository's [architecture proposal](https://github.com/mageru/openvetclinic/blob/main/documentation/architecture.md) and [product requirements](https://github.com/mageru/openvetclinic/blob/main/documentation/requirements.md) describe broader plans, not a list of shipped features.

## Reporting

**Overview** and **Reports** share the daily report API. The API computes clinic-scoped aggregates in PostgreSQL from scheduling, boarding, billing, clinical and reminder data. It checks report and export permissions before rendering JSON or an on-demand CSV. Checkout snapshots the category on new catalog-linked invoice lines for financial reporting. The appointment action handler records reminder responses by booking revision so a later reschedule does not erase a response from the report.

The API stores personal email schedules in PostgreSQL. The separate reminder worker uses clinic-local time to claim due schedules, reads the recipient's current account and permissions, and sends CSV attachments through SMTP. Clinical email omits patient-level records. Clinical report views, downloads, schedule changes and send outcomes are audited. See [Reporting routes](API#reporting) and [local report email](Development#local-report-email).
