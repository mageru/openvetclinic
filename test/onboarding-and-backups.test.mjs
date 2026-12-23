import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { databaseUrl, defaultDatabaseUrl, sha256, usingClient } from '../scripts/backup.mjs';
import { restoreToTarget, verifiedDump } from '../scripts/restore.mjs';

test('onboarding completion and backup recovery evidence', { timeout: 90000 }, async t => {
  const url = process.env.DATABASE_URL ?? defaultDatabaseUrl;
  const admin = new pg.Client({ connectionString: url });
  const name = 'ovc_onboarding_' + randomBytes(8).toString('hex');
  const restoredName = name + '_restored';
  const directory = await mkdtemp(join(tmpdir(), 'ovc-onboarding-'));
  const port = Number(process.env.TEST_PORT ?? 3001) + 90;
  const env = { ...process.env, DATABASE_URL: databaseUrl(url, name), HOST: '127.0.0.1',
    PORT: String(port), OVC_BACKUP_DIR: directory, OVC_RECOVERY_TARGET_URL: url };
  let server, db;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + name);
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: env.DATABASE_URL });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs += chunk; });
    for (let i = 0; i < 300 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    function request(cookie, path, method = 'GET', body) {
      return fetch(`http://127.0.0.1:${port}/api/v1/${path}`, { method,
        headers: { cookie, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    }
    async function call(cookie, path, expected = 200, method, body) {
      const response = await request(cookie, path, method, body);
      const result = await response.json();
      assert.equal(response.status, expected, `${method ?? 'GET'} ${path}: ${JSON.stringify(result)}${response.status >= 500 ? logs.slice(-1500) : ''}`);
      return result;
    }
    async function login(staff) {
      const response = await request('', 'auth/login', 'POST', { email: staff + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return { cookie: response.headers.get('set-cookie').split(';')[0], user: (await response.json()).user };
    }
    const [reception, vet, adminUser, manager] = await Promise.all(['avery', 'maya', 'admin', 'manager'].map(login));

    await t.test('role tour access, completion, team tracking, and replay', async () => {
      const listing = 'onboarding/tours';
      const team = 'onboarding/team-progress';
      const id = 'receptionist-front-desk';
      const progress = listing + '/' + id + '/progress';
      await call('', listing, 401);
      await call(reception.cookie, team, 403);
      const all = await call(adminUser.cookie, listing);
      assert.deepEqual(new Set(all.tours.map(tour => tour.role)),
        new Set(['receptionist', 'veterinarian', 'technician', 'manager', 'admin', 'kennel', 'accounting']));
      const adminTour = 'admin-practice-administration';
      const managerTours = (await call(manager.cookie, listing)).tours;
      assert.equal(managerTours.some(tour => tour.id === adminTour), false);
      assert.ok(managerTours.some(tour => tour.role === 'manager'));
      await call(manager.cookie, listing + '/' + adminTour + '/reset', 404, 'POST');
      await call(adminUser.cookie, 'staff/' + manager.user.id + '/grants', 200, 'PUT', {
        grants: [{ permission: 'audit.read', effect: 'grant' }],
      });
      assert.equal((await call(manager.cookie, listing)).tours.length, 7);
      const data = await call(reception.cookie, listing);
      assert.deepEqual(data.progress, []);
      assert.deepEqual(data.tours.map(tour => tour.id), [id]);
      assert.ok(data.tours[0].minutes <= 30);
      assert.deepEqual(data.tours[0].steps.map(step => step.page), ['overview', 'schedule', 'board', 'clients', 'checkout']);
      await call(adminUser.cookie, 'staff/' + reception.user.id + '/grants', 200, 'PUT', {
        grants: [{ permission: 'appointments.book', effect: 'revoke' }],
      });
      assert.deepEqual((await call(reception.cookie, listing)).tours.map(tour => tour.id), [id]);
      assert.equal(data.contextual_help.checkout.recommendedTour, id);
      const update = (index, completed, status = 'in_progress') => ({ status, current_step_index: index, completed_steps: completed });
      await call(vet.cookie, progress, 404, 'PUT', update(0, []));
      await call(reception.cookie, progress, 400, 'PUT', update(3, []));
      await call(reception.cookie, progress, 400, 'PUT', update(4, [0], 'completed'));
      await call(reception.cookie, progress, 400, 'PUT', update(2, [0, 0]));
      const first = await call(reception.cookie, progress, 200, 'PUT', update(1, [0]));
      assert.equal(first.completed_at, null);
      assert.equal((await call(reception.cookie, listing)).progress[0].current_step_index, 1);
      await call(reception.cookie, progress, 200, 'PUT', update(1, [0], 'dismissed'));
      assert.equal((await call(reception.cookie, listing)).progress[0].status, 'dismissed');
      for (let index = 2; index <= 4; index++) {
        await call(reception.cookie, progress, 200, 'PUT', update(index, Array.from({ length: index }, (_, i) => i)));
      }
      const complete = await call(reception.cookie, progress, 200, 'PUT', update(4, [0, 1, 2, 3, 4], 'completed'));
      assert.ok(complete.completed_at);
      const retried = await call(reception.cookie, progress, 200, 'PUT', update(4, [0, 1, 2, 3, 4], 'completed'));
      assert.equal(retried.completed_at, complete.completed_at);
      await call(reception.cookie, progress, 400, 'PUT', update(0, []));
      const { rows: [event] } = await db.query(`SELECT count(*)::int AS total FROM audit.event
        WHERE action='onboarding.tour.completed' AND subject_id=$1 AND metadata->>'tour_id'=$2`, [reception.user.id, id]);
      assert.equal(event.total, 1);
      const summary = await call(manager.cookie, team);
      assert.equal(summary.summary.completed_count, 1);
      assert.equal(new Date(summary.staff.find(s => s.id === reception.user.id).progress[0].completed_at).toISOString(), complete.completed_at);
      const replay = await call(reception.cookie, listing + '/' + id + '/reset', 200, 'POST');
      assert.equal(replay.status, 'in_progress');
      assert.equal(replay.current_step_index, 0);
      assert.deepEqual(replay.completed_steps, []);
      assert.equal(replay.completed_at, null);
      assert.equal((await call(manager.cookie, team)).summary.completed_count, 0);
    });

    await t.test('RBAC, backup manifest, real isolated restore, and measured integrity', async () => {
      const status = 'backups/status';
      await call('', status, 401);
      await call(reception.cookie, status, 403);
      await call(reception.cookie, 'backups/runs', 403, 'POST');
      await call(reception.cookie, 'backups/drills', 403, 'POST');
      await call(adminUser.cookie, 'staff/' + manager.user.id + '/grants', 200, 'PUT', {
        grants: [{ permission: 'compliance.manage', effect: 'revoke' }],
      });
      await call(manager.cookie, 'backups/drills', 403, 'POST');
      const initial = await call(manager.cookie, status);
      assert.equal(initial.latest_backup, null);
      assert.equal(initial.latest_drill, null);
      assert.equal(initial.recovery_hold, false);
      assert.equal(initial.rpo_target_seconds, 900);
      assert.equal(initial.rto_target_seconds, 14400);

      const { rows: [{ id: reminderId }] } = await db.query(`INSERT INTO scheduling.reminder
        (tenant_id,location_id,appointment_id,appointment_start,booking_version,message_revision,channel,kind,scheduled_at,next_attempt_at,template)
        SELECT tenant_id,location_id,id,starts_at,99,message_revision,'email','reminder',now(),now(),'Training reminder'
        FROM scheduling.appointment ORDER BY id LIMIT 1 RETURNING id`);
      const { rows: futureReminders } = await db.query(`INSERT INTO scheduling.reminder
        (tenant_id,location_id,appointment_id,appointment_start,booking_version,message_revision,channel,kind,scheduled_at,next_attempt_at,template,attempts)
        SELECT tenant_id,location_id,id,starts_at,100+v.attempts,message_revision,'email','reminder',
          now()+interval '1 day',now()+interval '1 day','Training reminder',v.attempts
        FROM (SELECT * FROM scheduling.appointment ORDER BY id LIMIT 1) a CROSS JOIN (VALUES (0),(1)) v(attempts)
        RETURNING id,attempts`);
      await db.query(`INSERT INTO clinical.attachment
        (tenant_id,location_id,patient_id,visit_id,category,title,file_name,mime_type,size_bytes,content_base64,uploaded_by,uploaded_by_name)
        SELECT tenant_id,location_id,patient_id,id,'other','Recovery fixture','fixture.pdf','application/pdf',3,'YWJj',$1,'Test Admin'
        FROM clinical.visit ORDER BY id LIMIT 1`, [adminUser.user.id]);
      const backup = await call(adminUser.cookie, 'backups/runs', 201, 'POST');
      assert.equal(backup.status, 'succeeded', backup.notes);
      assert.equal(backup.attachment_count, 1);
      assert.equal(backup.attachment_bytes, '3');
      assert.ok(backup.duration_ms > 0 && Number(backup.size_bytes) > 0);
      assert.equal(await sha256(backup.backup_path), backup.sha256);
      assert.equal(await verifiedDump(backup.backup_path), backup.backup_path);
      const manifest = JSON.parse(await readFile(backup.backup_path.replace(/\.dump$/, '.manifest.json'), 'utf8'));
      assert.equal(manifest.backup_run_id, backup.id);
      assert.match(manifest.wal_lsn, /^[0-9A-F]+\/[0-9A-F]+$/i);
      await assert.rejects(verifiedDump(join(directory, 'missing.dump')), /does not match/);
      await assert.rejects(restoreToTarget({ adminConnection: url, name, dump: backup.backup_path }), /already exists/);

      const restoredUrl = await restoreToTarget({ adminConnection: url, name: restoredName, dump: backup.backup_path });
      const restored = new pg.Client({ connectionString: restoredUrl });
      await restored.connect();
      try {
        assert.equal((await restored.query('SELECT status FROM scheduling.reminder WHERE id=$1', [reminderId])).rows[0].status, 'suppressed');
        const { rows: restoredReminders } = await restored.query('SELECT attempts,status FROM scheduling.reminder WHERE id=ANY($1::uuid[]) ORDER BY attempts',
          [futureReminders.map(row => row.id)]);
        assert.deepEqual(restoredReminders, [{ attempts: 0, status: 'queued' }, { attempts: 1, status: 'suppressed' }]);
        assert.equal((await restored.query("SELECT content_base64 FROM clinical.attachment WHERE title='Recovery fixture'")).rows[0].content_base64, 'YWJj');
        await assert.rejects(restored.query('INSERT INTO billing.payment DEFAULT VALUES'), { code: '55000' });
      } finally { await restored.end(); }

      const drill = await call(adminUser.cookie, 'backups/drills', 201, 'POST');
      assert.equal(drill.status, 'passed', drill.notes);
      assert.match(drill.target_database, /^ovc_drill_/);
      assert.ok(drill.measured_rpo_seconds >= 0 && drill.measured_rpo_seconds <= 900);
      assert.ok(drill.measured_rto_ms > 0 && drill.measured_rto_ms <= 14400000);
      assert.equal(drill.data_loss_rows, 0);
      for (const field of ['chart', 'audit', 'billing', 'attachments', 'duplicate_prevention']) {
        assert.equal(drill[field + '_ok'] ?? drill[field + '_integrity_ok'], true, field);
      }
      assert.equal(drill.integrity_report.attachments.tables['clinical.attachment'].restored.count, 1);
      assert.equal((await admin.query('SELECT FROM pg_database WHERE datname=$1', [drill.target_database])).rowCount, 0);
      assert.equal((await db.query('SELECT status FROM scheduling.reminder WHERE id=$1', [reminderId])).rows[0].status, 'queued');
      const current = await call(manager.cookie, status);
      assert.equal(current.latest_drill.id, drill.id);
      assert.equal(current.latest_backup.id, drill.backup_run_id);
      assert.equal(current.recent_backups.length, 2);
      assert.equal(current.counts.attachments, 1);
      assert.equal((await db.query("SELECT FROM audit.event WHERE action IN ('ops.backup.run','ops.recovery.drill')")).rowCount, 2);
    });

    await t.test('forced replacement preserves the previous database if the archive cannot be restored', async () => {
      const { latest_backup: backup } = await call(adminUser.cookie, 'backups/status');
      const targetUrl = databaseUrl(url, restoredName);
      const previous = new pg.Client({ connectionString: targetUrl });
      await previous.connect();
      try {
        await previous.query('CREATE TABLE previous_restore_marker (id integer)');
        const dump = join(directory, 'invalid.dump');
        const invalidArchive = Buffer.from('not a PostgreSQL archive');
        await writeFile(dump, invalidArchive);
        await writeFile(join(directory, 'invalid.manifest.json'), JSON.stringify({
          backup_file: 'invalid.dump', size_bytes: invalidArchive.length, sha256: await sha256(dump),
        }));
        await assert.rejects(restoreToTarget({ adminConnection: url, name: restoredName, dump, force: true }), /pg_restore failed/);
        await previous.query('SELECT FROM previous_restore_marker');
        assert.equal((await admin.query("SELECT FROM pg_database WHERE left(datname,length($1))=$1 AND strpos(datname,'_restore_stage_')>0",
          [restoredName.slice(0, 25)])).rowCount, 0);
      } finally { await previous.end(); }
      await restoreToTarget({ adminConnection: url, name: restoredName, dump: backup.backup_path, force: true });
      const replacement = new pg.Client({ connectionString: targetUrl });
      await replacement.connect();
      try {
        const { rows: [row] } = await replacement.query(`SELECT to_regclass('previous_restore_marker') AS old,
          EXISTS(SELECT FROM ops.recovery_fence WHERE released_at IS NULL) AS hold`);
        assert.deepEqual(row, { old: null, hold: true });
      } finally { await replacement.end(); }
    });

    await t.test('a recovered clinic is read-only until the operator releases the hold', async () => {
      await db.query("SELECT ops.activate_recovery_fence('Integration test')");
      assert.equal((await call(adminUser.cookie, 'backups/status')).recovery_hold, true);
      await call(adminUser.cookie, 'backups/runs', 503, 'POST');
      await call(reception.cookie, 'onboarding/tours/receptionist-front-desk/reset', 503, 'POST');
      await call(adminUser.cookie, 'recalls/postcards.csv', 503);
      await call(adminUser.cookie, 'RECALLS/POSTCARDS.CSV/', 503);
      await db.query('UPDATE ops.recovery_fence SET released_at=clock_timestamp()');
      assert.equal((await call(adminUser.cookie, 'backups/status')).recovery_hold, false);
      assert.equal((await request(adminUser.cookie, 'recalls/postcards.csv')).status, 200);
    });

    await t.test('an idle recovery connection can be disconnected without an uncaught error', async () => {
      await usingClient(env.DATABASE_URL, async client => {
        const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
        const disconnected = new Promise(resolve => client.once('end', resolve));
        await admin.query('SELECT pg_terminate_backend($1)', [pid]);
        await disconnected;
        await assert.rejects(client.query('SELECT 1'), /not queryable|closed/);
      });
    });
  } finally {
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + restoredName + ' WITH (FORCE)');
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
    await rm(directory, { recursive: true, force: true });
  }
});
