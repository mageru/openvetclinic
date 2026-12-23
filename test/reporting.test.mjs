import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('daily, financial, operational and clinical reporting, CSV and scheduled delivery', { timeout: 30000 }, async () => {
  const baseUrl = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: baseUrl.href });
  const dbName = 'ovc_reporting_' + randomBytes(8).toString('hex');
  let db, server, workerPool;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    baseUrl.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 5);
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: baseUrl.href, PORT: port, HOST: '127.0.0.1',
      APPOINTMENT_MESSAGE_ORIGIN: origin, APPOINTMENT_MESSAGE_KEY: randomBytes(32).toString('hex') };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: baseUrl.href });
    await db.connect();
    await db.query(await readFile(new URL('reporting-fixture.sql', import.meta.url), 'utf8'));
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    async function request(path, { cookie, method = 'GET', body, status = 200 } = {}) {
      const res = await fetch(origin + '/api/v1/' + path, { method, headers: {
        ...(cookie ? { cookie } : {}), ...(body !== undefined || method === 'DELETE' ? { 'content-type': 'application/json' } : {}),
      }, body: body !== undefined ? JSON.stringify(body) : method === 'DELETE' ? '{}' : undefined });
      const raw = await res.text();
      assert.equal(res.status, status, `${method} ${path}: ${raw}\n${res.status === 500 ? logs : ''}`);
      return { res, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : raw };
    }
    const login = async name => {
      const { res } = await request('auth/login', { method: 'POST', body: {
        email: name + '@willowcreek.vet', password: 'demo1234',
      } });
      return res.headers.get('set-cookie').split(';')[0];
    };
    const [cookie, receptionist, manager] = await Promise.all(['admin', 'avery', 'manager'].map(login));
    const clinic = (await request('clinic', { cookie })).data;
    const today = clinic.today;
    const report = async kind => (await request('reports/' + kind, { cookie })).data;
    const rows = (report, section) => report.sections.find(item => item.title === section).rows;
    const csv = async kind => {
      const result = await request('reports/' + kind + '/export', { cookie });
      assert.match(result.res.headers.get('content-type'), /^text\/csv/);
      assert.match(result.res.headers.get('content-disposition'), new RegExp(`attachment; filename="${kind}-report-${today}\\.csv"`));
      return result.data;
    };

    await request('reports/daily', { status: 401 });
    await request('reports/financial', { cookie: receptionist, status: 403 });
    await request('reports/financial/export', { cookie: receptionist, status: 403 });
    await request('reports/daily/export', { cookie: receptionist, status: 403 });
    await request('reports/clinical', { cookie: receptionist, status: 403 });
    await request('reports/operational?from=2026-02-30', { cookie, status: 400 });
    await request('reports/operational?from=2026-02-02&to=2026-02-01', { cookie, status: 400 });
    const daily = await report('daily');
    assert.equal(daily.from, today);
    assert.deepEqual(rows(daily, 'Appointments & patients'), [
      { metric: 'Appointments', value: 5 }, { metric: 'No-shows', value: 1 }, { metric: 'Patients on site', value: 3 },
      { metric: 'Ready for checkout', value: 1 }, { metric: 'Checked out', value: 0 },
    ]);
    assert.deepEqual(rows(daily, 'Revenue'), [{ metric: 'Revenue', value: '5050' }]);
    assert.deepEqual(rows(daily, 'Work queue'), [{ metric: 'Overdue tasks', value: 0 }]);
    const frontDesk = (await request('reports/daily', { cookie: receptionist })).data;
    assert.ok(!frontDesk.sections.some(section => section.title === 'Revenue'));
    assert.match(await csv('daily'), /"Overdue tasks","Overdue tasks","0"/);

    const appointments = (await request('appointments?date=' + today, { cookie })).data;
    const checkout = appointments.find(row => row.status === 'ready_for_checkout');
    const catalog = (await request('catalog', { cookie })).data.find(row => row.code === 'EXAM');
    const path = 'appointments/' + checkout.id;
    const charge = (await request(path + '/charges', { cookie, method: 'POST', status: 201,
      body: { item_id: catalog.id, level: 'shelter', quantity: 1 },
    })).data;
    await request(path + '/checkout', { cookie, method: 'POST', status: 201, body: {
      version: checkout.version, acknowledge_unsigned: true, charge_ids: [charge.id], payments: [{ method: 'cash', amount_minor: 5850 }],
    } });
    await db.query(`UPDATE billing.catalog_item SET category='=HYPERLINK("x")' WHERE id=$1`, [catalog.id]);

    const finance = await report('financial');
    assert.deepEqual(rows(finance, 'Sales summary'), [{ invoice_count: 2, revenue: '10900', average: '6050', discount: '1150' }]);
    assert.deepEqual(rows(finance, 'Revenue by day'), [{ label: today, revenue: '10900' }]);
    assert.deepEqual(rows(finance, 'Revenue by category'), [
      { label: 'Diagnostics', revenue: '5500', discount: '500' },
      { label: 'Invoice credits (unallocated)', revenue: '-450', discount: '0' },
      { label: 'Preventive care', revenue: '5850', discount: '650' },
    ]);
    assert.deepEqual(rows(finance, 'Revenue by provider').map(row => row.revenue), ['5050', '5850']);
    assert.deepEqual(rows(finance, 'Payments by method'), [
      { method: 'cash', payments: '8100', deposits: '1000', refunds: '0', net: '9100' },
      { method: 'external card', payments: '1500', deposits: '0', refunds: '0', net: '1500' },
    ]);
    assert.deepEqual(rows(finance, 'Accounts receivable aging').map(row => row.balance), ['2000', '0', '0', '2500']);
    assert.match(await csv('financial'), /"Net revenue","-4\.50","USD"/);

    const operations = await report('operational');
    const { rows: [demoBooking] } = await db.query(`
      SELECT a.starts_at,t.occurred_at FROM scheduling.appointment a JOIN scheduling.transition t
        ON (a.tenant_id,a.location_id,a.id,t.version)=(t.tenant_id,t.location_id,t.appointment_id,1)
      WHERE a.reason='Vaccination visit'`);
    const demoLeadHours = (demoBooking.starts_at - demoBooking.occurred_at) / 3600000;
    const expectedLead = demoLeadHours < 0 ? 12 : Math.round((12 + demoLeadHours) * 5) / 10;
    assert.deepEqual(rows(operations, 'Appointment outcomes'), [{ lead_hours: expectedLead, no_shows: 1, outcomes: 4, rate: 25 }]);
    assert.deepEqual(rows(operations, 'Provider utilization').find(row => row.provider === 'Dr. Maya Chen'),
      { provider: 'Dr. Maya Chen', available: 590, booked: 60, utilization: 10.2 });
    assert.deepEqual(rows(operations, 'Clients & patients'), [{ new_clients: 2, returning_clients: 1, active_patients: 3 }]);
    assert.match(await csv('operational'), /"No-show rate","25","%"/);

    await db.query(`UPDATE scheduling.appointment a SET technician_id=s.id
      FROM identity.staff s WHERE (a.tenant_id,a.location_id)=(s.tenant_id,s.location_id)
        AND a.reason='Annual wellness exam' AND s.email='jamie@willowcreek.vet'`);
    assert.deepEqual(rows(await report('operational'), 'Provider utilization').find(row => row.provider === 'Jamie Rivera'),
      { provider: 'Jamie Rivera', available: 600, booked: 30, utilization: 5 });

    const wellness = appointments.find(row => row.reason === 'Annual wellness exam');
    await request('staff-shifts', { cookie, method: 'POST', status: 201, body: {
      staff_id: wellness.provider_id, shift_date: today, start_time: '18:00', end_time: '20:00', kind: 'on_call',
    } });
    await request('appointments', { cookie, method: 'POST', status: 201, body: {
      patient_id: wellness.patient_id, provider_id: wellness.provider_id, type_id: 'wellness',
      date: today, time: '18:15', reason: 'On-call wellness booking',
    } });
    assert.deepEqual(rows(await report('operational'), 'Provider utilization').find(row => row.provider === 'Dr. Maya Chen'),
      { provider: 'Dr. Maya Chen', available: 710, booked: 90, utilization: 12.7 });

    assert.deepEqual(rows(await report('clinical'), 'Reminder response'), [{ sent: 1, responses: 0, rate: 0 }]);
    const { rows: [reminder] } = await db.query(`SELECT id,appointment_id,appointment_start FROM scheduling.reminder WHERE channel='email'`);
    await db.query("UPDATE scheduling.appointment SET status='booked' WHERE id=$1", [reminder.appointment_id]);
    const { appointmentMessageLinks } = await import('../dist/server/appointment-message-links.js');
    const link = appointmentMessageLinks(env)('manage', reminder.id, reminder.appointment_start.getTime(), null);
    for (let i = 0; i < 2; i++) {
      const response = await fetch(link, { method: 'POST', body: new URLSearchParams({ action: 'confirm' }) });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Appointment confirmed/);
    }
    const clinical = await report('clinical');
    assert.deepEqual(rows(clinical, 'Reminder response'), [{ sent: 1, responses: 1, rate: 100 }]);
    assert.deepEqual(rows(clinical, 'Compliance summary'), [{ metric: 'Records unsigned > 24h', value: 1 }]);
    assert.deepEqual(rows(clinical, 'Vaccine compliance'), [{ up_to_date: 1, overdue: 0, unknown: 0, rate: 100 }]);
    assert.deepEqual(rows(clinical, 'Controlled-drug totals'), [
      { metric: 'Received', value: 0 }, { metric: 'Dispensed', value: 0 },
      { metric: 'Wasted', value: 0 }, { metric: 'Open discrepancies', value: 0 },
    ]);
    assert.deepEqual(rows(clinical, 'Controlled-drug quantities'), []);
    assert.equal(rows(clinical, 'Records unsigned > 24h').length, 1);
    const clinicalCsv = await csv('clinical');
    assert.match(clinicalCsv, /"Vaccine compliance","1","Compliance rate","100","%"/);
    assert.match(clinicalCsv, /"Controlled-drug totals","Open discrepancies","Open discrepancies","0"/);
    assert.match(clinicalCsv, /"Appointment ID","[\da-f-]{36}"/);

    await db.query('DELETE FROM reporting.reminder_response WHERE appointment_id=$1', [reminder.appointment_id]);
    assert.deepEqual(rows(await report('clinical'), 'Reminder response'), [{ sent: 1, responses: 1, rate: 100 }]);
    const { rows: [booking] } = await db.query(`
      SELECT a.version,(a.starts_at AT TIME ZONE l.time_zone)::date::text AS date
      FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
      WHERE a.id=$1`, [reminder.appointment_id]);
    await request('appointments/' + reminder.appointment_id, {
      cookie, method: 'PATCH', body: { ...booking, time: '13:00', override_reason: 'Reschedule reminder regression' },
    });
    assert.deepEqual(rows(await report('clinical'), 'Reminder response'), [{ sent: 1, responses: 1, rate: 100 }]);

    await request('reports/schedules/financial', { method: 'PUT', cookie: receptionist, body: { send_at: '08:00' }, status: 403 });
    await request('reports/schedules/clinical', { method: 'PUT', cookie, body: { send_at: '24:00' }, status: 400 });
    await request('reports/schedules/clinical', { method: 'PUT', cookie, body: { send_at: '08:00' } });
    await request('reports/schedules/financial', { method: 'PUT', cookie: manager, body: { send_at: '08:00' } });
    assert.deepEqual((await request('reports/schedules', { cookie })).data.map(row => row.kind), ['clinical']);
    await db.query(`INSERT INTO identity.staff_permission_grant (tenant_id,location_id,staff_id,permission,effect)
      SELECT tenant_id,location_id,id,'reports.financial','revoke' FROM identity.staff WHERE role='manager'`);
    await db.query(`UPDATE reporting.subscription SET send_at='00:00', next_on=$1`, [today]);
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = baseUrl.href;
    ({ pool: workerPool } = await import('../dist/server/db.js'));
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    const { deliverNextReport } = await import('../dist/server/report-worker.js');
    const sent = [];
    const deliver = () => deliverNextReport(async message => { sent.push(message); });
    assert.deepEqual(await Promise.all([deliver(), deliver()]), [true, true]);
    assert.equal(await deliver(), false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'admin@willowcreek.vet');
    assert.match(sent[0].csv, /"Controlled-drug totals","Open discrepancies","Open discrepancies","0"/);
    assert.doesNotMatch(sent[0].csv, /"Appointment ID"/);
    assert.deepEqual((await db.query(`SELECT kind,last_status FROM reporting.subscription ORDER BY kind`)).rows, [
      { kind: 'clinical', last_status: 'sent' }, { kind: 'financial', last_status: 'skipped' },
    ]);
    await request('reports/schedules/clinical', { method: 'DELETE', cookie });
    assert.deepEqual((await request('reports/schedules', { cookie })).data, []);
    assert.deepEqual((await db.query(`SELECT action,count(*)::int FROM audit.event
      WHERE action LIKE 'report.%' GROUP BY action ORDER BY action`)).rows.map(row => row.action),
    ['report.email_sent', 'report.email_skipped', 'report.exported', 'report.schedule_removed', 'report.schedule_saved', 'report.viewed']);
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await workerPool?.end();
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
