# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | See [Clients, households, and patient lifecycle](#clients-households-and-patient-lifecycle) |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda) |
| Checkout | `GET /appointments/:appointmentId/checkout`, `POST /appointments/:appointmentId/checkout` |
| Inventory and billing stock | See [Inventory, catalog, and stock usage](#inventory-catalog-and-stock-usage) |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

## Clients, households, and patient lifecycle

| Method and path | Permission | Request and response |
| --- | --- | --- |
| `GET /clients?q=…&tag=…` | `clients.read` | Both filters are optional. `q` searches client and household contacts, patient name or microchip, and tags; `tag` is an exact lowercase match after normalization. Returns up to 100 clients with profile fields, `household` and `patients` arrays, and client `version`. |
| `POST /clients`, `PUT /clients/:clientId` | `clients.write` | Create or update the profile described below. PUT requires the current `version`; a stale version returns 409. Both return the saved client and profile. |
| `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` | `clients.write` | Create or update demographics (including required `name` and `species`) and lifecycle fields. Returns the saved patient. |
| `POST /clients/:clientId/merge` | `clients.write` **and** `billing.override` | The path identifies the source client. Send `target_id` (the client to keep) and `reason`; returns `source_id` and `target_id`. |
| `POST /clients/:clientId/patients/:patientId/merge` | `clients.write` | The path identifies the source patient. Send `target_id` (the patient to keep) and `reason`; returns `source_id` and `target_id`. Both patients must belong to the path client. |
| `POST /clients/:clientId/patients/:patientId/transfer` | `clients.write` | Send `target_id` (new client ID) and `reason`. Returns `id` (unchanged patient ID), `client_id` (new owner), and `status: "transferred"`. |
| `GET /clients/:clientId/patients/:patientId/history` | `clients.write` | Use the current client ID. Returns `ownership` entries (`id`, `from_client_name`, `to_client_name`, `reason`, `occurred_at`) and `sympathy_cards` entries (`id`, `method`, `message`, `occurred_at`), newest first. |
| `POST /clients/:clientId/patients/:patientId/sympathy-cards` | `clients.write` | Send `method` (`logged` or `email`) and a nonblank `message` of up to 1,500 characters. Returns `id`, `method`, and `message`. Requires a deceased patient; email also requires an opted-in primary email and SMTP on the API. Unconfigured or unconfirmed delivery returns 503. |

Client writes require `name` and accept primary `phone` and `email`. The optional profile fields are `additional_phones`, `additional_emails`, `addresses`, and `tags` (arrays of strings); `preferred_contact` (`none`, `phone`, `email`, `sms`, `mail`); `marketing_consent` (boolean); and `notes`, `alerts`, `referral_source`, `referring_clinic`, and `referring_vet` (strings). Tags are lowercased and deduplicated. Opt-ins `reminder_email` and `reminder_sms` and the appointment channel preference `appointment_contact` (`any`, `email`, `sms`) are independent of those profile settings.

For Accounting staff without a patient-registry permission, the list only searches and returns primary billing contacts with empty `patients` arrays; it omits profiles and ignores the tag filter. Kennel staff receive patient demographics without insurance fields.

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
