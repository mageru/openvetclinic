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

Both report reads accept optional `from` and `to` query parameters in `YYYY-MM-DD`. Bounds are inclusive in clinic time, default to today if neither is supplied, and use a single day if only one bound is supplied. Ranges over 366 days or with reversed bounds return 400. `daily` accepts only a single day and omits the live on-site count for dates other than today. Financial receivables aging and clinical unsigned records still report current state. Schedule writes do not take a date range; see [Reports](Reports#schedule-a-daily-email) for which day is emailed.

## Other route groups

| Area | Routes |
| --- | --- |
| Session | `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST /auth/password` |
| Registry | `GET /clients?q=...`, `POST /clients`, `PUT /clients/:clientId`, `POST /clients/:clientId/patients`, `PUT /clients/:clientId/patients/:patientId` |
| Clinic and scheduling | `GET /clinic`, `GET /appointments?date=YYYY-MM-DD`, `POST /appointments`, `GET /appointments/:appointmentId`, `PATCH /appointments/:appointmentId`, `POST /appointments/:appointmentId/status` |
| Board | `GET /board` for the snapshot, `GET /board/events` for server-sent events |
| Clinical | `GET /appointments/:appointmentId/visit`, `PUT /appointments/:appointmentId/visit/note` |
| Checkout | `GET /appointments/:appointmentId/checkout`, `POST /appointments/:appointmentId/checkout` |
| Administration | `GET /staff`, `POST /staff`, `PUT /staff/:staffId`, `GET /branding`, `PUT /branding` |

Use the current appointment or note version for updates that require it. After a 409 conflict, reload the relevant record before retrying so you don't overwrite someone else's work. See [Roles and permissions](Roles-and-Permissions) for the capabilities behind these routes.
