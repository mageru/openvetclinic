# OpenVetClinic

OpenVetClinic is a browser-based practice workspace for a single veterinary clinic. This demo takes one patient from booking to checkout.

## Try the demo

Install Node.js 22.12+ and Docker with Compose v2. From the project root:

```sh
npm ci && npm run demo
```

Open [http://localhost:3000](http://localhost:3000). The command starts PostgreSQL 17 on loopback port 55432, applies migrations, seeds Willow Creek Veterinary (including appointments for the current clinic-local day), builds the React app, and serves the SPA and NestJS API on port 3000. Existing demo records stay in the Compose volume. `Ctrl+C` stops the web/API process; `docker compose stop` stops the database without deleting records.

1. Open **Clients & pets**, add or find a client, and add or update their pet.
2. Use **Book** on the pet or **Book appointment** on the schedule. Choose an unoccupied clinic-local time.
3. On the **Status board**, check the patient in, open **Visit notes**, and save or sign a SOAP note.
4. Move the patient through **In care** to **Ready to pay**, then open **Checkout**. Add invoice lines, record a payment already received, and review the receipt.

The REST API is under `/api/v1`; the route reference is at [http://localhost:3000/api/docs](http://localhost:3000/api/docs).

When upgrading a demo database with duplicate microchips, the migration clears the disputed number from every affected active record without choosing an owner. The original values and patient IDs are retained in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Tests

```sh
docker compose up -d --wait
npm run build
npm test
```

The integration test uses a temporary PostgreSQL database and starts an isolated API on port 3001. The default Compose database user can create databases; if overriding `DATABASE_URL`, use a disposable test server and a role with that permission. `TEST_PORT` overrides 3001. Run `npm run db:migrate` separately to apply migrations without seeding.

## Scope and safety

**Demo only.** The app is bound to loopback by default and uses a fixed demo staff actor instead of authentication. Use fictional data and do not expose it to an untrusted network. The payment screen records cash, check, or a payment already completed on an external card terminal; it does not collect card data or move money.

This slice includes client/pet records and search, single-patient booking with overlap checks and a day schedule, live status updates, a versioned SOAP draft with weight and signing, and atomic invoicing and full payment. It does not implement the full P0 release: provider shifts, rooms, multi-patient bookings, calendar rescheduling, complete charts/vitals, autosave/offline workflows, addenda, prescriptions/stock, tax/deposits/splits/refunds, reconciliation, OIDC/RBAC, audit export, worker jobs, reminders or external service integrations remain future work.

| Document | Purpose |
|---|---|
| [Product requirements](documentation/requirements.md) | Draft v0.3 requirements and release priorities |
| [Architecture proposal](documentation/architecture.md) | System boundaries, data model, deployment, and trade-offs |

**Implemented stack:** TypeScript, React + Vite, NestJS on Node.js, PostgreSQL, and server-sent events backed by PostgreSQL LISTEN/NOTIFY.

## License

TBD
