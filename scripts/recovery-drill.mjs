import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { RecoveryError, backup, cli, databaseUrl, defaultScope, inSnapshot, main, scratchUrl, sourceUrl, targets, usingClient, withOperations } from './backup.mjs';
import { dropTarget, restoreToTarget } from './restore.mjs';

const tables = {
  charts: ['clinical.visit', 'clinical.note'],
  audit: ['audit.event'],
  billing: ['billing.invoice', 'billing.payment'],
  attachments: ['clinical.attachment'],
};
const amounts = {
  'billing.invoice': 'total_minor',
  'billing.payment': 'amount_minor',
  'clinical.attachment': 'size_bytes',
};

async function* tableRows(db, table) {
  await db.query(`DECLARE drill_rows NO SCROLL CURSOR FOR SELECT (tenant_id::text || location_id::text || ${table === 'clinical.note' ? 'visit_id' : 'id'}::text)
    COLLATE "C" AS key, encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest,
    ${amounts[table] ?? '0'} AS amount FROM ${table} t ORDER BY 1`);
  try {
    while (true) {
      const { rows } = await db.query('FETCH FORWARD 512 FROM drill_rows');
      yield* rows;
      if (rows.length < 512) break;
    }
  } finally {
    await db.query('CLOSE drill_rows');
  }
}

async function snapshotStats(db, table, atOutage) {
  const hash = createHash('sha256');
  let count = 0, total = 0n, missing = 0, changed = 0, extra = 0;
  const live = atOutage && tableRows(atOutage, table);
  let expected = await live?.next();
  try {
    for await (const row of tableRows(db, table)) {
      hash.update(row.key + row.digest);
      count++;
      total += BigInt(row.amount);
      if (live) {
        while (!expected.done && expected.value.key < row.key) {
          missing++;
          expected = await live.next();
        }
        if (!expected.done && expected.value.key === row.key) {
          if (expected.value.digest !== row.digest) changed++;
          expected = await live.next();
        } else extra++;
      }
    }
    while (live && !expected.done) {
      missing++;
      expected = await live.next();
    }
  } finally { await live?.return(); }
  return { snapshot: { count, total: String(total), sha256: hash.digest('hex') }, loss: { missing, changed, extra } };
}

async function baseline(db) {
  const result = {};
  for (const table of Object.values(tables).flat()) result[table] = (await snapshotStats(db, table)).snapshot;
  return result;
}

async function verifyDuplicatePrevention(db) {
  await db.query('BEGIN');
  try {
    const { rows: [row] } = await db.query(`SELECT
      EXISTS(SELECT FROM ops.recovery_fence WHERE released_at IS NULL) AS fence,
      NOT EXISTS(SELECT FROM scheduling.reminder WHERE status='sending' OR (status='queued' AND
        (attempts > 0 OR scheduled_at <= (SELECT activated_at FROM ops.recovery_fence WHERE singleton)))) AS appointment_queue_clear,
      NOT EXISTS(SELECT FROM scheduling.recall_delivery WHERE status IN ('queued','failed')) AS recall_queue_clear`);
    const billing = {};
    for (const table of ['invoice', 'payment', 'deposit', 'refund']) {
      await db.query('SAVEPOINT billing_probe');
      try {
        await db.query('INSERT INTO billing.' + table + ' DEFAULT VALUES');
        billing[table] = false;
      } catch (error) {
        billing[table] = error.code === '55000' && error.message === 'Billing is paused until recovery reconciliation is complete';
      } finally { await db.query('ROLLBACK TO SAVEPOINT billing_probe'); }
    }
    return { ...row, blocked_billing: billing, ok: Object.values(row).every(Boolean) && Object.values(billing).every(Boolean) };
  } finally { await db.query('ROLLBACK'); }
}

