# Clinic cutover CSV import and export

Open **CSV clinic import** in the sidebar with `staff.manage`. Preview, apply, and downloads also require the [permissions for each dataset](../docs/wiki/Roles-and-Permissions.md#clinic-cutover-csv-import-and-export). The tool creates records; it does not update existing records, change reminder consent, or emit per-record webhooks. In the workspace, upload separate UTF-8 CSVs of up to 1,000 data rows and 500 KB each. Submit any subset with at least one data row in total, and use the mapping controls for alternate headers.

| Dataset | Required headers | Optional headers |
|---|---|---|
| Clients | `source_id,name` | `email,phone` |
| Pets | `source_id,client_source_id,name,species` | `breed,sex,birth_date,microchip` |
| Pricing catalog | `source_id,code,description,kind,category,unit,unit_price_minor` | `active,level,effective_on,minimum_minor,dispensing_minor,discount_bps,tax_bps,tax_category,bundle_components` |
| Opening balances | `source_id,client_source_id,as_of_date,amount_minor` | `currency,reference,notes` |
| Appointments | `source_id,patient_source_id,provider_email,type_id,starts_at,ends_at,reason` | `status` |
| Reminders | `source_id,appointment_source_id,channel,scheduled_at,template` | `status` |

Use dates in `YYYY-MM-DD` format and timestamps with an explicit time zone, such as `2026-01-15T09:30:00-05:00`. Amounts are whole minor units (for USD, cents); opening balances must be nonzero and may be negative. Blank opening balance currency defaults to the location's currency. Opening balances stay linked to the retained client after a merge. They do not post to live accounts receivable or become invoices or spendable credits; reconcile them separately before starting billing.

A catalog row creates one item and, if priced, one fee. Kind is `service`, `product` or `bundle`; active defaults to `true`, level to `standard`, the effective date to the clinic's local date, and other fee amounts/rates to zero. The item tax category is `standard` (default), `medical_exempt`, `retail`, or `reduced`. A bundle can supply `bundle_components` as a JSON array such as `[{"code":"EXAM","quantity":2}]` (use normal CSV quoting). Component codes identify distinct services or products (including retired items) already in the catalog or ready in the same file. For bundles with components, keep the `unit_price_minor` column but leave the cell blank if the bundle has no separate fee.

Appointments use an existing staff email at the destination location and an existing appointment type ID. Status defaults to `booked`. An appointment imported as `checked_in`, `in_room`, `with_doctor`, `ready_for_checkout`, or `checked_out` gets a clinical visit opened at its scheduled start or at cutover, whichever is earlier. A telemedicine appointment gets a newly generated video link. Importing appointments does not automatically queue reminders.

Reminder channels are `email` or `sms`, template length is 1–320 characters, and status defaults to `queued`. Imported reminders remain subject to the clinic's normal delivery and consent checks.

## Cutover checklist

1. Choose a stable source name and preserve its IDs for reruns. A related row can reference another ready row in the same upload or a record previously imported under the same source. Import order is clients, pets, catalog, opening balances, appointments, then reminders. The tool does not link an arbitrary existing record to a new source ID.
2. Run **Preview import** and reconcile counts with the source. Preview writes nothing. Recorded IDs are skipped; repeated IDs and other duplicates must be resolved. Checks cover client name/contact, pet microchip or owner/name/species, case-insensitive catalog code, client/date/amount/reference for balances, overlapping provider or pet appointments (except cancelled and no-show slots), and channel per booking version for reminders.
3. Rehearse on a restored copy, pause clinic writes and take a verified database backup before a production cutover. Run **Apply import** after reconciling the preview. Apply revalidates and writes the entire batch atomically. Verify the counts, retain the audited batch ID and record the operator's sign-off before reopening clinic writes.
4. A rejected apply writes nothing. After a successful but incorrect apply, keep clinic writes paused and restore the verified pre-import backup according to [Backups and upgrades](admin-deployment.md#backups-and-upgrades). There is no in-app undo. If writes have resumed, do not restore over them: preserve a fresh backup and reconcile the affected records on a restored copy using the batch and source IDs.

## Audited exports

Use **Clinic CSV export** on the same page to download any of the six datasets as `clinic-<kind>-export.csv`. Clients and pets are tenant-wide; the other four exports are scoped to the clinic location. Headers match the import fields. Source and related IDs use an eligible, unambiguous recorded source ID when available, otherwise the record UUID. Spreadsheet formula-like text is escaped with an apostrophe, which the cutover importer reverses. Each download appends a `registry.csv_export_downloaded` audit event with its dataset and row count. Keep files secure: they may contain client, patient and financial information.

The export is a cutover snapshot, not a database backup: it includes at most one fee per catalog item (preferring a currently effective standard fee), the primary pet per appointment, and the latest regular reminder per appointment/channel. Unpriced catalog items need a price before importing unless they are bundles with components. Review and split files exceeding import limits; seed staff and appointment types at the destination first. Medical history, attachments, additional pets per appointment, fee history and other automated message kinds are not transported.
