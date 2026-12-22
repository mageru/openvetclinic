# Architecture

The app serves one clinic workspace. NestJS on Node.js serves both the Vite-built React app and the same-origin REST API. React uses hash-based navigation; no separate frontend server is required to run the built application.

- **Registry:** Clients own patient records. PostgreSQL enforces uniqueness for active nonempty microchips; use the review records to investigate disputed values from a legacy database.
- **Scheduling:** The schedule uses clinic-local dates and times. Database constraints protect against overlapping appointments; updates include version checks. The board endpoint returns a snapshot, and a server-sent event prompts the UI to reload when PostgreSQL LISTEN/NOTIFY reports a change.
- **Visits and billing:** Visit state gates note and payment actions. SOAP notes are versioned and read-only after signing. Checkout writes the invoice, payment, and completed appointment state in a single transaction.
- **Identity:** Staff sign in with an email and password. PostgreSQL stores sessions and staff roles; the global Nest guard checks the session and route permissions. UI actions are also permission-gated. Public branding loads before sign-in.
- **Storage:** PostgreSQL is the system of record. Unsaved SOAP and checkout edits are local to the browser tab, not a shared or offline record.

For route groups, see [API](API). The repository's [architecture proposal](https://github.com/mageru/openvetclinic/blob/main/documentation/architecture.md) and [product requirements](https://github.com/mageru/openvetclinic/blob/main/documentation/requirements.md) describe broader plans, not a list of shipped features.

## Reporting

**Overview** and **Reports** share the daily report API. The API computes clinic-scoped aggregates in PostgreSQL from scheduling, boarding, billing, clinical and reminder data. It checks report and export permissions before rendering JSON or an on-demand CSV. Checkout snapshots the category on new catalog-linked invoice lines for financial reporting. The appointment action handler records reminder responses by booking revision so a later reschedule does not erase a response from the report.

The API stores personal email schedules in PostgreSQL. The separate reminder worker uses clinic-local time to claim due schedules, reads the recipient's current account and permissions, and sends CSV attachments through SMTP. Clinical email omits patient-level records. Clinical report views, downloads, schedule changes and send outcomes are audited. See [Reporting routes](API#reporting) and [local report email](Development#local-report-email).
