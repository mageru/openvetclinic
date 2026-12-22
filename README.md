# OpenVetClinic

OpenVetClinic is a browser-based practice workspace for a single veterinary clinic. This demo takes one patient from booking to checkout.

## Try the demo

Install Node.js 22.12+ and Docker with Compose v2. From the project root:

```sh
npm ci && npm run demo
```

Open [http://localhost:3000](http://localhost:3000). The command starts PostgreSQL 17 on loopback port 55432, applies migrations, seeds Willow Creek Veterinary (including appointments for the current clinic-local day), builds the React app, and serves the SPA and NestJS API on port 3000. Existing demo records stay in the Compose volume. `Ctrl+C` stops the web/API process; `docker compose stop` stops the database without deleting records.

Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the complete workflow, or select another demo account to see its role permissions.

1. Open **Clients & pets**, add or find a client, and add or update their pet.
2. Use **Book** on the pet or **Book appointment** on the schedule. Choose an unoccupied clinic-local time.
3. On the **Status board**, check the patient in, open **Visit notes**, and save or sign a SOAP note.
4. Open **Estimate** from an appointment to build an itemized range from the price catalog. Save it, then record the client's approval on that version.
5. Move the patient through **In care** to **Ready to pay**, then open **Checkout**. Record completed catalog items (including items from the approved estimate), review any variance, and record a payment already received. The receipt shows the frozen amounts and adjustments.

The demo sign-in is `admin@willowcreek.vet` / `demo1234`. Use **Price catalog** to manage items and effective-dated fees, or open **End-of-day reconciliation** from the catalog.

The REST API is under `/api/v1`; the route reference is at [http://localhost:3000/api/docs](http://localhost:3000/api/docs).

When upgrading a demo database with duplicate microchips, the migration clears the disputed number from every affected active record without choosing an owner. The original values and patient IDs are retained in `registry.microchip_review`. Verify the chip against the patient before re-entering it.

## Tests

```sh
docker compose up -d --wait
npm run build
npm test
```

The integration tests use temporary PostgreSQL databases and start isolated APIs on ports 3001 and 3002. The default Compose database user can create databases; if overriding `DATABASE_URL`, use a disposable test server and a role with that permission. `TEST_PORT` overrides the first port; the second is one higher. Run `npm run db:migrate` separately to apply migrations without seeding.

## Scope and safety

**Demo only.** The app is bound to loopback by default. Staff sign in with an email and password, and permissions are enforced by role. The seeded accounts use a shared demo password, so use fictional data and do not expose the app to an untrusted network. Authorized staff record client approval in-clinic, not through a client portal. The payment screen records cash, check, or a payment already completed on an external card terminal; it does not collect card data or move money.

This demo includes client/pet records and search, single-patient booking and rescheduling with overlap checks, a day schedule and live status board with drag-and-drop, versioned SOAP notes with weight and signing, staff management, and clinic branding. Billing includes versioned estimates, catalog-backed charges, invoicing and full payment, and basic reconciliation. Staff record completed work directly; prescriptions, order fulfillment, and inventory integrations are not implemented. Other P0 features, including provider shifts, room scheduling, multi-patient bookings, complete charts/vitals, offline workflows, addenda, invoice deposits, split payments, refunds, OIDC, audit export, worker jobs, reminders, and external service integrations, remain future work.

## Documentation

| Document | Purpose |
|---|---|
| [GitHub Wiki](https://github.com/mageru/openvetclinic/wiki) · [Source pages](docs/wiki/Home.md) | Current user and developer guides |
| [Product requirements](documentation/requirements.md) | Draft v0.3 requirements and release priorities |
| [Architecture proposal](documentation/architecture.md) | System boundaries, data model, deployment, and trade-offs |

**Implemented stack:** TypeScript, React + Vite, NestJS on Node.js, PostgreSQL, and server-sent events backed by PostgreSQL LISTEN/NOTIFY.

## License

TBD