export function runDrill(options = {}) {
  const connection = options.connection ?? sourceUrl();
  const scope = options.scope ?? defaultScope;
  return withOperations(connection, async db => {
    const name = 'ovc_drill_' + Date.now() + '_' + randomBytes(4).toString('hex');
    const { rows: [drill] } = await db.query(`INSERT INTO ops.recovery_drill (tenant_id,location_id,status,target_database,triggered_by)
      VALUES ($1,$2,'running',$3,$4) RETURNING id`, [...scope, name, options.actor ?? null]);
    let backupId = null, rpo = null, rto = null, dataLoss = null, report = {}, notes = '', restored = false, started;
    let adminConnection;
    const key = [...scope, drill.id];
    try {
      adminConnection = databaseUrl(scratchUrl(connection), 'postgres');
      let expected;
      const result = await backup(db, { ...options, connection, scope }, async source => { expected = await baseline(source); });
      backupId = result.row.id;
      if (!result.manifest) throw new RecoveryError('Drill backup failed: ' + result.row.notes);
      await inSnapshot(db, async () => {
        started = performance.now();
        const { rows: [outage] } = await db.query(`SELECT clock_timestamp() AS simulated_outage_at,
          GREATEST(0,ceil(EXTRACT(epoch FROM clock_timestamp()-$1::timestamptz)))::int AS rpo`, [result.manifest.snapshot_at]);
        rpo = outage.rpo;
        report = { snapshot_at: result.manifest.snapshot_at, simulated_outage_at: outage.simulated_outage_at };
        const restoredConnection = await restoreToTarget({ adminConnection, name, dump: result.row.backup_path });
        restored = true;
        await usingClient(restoredConnection, async target => {
          await inSnapshot(target, async () => {
            dataLoss = 0;
            for (const [group, groupTables] of Object.entries(tables)) {
              const checks = {};
              for (const table of groupTables) {
                const { snapshot, loss } = await snapshotStats(target, table, db);
                dataLoss += loss.missing + loss.changed;
                const prior = expected[table];
                checks[table] = { backup: prior, restored: snapshot, since_snapshot: loss,
                  ok: prior.count === snapshot.count && prior.total === snapshot.total && prior.sha256 === snapshot.sha256 };
              }
              report[group] = { ok: Object.values(checks).every(check => check.ok), tables: checks };
            }
          });
          report.duplicate_prevention = await verifyDuplicatePrevention(target);
        });
        rto = Math.ceil(performance.now() - started);
      });
    } catch (error) {
      if (started !== undefined) rto = Math.ceil(performance.now() - started);
      notes = error instanceof RecoveryError ? error.message : 'Drill could not complete restore or integrity verification.';
    } finally {
      if (restored) {
        try { await dropTarget(adminConnection, name); }
        catch { notes = 'Could not drop the isolated drill database; operator cleanup is required.'; }
      }
    }
    const integrity = [...Object.keys(tables), 'duplicate_prevention'].map(group => report[group]?.ok === true);
    const passed = !notes && integrity.every(Boolean) && rpo !== null && rpo <= targets.rpo_target_seconds &&
      rto !== null && rto <= targets.rto_target_seconds * 1000;
    if (!passed && !notes) notes = 'One or more recovery objectives or integrity checks did not pass.';
    const { rows: [row] } = await db.query(`UPDATE ops.recovery_drill SET backup_run_id=$4,status=$5,
      measured_rpo_seconds=$6,measured_rto_ms=$7,data_loss_rows=$8,chart_integrity_ok=$9,audit_integrity_ok=$10,
      billing_integrity_ok=$11,attachments_integrity_ok=$12,duplicate_prevention_ok=$13,integrity_report=$14,
      notes=$15,completed_at=clock_timestamp() WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
    [...key, backupId, passed ? 'passed' : 'failed', rpo, rto, dataLoss, ...integrity, report, notes]);
    return row;
  });
}

if (main(import.meta.url)) await cli(async () => {
  const { values } = parseArgs({ options: { 'out-dir': { type: 'string' } } });
  const row = await runDrill({ outDir: values['out-dir'] });
  console.log(`Recovery drill ${row.status}: ${row.id}
RPO: ${row.measured_rpo_seconds ?? 'not measured'} s (target ≤ ${row.rpo_target_seconds} s)
RTO: ${row.measured_rto_ms ?? 'not measured'} ms (target ≤ ${row.rto_target_seconds * 1000} ms)
Rows missing or older than simulated outage: ${row.data_loss_rows ?? 'not measured'}
Integrity: charts=${row.chart_integrity_ok}, audit=${row.audit_integrity_ok}, billing=${row.billing_integrity_ok}, attachments=${row.attachments_integrity_ok}, duplicate prevention=${row.duplicate_prevention_ok}`);
  if (row.status !== 'passed') throw new RecoveryError(row.notes);
});
