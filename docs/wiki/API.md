# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda), [prescriptions](#prescriptions), [lab orders and results](#lab-orders-and-results), [clinical attachments](#clinical-attachments), and [chart and record export](#chart-and-record-export) |
| Controlled drugs | See [controlled-drug log](#controlled-drug-log) |
| Checkout | `GET /appointments/:appointmentId/checkout`, `POST /appointments/:appointmentId/checkout` |
| Inventory and billing stock | See [Inventory, catalog, and stock usage](#inventory-catalog-and-stock-usage) |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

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

## Prescriptions

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/prescriptions` | `clinical.read` | Lists issued prescriptions, including structured directions and prescriber attribution. |
| `POST /patients/:patientId/prescriptions/calculate` | `clinical.read` | Accepts `drug`, `ingredients`, `route`, `frequency`, `weight_kg`, and `rate_mg_kg`. Returns `species`, `blocks`, `warnings`, `range` (or null), and `dose_mg` (a decimal string or null when blocked). Does not issue a prescription. |
| `POST /patients/:patientId/prescriptions` | `clinical.sign` | Issues an immutable prescription and returns its ID. Send the drug, ingredients, route, frequency, strength, dose and quantity with their unit fields, `duration_days`, and `refills`. Include `weight_kg` for weight-based checks, `schedule` if applicable, and `review_warnings: true` after reviewing any warnings. Safety blocks return 409; unacknowledged warnings or Schedule II refills return 400. |
| `GET /patients/:patientId/prescriptions/:prescriptionId/label.pdf` | `clinical.read` | Returns an inline, printable `application/pdf` label. |

Send fractional medication values, weights and dose rates as decimal strings. Duration and refills are integers.

## Controlled-drug log

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /controlled-drugs` | `controlled.read` | Lists bottles with current recorded balances, pending-entry indicators, and discrepancies from the latest witnessed counts. |
| `POST /controlled-drugs` | `controlled.read`, `controlled.record`, and `clinical.sign` | Registers a bottle receipt with a unique bottle code, opening quantity, inventory unit, supplier, and registrant details. |
| `GET /controlled-drugs/:bottleId/entries` | `controlled.read` | Gets a bottle's pending and witnessed entries. |
| `GET /controlled-drugs/:bottleId/prescriptions` | `controlled.read`, `controlled.record`, and `clinical.read` | Lists issued prescriptions matching the bottle's drug and strength. |
| `POST /controlled-drugs/:bottleId/entries` | `controlled.read` and `controlled.record`; also `clinical.read` for dispensing | Stages a `dispense`, `waste`, or `count` using `kind`, `amount` (a decimal string in the bottle's unit), and `reference`. A dispense also needs `prescription_id` and `client_address`. A second pending entry returns 409. |
| `POST /controlled-drugs/:bottleId/entries/:entryId/witness` | `controlled.read` and `controlled.record` | Attests a pending entry. The witness must be a different staff member from the recorder. |
| `POST /controlled-drugs/:bottleId/entries/:entryId/cancel` | `controlled.read` and `controlled.record`; also `clinical.sign` if not the recorder | Cancels a pending entry without changing the balance. |
| `GET /controlled-drugs/:bottleId/report.csv` | `controlled.read` and `reports.export` | Downloads an inspection CSV for the selected bottle, including the receipt and pending, witnessed and cancelled entries. |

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

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /patients/:patientId/chart` | `clinical.read` | Includes up to three `recent_labs`, prioritizing returned results. |
| `GET /patients/:patientId/chart/timeline` | `clinical.read` | Filter with `?kind=prescription` for prescription entries, including issued prescriptions, or `?kind=attachment` for attachments. Use the attachment content route for file bytes. |
| `GET /patients/:patientId/record-export/:format` | `clinical.read` and `clinical.export` | PDF or JSON includes issued prescriptions and structured lab orders and analytes. Optional inclusive `from` and `to` dates (YYYY-MM-DD) use clinic-local issue dates for prescriptions and observation dates for lab results; lab orders with no results use the order date. |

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

Stock conflicts, including insufficient stock and an inconsistent expiry on a previously received lot, return 409. Checkout's 50-line input limit counts charges and manual lines before bundle expansion. Checkout then expands bundle snapshots into invoice lines without another stock deduction. See [Inventory](Inventory) for the lot selection rules and report formulas.
