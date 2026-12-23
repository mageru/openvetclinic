import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('patient and visit communications, consent-checked owner updates, and signed pre-visit forms', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_comms_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let db;
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 43);
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: port,
      APPOINTMENT_MESSAGE_ORIGIN: origin, APPOINTMENT_MESSAGE_KEY: randomBytes(32).toString('hex'),
      REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '', TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_FROM_NUMBER: '' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 120 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    let cookie = '';
    async function call(path, status = 200, method = 'GET', body, session = cookie) {
      const response = await fetch(origin + '/api/v1/' + path, { method,
        headers: { cookie: session, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await response.json();
      assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs.slice(-4000) : ''));
      return path === 'auth/login' ? response.headers.get('set-cookie').split(';')[0] : data;
    }
    const login = name => call('auth/login', 200, 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
    cookie = await login('admin');
    const front = await login('avery');
    const clinic = await call('clinic');
    const owner = await call('clients', 201, 'POST', {
      name: 'Intake Owner', email: 'owner@example.test', phone: '+13125550187', reminder_email: true, reminder_sms: true,
    });
    const patient = await call('clients/' + owner.id + '/patients', 201, 'POST', { name: 'Maple', species: 'Dog' });
    const other = await call('clients/' + owner.id + '/patients', 201, 'POST', { name: 'Birch', species: 'Cat' });
    const { rows: [appt] } = await db.query(`INSERT INTO scheduling.appointment
      (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason)
      SELECT tenant_id,id,$1,$2,$3,'wellness',($4::date+time '03:00') AT TIME ZONE time_zone,
        ($4::date+time '03:30') AT TIME ZONE time_zone,'Observation' FROM identity.location
      RETURNING id,tenant_id,location_id,version`, [owner.id, patient.id, clinic.doctors[0].id, clinic.today]);
    const appointment = 'appointments/' + appt.id;
    const root = 'patients/' + patient.id;
    const comms = root + '/communications';
    const forms = appointment + '/intake-forms';
    const statusPath = appointment + '/status-updates';
    const context = [appt.tenant_id, appt.location_id];
    let visit;

    await t.test('logs all channels; rejects invalid input, other-patient associations and unauthorized reads', async () => {
      assert.deepEqual(await call(comms), []);
      await call(comms, 401, 'GET', undefined, '');
      await call(comms, 403, 'GET', undefined, front);
      await call(comms, 400, 'POST', { channel: 'call', body: '  ' });
      await call(comms + '?channel=fax', 400);
      await call('patients/' + other.id + '/communications', 404, 'POST', { channel: 'call', body: 'Wrong patient', appointment_id: appt.id });
      for (const channel of ['call', 'email', 'sms', 'in_person']) {
        const record = await call(comms, 201, 'POST', { channel, direction: 'inbound', subject: 'Owner contact',
          body: 'Recorded ' + channel, ...(channel === 'call' && { appointment_id: appt.id }) });
        assert.equal(record.delivery_status, 'logged');
        assert.equal(record.client_id, owner.id);
      }
      const calls = await call(comms + '?channel=call&appointmentId=' + appt.id);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body, 'Recorded call');
      const timeline = await call(root + '/chart/timeline?kind=communication');
      assert.ok(timeline.some(row => row.id === calls[0].id && row.detail === 'Recorded call'));
    });

    await t.test('creates private intake links; accepts one validated submission before check-in', async () => {
      assert.deepEqual(await call('intake-forms?appointmentId=' + appt.id), []);
      await call(forms, 400, 'POST', { form_type: 'new_client', expires_hours: 0 });
      const request = await call(forms, 201, 'POST', { form_type: 'history_questionnaire', expires_hours: 48 }, front);
      assert.equal(request.delivery_status, 'logged');
      assert.equal(new URL(request.link).origin, origin);
      const jsonHeaders = { accept: 'application/json' };
      const tampered = request.link.replace(/\.([A-Za-z0-9_-])([^.]*)$/, (_, first, rest) => '.' + (first === 'A' ? 'B' : 'A') + rest);
      const expired = request.link.replace(/\.\d{10}\./, '.1000000000.');
      assert.equal((await fetch(tampered, { headers: jsonHeaders })).status, 404);
      assert.equal((await fetch(expired, { headers: jsonHeaders })).status, 404);
      const html = await fetch(request.link);
      assert.equal(html.status, 200);
      assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
      const page = await html.text();
      assert.match(page, /<form method="post">/);
      assert.match(page, /For <strong>Maple<\/strong>/);
      assert.match(page, /Appointment: <time datetime="[^"]+">[^<]*3:00 AM<\/time> \(clinic time\)/);
      const metadata = await (await fetch(request.link, { headers: jsonHeaders })).json();
      assert.equal(metadata.form_type, 'history_questionnaire');
      assert.ok(metadata.fields.some(field => field.key === 'concerns' && field.required));
      assert.equal((await fetch(request.link, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' },
        body: new URLSearchParams({ submitted_by_name: 'Owner', concerns: 'Denied' }) })).status, 415);
      const invalid = await fetch(request.link, { method: 'POST', body: new URLSearchParams({ submitted_by_name: 'Owner' }) });
      assert.equal(invalid.status, 400);
      assert.match(await invalid.text(), /concerns is required/i);
      const history = '病史'.repeat(750);
      const answers = new URLSearchParams({ submitted_by_name: 'Taylor Owner', concerns: 'Limp after walks', medications: 'None',
        allergies: '過敏'.repeat(400), history });
      assert.ok(Buffer.byteLength(answers.toString()) > 16 * 1024);
      const submitted = await fetch(request.link, { method: 'POST', body: answers });
      assert.equal(submitted.status, 200);
      assert.match(await submitted.text(), /Intake form submitted/);
      assert.equal((await fetch(request.link, { method: 'POST', body: answers })).status, 404);
      const [saved] = await call('intake-forms?patientId=' + patient.id);
      assert.equal(saved.status, 'submitted');
      assert.equal(saved.visit_id, null);
      assert.equal(saved.responses.concerns, 'Limp after walks');
      assert.equal(saved.responses.history, history);
      const beforeVisit = (await call(root + '/chart/timeline?kind=note')).find(row => row.id === request.id);
      assert.equal(beforeVisit.appointment_id, null);
      assert.equal(beforeVisit.has_visit, false);
      assert.equal(beforeVisit.author, 'Taylor Owner');
      assert.match(beforeVisit.detail, /Limp after walks/);
      const [limited] = await call('intake-forms?appointmentId=' + appt.id, 200, 'GET', undefined, front);
      assert.equal(limited.responses, undefined);
      const reopened = await call(forms, 201, 'POST', { form_type: 'new_client', channel: 'email' });
      assert.equal(reopened.delivery_status, 'sent');
      await call('intake-forms/' + reopened.id + '/revoke', 201, 'POST');
      assert.equal((await fetch(reopened.link)).status, 404);
      const stale = await call(forms, 201, 'POST', { form_type: 'new_client', expires_hours: 1 });
      await db.query("UPDATE clinical.intake_form_requests SET expires_at=now()-interval '1 second' WHERE id=$1", [stale.id]);
      assert.equal((await fetch(stale.link)).status, 404);
      assert.equal((await call('intake-forms?appointmentId=' + appt.id)).find(row => row.id === stale.id).status, 'expired');
      const checked = await call(appointment + '/status', 200, 'POST', { status: 'checked_in', version: appt.version });
      assert.equal(checked.status, 'checked_in');
      const result = await call(appointment + '/visit');
      const [attached] = result.intake_forms;
      assert.equal(attached.id, request.id);
      visit = attached.visit_id;
      assert.match(visit, /^[0-9a-f-]{36}$/);
      assert.equal((await db.query('SELECT visit_id FROM clinical.intake_form_requests WHERE id=$1', [request.id])).rows[0].visit_id, visit);
      const afterVisit = (await call(root + '/chart/timeline?kind=note')).find(row => row.id === request.id);
      assert.equal(afterVisit.appointment_id, appt.id);
      assert.ok(afterVisit.detail.includes('Limp after walks'));
      const visitRows = await call(comms + '?visitId=' + visit + '&channel=call');
      assert.equal(visitRows.length, 1);
      assert.equal(visitRows[0].appointment_id, appt.id);
      await call(comms, 404, 'POST', { channel: 'call', body: 'No such visit', visit_id: randomUUID() });
      const linked = await call(comms, 201, 'POST', { channel: 'call', body: 'Visit follow-up', visit_id: visit });
      assert.equal(linked.visit_id, visit);
      assert.equal(linked.appointment_id, appt.id);

      const second = await call(forms, 201, 'POST', { form_type: 'new_client' });
      const submitJson = () => fetch(second.link, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submitted_by_name: 'Taylor Owner', phone: '+13125550187', address: '123 Willow Lane' }) });
      const results = await Promise.all([submitJson(), submitJson()]);
      assert.deepEqual(results.map(response => response.status).sort(), [201, 404]);
      assert.ok((await call('intake-forms?visitId=' + visit)).some(row =>
        row.id === second.id && row.status === 'submitted' && row.responses.address === '123 Willow Lane'));
    });

    await t.test('sends SMS/email from board and inpatient and blocks opt-outs and deceased patients', async () => {
      assert.deepEqual((await call(statusPath, 200, 'GET', undefined, front)).updates, []);
      const sent = await call(statusPath, 201, 'POST', { channel: 'sms', body: 'Maple is comfortable.' }, front);
      assert.equal(sent.category, 'status_update');
      assert.equal(sent.delivery_status, 'sent');
      assert.equal(sent.visit_id, visit);
      const { rows: [admission] } = await db.query(`INSERT INTO inpatient.admission
        (tenant_id,location_id,client_id,patient_id,appointment_id,kennel_id,ward,reason,attending_vet_id,admitted_by,expected_discharge_on)
        SELECT $1,$2,$3,$4,$5,k.id,'ICU','Observation',$6,$7,current_date+1
        FROM boarding.kennel k WHERE (k.tenant_id,k.location_id,k.code)=($1,$2,'K-1') RETURNING id`,
      [...context, owner.id, patient.id, appt.id, clinic.doctors[0].id, sent.created_by]);
      const inpatient = 'inpatient/admissions/' + admission.id + '/status-updates';
      await call(inpatient, 403, 'GET', undefined, front);
      await call(inpatient, 403, 'POST', { channel: 'email', body: 'Not authorized' }, front);
      assert.deepEqual((await call(inpatient)).updates, []);
      const emailed = await call(inpatient, 201, 'POST', { channel: 'email', body: 'Maple is ready for pickup.' });
      assert.equal(emailed.inpatient_admission_id, admission.id);
      assert.equal(emailed.delivery_status, 'sent');
      assert.equal((await call(inpatient)).updates[0].id, emailed.id);
      assert.deepEqual((await call(statusPath, 200, 'GET', undefined, front)).updates.map(row => row.id), [sent.id]);

      await db.query('INSERT INTO scheduling.sms_opt_out (tenant_id,phone) VALUES ($1,$2)', [appt.tenant_id, '+13125550187']);
      const smsBlocked = await call(statusPath, 409, 'POST', { channel: 'sms', body: 'Do not send' });
      assert.match(smsBlocked.message, /opted out/);
      await call(forms, 409, 'POST', { form_type: 'new_client', channel: 'sms' });
      await db.query('UPDATE registry.client SET reminder_email=false WHERE id=$1', [owner.id]);
      assert.match((await call(inpatient)).blocked.email, /consent/);
      await call(inpatient, 409, 'POST', { channel: 'email', body: 'Do not send' });
      await db.query("UPDATE registry.patient SET status='deceased',deceased=true,deceased_on=current_date WHERE id=$1", [patient.id]);
      const blocked = await call(statusPath, 409, 'POST', { channel: 'email', body: 'Do not send' });
      assert.match(blocked.message, /deceased/);
      await call(forms, 409, 'POST', { form_type: 'new_client' });
      assert.deepEqual((await call(statusPath)).updates.map(row => row.id), [sent.id]);
      const { rows } = await db.query("SELECT action FROM audit.event WHERE action IN ('communication.status_update','intake.submitted')");
      assert.equal(rows.filter(row => row.action === 'communication.status_update').length, 2);
      assert.equal(rows.filter(row => row.action === 'intake.submitted').length, 2);
    });
  } finally {
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await adminDb.end();
  }
});
