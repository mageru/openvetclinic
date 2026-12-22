# Architecture

The app serves one clinic workspace. NestJS on Node.js serves both the Vite-built React app and the same-origin REST API. React uses hash-based navigation; no separate frontend server is required to run the built application.

- **Registry:** Clients own patient records. PostgreSQL enforces uniqueness for active nonempty microchips; use the review records to investigate disputed values from a legacy database.
- **Scheduling:** The schedule uses clinic-local dates and times. Database constraints protect against overlapping appointments; updates include version checks. The board endpoint returns a snapshot, and a server-sent event prompts the UI to reload when PostgreSQL LISTEN/NOTIFY reports a change.
- **Visits and billing:** Visit state gates note and payment actions. SOAP notes are versioned and read-only after signing. Checkout writes the invoice, payment, and completed appointment state in a single transaction.
- **Vaccinations and certificates:** The patient chart reads `clinical.vaccination` and open recalls; both appear in the chart timeline. Recording a vaccination saves the administration details, updates an eligible rabies tag, and schedules follow-up when a due date is available. Signing snapshots the certificate details in PostgreSQL; the API renders the PDF from that snapshot on download.
- **Preventive care recalls:** `scheduling.recall_rule` links to a catalog item. Saving a vaccination or finalizing checkout can create a `scheduling.patient_recall` in the same transaction. The reminder worker and the on-demand API both process the current clinic-local notice stage and recheck consent and patient eligibility. `scheduling.recall_delivery` tracks outcomes per recall, stage, and channel; postcard export uses it to avoid repeat rows.
- **Identity:** Staff sign in with an email and password. PostgreSQL stores sessions and staff roles; the global Nest guard checks the session and route permissions. UI actions are also permission-gated. Public branding loads before sign-in.
- **Storage:** PostgreSQL is the system of record. Unsaved SOAP and checkout edits are local to the browser tab, not a shared or offline record.

For route groups, see [API](API). The repository's [architecture proposal](https://github.com/mageru/openvetclinic/blob/main/documentation/architecture.md) and [product requirements](https://github.com/mageru/openvetclinic/blob/main/documentation/requirements.md) describe broader plans, not a list of shipped features.
