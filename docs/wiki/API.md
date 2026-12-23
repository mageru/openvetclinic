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
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

## Billing requests

- Checkout reads return the receipt (or `null`) and whether the note is signed. Add `include=account` for `tax_exempt` and `available_credit_minor`. The receipt includes the invoice balance and the `payments`, `refunds`, and `credit_notes` arrays; use the arrays for ledger history rather than the legacy first-payment fields.
- To post an invoice, send the current appointment `version`, all current draft `charge_ids`, and the current approved `estimate_version` (or `null` if none). The API expands configured bundles into component invoice lines; send the draft bundle charge ID, not its component item IDs. Send `payments` for split or partial payments, or `payments: []` to post with no payment. The legacy `method` field (`cash`, `check`, or `external_card`) instead records full payment; do not send both forms. For a posted invoice, send `{ "payments": [...] }` to the additional-payments route.
- Each payment entry uses a positive integer `amount_minor` in clinic currency (for example, 2500 for USD 25.00), a `method`, and optional `payer_name` and `processor_ref`. Methods are `cash`, `check`, `external_card`, `card_not_present`, `gift_card`, and `account_credit`. Deposits accept the same fields except the `account_credit` method and also accept an optional `note`. Do not send card details; processor references are opaque processor-issued identifiers up to 64 characters, with no spaces.
- Account reads return balances, invoice summaries, tax status, and ledger history. Tax exemption updates send `tax_exempt` and require a `reason` when enabling it. Catalog items accept `tax_category`: `standard`, `medical_exempt`, `retail`, or `reduced`. Medical-exempt items and tax-exempt clients incur no tax; otherwise the fee schedule supplies the tax rate.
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
