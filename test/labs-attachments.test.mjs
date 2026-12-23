import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { extractText } from 'unpdf';
import { labMeasurement } from '../dist/shared/labs.js';

test('lab measurement text preserves numeric and qualitative observations', () => {
  assert.equal(labMeasurement(145, 'Repeat advised', 'mg/dL'), '145 mg/dL (Repeat advised)');
  assert.equal(labMeasurement(145, '145', 'mg/dL'), '145 mg/dL');
  assert.equal(labMeasurement(0, '', ''), '0');
  assert.equal(labMeasurement(null, 'Not detected', ''), 'Not detected');
});

test('lab orders, doctor review, client follow-up and clinical attachments', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_labs_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server, db;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 14);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1',
      REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'lab@example.test',
      TWILIO_ACCOUNT_SID: 'AC' + 'b'.repeat(32), TWILIO_AUTH_TOKEN: randomBytes(32).toString('hex'),
      TWILIO_FROM_NUMBER: '+13125550102' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const smsStub = `
      const fetchReal = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        if (typeof url !== 'string' || !url.startsWith('https://api.twilio.com/')) return fetchReal(url, options);
        const body = options.body.get('Body');
        if (options.body.get('To') !== '+13125550154' || body !== 'Please call to discuss the lab results.\\nReply STOP to opt out.') {
          return new Response(null, { status: 400 });
        }
        return Response.json({ sid: 'SM' + 'f'.repeat(32) });
      };
    `;
    server = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(smsStub), 'dist/server/main.js'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    async function request(path, cookie, status = 200, method = 'GET', body, requestPort = port) {
      const res = await fetch('http://127.0.0.1:' + requestPort + '/api/v1/' + path, {
        method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = res.headers.get('content-type')?.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(data)}${res.status === 500 ? '\n' + logs : ''}`);
      return { data, res };
    }
    const login = async name => (await request('auth/login', null, 200, 'POST', {
      email: name + '@willowcreek.vet', password: 'demo1234',
    })).res.headers.get('set-cookie').split(';')[0];
    const [vet, otherVet, tech, reception, admin] = await Promise.all(['maya', 'ellis', 'jamie', 'avery', 'admin'].map(login));
    const me = async cookie => (await request('auth/me', cookie)).data.user;
    const [doctor, otherDoctor, technician] = await Promise.all([me(vet), me(otherVet), me(tech)]);
    const { rows: [{ id: visitId, appointment_id: appointment, patient_id: patient }] } =
      await db.query('SELECT id,appointment_id,patient_id FROM clinical.visit ORDER BY id LIMIT 1');
    const { rows: [{ id: otherPatient }] } = await db.query('SELECT id FROM registry.patient WHERE id<>$1 ORDER BY id LIMIT 1', [patient]);
    const root = 'patients/' + patient;
    const labs = root + '/labs';
    const orders = labs + '/orders';
    const queue = 'labs/queue';
    const attachmentPath = root + '/attachments';
    const base = { assigned_doctor_id: doctor.id, destination_type: 'in_house', provider_name: 'In-House Analyzer',
      panel_code: 'CHEM10', panel_name: 'Chemistry 10', specimen: 'Serum' };
    const glucose = { analyte_code: 'GLU', analyte_name: 'Glucose', unit: 'mg/dL', ref_low: '70', ref_high: '120' };
    const create = async input => (await request(orders, tech, 201, 'POST', input)).data;
    const record = (order, results, status = 201) => request(orders + '/' + order.id + '/results', tech, status, 'POST', { results });
    const setStatus = (order, status, expected = 200) => request(orders + '/' + order.id + '/status', tech, expected, 'PATCH', { status });
    let first, second, third;

    await t.test('order destinations, lifecycle, reported limits and longitudinal results', async () => {
      assert.deepEqual((await request(labs, vet)).data, { orders: [], trends: [] });
      await request(labs, reception, 403);
      await request(orders, reception, 403, 'POST', base);
      await request(orders, tech, 404, 'POST', { ...base, assigned_doctor_id: technician.id });
      await request('patients/' + otherPatient + '/labs/orders', tech, 404, 'POST', { ...base, visit_id: visitId });
      const doctors = (await request('labs/doctors', tech)).data;
      assert.ok(doctors.some(row => row.id === doctor.id));
      assert.ok(!doctors.some(row => row.id === technician.id));
      first = await create({ ...base, visit_id: visitId });
      assert.equal(first.appointment_id, appointment);
      assert.ok((await setStatus(first, 'collected')).data.collected_at);
      assert.equal((await setStatus(first, 'in_progress')).data.status, 'in_progress');
      await setStatus(first, 'collected', 409);
      await record(first, [], 400);
      await record(first, [{ ...glucose, value_numeric: 89, ref_high: 60 }], 400);
      await record(first, [{ ...glucose }], 400);
      const { data: firstResults } = await record(first, [
        { ...glucose, value_numeric: '145', observed_at: '2026-02-01T13:00:00Z' },
        { analyte_code: 'POTASSIUM', analyte_name: 'Potassium', value_numeric: 7, unit: 'mmol/L', flag: 'critical_high' },
        { analyte_code: 'NOTE', analyte_name: 'Smear', value_text: 'Review advised', flag: 'abnormal' },
      ]);
      assert.equal(firstResults.status, 'resulted');
      assert.equal(firstResults.abnormal_count, 3);
      assert.equal(firstResults.critical_count, 1);
      assert.equal(firstResults.results.find(r => r.analyte_code === 'GLU').flag, 'high');
      second = await create({ ...base, destination_type: 'reference', provider_name: 'IDEXX' });
      await record(second, [{ ...glucose, value_numeric: 68, observed_at: '2026-01-18T13:00:00Z' }]);
      third = await create({ ...base, assigned_doctor_id: otherDoctor.id });
      await record(third, [{ ...glucose, value_numeric: 97, observed_at: '2026-02-04T13:00:00Z' }]);
      const cancelled = await create(base);
      await setStatus(cancelled, 'cancelled');
      await record(cancelled, [{ ...glucose, value_numeric: 100 }], 409);
      const { data: chartLabs } = await request(labs, vet);
      const trend = chartLabs.trends.find(s => s.analyte_code === 'GLU');
      assert.equal(trend.unit, 'mg/dL');
      assert.deepEqual(trend.points.map(p => [p.order_id, p.value_numeric, p.flag]),
        [[second.id, 68, 'low'], [first.id, 145, 'high'], [third.id, 97, 'normal']]);
      assert.ok(!chartLabs.trends.some(s => s.analyte_code === 'NOTE'));
      assert.equal(chartLabs.orders.find(o => o.id === second.id).provider_name, 'IDEXX');
      assert.equal((await request(root + '/chart', vet)).data.recent_labs.length, 3);
      assert.ok((await request(root + '/chart/timeline?kind=lab', vet)).data.some(row => row.id === first.id));
    });

    await t.test('doctor queue, role-gated sign-off and retained client follow-ups', async () => {
      await request(queue, null, 401);
      await request(queue, reception, 403);
      await request(queue + '?abnormal_only=yes', vet, 400);
      const queued = async (cookie, params) => (await request(queue + '?' + params, cookie)).data;
      const orderIds = rows => rows.map(o => o.id).sort();
      assert.deepEqual(orderIds(await queued(vet, 'scope=mine&status=pending_review')), [first.id, second.id].sort());
      assert.deepEqual(orderIds(await queued(vet, 'scope=all&status=pending_review')), [first.id, second.id, third.id].sort());
      assert.deepEqual(orderIds(await queued(vet, 'scope=all&abnormal_only=true')), [first.id, second.id].sort());
      assert.equal((await queued(vet, 'scope=mine&status=needs_followup')).length, 0);
      const actions = 'labs/orders/' + first.id;
      await request(actions + '/client-followup', tech, 409, 'POST', { channel: 'phone', summary: 'Discussed results' });
      await request(actions + '/review', tech, 403, 'POST', {});
      await request('staff/' + technician.id + '/grants', admin, 200, 'PUT', {
        grants: [{ permission: 'clinical.sign', effect: 'grant' }],
      });
      await request(actions + '/review', tech, 403, 'POST', {});
      await request(actions + '/review', vet, 400, 'POST', {});
      const preview = (await queued(vet, 'scope=mine&status=pending_review')).find(order => order.id === first.id);
      const { data: revised } = await record(first, [{ analyte_code: 'SMEAR', analyte_name: 'Smear comment', value_text: 'No clumping' }]);
      const { data: conflict } = await request(actions + '/review', vet, 409, 'POST', {
        expected_result_ids: preview.results.map(result => result.id),
      });
      assert.match(conflict.message, /refresh/i);
      const input = { notes: 'Repeat chemistry next week.', expected_result_ids: revised.results.map(result => result.id).reverse() };
      const { data: reviewed } = await request(actions + '/review', vet, 201, 'POST', input);
      assert.equal(reviewed.reviewed_by, doctor.id);
      assert.ok(reviewed.reviewed_at);
      await request(actions + '/review', vet, 409, 'POST', input);
      await record(first, [{ ...glucose, value_numeric: 100 }], 409);
      assert.deepEqual(orderIds(await queued(vet, 'scope=mine&status=needs_followup')), [first.id]);
      await request(actions + '/client-followup', tech, 400, 'POST', { channel: 'phone', summary: '' });
      await request(actions + '/client-followup', reception, 403, 'POST', { channel: 'phone', summary: 'Discussed results' });
      await request(actions + '/client-followup', tech, 201, 'POST', { channel: 'phone', summary: 'Reviewed results by phone.' });
      const { data: notified } = await request(actions + '/client-followup', tech, 201, 'POST', {
        channel: 'email', summary: 'Sent a written summary.',
      });
      assert.equal(notified.client_notified_by, technician.id);
      assert.equal(notified.client_notification_channel, 'email');
      assert.equal((await queued(vet, 'scope=mine&status=needs_followup')).length, 0);
      assert.deepEqual(orderIds(await queued(vet, 'scope=mine&status=all')), [first.id, second.id].sort());
      const { data: timeline } = await request(root + '/chart/timeline?kind=communication', vet);
      const followups = timeline.filter(row => row.title === 'Lab client follow-up: Chemistry 10');
      assert.equal(followups.length, 2);
      assert.ok(followups.some(row => row.detail.includes('Reviewed results by phone.')));
      assert.ok(followups.some(row => row.detail.includes('Sent a written summary.')));
    });

    await t.test('doctors and admins send opted-in follow-ups and log the delivery on the chart', async () => {
      const actions = 'labs/orders/' + second.id;
      const path = actions + '/send-followup';
      const body = 'Please call to discuss the lab results.';
      const send = (cookie, status, channel = 'email', message = body) => request(path, cookie, status, 'POST', { channel, body: message });
      await send(tech, 403);
      await send(vet, 409);
      const selected = (await request(queue + '?scope=all', vet)).data.find(order => order.id === second.id);
      await request(actions + '/review', vet, 201, 'POST', { expected_result_ids: selected.results.map(row => row.id) });
      await send(vet, 400, 'phone');
      await send(vet, 400, 'email', ' ');
      const email = dbName + '@example.test';
      const phone = '+13125550154';
      const { rows: [owner] } = await db.query(`UPDATE registry.client c SET email=$2,phone=$3,reminder_email=false,reminder_sms=true
        FROM registry.patient p WHERE (c.tenant_id,c.id)=(p.tenant_id,p.client_id) AND p.id=$1 RETURNING c.id,c.tenant_id`,
      [patient, email, phone]);
      const queueOrder = async () => (await request(queue + '?scope=all&status=needs_followup', vet)).data.find(row => row.id === second.id);
      const eligible = await queueOrder();
      assert.equal(eligible.client_id, owner.id);
      assert.equal(eligible.email_configured, true);
      assert.equal(eligible.sms_configured, true);
      assert.equal(eligible.email_allowed, false);
      assert.equal(eligible.sms_allowed, true);
      assert.match((await send(vet, 409)).data.message, /email consent/i);
      await db.query('INSERT INTO scheduling.sms_opt_out (tenant_id,phone) VALUES ($1,$2)', [owner.tenant_id, phone]);
      assert.equal((await queueOrder()).sms_allowed, false);
      assert.match((await send(admin, 409, 'sms')).data.message, /opted out/i);
      await db.query('DELETE FROM scheduling.sms_opt_out WHERE tenant_id=$1 AND phone=$2', [owner.tenant_id, phone]);
      await db.query("UPDATE registry.patient SET status='deceased', deceased=true,deceased_on=CURRENT_DATE WHERE id=$1", [patient]);
      assert.equal((await queueOrder()).patient_deceased, true);
      assert.match((await send(admin, 409, 'sms')).data.message, /deceased/i);
      await db.query("UPDATE registry.patient SET status='active', deceased=false,deceased_on=NULL WHERE id=$1", [patient]);
      await db.query('UPDATE registry.client SET reminder_email=true WHERE id=$1', [owner.id]);
      assert.equal((await queueOrder()).email_allowed, true);
      const { data: failed } = await send(admin, 201, 'sms', 'Provider rejects this text.');
      assert.equal(failed.delivery_status, 'failed');
      assert.match(failed.delivery_error, /could not be confirmed/);
      assert.equal((await queueOrder()).client_notified_at, null);
      const { data: sentEmail } = await send(vet, 201);
      const { data: sentSms } = await send(admin, 201, 'sms');
      const subject = 'Lab result follow-up: Chemistry 10';
      assert.deepEqual([sentEmail, sentSms].map(row => [row.delivery_status, row.category, row.direction, row.subject, row.contact_value]),
        [['sent', 'clinical_follow_up', 'outbound', subject, email], ['sent', 'clinical_follow_up', 'outbound', subject, phone]]);
      const mailpit = 'http://127.0.0.1:8025/api/v1/';
      const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + email))).json();
      assert.equal(messages.length, 1);
      const deliveredEmail = await (await fetch(mailpit + 'message/' + messages[0].ID)).json();
      assert.equal(deliveredEmail.Subject, subject);
      assert.ok(deliveredEmail.Text.includes(body));
      const { data: timeline } = await request(root + '/chart/timeline?kind=communication', vet);
      for (const id of [failed.id, sentEmail.id, sentSms.id]) assert.ok(timeline.some(row => row.id === id));
      assert.match(timeline.find(row => row.id === failed.id).detail, /delivery failed/i);
      assert.equal(timeline.filter(row => row.title === 'Lab client follow-up: Chemistry 10').length, 2);
      assert.equal(await queueOrder(), undefined);
      const { rows: [notified] } = await db.query('SELECT * FROM clinical.lab_order WHERE id=$1', [second.id]);
      assert.ok(notified.client_notified_at);
      assert.equal(notified.client_notified_by, (await me(admin)).id);
      assert.equal(notified.client_notification_channel, 'sms');
      assert.equal(notified.client_notification_summary, body);
      const { rows: followups } = await db.query('SELECT communication_id FROM clinical.lab_followup WHERE order_id=$1 ORDER BY logged_at', [second.id]);
      assert.deepEqual(followups.map(row => row.communication_id), [sentEmail.id, sentSms.id]);
      const { rowCount } = await db.query("SELECT 1 FROM audit.event WHERE action='lab.client_followup.sent' AND subject_id=$1", [second.id]);
      assert.equal(rowCount, 2);

      const noProviders = { ...env, PORT: String(Number(process.env.TEST_PORT ?? '3001') + 89) };
      for (const key of ['REMINDER_SMTP_URL', 'REMINDER_EMAIL_FROM', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER']) delete noProviders[key];
      const unconfigured = spawn(process.execPath, ['dist/server/main.js'], { env: noProviders, stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        let startup = '';
        for (const stream of [unconfigured.stdout, unconfigured.stderr]) stream.on('data', chunk => { startup += chunk; });
        for (let i = 0; !startup.includes('Nest application successfully started') && i < 100 && unconfigured.exitCode === null; i++) await delay(50);
        assert.match(startup, /Nest application successfully started/);
        const { data: rows } = await request(queue + '?scope=all&status=all', vet, 200, 'GET', undefined, noProviders.PORT);
        const unconfiguredOrder = rows.find(row => row.id === second.id);
        assert.equal(unconfiguredOrder.email_allowed, true);
        assert.equal(unconfiguredOrder.sms_allowed, true);
        assert.equal(unconfiguredOrder.email_configured, false);
        assert.equal(unconfiguredOrder.sms_configured, false);
      } finally {
        if (unconfigured.exitCode === null) {
          const exited = once(unconfigured, 'exit');
          unconfigured.kill();
          await exited;
        }
      }
    });

    await t.test('direct follow-up refuses the stale recipient shown before a patient transfer', async () => {
      const { data: oldOwner } = await request('clients', admin, 201, 'POST', { name: 'Previous lab owner' });
      const { data: newOwner } = await request('clients', admin, 201, 'POST', {
        name: 'New lab owner', email: dbName + '-transfer@example.test', reminder_email: true,
      });
      const { data: pet } = await request(`clients/${oldOwner.id}/patients`, admin, 201, 'POST', { name: 'Transfer Lab Pet', species: 'Dog' });
      const petOrders = `patients/${pet.id}/labs/orders`;
      const { data: order } = await request(petOrders, vet, 201, 'POST', base);
      const { data: resulted } = await request(`${petOrders}/${order.id}/results`, vet, 201, 'POST', {
        results: [{ ...glucose, value_numeric: 89 }],
      });
      const orderPath = 'labs/orders/' + order.id;
      await request(orderPath + '/review', vet, 201, 'POST', { expected_result_ids: resulted.results.map(row => row.id) });
      const { data: pending } = await request(queue + '?status=needs_followup', vet);
      const expected = pending.find(row => row.id === order.id).client_id;
      assert.equal(expected, oldOwner.id);
      await request(`clients/${oldOwner.id}/patients/${pet.id}/transfer`, admin, 201, 'POST', {
        target_id: newOwner.id, reason: 'Verified ownership transfer',
      });
      const { data: rejected } = await request(orderPath + '/send-followup', vet, 409, 'POST', {
        channel: 'email', body: 'Please call about these results.', expected_client_id: expected,
      });
      assert.equal(rejected.message, 'The patient owner has changed. Refresh the queue before sending.');
      assert.deepEqual((await request(`patients/${pet.id}/communications`, vet)).data, []);
    });

    await t.test('clinical exports filter each lab batch by its clinic-local observation date', async () => {
      const batches = await create({ ...base, panel_name: 'Serial chemistry panel' });
      const pending = await create({ ...base, panel_name: 'Pending lab panel' });
      await record(batches, [{ ...glucose, value_numeric: 145, observed_at: '2026-02-04T02:00:00Z' }]);
      await record(batches, [{ ...glucose, value_numeric: 97, observed_at: '2026-02-10T18:00:00Z' }]);
      await db.query(`UPDATE clinical.lab_order SET ordered_at='2026-01-18T18:00:00Z',
        resulted_at='2026-02-10T18:00:00Z' WHERE id=$1`, [batches.id]);
      await db.query("UPDATE clinical.lab_order SET ordered_at='2026-02-04T02:00:00Z' WHERE id=$1", [pending.id]);
      const path = root + '/record-export/';
      const day = '?from=2026-02-03&to=2026-02-03';
      const { data: json } = await request(path + 'json' + day, vet);
      const labs = json.records.filter(row => row.title.startsWith('Lab order:'));
      assert.deepEqual(labs.map(({ date, title }) => [date, title]),
        [['2026-02-03', 'Lab order: Pending lab panel'], ['2026-02-03', 'Lab order: Serial chemistry panel']]);
      assert.deepEqual(labs[0].fields.results, []);
      assert.equal(labs[1].fields.provider, 'In-House Analyzer');
      assert.equal(labs[1].fields.results.length, 1);
      const result = labs[1].fields.results.find(row => row.analyte_code === 'GLU');
      assert.deepEqual([result.value_numeric, result.unit, result.ref_low, result.ref_high, result.flag],
        [145, 'mg/dL', 70, 120, 'high']);
      const { data: before } = await request(path + 'json?to=2026-02-02', vet);
      assert.ok(!before.records.some(row => row.title === 'Lab order: Serial chemistry panel'));
      const { data: after } = await request(path + 'json?from=2026-02-10', vet);
      const afterLabs = after.records.find(row => row.title === 'Lab order: Serial chemistry panel');
      assert.equal(afterLabs.date, '2026-02-10');
      assert.deepEqual(afterLabs.fields.results.map(row => row.value_numeric), [97]);
      const { data: all } = await request(path + 'json', vet);
      assert.deepEqual(all.records.find(row => row.title === 'Lab order: Serial chemistry panel')
        .fields.results.map(row => row.value_numeric), [145, 97]);
      const { data: pdf, res } = await request(path + 'pdf' + day, vet);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      const { text } = await extractText(Uint8Array.from(pdf), { mergePages: true });
      assert.match(text, /Lab order: Serial chemistry panel/);
      assert.match(text, /Value numeric: 145/);
      assert.doesNotMatch(text, /Value numeric: 97/);
    });

    await t.test('chart summary surfaces recently returned results ahead of newer pending orders', async () => {
      const older = await create({ ...base, panel_name: 'Earlier order' });
      await record(older, [{ ...glucose, value_numeric: 125 }]);
      for (let i = 0; i < 3; i++) await create(base);
      const { data: { recent_labs } } = await request(root + '/chart', vet);
      assert.equal(recent_labs.length, 3);
      assert.equal(recent_labs[0].id, older.id);
      assert.equal(recent_labs[0].results[0].value_numeric, 125);
    });

    await t.test('attachment upload, visit scoping, binary preview, validation, deletion and audit', async () => {
      assert.deepEqual((await request(attachmentPath, vet)).data, []);
      const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2QAAAAASUVORK5CYII=', 'base64');
      const pdf = Buffer.from('%PDF-1.4\n%%EOF');
      const input = { title: 'Incision photo', category: 'photo', mime_type: 'image/png', file_name: 'incision.png',
        notes: 'Baseline wound photo', content_base64: image.toString('base64'), appointment_id: appointment };
      await request(attachmentPath, reception, 403);
      await request(attachmentPath, reception, 403, 'POST', input);
      await request(attachmentPath, tech, 400, 'POST', { ...input, mime_type: 'text/html' });
      await request(attachmentPath, tech, 400, 'POST', { ...input, mime_type: 'application/pdf' });
      await request(attachmentPath, tech, 400, 'POST', { ...input, content_base64: '++__' });
      const otherPath = 'patients/' + otherPatient + '/attachments';
      await request(otherPath, tech, 404, 'POST', input);
      await request(otherPath, tech, 404, 'POST', { ...input, appointment_id: undefined, lab_order_id: first.id });
      const { data: photo } = await request(attachmentPath, tech, 201, 'POST', input);
      assert.equal(photo.visit_id, visitId);
      assert.equal(photo.size_bytes, image.length);
      const { data: report } = await request(attachmentPath, tech, 201, 'POST', { ...input, category: 'lab_report',
        title: 'Lab report', file_name: 'résultats.pdf', mime_type: 'application/pdf', lab_order_id: second.id,
        content_base64: pdf.toString('base64'), appointment_id: undefined });
      assert.equal(report.lab_order_id, second.id);
      const atLimit = Buffer.alloc(4 * 1024 * 1024);
      pdf.copy(atLimit);
      const boundary = { ...input, title: 'File size limit', category: 'pdf', file_name: 'limit.pdf', mime_type: 'application/pdf' };
      const { data: large } = await request(attachmentPath, tech, 201, 'POST', { ...boundary, content_base64: atLimit.toString('base64') });
      assert.equal(large.size_bytes, atLimit.length);
      await request(attachmentPath, tech, 400, 'POST', {
        ...boundary, content_base64: Buffer.concat([atLimit, Buffer.from([0])]).toString('base64'),
      });
      await request(attachmentPath + '/' + large.id, tech, 200, 'DELETE', {});
      const { data: scoped } = await request(attachmentPath + '?appointment_id=' + appointment, vet);
      assert.deepEqual(scoped.map(a => a.id), [photo.id]);
      const { data: listed } = await request(attachmentPath, vet);
      assert.equal(listed.length, 2);
      assert.ok(listed.every(a => !Object.hasOwn(a, 'content_base64')));
      for (const [item, original] of [[photo, image], [report, pdf]]) {
        const contentPath = attachmentPath + '/' + item.id + '/content';
        await request(contentPath, reception, 403);
        await request(otherPath + '/' + item.id + '/content', vet, 404);
        const { data, res } = await request(contentPath, vet);
        assert.deepEqual(data, original);
        assert.equal(res.headers.get('content-type'), item.mime_type);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.match(res.headers.get('content-disposition'), /^inline; filename="/);
      }
      const { data: attachmentTimeline } = await request(root + '/chart/timeline?kind=attachment', vet);
      assert.deepEqual(attachmentTimeline.map(row => row.id).sort(), [photo.id, report.id].sort());
      await request(attachmentPath + '/' + photo.id, reception, 403, 'DELETE', {});
      await request(attachmentPath + '/' + photo.id, tech, 200, 'DELETE', {});
      await request(attachmentPath + '/' + photo.id + '/content', vet, 404);
      assert.deepEqual((await request(attachmentPath + '?appointment_id=' + appointment, vet)).data, []);
      const { rows: events } = await db.query('SELECT action FROM audit.event WHERE subject_id=$1', [photo.id]);
      for (const action of ['created', 'viewed', 'deleted']) assert.ok(events.some(row => row.action === 'clinical.attachment.' + action));
    });
  } finally {
    if (server && server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    if (db) await db.end();
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName);
    await adminDb.end();
  }
});
