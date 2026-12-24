# Backups and recovery

Open **Backups & Recovery** in the staff sidebar. With `compliance.read`, review recent backups and drills, live record counts, the recovery hold, and the measured recovery-point and recovery-time objectives. With `compliance.manage`, use **Run Backup Now** or **Run Measured Recovery Drill**. Both actions are audited and use the same configuration as the command line. A longer drill can outlast proxy timeouts; run it from the CLI instead.

## Back up and test a restore

Use `npm run db:backup` for a PostgreSQL custom-format logical dump and paired manifest. The manifest records the snapshot time, database version, WAL LSN, size, SHA-256 digest, and attachment count and bytes. Keep the dump and manifest together in restricted, encrypted storage. Clinical attachment contents are in PostgreSQL. Schedule backups externally and use separate physical base backups and WAL archiving for point-in-time recovery (PITR).

Use `npm run db:restore -- FILE.dump --target-database NAME` for a verified restore to a private target, or `npm run db:recovery-drill` to take a fresh backup, restore it into an isolated database, check it, and remove the scratch database. Follow the [operator runbook](Admin-Deployment#backups-and-upgrades) for storage, compatible PostgreSQL tools, credentials, a scratch target, and reconciliation. Do not connect the scratch copy to live providers.

## Interpret results

- **RPO** measures the age of the backup snapshot at the simulated outage (target: 15 minutes or less).
- **RTO** measures the time from the simulated outage through restore and verification (target: four hours or less).
- **Data loss** estimates missing or older rows at the simulated outage in the checked tables. The drill also tests chart, audit, billing, attachment, and duplicate-prevention integrity. It passes only if all five checks and both time objectives pass.

The logical drill is not a PITR exercise or proof that production recovery meets its targets. Rehearse WAL replay and promotion separately with realistic data volumes.

## Reconcile before reopening

A restored database starts on recovery hold. The API blocks most writes; the reminder worker and outbound webhook dispatcher pause, and database checks prevent new invoices, payments, deposits, and refunds. Reconcile against provider logs and payment records before releasing the hold. Leave delivery workers, public ingress, and live processors disconnected until an authorized operator signs off; never release the hold on an abandoned drill copy.

Staff who already enrolled can sign in with their authenticator or a restored, unused recovery code while the hold is active. Keep the same MFA encryption key for restores. MFA enrollment, recovery-code regeneration, and administrator resets are blocked until the hold is released, so make sure a recovery operator can sign in with the restored credentials.

See the [backup and recovery API](API#backup-and-recovery).
