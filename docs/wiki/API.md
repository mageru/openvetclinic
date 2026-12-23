# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

## Reporting

`:kind` is `daily`, `financial`, `operational`, or `clinical`.

| Route | Behavior and permissions |
| --- | --- |
| `GET /reports/:kind` | Returns JSON with the report kind, clinic date, time zone, currency, range and table sections. Requires access to that report; the daily sections are permission-filtered. |
| `GET /reports/:kind/export` | Downloads a `text/csv` attachment for the same report and range. Requires report access and `reports.export`. A clinical download can include patient-level rows. |
| `GET /reports/schedules` | Lists the signed-in staff member's own schedules, with `kind`, `send_at`, `next_on` and `last_status`. Requires `reports.export`. |
| `PUT /reports/schedules/:kind` | Creates or updates the caller's schedule with JSON `{"send_at":"08:00"}` (24-hour clinic-local time). Returns the saved schedule. Requires report access and `reports.export`. |
| `DELETE /reports/schedules/:kind` | Removes the caller's own schedule and returns `{"removed":true}`. Requires sign-in; staff can remove their schedule even after losing report or export access. |

Both report reads accept optional `from` and `to` query parameters in `YYYY-MM-DD`. Bounds are inclusive in clinic time, default to today if neither is supplied, and use a single day if only one bound is supplied. Ranges over 366 days or with reversed bounds return 400. `daily` accepts only a single day and omits the live on-site and overdue-task counts for dates other than today. Financial receivables aging and clinical unsigned records still report current state. Schedule writes do not take a date range; see [Reports](Reports#schedule-a-daily-email) for which day is emailed.

## Other route groups

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda) |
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
