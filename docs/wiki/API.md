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
| Vaccination history | `GET /patients/:patientId/chart` includes `vaccinations` and open `recalls`; `GET /patients/:patientId/chart/timeline` includes vaccine and open recall entries (filter by `kind=vaccine` or `kind=recall`) |
| Vaccinations | `GET /patients/:patientId/vaccines` lists records; `POST /patients/:patientId/vaccines` records a vaccination |
| Certificates | `POST /patients/:patientId/vaccines/:vaccineId/sign` signs the record; `GET /patients/:patientId/vaccines/:vaccineId/certificate.pdf` downloads the signed PDF (409 before signing) |
| Recall rules | `GET /recall-rules`, `GET /recall-rules/catalog-items`, `POST /recall-rules`, `PUT /recall-rules/:ruleId` |
| Patient recalls | `GET /recalls` (optional `patient_id`, `status`, `due_within_days`), `POST /patients/:patientId/recalls` (title and due date), `PATCH /recalls/:recallId` (complete or dismiss an open recall) |
| Recall notices | `POST /recalls/process` processes due email/SMS notices and returns counts for `sent`, `failed`, and `suppressed`; `GET /recalls/postcards.csv` downloads a CSV **and marks the rows exported**, once per recall and stage |
| Checkout | `GET /appointments/:appointmentId/checkout`, `POST /appointments/:appointmentId/checkout` |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.

Vaccination reads and PDF downloads require `clinical.read`; recording and signing require `clinical.write` and `clinical.sign`, respectively. Listing recalls, rules, or recall catalog items requires `clinical.read` or `reminders.manage`; adding or resolving patient recalls requires `clinical.write` or `reminders.manage`. Rule changes, processing, and postcard export require `reminders.manage`. Processing accepts an optional JSON `as_of` date and export accepts it as a query parameter; both default to the clinic-local date. Do not prefetch the postcard export URL.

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
