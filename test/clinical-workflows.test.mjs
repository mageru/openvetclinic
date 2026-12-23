import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { extractText } from 'unpdf';

test('clinical consent, discharge, tasks and record export', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const runId = randomBytes(8).toString('hex');
  const dbName = 'ovc_clinical_' + runId;
  const recipient = runId + '@example.test';
  let db, server;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = Number(process.env.TEST_PORT ?? '3001') + 8;
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1',
      REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'care@example.test',
      APPOINTMENT_MESSAGE_ORIGIN: origin, TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
      TWILIO_AUTH_TOKEN: 'test-token', TWILIO_FROM_NUMBER: '+13125550120' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const stub = `const fetchOriginal = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (!String(url).startsWith('https://api.twilio.com/')) return fetchOriginal(url, options);
        console.log('Test SMS:', options.body.get('Body'));
        return Promise.resolve(Response.json({ sid: 'SM' + 'a'.repeat(32) }));
      };`;
    server = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stub), 'dist/server/main.js'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    async function request(path, cookie, status = 200, method = 'GET', body) {
      const res = await fetch(origin + '/api/v1/' + path, { method, headers: {
        ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
      }, body: body ? JSON.stringify(body) : undefined });
      const raw = res.headers.get('content-type') === 'application/pdf' ? new Uint8Array(await res.arrayBuffer()) : await res.text();
      assert.equal(res.status, status, `${method} ${path}: ${raw}${res.status === 500 ? '\n' + logs : ''}`);
      return { res, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : raw };
    }
    const login = async name => (await request('auth/login', null, 200, 'POST', {
      email: name + '@willowcreek.vet', password: 'demo1234',
    })).res.headers.get('set-cookie').split(';')[0];
    const [cookie, tech, vet, reception, kennel, manager] = await Promise.all(['admin', 'jamie', 'maya', 'avery', 'sam', 'manager'].map(login));
    const { data: { today } } = await request('clinic', cookie);
    const { data: appointments } = await request('appointments?date=' + today, cookie);
    const visit = appointments.find(row => row.status === 'ready_for_checkout');
    const other = appointments.find(row => row.has_visit && row.id !== visit.id);
    const path = 'appointments/' + visit.id;
    const docs = path + '/clinical-documents';
    const exportPath = 'patients/' + visit.patient_id + '/record-export/';
    const recipientBefore = (await db.query('SELECT email FROM registry.client WHERE id=$1', [visit.client_id])).rows[0].email;
    await db.query('UPDATE registry.client SET email=$2 WHERE id=$1', [visit.client_id, recipient]);

    await t.test('template changes cannot alter the consent a client reviews and signs', async () => {
      await request(docs, null, 401);
      await request(docs, reception, 403);
      await request('clinical-document-templates', reception, 403);
      const { data: templates } = await request('clinical-document-templates', tech);
      assert.deepEqual(templates.map(row => row.kind), ['anesthesia', 'surgery', 'euthanasia', 'discharge']);
      const formInput = { kind: 'surgery', title: 'Surgery consent',
        body: 'Consent for a routine\tdental extrac\u0007tion. 牙科手术。\r\nCall if swelling\r persists.'
          + '\nAftercare:\vRest.\fHydrate.\u0085Eat.\u2028Observe.\u2029Call.' };
      const { data: form } = await request(docs + '/consent', tech, 201, 'POST', formInput);
      const formPath = docs + '/consent/' + form.id;
      await request(formPath + '/archive.pdf', tech, 409);
      await request('clinical-document-templates/surgery', tech, 403, 'PUT', formInput);
      const { data: { user: delegate } } = await request('auth/me', manager);
      await request('staff/' + delegate.id + '/grants', cookie, 200, 'PUT', {
        grants: [{ permission: 'clinical.templates.manage', effect: 'grant' }, { permission: 'clinical.read', effect: 'revoke' }],
      });
      await request(docs, manager, 403);
      await request('clinical-document-templates', manager);
      await request('clinical-document-templates/surgery', manager, 200, 'PUT', { ...formInput, body: 'Replacement template.' });
      const sign = { signer_name: 'Мария 王', signer_capacity: 'Owner', accepted: true };
      await request(formPath + '/sign', tech, 400, 'POST', { ...sign, accepted: false });
      await request('appointments/' + other.id + '/clinical-documents/consent/' + form.id + '/sign', tech, 404, 'POST', sign);
      const signing = await request(formPath + '/sign', tech, 201, 'POST', sign);
      assert.equal(signing.data.body, formInput.body);
      assert.ok(signing.data.signed_at);
      await request(formPath + '/sign', tech, 409, 'POST', sign);
      const { res, data: pdf } = await request(formPath + '/archive.pdf', tech);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.match(res.headers.get('content-disposition'), /signed-consent.pdf/);
      const { text } = await extractText(pdf.slice(), { mergePages: true });
      assert.match(text, /routine dental extraction/);
      assert.match(text, /牙科手术。/);
      assert.match(text, /牙科手术。\nCall if swelling persists\./);
      assert.ok(text.includes(['Aftercare:', 'Rest.', 'Hydrate.', 'Eat.', 'Observe.', 'Call.'].join('\n')), text);
      assert.match(text, /Signed by: Мария 王/);
      assert.deepEqual((await request(formPath + '/archive.pdf', tech)).data, pdf);
      await assert.rejects(db.query('UPDATE clinical.consent_form SET body=$2 WHERE id=$1', [form.id, 'tampered']), /cannot be changed/);
    });

    await t.test('discharge delivers the exact saved instructions to the recorded client', async () => {
      const { data: instruction } = await request(docs + '/discharge', tech, 201, 'POST',
        { title: 'Dental aftercare', body: 'Give soft food tonight.\nCall if <swelling> persists.' });
      const send = docs + '/discharge/' + instruction.id + '/email';
      await request(send, tech, 409, 'POST', { recipient: recipientBefore });
      await request(send, tech, 201, 'POST', { recipient });
      await request(send, tech, 409, 'POST', { recipient });
      const { data: { discharge: [saved] } } = await request(docs, tech);
      assert.equal(saved.recipient, recipient);
      assert.equal(saved.delivery_status, 'sent');
      assert.equal(saved.sms_delivery_status, null);
      assert.ok(saved.sent_at);
      const mailpit = 'http://127.0.0.1:8025/api/v1/';
      const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + recipient))).json();
      assert.equal(messages.length, 1);
      const mail = await (await fetch(mailpit + 'message/' + messages[0].ID)).json();
      assert.match(mail.Text, /Give soft food tonight/);
      const token = mail.Text.match(/client-discharge\/([A-Za-z0-9_-]{43})/)[1];
      const page = await request('client-discharge/' + token, null);
      assert.match(page.data, /&lt;swelling&gt;/);
      assert.equal(page.res.headers.get('cache-control'), 'no-store');
      await db.query("UPDATE clinical.discharge_delivery SET expires_at=now()-interval '1 second' WHERE instruction_id=$1", [instruction.id]);
      await request('client-discharge/' + token, null, 404);

      const phone = '+13125550198';
      const sms = docs + '/discharge/' + instruction.id + '/sms';
      await db.query('UPDATE registry.client SET phone=$2 WHERE id=$1', [visit.client_id, phone]);
      await request(sms, tech, 409, 'POST', { recipient: '+13125550197' });
      await db.query('INSERT INTO scheduling.sms_opt_out SELECT tenant_id,phone FROM registry.client WHERE id=$1', [visit.client_id]);
      await request(sms, tech, 409, 'POST', { recipient: phone });
      await db.query('DELETE FROM scheduling.sms_opt_out WHERE phone=$1', [phone]);
      await request(sms, tech, 201, 'POST', { recipient: phone });
      await request(sms, tech, 409, 'POST', { recipient: phone });
      const { data: { discharge: [delivered] } } = await request(docs, tech);
      assert.equal(delivered.delivery_status, 'sent');
      assert.equal(delivered.sms_delivery_status, 'sent');
      assert.equal(delivered.sms_recipient, phone);
      const smsToken = logs.match(/Test SMS: .*client-discharge\/([\w-]{43})/)[1];
      assert.match((await request('client-discharge/' + smsToken, null)).data, /Give soft food tonight/);
    });

    await t.test('staff assign and complete clinic-local tasks; internal notes stay off exports', async () => {
      const taskPath = 'clinical-tasks/visit/' + visit.id;
      const { data: { staff, patient } } = await request(taskPath, reception);
      assert.equal(patient, visit.patient);
      await request(taskPath, kennel, 403);
      const assignee = staff.find(row => row.name === 'Avery Brooks');
      assert.ok(assignee);
      assert.ok(!staff.some(row => row.name === 'Sam Patel'));
      const taskInput = { title: 'Call owner', notes: 'Internal case discussion only', assignee_id: assignee.id, due_on: '2020-01-01' };
      await request(taskPath, tech, 400, 'POST', { ...taskInput, due_on: '2026-02-30' });
      await request(taskPath, tech, 400, 'POST', { ...taskInput, assignee_id: crypto.randomUUID() });
      const { data: task } = await request(taskPath, reception, 201, 'POST', taskInput);
      assert.equal(task.due_on, taskInput.due_on);
      assert.equal(task.overdue, true);
      await request('clinical-tasks', kennel, 403);
      assert.deepEqual((await request('clinical-tasks?mine=true&status=overdue', reception)).data.map(row => row.id), [task.id]);
      assert.deepEqual((await request('clinical-tasks?mine=true', tech)).data, []);
      const overdueCount = async () => (await request('reports/daily', cookie)).data.sections
        .find(section => section.title === 'Work queue').rows[0].value;
      assert.equal(await overdueCount(), 1);
      const taskUpdate = 'clinical-tasks/' + task.id;
      const { data: completed } = await request(taskUpdate, reception, 200, 'PATCH', { completed: true });
      assert.ok(completed.completed_at);
      assert.equal(completed.overdue, false);
      assert.equal(await overdueCount(), 0);
      assert.equal((await request(taskUpdate, reception, 200, 'PATCH', { completed: true })).data.completed_at, completed.completed_at);
    });

    await t.test('authorized staff export full or date-filtered records without private workflow data', async () => {
      const patientAlert = 'Avoid the left forelimb for blood draws.';
      await db.query('UPDATE registry.patient SET alerts=$2 WHERE id=$1', [visit.patient_id, patientAlert]);
      await request(exportPath + 'pdf', tech, 403);
      await request(exportPath + 'pdf?from=2026-12-01&to=2026-01-01', vet, 400);
      const { data: encounter } = await request(path + '/visit', vet);
      if (!encounter.note?.signed_at) await request(path + '/visit/note', vet, 200, 'PUT', {
        version: encounter.note?.version ?? 0, subjective: 'Owner reports normal appetite', objective: '',
        assessment: '', plan: 'Recheck as scheduled', weight_kg: null, sign: true,
      });
      await request('patients/' + visit.patient_id + '/prescriptions', vet, 201, 'POST', {
        drug: 'Hydralazine', ingredients: 'Hydralazine', strength: '2.500000', strength_unit: 'mg/mL',
        dose: '.500000', dose_unit: 'mL', route: 'By mouth', frequency: 'Every 8 hours',
        duration_days: 7, quantity: '12.000000', quantity_unit: 'mL', refills: 1, review_warnings: true,
      });
      const { res, data: pdf } = await request(exportPath + 'pdf', vet);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      const { text: data } = await extractText(pdf, { mergePages: true });
      assert.match(data, /Clinical record export/);
      assert.match(data, /Patient alerts: Avoid the left forelimb for blood draws\./);
      assert.match(data, /Dental aftercare/);
      assert.match(data, /Surgery consent/);
      assert.match(data, /Мария 王/);
      assert.match(data, /牙科手术。/);
      assert.ok(data.includes(today + ' - Prescription: hydrALAZINE'));
      assert.match(data, /Strength: 2\.5 mg\/mL/);
      assert.match(data, /Dose: 0\.5 mL/);
      assert.match(data, /Route: By mouth/);
      assert.match(data, /Frequency: Every 8 hours/);
      assert.match(data, /Duration: 7 days/);
      assert.match(data, /Quantity: 12 mL/);
      assert.match(data, /Refills: 1/);
      assert.match(data, /Prescriber: Dr\. Maya Chen/);
      if (!encounter.note?.signed_at) assert.match(data, /Owner reports normal appetite/);
      assert.doesNotMatch(data, /Internal case discussion|Call owner/);
      const structured = (await request(exportPath + 'json?from=' + today + '&to=' + today, vet)).data;
      assert.equal(structured.patient.name, visit.patient);
      assert.equal(structured.patient.alerts, patientAlert);
      assert.ok(structured.records.length >= 3);
      assert.ok(structured.records.every(row => row.date === today));
      assert.deepEqual(structured.records.find(row => row.title === 'Prescription: hydrALAZINE'), {
        date: today, title: 'Prescription: hydrALAZINE',
        fields: { ingredients: 'hydrALAZINE', strength: '2.5 mg/mL', dose: '0.5 mL', route: 'By mouth',
          frequency: 'Every 8 hours', duration: '7 days', quantity: '12 mL', refills: 1, prescriber: 'Dr. Maya Chen' },
      });
      const { data: filtered } = await request(exportPath + 'json?to=2020-01-01', vet);
      assert.deepEqual(filtered.records, []);
      assert.ok((await db.query("SELECT 1 FROM audit.event WHERE action='clinical_record.exported' AND subject_id=$1",
        [visit.patient_id])).rowCount);
    });
  } finally {
    if (server && server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
