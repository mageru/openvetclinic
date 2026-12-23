# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | See [SOAP notes, templates, and addenda](#soap-notes-templates-and-addenda) |
| Price catalog | `GET /catalog`, `POST /catalog`, `PUT /catalog/:itemId`, `POST /catalog/:itemId/fees` |
| Checkout | `GET /appointments/:appointmentId/checkout?include=account`, `POST /appointments/:appointmentId/checkout` |
| Client accounts | `GET /clients/:clientId/account`, `POST /clients/:clientId/deposits`, `PUT /clients/:clientId/tax-exemption` |
| Invoice ledger | `POST /invoices/:invoiceId/payments`, `POST /invoices/:invoiceId/refunds`, `POST /invoices/:invoiceId/credit-notes`, `POST /invoices/:invoiceId/void` |
| Reconciliation | `GET /billing/reconciliation?date=YYYY-MM-DD`, `POST /billing/reconciliation` |
| Inventory and billing stock | See [Inventory, catalog, and stock usage](#inventory-catalog-and-stock-usage) |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

## Billing requests

- Checkout reads return the receipt (or `null`) and whether the note is signed. Add `include=account` for `tax_exempt` and `available_credit_minor`. The receipt includes the invoice balance and the `payments`, `refunds`, and `credit_notes` arrays; use the arrays for ledger history rather than the legacy first-payment fields.
- To post an invoice, send the current appointment `version`, all current draft `charge_ids`, and the current approved `estimate_version` (or `null` if none). The API expands configured bundles into component invoice lines; send the draft bundle charge ID, not its component item IDs. Send `payments` for split or partial payments, or `payments: []` to post with no payment. The legacy `method` field (`cash`, `check`, or `external_card`) instead records full payment; do not send both forms. For a posted invoice, send `{ "payments": [...] }` to the additional-payments route.
- Posting checkout returns 409 while the visit has an active inpatient admission. An estimate with `superseded_by_transfer: true` remains in history but is not eligible for approval or checkout.
- Each payment entry uses a positive integer `amount_minor` in clinic currency (for example, 2500 for USD 25.00), a `method`, and optional `payer_name` and `processor_ref`. Methods are `cash`, `check`, `external_card`, `card_not_present`, `gift_card`, and `account_credit`. Deposits accept the same fields except the `account_credit` method and also accept an optional `note`. Do not send card details; processor references are opaque processor-issued identifiers up to 64 characters, with no spaces.
- Account reads return balances, invoice summaries, tax status, and ledger history. Tax exemption updates send `tax_exempt` and require a `reason` when enabling it. Catalog items accept `tax_category`: `standard`, `medical_exempt`, `retail`, or `reduced`. Medical-exempt items and tax-exempt clients incur no tax; otherwise the fee schedule supplies the tax rate.
- `POST /clients/:clientId/merge` requires `clients.write` and `billing.override`. Send `target_id` and `reason` to merge the source client into the target and move the source invoices and ledger history to the surviving account.
- Refunds send `amount_minor`, `method`, and `reason`, with optional `payment_id` and `processor_ref`. Credit notes send `amount_minor` and `reason`; voids send `reason`.
- Reconciliation reads group invoice payments, client deposits, and refunds by method for a clinic-local business date. Record counted cash and the bank deposit with `business_date`, `cash_count_minor`, and `deposit_minor`.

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

Stock conflicts, including insufficient stock and an inconsistent expiry on a previously received lot, return 409. Checkout accepts up to 50 manual lines in addition to the recorded charge IDs and expands bundle snapshots without another stock deduction. See [Inventory](Inventory) for the lot selection rules and report formulas.
