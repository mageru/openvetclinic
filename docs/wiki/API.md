# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda), [clinical documents](#clinical-documents), [staff tasks](#staff-tasks), and [record export](#record-export) |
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

## Clinical documents

Document templates are scoped to the clinic location, not an appointment. The staff document routes under an appointment require an existing visit.

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /clinical-document-templates` | `clinical.read` or `clinical.templates.manage` | Lists configured or built-in templates for `anesthesia`, `surgery`, `euthanasia`, and `discharge`. |
| `PUT /clinical-document-templates/:kind` | `clinical.templates.manage` | Saves `title` and `body` for that location and kind; existing documents are unchanged. |
| `GET /appointments/:appointmentId/clinical-documents` | `clinical.read` | Lists `consent`, `discharge` (with delivery status), and the current client `email`. |
| `POST /appointments/:appointmentId/clinical-documents/consent` | `clinical.write` | Creates an unsigned form from `kind` (a consent kind), `title`, and `body`. |
| `POST /appointments/:appointmentId/clinical-documents/consent/:formId/sign` | `clinical.write` | Accepts `signer_name`, `signer_capacity` (`Owner` or `Authorized representative`), and `accepted: true`. Records the authenticated staff witness and archives the PDF. Returns 409 if already signed. |
| `GET /appointments/:appointmentId/clinical-documents/consent/:formId/archive.pdf` | `clinical.read` | Downloads the stored PDF; returns 409 until signed. |
| `POST /appointments/:appointmentId/clinical-documents/discharge` | `clinical.write` | Saves an immutable copy of `title` and `body`. |
| `POST /appointments/:appointmentId/clinical-documents/discharge/:instructionId/email` | `clinical.write` | Sends the saved copy over SMTP to `recipient`, which must match the current client email. Returns 409 if the address changed or an attempt already exists, and 503 if email is not configured or provider acceptance cannot be confirmed. |
| `GET /client-discharge/:token` | Public (valid link required) | Shows just that saved copy as HTML. Invalid or expired links return 404; issued links expire after 30 days. |

## Staff tasks

All task endpoints require `clinical.tasks`, independently of `clinical.read`. The UI routes are `#tasks` for the queue and `#tasks/:appointmentId` for the task-only visit screen.

| Method and path | Behavior |
| --- | --- |
| `GET /clinical-tasks` | Lists location tasks. `status=open\|overdue\|completed` defaults to `open`; `mine=true\|false` defaults to `false`. Overdue means not completed and due before today in clinic time. |
| `GET /clinical-tasks/visit/:appointmentId` | Returns the patient name, visit tasks, and eligible staff for an existing visit. |
| `POST /clinical-tasks/visit/:appointmentId` | Creates a task with `title`, optional `notes`, `assignee_id` (active staff with task access), and `due_on` (`YYYY-MM-DD`). |
| `PATCH /clinical-tasks/:taskId` | Accepts `completed: true`. Repeating completion does not change the original time or actor. |

`GET /reports/daily` includes the **Work queue** section with the **Overdue tasks** count only for the current clinic-local date and callers with `clinical.tasks`. Daily report access still requires `appointments.read` or `reports.financial`.

## Record export

`GET /patients/:patientId/record-export/:format` requires both `clinical.read` and `clinical.export`. Use `pdf` or `json` and optional inclusive `from` and `to` dates (`YYYY-MM-DD`); an omitted bound is open-ended. Visit dates use clinic time. The API returns an attachment; JSON includes `version`, `generated_at`, `range`, `patient`, and `records`. See [Clinical workflows](Clinical-Workflows#export-a-patient-record) for exclusions.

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
