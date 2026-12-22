# API

With the local server running, see [Swagger UI](http://localhost:3000/api/docs) for the REST route reference. The base URL is `http://localhost:3000/api/v1`. The paths below are relative to that base.

`POST /auth/login` accepts a JSON email and password and sets an HTTP-only `ovc_session` cookie. Keep and send that cookie for protected requests. The API expects same-origin JSON for writes. An unauthenticated request to a protected route returns 401; a signed-in account without the required permission receives 403. `GET /branding` and login are public.

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | `GET /appointments/:appointmentId/visit`, `PUT /appointments/:appointmentId/visit/note` |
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
