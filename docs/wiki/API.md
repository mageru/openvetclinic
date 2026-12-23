# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `PATCH /auth/preferences`, `POST /auth/logout`, `POST /auth/password` |
| Workspace search | [`GET /search?q=…`](#workspace-search) |
| Registry | See [Clients, households, and patient lifecycle](#clients-households-and-patient-lifecycle) |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda), [lab orders and results](#lab-orders-and-results), and [clinical attachments](#clinical-attachments) |
| Inpatient and TV board | See [Inpatient admissions, treatments, and wall view](#inpatient-admissions-treatments-and-wall-view) |
| Checkout | `GET /appointments/:appointmentId/checkout`, `POST /appointments/:appointmentId/checkout` |
| Inventory and billing stock | See [Inventory, catalog, and stock usage](#inventory-catalog-and-stock-usage) |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

## Staff appearance preferences

`POST /auth/login` and `GET /auth/me` include `user.themePreference` (`light` or `dark`; default `light`). Send `PATCH /auth/preferences` with `{"themePreference":"dark"}` or `{"themePreference":"light"}` to update the signed-in staff account. The response echoes the saved preference as `{"themePreference":"dark"}` or `{"themePreference":"light"}`. Invalid values, missing values, and extra fields return 400. This endpoint does not change clinic branding.

## Workspace search

`GET /search?q=…` requires a session. The optional `q` is trimmed and limited to 100 characters; longer terms return 400. Omitted or blank queries return `{"clients":[],"pets":[],"invoices":[]}`. Each array contains at most eight matches; an unavailable category returns an empty array. Text matches are case-insensitive literal substrings, and phone searches compare digits, ignoring common phone punctuation.

| Results | Permission and matched fields | Fields returned |
| --- | --- | --- |
| `clients` | `clients.read`: primary name, email and phone, additional emails and phones, tags, and household member name, email and phone | `id`, `name`, `phone`, `email` |
| `pets` | `clients.read` plus the Accounting restriction below: pet name, microchip, rabies tag, or current owner name | `id`, `client_id`, `name`, `species`, `microchip`, `rabies_tag`, `client_name` |
| `invoices` | `billing.read`: exact invoice number (optional leading `#`) or UUID, or billed client or pet name from the linked appointment. Invoices are scoped to the clinic location. | `id`, `appointment_id`, `invoice_number`, `client_name`, `pet_name`, `currency`, `total_minor`, `status` |

Accounting staff without any of `appointments.book`, `appointments.read`, `clinical.read`, `boarding.read`, or `clients.write` are limited to billing contacts: client matching uses only the primary name, email and phone, `pets` is empty, and invoice matches exclude pet-name searching and return `pet_name: null`.

## Clients, households, and patient lifecycle

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /clients?q=…&tag=…&client=…` | `clients.read` | All filters are optional. `q` searches client and household contacts, patient name or microchip, and tags. With `billing.read`, an exact invoice number (optional leading `#`) also matches the billed client at the clinic location and ranks that match first. `tag` is an exact lowercase match after normalization; `client` restricts results to a client UUID. Returns up to 100 clients with profile fields, `household` and `patients` arrays, and client `version`. |
| `POST /clients`, `PUT /clients/:clientId` | `clients.write` | Create or update the profile described below. PUT requires the current `version`; a stale version returns 409. Both return the saved client and profile. |
| `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` | `clients.write` | Create or update demographics (including required `name` and `species`) and lifecycle fields. Returns the saved patient. |
| `POST /clients/:clientId/merge` | `clients.write` **and** `billing.override` | The path identifies the source client. Send `target_id` (the client to keep) and `reason`; returns `source_id` and `target_id`. |
| `POST /clients/:clientId/patients/:patientId/merge` | `clients.write` | The path identifies the source patient. Send `target_id` (the patient to keep) and `reason`; returns `source_id` and `target_id`. Both patients must belong to the path client. |
| `POST /clients/:clientId/patients/:patientId/transfer` | `clients.write` | Send `target_id` (new client ID) and `reason`. Returns `id` (unchanged patient ID), `client_id` (new owner), and `status: "transferred"`. |
| `GET /clients/:clientId/patients/:patientId/history` | `clients.write` | Use the current client ID. Returns `ownership` entries (`id`, `from_client_name`, `to_client_name`, `reason`, `occurred_at`) and `sympathy_cards` entries (`id`, `method`, `message`, `occurred_at`), newest first. |
| `POST /clients/:clientId/patients/:patientId/sympathy-cards` | `clients.write` | Send `method` (`logged` or `email`) and a nonblank `message` of up to 1,500 characters. Returns `id`, `method`, and `message`. Requires a deceased patient; email also requires an opted-in primary email and SMTP on the API. Unconfigured or unconfirmed delivery returns 503. |

Client writes require `name` and accept primary `phone` and `email`. The optional profile fields are `additional_phones`, `additional_emails`, `addresses`, and `tags` (arrays of strings); `preferred_contact` (`none`, `phone`, `email`, `sms`, `mail`); `marketing_consent` (boolean); and `notes`, `alerts`, `referral_source`, `referring_clinic`, and `referring_vet` (strings). Tags are lowercased and deduplicated. Opt-ins `reminder_email` and `reminder_sms` and the appointment channel preference `appointment_contact` (`any`, `email`, `sms`) are independent of those profile settings.

For Accounting staff without a patient-registry permission, the list matches primary billing contact details or, with `billing.read`, exact invoice numbers. It returns only billing contacts with empty `patients` arrays, omits profiles, and ignores the tag filter. Kennel staff receive patient demographics without insurance fields.

`household` is an optional array of objects with `name`, optional `phone` and `email`, and a nonempty `roles` array containing `primary`, `authorized_treatment`, and/or `authorized_pickup`. Including the array replaces the household; use `[]` to clear it or omit it to keep it.

Patient writes accept `status` (`active`, `inactive`, `deceased`, `transferred`), `deceased_on` (date or null), and `deceased_cause` (string). The legacy `deceased` boolean remains synchronized with `status`. Entering deceased status cancels future booked or confirmed visits and suppresses pending appointment messages and open recalls. Booking/rescheduling and new boarding reservations for a deceased patient return 409.

For merges and transfers, `target_id` must identify a different record and `reason` must be nonblank and at most 500 characters. Patient merges return 409 if owners, deceased flags, or two nonempty microchips conflict, or if conflicting stays or overlaps prevent relinking. Client merges return 409 if the combined data exceeds profile limits. Transfers of deceased patients also return 409.

## SOAP notes, templates, and addenda

These routes require an existing visit (check the patient in first). The appointment determines the visit type; template reads and writes use that type at the clinic location.

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /appointments/:appointmentId/visit` | `clinical.read` | Returns `note` (or `null`), with `addenda` and `previous_weight` when present. Signed notes include `signer_name` and `signed_at`. |
| `GET /appointments/:appointmentId/visit/template` | `clinical.read` | Gets the configured or built-in SOAP template. |
| `PUT /appointments/:appointmentId/visit/template` | `clinical.templates.manage` | Creates or replaces that location/type template. Send the `subjective`, `objective`, `assessment`, and `plan` sections; at least one must be nonempty. |
| `PUT /appointments/:appointmentId/visit/note` | `clinical.write`; also `clinical.sign` when signing | Saves a draft or signs and locks it with `sign: true`. Send the SOAP sections, `weight_kg` (or `null`), and the current `version` (`0` for a new note). Optional `vitals` and `exam` capture structured findings; exam statuses are `normal`, `abnormal`, and `not_examined`. |
| `POST /appointments/:appointmentId/visit/addenda` | `clinical.write` and `clinical.sign` | Appends nonempty `body` to a signed note. Returns `id`, `author_id`, `author_name`, `body`, and `signed_at`. No edit or delete route is available. |

Signing requires SOAP text or an exam exception. Stale note versions, edits to signed notes, and addenda on unsigned notes return 409. The browser sends a `draft_write_id` for note writes and an `id` for addendum submissions so it can retry without recording the same write twice. Both routes accept `expected_author_id` to reject submissions if the signed-in account has changed.

## Inpatient admissions, treatments, and wall view

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /inpatient/admissions?status=admitted` | `clinical.read` | Lists the current census (default); use `status=all` to include discharged patients. |
| `GET /inpatient/admission-options?expected_discharge_on=YYYY-MM-DD` | `clinical.write` | Lists eligible checked-in appointments and kennels available through the requested date (defaults to clinic-local today). |
| `GET /inpatient/admission-options/:appointmentId` | `clinical.write` | Lists visit estimate revisions (excluding those predating an ownership transfer) and, with `billing.read`, the appointment client's existing deposits. |
| `POST /inpatient/admissions` | `clinical.write`; also `billing.write` for a new deposit | Send `patient_id`, `appointment_id`, `kennel_id`, `ward`, `reason`, `attending_vet_id` and `expected_discharge_on`. Optional: `assigned_tech_id`, `estimate_version`, and either `deposit_id` or a new `deposit` with `amount_minor`, `method` and optional `note`. Creates the admission and kennel block together. |
| `GET /inpatient/admissions/:admissionId/flowsheet?date=YYYY-MM-DD` | `clinical.read` | Returns `admission`, `orders`, and hourly `entries` for the clinic-local date, including status, overdue flag, and any charge ID. |
| `POST /inpatient/admissions/:admissionId/orders` | `clinical.write` | Creates a recurring order with `category`, `title`, and distinct `scheduled_hours` (0–23). Supports optional `instructions`, `catalog_item_id`, and `quantity`. A catalog-linked order requires a valid standard price. |
| `POST /inpatient/admissions/:admissionId/orders/:orderId/stop` | `clinical.write` | Stops the order and removes pending slots from the grid without deleting recorded entries or charges. |
| `POST /inpatient/admissions/:admissionId/entries` | `clinical.write`; also `charges.write` for a new auto-charge | Send `order_id`, `scheduled_for` (use the timestamp returned by the flowsheet), `status` (`done` or `skipped`), and optional `notes` or `vitals` (vitals orders only). The slot must have started. Re-saving a charged slot does not duplicate its charge. |
| `POST /inpatient/admissions/:admissionId/discharge` | `clinical.write` | Accepts optional `discharge_notes`; discharges the patient and releases the kennel block. |
| `GET /inpatient/wall` | `appointments.read` | Returns current inpatient summaries for the TV view, including patient, ward, kennel, team, and overdue count. It omits client, financial, and detailed treatment fields. |

The TV view fetches both `GET /board` and `GET /inpatient/wall` after `board` events from `GET /board/events` and on a 15-second timer. All three endpoints require `appointments.read`.

An admission conflict, editing a discharged admission, or marking an already charged slot skipped can return 409. Admission also returns 409 if the appointment belongs to a former owner or the selected estimate revision predates the transfer. Attempting to cancel a visit through `POST /appointments/:appointmentId/status` or post its final invoice through `POST /appointments/:appointmentId/checkout` while it has an active admission also returns 409. Discharge first.

The boarding status route (`POST /boarding/reservations/:reservationId/status`, `boarding.manage`) rejects check-in if the patient or kennel has an active admission. `DELETE /boarding/blocks/:blockId` (`boarding.manage`) cannot remove a block linked to an admission; discharge releases it.

## Lab orders and results

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /labs/doctors` | `clinical.read` | Lists active veterinarians and admins eligible for assignment at the clinic location. |
| `GET /patients/:patientId/labs` | `clinical.read` | Returns `orders` with analyte results, plus numeric `trends` grouped by analyte code and unit. |
| `POST /patients/:patientId/labs/orders` | `clinical.write` | Creates an `ordered` order. Requires `assigned_doctor_id`, `destination_type` (`in_house` or `reference`), `provider_name`, `panel_code` and `panel_name`. Optional fields include `appointment_id`, `visit_id`, `accession_number`, `specimen` and `notes`. |
| `PATCH /patients/:patientId/labs/orders/:orderId/status` | `clinical.write` | Accepts `status`: `ordered` can move to `collected`, `in_progress` or `cancelled`; `collected` can move to `in_progress` or `cancelled`; `in_progress` can only move to `cancelled` through this route. Other transitions return 409. |
| `POST /patients/:patientId/labs/orders/:orderId/results` | `clinical.write` | Appends 1–100 analytes as an array or `{ "results": [...] }` and sets the order to `resulted`. Reviewed or cancelled orders reject new batches with 409. |
| `GET /labs/queue` | `clinical.read` | Accepts `scope=mine\|all` (default `mine`), `status=pending_review\|needs_followup\|all` (default `pending_review`) and `abnormal_only=true\|false` (default `false`). Only resulted and reviewed orders are eligible; `needs_followup` selects reviewed orders with no client follow-up logged. |
| `POST /labs/orders/:orderId/review` | `clinical.sign` and Admin or Veterinarian role | Sets a resulted order to `reviewed`. Send optional `notes` and all `expected_result_ids` that were reviewed. A changed result set or wrong state returns 409. |
| `POST /labs/orders/:orderId/client-followup` | `clinical.write` | Records contact on a reviewed order. Send `channel` (`phone`, `sms`, `email`, `in_person`, or `portal`) and a nonempty `summary`. Each entry is retained; the order shows the latest. Does not send a message. |

Each analyte requires `analyte_code`, `analyte_name`, and a numeric or text value (`value_numeric` or `value_text`). Optional fields include `unit`, `ref_low`, `ref_high`, `ref_text`, and `observed_at` (ISO timestamp with offset; defaults to recording time). An explicit non-normal `flag` is preserved: `low`, `high`, `critical_low`, `critical_high`, or `abnormal`. If omitted or set to `normal`, the server computes `low`, `high`, or `normal` from the numeric value and limits.

## Clinical attachments

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/attachments` | `clinical.read` | Lists metadata, not content. Filter by `?appointment_id=<id>` for a visit's attachments. |
| `POST /patients/:patientId/attachments` | `clinical.write` | Uploads a file. Send `title`, `category`, `file_name`, `mime_type` and `content_base64` (without a data URL prefix). Optional: `notes`, `appointment_id`, `visit_id`, `lab_order_id`. Linked records must belong to the patient in the clinic scope. |
| `GET /patients/:patientId/attachments/:attachmentId/content` | `clinical.read` | Returns decoded file bytes with the validated MIME type and an inline filename. |
| `DELETE /patients/:patientId/attachments/:attachmentId` | `clinical.write` | Deletes the attachment and records an audit event. |

Categories are `photo`, `pdf`, `lab_report`, `radiograph`, `consent` and `other`. Uploads are limited to **4 MB decoded** (4,194,304 bytes). The API validates base64 and checks the file signature against the declared MIME type: `image/jpeg`, `image/png`, `image/webp`, or `application/pdf`. The server-wide JSON request body limit is **6 MB** (`6mb` in Express), which allows for base64 overhead.

## Chart and record export

| Method and path | Permission | Lab or attachment data |
| --- | --- | --- |
| `GET /patients/:patientId/chart` | `clinical.read` | Includes up to three `recent_labs`, prioritizing returned results. |
| `GET /patients/:patientId/chart/timeline` | `clinical.read` | Includes attachment entries; filter with `?kind=attachment`. Use the content route for file bytes. |
| `GET /patients/:patientId/record-export/:format` | `clinical.read` and `clinical.export` | PDF or JSON includes structured lab orders and analytes. Optional inclusive `from` and `to` dates filter results by clinic-local observation date; orders with no results use the order date. |

## Inventory, catalog, and stock usage

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /inventory?location_id=…` | `catalog.manage` | Defaults to the active location. Returns `location`, `locations`, `lots`, tracked `products`, and up to 50 recent `movements`. |
| `POST /inventory/movements` | `catalog.manage` | Records a movement using the payload below and returns its `id`. |
| `GET /inventory/clinical-lots?item_id=…` | `clinical.write` | Lists positive-balance, unexpired lots for that catalog item at the active location. |
| `GET /inventory/report?from=YYYY-MM-DD&to=YYYY-MM-DD&location_id=…` | `reports.financial` | Returns `location`, `locations`, valuation/turnover/shrinkage `rows`, and `expiring` lots. Location is optional; dates are inclusive and the end date cannot be in the future at the selected location. |
| `GET /catalog` | `catalog.read` | Returns catalog items, fees, inventory fields, and bundle components. |
| `POST /catalog`, `PUT /catalog/:itemId` | `catalog.manage` | Accepts `barcode`, `track_stock`, `purchase_unit`, `units_per_purchase`, `purchase_cost_minor`, `markup_bps`, and `components` (entries of `item_id` and `quantity`). Only products can track stock; components belong to bundles. |
| `GET /appointments/:appointmentId/estimates`, `POST /appointments/:appointmentId/estimates` | `estimate.read` for GET; `estimate.write` for POST | Reads or saves versioned estimates, with component price snapshots for bundles. Estimates alone do not deduct stock. |
| `POST /appointments/:appointmentId/charges`, `POST /appointments/:appointmentId/charges/convert` | `charges.write` | Records completed work directly or from an approved estimate, deducting tracked stock where applicable. |
| `GET /appointments/:appointmentId/charges` | Any of `billing.read`, `billing.write`, `charges.write` | Lists completed charges with their frozen prices and bundle component snapshots. |
| `POST /appointments/:appointmentId/charges/:chargeId/exclude` | `charges.write` | Requires a `reason`; reverses charge-linked usage, but not vaccination usage. |
| `GET /patients/:patientId/vaccines`, `POST /patients/:patientId/vaccines` | `clinical.read` for GET; `clinical.write` for POST | Reads vaccination history with `stock_lot_id`. For a tracked `catalog_item_id`, POST requires `stock_lot_id` and deducts one dispense unit from that lot. |
| `GET /recall-rules/catalog-items` | Either `clinical.read` or `reminders.manage` | Returns lightweight catalog data, including `track_stock`, for the vaccination item selector. |

Send `kind`, `location_id`, a nonempty `reason`, and an integer `quantity` for each movement:

- `receive`: add `item_id`, `lot_number`, and optional `expires_on` (YYYY-MM-DD). Quantity is in purchase units.
- `count`: add `lot_id`. Quantity is the actual dispense-unit balance, including zero.
- `adjust`: add `lot_id`. Quantity is a nonzero signed change in dispense units.
- `transfer`: add `lot_id` and `destination_id`. Quantity is positive dispense units; both locations must belong to the clinic and use the same currency.

Stock conflicts, including insufficient stock and an inconsistent expiry on a previously received lot, return 409. Checkout limits custom lines to 50; draft charges do not count toward that limit. Checkout then expands bundle snapshots into invoice lines without another stock deduction. See [Inventory](Inventory) for the lot selection rules and report formulas.
