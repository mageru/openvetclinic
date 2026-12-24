import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createServer } from 'vite';
import { defaultExam } from '../dist/shared/clinical.js';
import { isWeightWarning, kgToLb } from '../dist/shared/weight.js';

const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';

test('confirmation and reminder emails include branded HTML and a plain-text fallback', async () => {
  const { appointmentMessageEmail } = await import('../dist/server/appointment-message-email.js');
  const manage = 'https://clinic.example.test/visit?first=1&second=2';
  const unsubscribe = 'https://clinic.example.test/unsubscribe';
  for (const kind of ['confirmation', 'reminder']) {
    const email = appointmentMessageEmail({
      id: 'test', to: 'test@example.test', clinic: 'Willow & Creek', body: 'A <visit> at 3 pm.',
      logo: null, kind, manage, unsubscribe, primary: '#eeeeee', sidebar: '#123440', accent: '#bce3e6',
    }, { APPOINTMENT_CLINIC_EMAIL: 'desk@clinic.example.test' });
    assert.equal(email.subject, 'Appointment ' + kind);
    assert.match(email.html, /Willow &amp; Creek/);
    assert.match(email.html, /A &lt;visit&gt; at 3 pm/);
    assert.match(email.html, /bgcolor="#eeeeee"[\s\S]*color:#000000[^"]*">Manage your appointment/);
    assert.ok(email.html.includes(
      'href="https://clinic.example.test/visit?first=1&amp;second=2" target="_blank" rel="noopener noreferrer"'));
    assert.ok(email.html.includes(`href="${unsubscribe}" target="_blank" rel="noopener noreferrer"`));
    assert.ok(email.text.includes(manage) && email.text.includes(unsubscribe) && email.text.includes('A <visit>'));
  }
});

test('a patient goes from registry to paid visit; conflicts preserve recorded state', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_test_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = process.env.TEST_PORT ?? '3001';
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1',
      APPOINTMENT_MESSAGE_ORIGIN: 'http://127.0.0.1:' + port, APPOINTMENT_MESSAGE_KEY: randomBytes(32).toString('hex'),
      APPOINTMENT_CLINIC_PHONE: '(312) 555-0100', APPOINTMENT_CLINIC_EMAIL: 'desk@clinic.example.test',
      TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'), TWILIO_ACCOUNT_SID: 'AC' + '1'.repeat(32),
      TWILIO_FROM_NUMBER: '+13125550199' };
    const legacy = new pg.Client({ connectionString: url.href });
    await legacy.connect();
    try {
      await legacy.query(await readFile(new URL('../database/001_foundation.sql', import.meta.url), 'utf8'));
      await legacy.query(`
        INSERT INTO identity.tenant VALUES ('00000000-0000-4000-8000-000000000001', 'Willow Creek Veterinary');
        INSERT INTO identity.location VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', 'Main Clinic', 'America/Chicago', 'USD');
        INSERT INTO identity.staff VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003', 'Dr. Maya Chen', 'veterinarian');
        INSERT INTO registry.client (tenant_id, id, name, email, phone) VALUES
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011', 'Olivia Bennett', 'olivia@example.test', '(312) 555-0101'),
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000012', 'Marcus Lee', 'marcus@example.test', '(312) 555-0102'),
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000013', 'Sofia Patel', 'sofia@example.test', '(312) 555-0103');
        INSERT INTO registry.patient (tenant_id, id, client_id, name, species, microchip) VALUES
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000021', '00000000-0000-4000-8000-000000000011', 'Maple', 'Dog', 'Legacy-Chip'),
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000022', '00000000-0000-4000-8000-000000000012', 'Fig', 'Cat', ' legacy-chip '),
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000023', '00000000-0000-4000-8000-000000000013', 'Juniper', 'Dog', '985141000000003');
        INSERT INTO registry.patient (tenant_id,id,client_id,name,species) VALUES
          ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000099', '00000000-0000-4000-8000-000000000011', 'Legacy Patient', 'Dog');
        INSERT INTO scheduling.appointment_type VALUES ('00000000-0000-4000-8000-000000000001', 'legacy_exam', 'Legacy exam', 30);
        WITH slots AS (
          SELECT p.tenant_id, s.location_id, p.client_id, p.id AS patient_id, s.id AS provider_id, t.*
          FROM registry.patient p JOIN identity.staff s USING (tenant_id)
          CROSS JOIN (VALUES
            ('2020-11-22 15:00Z'::timestamptz, '2020-12-22 16:00Z'::timestamptz, 25),
            ('2020-12-22 15:00Z', '2020-12-22 15:00Z', 28),
            ('2020-12-23 15:00Z', '2020-12-23 15:00Z', NULL)
          ) t(starts_at, opened_at, weight_kg)
          WHERE p.name='Legacy Patient'
        ), booked AS (
          INSERT INTO scheduling.appointment
            (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
          SELECT tenant_id,location_id,client_id,patient_id,provider_id,'legacy_exam',starts_at,starts_at+interval '30 minutes',
            'Legacy weight history','checked_out'
          FROM slots RETURNING *
        ), opened AS (
          INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
          SELECT b.tenant_id,b.location_id,b.id,b.patient_id,s.opened_at FROM booked b JOIN slots s USING (starts_at)
          RETURNING *
        )
        INSERT INTO clinical.note (tenant_id,location_id,visit_id,weight_kg,author_id,signed_at)
        SELECT v.tenant_id,v.location_id,v.id,s.weight_kg,b.provider_id,v.opened_at
        FROM opened v JOIN booked b ON b.id=v.appointment_id JOIN slots s USING (starts_at) WHERE s.weight_kg IS NOT NULL;
        CREATE TABLE public.schema_migration (name text PRIMARY KEY);
        INSERT INTO public.schema_migration VALUES ('001_foundation.sql');
      `);
      execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
      const { rows } = await legacy.query(`
        SELECT p.name, p.microchip, q.original_microchip FROM registry.patient p
        LEFT JOIN registry.microchip_review q ON q.tenant_id=p.tenant_id AND q.patient_id=p.id
        WHERE p.name IN ('Fig', 'Juniper', 'Maple') ORDER BY p.name
      `);
      assert.deepEqual(rows, [
        { name: 'Fig', microchip: '', original_microchip: ' legacy-chip ' },
        { name: 'Juniper', microchip: '985141000000003', original_microchip: null },
        { name: 'Maple', microchip: '', original_microchip: 'Legacy-Chip' },
      ]);
      const { rows: [legacyNote] } = await legacy.query(`SELECT n.author_id,n.signer_name,v.appointment_id
        FROM clinical.note n JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(n.tenant_id,n.location_id,n.visit_id)
        WHERE n.signed_at IS NOT NULL ORDER BY n.signed_at LIMIT 1`);
      assert.equal(legacyNote.signer_name, 'Dr. Maya Chen');
      await legacy.query('UPDATE identity.staff SET name=$2 WHERE id=$1', [legacyNote.author_id, 'Dr. Maya Renamed']);
      try {
        assert.equal((await legacy.query('SELECT signer_name FROM clinical.note WHERE author_id=$1 LIMIT 1',
          [legacyNote.author_id])).rows[0].signer_name, 'Dr. Maya Chen');
        await assert.rejects(legacy.query('UPDATE clinical.note SET signer_name=$2 WHERE author_id=$1',
          [legacyNote.author_id, 'Dr. Maya Renamed']), /Signed notes cannot be changed/);
      } finally {
        await legacy.query('UPDATE identity.staff SET name=$2 WHERE id=$1', [legacyNote.author_id, 'Dr. Maya Chen']);
      }
    } finally { await legacy.end(); }
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    let cookie = '';
    const request = async (path, expected = 200, method = 'GET', body) => {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(base + path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    await request('clinic', 401);
    const branding = await request('branding', 200);
    assert.equal(branding.clinic_name, 'Willow Creek Veterinary');
    const loginRes = await fetch(base + 'auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@willowcreek.vet', password: 'demo1234' }),
    });
    assert.equal(loginRes.status, 200);
    const { user: actor } = await loginRes.json();
    cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.match(cookie, /^ovc_session=/);
    async function assertViewAudit(action, subjectId) {
      const db = new pg.Client({ connectionString: url.href });
      await db.connect();
      try {
        const { rows: [event] } = await db.query(`SELECT actor_id,tenant_id,location_id FROM audit.event
          WHERE action=$1 AND subject_id=$2 LIMIT 1`, [action, subjectId]);
        assert.deepEqual(event, { actor_id: actor.id, tenant_id: actor.tenant_id, location_id: actor.location_id });
      } finally { await db.end(); }
    }
    const { today, providers } = await request('clinic');
    const legacyPatientPath = 'patients/00000000-0000-4000-8000-000000000099';
    const legacyChart = await request(legacyPatientPath + '/chart');
    assert.deepEqual(legacyChart.weights.map(({ weight_kg, date }) => ({ weight_kg, date })), [
      { weight_kg: '28.000', date: '2020-12-22' },
      { weight_kg: '25.000', date: '2020-11-22' },
    ]);
    const latestLegacyWeight = legacyChart.weights[0];
    assert.deepEqual((await request(legacyPatientPath + '/identity')).latest_weight, latestLegacyWeight);
    const legacyFollowUp = legacyChart.visits.find(visit => visit.starts_at.startsWith('2020-12-23'));
    assert.deepEqual((await request('appointments/' + legacyFollowUp.appointment_id + '/visit')).previous_weight,
      { weight_kg: '28.000', date: '2020-12-22' });
    const futureDay = new Date(Date.parse(today) + 7 * 86400000).toISOString().slice(0, 10);
    const settings = await request('reminder-settings');
    const wellnessRule = settings.find(rule => rule.type_id === 'wellness');
    assert.equal(wellnessRule.lead_minutes, 1440);
    const rule = await request('reminder-settings/wellness', 200, 'PUT', { ...wellnessRule, lead_minutes: 60 });
    assert.equal(rule.lead_minutes, 60);
    const owner = await request('clients', 201, 'POST', {
      name: 'Reminder Test', email: 'reminder@example.test', phone: '+13125550100', reminder_email: true, reminder_sms: true,
    });
    const reminderPet = await request('clients/' + owner.id + '/patients', 201, 'POST', { name: 'Fern', species: 'Dog' });
    const scheduled = await request('appointments', 201, 'POST', {
      date: futureDay, time: '15:00', patient_id: reminderPet.id, provider_id: providers[0].id, type_id: 'wellness', reason: 'Private detail',
    });
    const reminderPath = 'appointments/' + scheduled.id;
    const history = () => request(reminderPath + '/reminders');
    const initial = await history();
    assert.deepEqual(initial.map(row => [row.channel, row.status]).sort(), [['email', 'queued'], ['sms', 'queued']]);
    const appointment = await request(reminderPath);
    assert.equal(Date.parse(appointment.starts_at) - Date.parse(initial[0].scheduled_at), 3600000);
    const latest = await request(reminderPath, 200, 'PATCH', { date: futureDay, time: '15:30', version: scheduled.version });
    const movedHistory = await history();
    assert.equal(movedHistory.filter(row => row.status === 'suppressed').length, 2);
    assert.equal(movedHistory.filter(row => row.status === 'queued').length, 2);
    assert.ok(movedHistory.filter(row => row.status === 'queued').every(row =>
      Date.parse(row.scheduled_at) - Date.parse(initial[0].scheduled_at) === 30 * 60000));
    await request('clients/' + owner.id, 200, 'PUT', { ...owner, reminder_sms: false });
    assert.equal((await history()).filter(row => row.status === 'queued' && row.channel === 'sms').length, 0);
    await request(reminderPath + '/status', 200, 'POST', { version: latest.version, status: 'cancelled', reason: 'Test' });
    assert.equal((await history()).filter(row => row.status === 'queued').length, 0);
    const deliveryBooking = { date: futureDay, time: '16:30', patient_id: reminderPet.id,
      provider_id: providers[0].id, type_id: 'wellness', reason: 'Private detail' };
    const delivery = await request('appointments', 201, 'POST', deliveryBooking);
    const deliveryPath = 'appointments/' + delivery.id;
    assert.deepEqual((await request(deliveryPath + '/reminders')).map(row => row.channel), ['email']);
    await request(deliveryPath + '/status', 200, 'POST', { version: delivery.version, status: 'confirmed' });
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { pool } from './dist/server/db.js';
      import { deliverNext, DeliveryFailure } from './dist/server/reminder-worker.js';
      const makeDue = () => pool.query("UPDATE scheduling.reminder SET next_attempt_at=now() WHERE appointment_id=$1",
        [process.env.TEST_APPOINTMENT_ID]);
      try {
        await makeDue();
        const providers = {
          email: async () => { throw new DeliveryFailure('Temporary rejection', true); },
          sms: async () => assert.fail('SMS was not opted in'),
        };
        const queueState = async () => (await pool.query(
          'SELECT status, attempts, claimed_at FROM scheduling.reminder WHERE appointment_id=$1',
          [process.env.TEST_APPOINTMENT_ID])).rows;
        const before = await queueState();
        assert.deepEqual(before, [{ status: 'queued', attempts: 0, claimed_at: null }]);
        for (const [setting, value] of [
          ['APPOINTMENT_MESSAGE_KEY', 'too-short'],
          ['APPOINTMENT_MESSAGE_ORIGIN', 'http://clinic.example.test'],
        ]) {
          const previous = process.env[setting];
          process.env[setting] = value;
          try {
            await assert.rejects(deliverNext(providers), new RegExp(setting));
            assert.deepEqual(await queueState(), before, setting + ' must not consume a queued job');
          } finally { process.env[setting] = previous; }
        }
        assert.equal(await deliverNext(providers), true);
        assert.equal(await deliverNext(providers), false);
        await makeDue();
        let sends = 0;
        providers.email = async message => {
          sends++;
          assert.equal(message.to, 'reminder@example.test');
          assert.match(message.body, /Willow Creek Veterinary/);
          assert.doesNotMatch(message.body, /Private detail/);
        };
        assert.deepEqual((await Promise.all([deliverNext(providers), deliverNext(providers)])).sort(), [false, true]);
        assert.equal(sends, 1);
      } finally { await pool.end(); }
    `], { env: { ...env, TEST_APPOINTMENT_ID: delivery.id } });
    const sentHistory = await request(deliveryPath + '/reminders');
    const [sent] = sentHistory;
    assert.equal(sent.status, 'sent');
    assert.equal(sent.attempts, 2);
    assert.ok(sent.sent_at);
    const communications = await request('patients/' + reminderPet.id + '/chart/timeline?kind=communication');
    assert.equal(communications[0].title, 'Email reminder sent');
    assert.equal(communications[0].appointment_id, delivery.id);
    const { version: confirmedVersion } = await request(deliveryPath);
    await request(deliveryPath, 200, 'PATCH', { date: futureDay, time: deliveryBooking.time, version: confirmedVersion });
    assert.deepEqual(await request(deliveryPath + '/reminders'), sentHistory);
    const pending = await request('appointments', 201, 'POST', { ...deliveryBooking, time: '17:30' });
    assert.deepEqual((await request('patients/' + reminderPet.id + '/chart')).reminders.map(row => row.channel), ['email']);
    await request('clients/' + owner.id + '/patients/' + reminderPet.id, 200, 'PUT', { ...reminderPet, deceased: true });
    assert.equal((await request('appointments/' + pending.id + '/reminders'))[0].status, 'suppressed');
    const commsRule = await request('reminder-settings/wellness', 200, 'PUT', {
      ...rule, confirmation_email: true, confirmation_sms: true, confirmation_lead_minutes: 0,
      confirmation_template: 'Booking notice from {clinic} for {date} at {time}.',
    });
    assert.equal(commsRule.confirmation_email, true);
    const smsSid = 'SM' + '2'.repeat(32);
    const contact = await request('clients', 201, 'POST', {
      name: 'Confirmation Test', email: 'confirm@example.test', phone: '+13125550110', reminder_email: true, reminder_sms: true,
    });
    const commsPet = await request('clients/' + contact.id + '/patients', 201, 'POST', { name: 'Reed & Clover', species: 'Dog' });
    const bookCommsVisit = time => request('appointments', 201, 'POST', { ...deliveryBooking, patient_id: commsPet.id, time });
    const commsBooking = await bookCommsVisit('15:00');
    const appointmentPath = 'appointments/' + commsBooking.id;
    const getMessages = () => request(appointmentPath + '/reminders');
    const notices = await getMessages();
    assert.deepEqual(notices.map(({ kind, channel, status }) => [kind, channel, status]), [
      ['confirmation', 'email', 'queued'], ['confirmation', 'sms', 'queued'],
      ['reminder', 'email', 'queued'], ['reminder', 'sms', 'queued'],
    ]);
    assert.ok(Date.parse(notices[0].scheduled_at) < Date.parse(notices[2].scheduled_at));
    const runConfirmations = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { pool } from './dist/server/db.js';
      import { deliverNext } from './dist/server/reminder-worker.js';
      const messages = {};
      const providers = {
        email: async message => { messages.email = message; },
        sms: async message => { messages.sms = message; return process.env.TEST_SMS_SID; },
      };
      try { while (await deliverNext(providers)) {} console.log(JSON.stringify(messages)); }
      finally { await pool.end(); }
    `], { env: { ...env, TEST_SMS_SID: smsSid } }));
    const { email, sms } = runConfirmations();
    assert.match(email.body, /Booking notice from Willow Creek Veterinary/);
    assert.doesNotMatch(email.body, /Private detail/);
    const action = (link, action) => fetch(link, { method: 'POST', body: new URLSearchParams({ action }) });
    const publicPage = async (response, status, title, showSummary = true) => {
      assert.equal(response.status, status);
      assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      const html = await response.text();
      assert.ok(html.includes(title));
      assert.match(html, /Willow Creek Veterinary/);
      assert.match(html, /href="\/appointment-message.css"/);
      assert.match(html, /href="tel:3125550100"/);
      assert.match(html, /href="mailto:desk@clinic.example.test"/);
      if (showSummary) {
        assert.match(html, /Reed &amp; Clover/);
        assert.match(html, /<time datetime="[^"]+">/);
      } else assert.doesNotMatch(html, /Reed &amp; Clover|Appointment details/);
    };
    await publicPage(await fetch(email.manage), 200, 'Manage your appointment');
    const stylesheet = await fetch(env.APPOINTMENT_MESSAGE_ORIGIN + '/appointment-message.css');
    assert.equal(stylesheet.status, 200);
    assert.match(await stylesheet.text(), /\.msg-summary/);
    assert.equal((await request(appointmentPath)).status, 'booked');
    assert.equal((await action(email.manage.slice(0, -43) + 'x'.repeat(43), 'confirm')).status, 410);
    await publicPage(await action(email.manage, 'confirm'), 200, 'Appointment confirmed.');
    const confirmed = await request(appointmentPath);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal((await action(email.manage, 'confirm')).status, 200);
    assert.equal((await request(appointmentPath)).version, confirmed.version);
    const hook = (path, fields, invalid = false) => {
      const url = base + 'appointment-messages/twilio/' + path;
      const form = { ...fields, AccountSid: env.TWILIO_ACCOUNT_SID };
      const signature = createHmac('sha1', env.TWILIO_AUTH_TOKEN)
        .update(url + Object.keys(form).sort().map(k => k + form[k]).join('')).digest('base64');
      return fetch(url, { method: 'POST', headers: { 'X-Twilio-Signature': invalid ? 'invalid' : signature }, body: new URLSearchParams(form) });
    };
    const receipt = 'status/' + sms.id;
    const delivered = { MessageSid: smsSid, MessageStatus: 'delivered' };
    assert.equal((await hook(receipt, delivered, true)).status, 403);
    assert.equal((await hook(receipt, { ...delivered, MessageSid: 'SM' + '3'.repeat(32) })).status, 204);
    assert.equal((await getMessages()).find(row => row.id === sms.id).status, 'sent');
    const chartCommunications = () => request('patients/' + commsPet.id + '/chart/timeline?kind=communication');
    assert.deepEqual(new Set((await chartCommunications()).map(row => row.id)), new Set([email.id, sms.id]));
    assert.equal((await hook(receipt, { ...delivered, MessageStatus: 'undelivered' })).status, 204);
    assert.equal((await getMessages()).find(row => row.id === sms.id).status, 'failed');
    const failedCommunication = (await chartCommunications()).find(row => row.id === sms.id);
    assert.equal((await hook(receipt, delivered)).status, 204);
    assert.equal((await hook(receipt, { ...delivered, MessageStatus: 'undelivered' })).status, 204);
    const deliveredMessage = (await getMessages()).find(row => row.id === sms.id);
    assert.equal(deliveredMessage.status, 'delivered');
    assert.ok(deliveredMessage.delivered_at);
    assert.deepEqual(new Set((await chartCommunications()).map(row => row.id)), new Set([email.id, sms.id]),
      'A delivery receipt must not remove the SMS from the chart');
    assert.equal(failedCommunication?.title, 'SMS delivery failed');
    const commsMoved = await request(appointmentPath, 200, 'PATCH', { date: futureDay, time: '15:30', version: confirmed.version });
    await publicPage(await fetch(email.manage), 410, 'This appointment link is no longer available.', false);
    assert.equal((await action(email.manage, 'cancel')).status, 410);
    assert.equal((await request(appointmentPath)).version, commsMoved.version);
    const stop = { From: contact.phone, To: env.TWILIO_FROM_NUMBER, Body: 'STOP', MessageSid: 'SM' + '4'.repeat(32) };
    assert.equal((await hook('inbound', stop, true)).status, 403);
    const getContact = async () => (await request('clients?q=Confirmation%20Test'))[0];
    assert.equal((await getContact()).reminder_sms, true);
    assert.equal((await hook('inbound', stop)).status, 200);
    assert.equal((await hook('inbound', stop)).status, 200);
    assert.equal((await getContact()).reminder_sms, false);
    const blockedSms = await request('clients/' + contact.id, 409, 'PUT', { ...await getContact(), reminder_sms: true });
    assert.match(blockedSms.message, /opted out by SMS/);
    assert.ok((await getMessages()).filter(row => row.channel === 'sms').every(row => !['queued', 'sending'].includes(row.status)));
    const fresh = runConfirmations().email;
    await publicPage(await action(fresh.manage, 'cancel'), 200, 'Appointment cancelled.');
    assert.equal((await request(appointmentPath)).status, 'cancelled');
    assert.equal((await action(fresh.manage, 'cancel')).status, 410);
    await publicPage(await fetch(fresh.unsubscribe), 200, 'Unsubscribe from appointment emails');
    const editorSnapshot = await getContact();
    assert.equal(editorSnapshot.reminder_email, true);
    await publicPage(await action(fresh.unsubscribe, ''), 200, 'You’re unsubscribed.');
    await publicPage(await fetch(fresh.unsubscribe), 410, 'This unsubscribe link is no longer available.', false);
    assert.equal((await getContact()).reminder_email, false);
    const unsubscribed = await getContact();
    assert.equal(unsubscribed.name, editorSnapshot.name);
    assert.equal(unsubscribed.reminder_email, false, 'Unrelated staff edit must not restore stale email consent');

    const otherStaffClient = await request('clients', 201, 'POST', {
      name: 'Concurrent Contact', email: 'old@example.test', reminder_email: true,
    });
    const otherStaffPet = await request('clients/' + otherStaffClient.id + '/patients', 201, 'POST', {
      name: 'Basil', species: 'Dog',
    });
    const otherBooking = await request('appointments', 201, 'POST', {
      ...deliveryBooking, patient_id: otherStaffPet.id, time: '17:00',
    });
    await request('clients/' + otherStaffClient.id, 200, 'PUT', {
      ...otherStaffClient, email: 'current@example.test',
    });
    const vite = await createServer({
      configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
    });
    const consentDb = new pg.Client({ connectionString: url.href });
    try {
      const { clientEditorPayload } = await vite.ssrLoadModule('/web/registry.tsx');
      await consentDb.connect();
      const updates = (client, fields, edits) => {
        const { name, email, phone, appointment_contact } = client;
        return clientEditorPayload({ name, email, phone, appointment_contact, ...fields }, client, edits);
      };
      for (const [snapshot, readClient, expectedEmail, expectedConsent] of [
        [editorSnapshot, getContact, editorSnapshot.email, false],
        [otherStaffClient, async () => (await request('clients?q=Concurrent%20Contact'))[0], 'current@example.test', true],
      ]) {
        const conflict = await request('clients/' + snapshot.id, 409, 'PUT', updates(snapshot, { name: 'Unrelated edit' }, {}));
        assert.match(conflict.message, /reload/i);
        const current = await readClient();
        assert.equal(current.name, snapshot.name);
        assert.equal(current.email, expectedEmail);
        assert.equal(current.reminder_email, expectedConsent);
      }
      const queued = await request('appointments/' + otherBooking.id + '/reminders');
      assert.ok(queued.length && queued.every(message => message.status === 'queued'));
      const optedIn = await request('clients/' + contact.id, 200, 'PUT', updates(unsubscribed, {}, { reminder_email: true }));
      assert.equal(optedIn.reminder_email, true, 'Staff can still explicitly record email consent');

      let consentClient = await request('clients', 201, 'POST', {
        name: 'Consent Matrix', email: 'matrix@example.test', phone: '+13125550171',
      });
      const state = async () => (await consentDb.query(`
        SELECT CASE WHEN reminder_email_changed_at IS NOT NULL THEN reminder_email END AS email,
          CASE WHEN reminder_sms_changed_at IS NOT NULL THEN reminder_sms END AS sms
        FROM registry.client WHERE id=$1`, [consentClient.id])).rows[0];
      const audits = async () => (await consentDb.query(`
        SELECT action FROM audit.event WHERE subject_id=$1 AND action LIKE 'client.reminder.%' ORDER BY action
      `, [consentClient.id])).rows.map(row => row.action);

      for (const [label, fields, edits, expected, event] of [
        ['preference only', { appointment_contact: 'email' }, {}, { email: null, sms: null }],
        ['name only', { name: 'Consent Matrix Renamed' }, {}, { email: null, sms: null }],
        ['explicit email on', {}, { reminder_email: true }, { email: true, sms: null }, 'client.reminder.email.opted_in'],
        ['explicit SMS on', {}, { reminder_sms: true }, { email: true, sms: true }, 'client.reminder.sms.opted_in'],
        ['explicit email off', {}, { reminder_email: false }, { email: false, sms: true }, 'client.reminder.email.opted_out'],
        ['explicit SMS off', {}, { reminder_sms: false }, { email: false, sms: false }, 'client.reminder.sms.opted_out'],
        ['new email with consent', { email: 'opted-in@example.test' }, { reminder_email: true }, { email: true, sms: false }, 'client.reminder.email.opted_in'],
        ['new phone with consent', { phone: '+13125550172' }, { reminder_sms: true }, { email: true, sms: true }, 'client.reminder.sms.opted_in'],
        ['new email without consent', { email: 'unrecorded@example.test' }, {}, { email: null, sms: true }],
        ['new phone without consent', { phone: '+13125550173' }, {}, { email: null, sms: null }],
      ]) {
        const previous = await audits();
        consentClient = await request('clients/' + consentClient.id, 200, 'PUT', updates(consentClient, fields, edits));
        assert.deepEqual(await state(), expected, label);
        assert.deepEqual(await audits(), event ? [...previous, event].sort() : previous, label);
      }
    } finally {
      await consentDb.end();
      await vite.close();
    }
    const invalidClient = await request('clients', 400, 'POST', { name: ' ', email: 'not-an-email' });
    assert.equal(invalidClient.message, 'Name is required. Enter a valid email.');
    const seeded = await request('appointments?date=' + today);
    assert.ok(seeded.length > 0);
    for (const appointment of seeded) {
      assert.equal((await request('appointments/' + appointment.id)).id, appointment.id);
    }
    const checkedIn = seeded.find(appointment => appointment.status === 'checked_in');
    assert.ok(checkedIn);
    assert.deepEqual(await request('appointments/' + checkedIn.id + '/visit'), { note: null });
    const client = await request('clients', 201, 'POST', { name: 'Taylor Test', phone: '(555) 0123', email: 'taylor@example.test' });
    await request('clients/' + client.id, 200, 'PUT', { ...client, name: 'Taylor Updated' });
    const pet = await request('clients/' + client.id + '/patients', 201, 'POST',
      { name: 'Miso', species: 'Cat', sex: 'Female', microchip: '123456', birth_date: '2021-06-14',
        reproductive_status: 'Spayed', markings: 'Seal point', rabies_tag: 'R-148',
        insurer: 'Example Pet Insurance', insurance_policy: 'P-510', photo_data_url: photo });
    const chartPath = 'patients/' + pet.id + '/chart';
    const identityPath = 'patients/' + pet.id + '/identity';
    const petPath = 'clients/' + client.id + '/patients/' + pet.id;
    assert.match((await request(petPath, 400, 'PUT', { ...pet, estimated_age_months: 11 })).message, /birth date or an estimated age/);
    const estimated = await request(petPath, 200, 'PUT', { ...pet, birth_date: null, estimated_age_months: 60 });
    assert.equal(estimated.estimated_age_months, 60);
    assert.equal(estimated.estimated_age_on, today);
    const zoneDb = new pg.Client({ connectionString: url.href });
    await zoneDb.connect();
    try {
      const clock = await zoneDb.query(`SELECT (now() AT TIME ZONE 'UTC')::date::text AS utc,
        (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text AS east,
        (now() AT TIME ZONE 'Etc/GMT+12')::date::text AS west`);
      const { utc, east, west } = clock.rows[0];
      const ahead = east > utc;
      const clinicDay = ahead ? east : west;
      assert.notEqual(clinicDay, utc);
      try {
        await zoneDb.query('UPDATE identity.location SET time_zone=$1 WHERE id=$2',
          [ahead ? 'Pacific/Kiritimati' : 'Etc/GMT+12', actor.location_id]);
        const dated = await request(petPath, 200, 'PUT', { ...pet, birth_date: clinicDay });
        assert.equal(dated.birth_date, clinicDay);
        if (!ahead) {
          assert.match((await request(petPath, 400, 'PUT', { ...pet, birth_date: utc })).message, /Birth date must not be in the future/);
        }
        const localEstimate = await request(petPath, 200, 'PUT', { ...pet, birth_date: null, estimated_age_months: 61 });
        assert.equal(localEstimate.estimated_age_on, clinicDay);
        const dateTestClient = await request('clients', 201, 'POST', { name: 'Date Boundary Test' });
        const newEstimate = await request('clients/' + dateTestClient.id + '/patients', 201, 'POST',
          { name: 'Dated Estimate', species: 'Cat', estimated_age_months: 12 });
        assert.equal(newEstimate.estimated_age_on, clinicDay);
      } finally {
        await zoneDb.query('UPDATE identity.location SET time_zone=$1 WHERE id=$2', ['America/Chicago', actor.location_id]);
      }
    } finally { await zoneDb.end(); }
    await request(petPath, 200, 'PUT', { ...pet, estimated_age_months: null });
    const { patient: demographics, weights: initialWeights } = await request(chartPath);
    assert.deepEqual(initialWeights, []);
    for (const key of ['name', 'species', 'sex', 'birth_date', 'microchip', 'reproductive_status', 'markings', 'rabies_tag', 'insurer', 'insurance_policy']) {
      assert.equal(demographics[key], pet[key], key);
    }
    const identity = await request(identityPath);
    assert.equal(identity.client, 'Taylor Updated');
    assert.equal(identity.photo_data_url, photo);
    assert.equal(identity.insurance_policy, undefined);
    assert.equal(identity.latest_weight, null);
    await assertViewAudit('chart.identity.viewed', pet.id);
    const otherClient = await request('clients', 201, 'POST', { name: 'Other owner' });
    const duplicate = await request('clients/' + otherClient.id + '/patients', 409, 'POST',
      { name: 'Other cat', species: 'Cat', microchip: ' 123456 ' });
    assert.match(duplicate.message, /already registered to another patient/);
    await request('clients/' + client.id + '/patients/' + pet.id, 200, 'PUT', { ...pet, breed: 'Siamese' });
    for (const search of ['Taylor Updated', 'miso', '(555) 0123', '123456']) {
      const [found] = await request('clients?q=' + encodeURIComponent(search));
      assert.equal(found.id, client.id);
      assert.equal(found.patients[0].breed, 'Siamese');
      assert.equal(found.patients[0].birth_date, '2021-06-14');
    }
    const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
    const booking = { patient_id: pet.id, provider_id: providers[0].id, type_id: 'wellness', date: yesterday, time: '16:15', reason: 'Wellness exam' };
    const skipped = await request('appointments', 400, 'POST', { ...booking, date: '2027-03-14', time: '02:30' });
    assert.match(skipped.message, /skipped when the clocks change/);
    const { hours: originalHours } = await request('clinic-settings');
    await request('clinic-settings/hours', 200, 'PUT', {
      hours: originalHours.map(day => day.weekday === 0 ? { ...day, open_time: '00:00' } : day),
    });
    const validTime = await request('appointments', 201, 'POST', { ...booking, date: '2027-03-14', time: '03:30' });
    assert.equal((await request('appointments/' + validTime.id)).starts_at, '2027-03-14T08:30:00.000Z');
    await request('clinic-settings/hours', 200, 'PUT', { hours: originalHours });
    const { id, version } = await request('appointments', 201, 'POST', booking);
    await request('appointments', 409, 'POST', booking);
    const path = 'appointments/' + id;
    const reschedule = { version, date: yesterday, time: '16:45' };
    const moved = await request(path, 200, 'PATCH', reschedule);
    assert.equal((await request(path)).local_time, '16:45');
    assert.equal(Date.parse(moved.ends_at) - Date.parse(moved.starts_at), 30 * 60000);
    assert.match((await request(path, 409, 'PATCH', { ...reschedule, time: '16:50' })).message, /Refresh the schedule/);
    assert.equal((await request(path)).local_time, '16:45');
    const nextDay = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
    const early = await request('appointments', 201, 'POST', { ...booking, date: nextDay });
    const earlyPath = 'appointments/' + early.id;
    const checkEarly = { version: early.version, status: 'checked_in' };
    assert.match((await request(earlyPath + '/status', 409, 'POST', checkEarly)).message, /Confirm early check-in/);
    const arrivedAt = new Date().toISOString();
    await request(earlyPath + '/status', 400, 'POST', { ...checkEarly, acknowledge_future: true, arrived_at: 'bad-date' });
    const impossibleArrival = await request(earlyPath + '/status', 400, 'POST', {
      ...checkEarly, acknowledge_future: true, arrived_at: new Date(Date.now() - 6 * 60_000).toISOString(),
    });
    assert.match(impossibleArrival.message, /before this appointment/);
    const farFuture = await request(earlyPath + '/status', 400, 'POST', { ...checkEarly, acknowledge_future: true,
      arrived_at: new Date(Date.now() + 6 * 60_000).toISOString() });
    assert.match(farFuture.message, /five minutes in the future/);
    await request(earlyPath + '/status', 400, 'POST', { ...checkEarly, status: 'confirmed', arrived_at: arrivedAt });
    const earlyArrival = await request(earlyPath + '/status', 200, 'POST', { ...checkEarly, acknowledge_future: true, arrived_at: arrivedAt });
    assert.equal((await request(earlyPath)).status_at, arrivedAt);
    const skewed = await request('appointments', 201, 'POST', { ...booking, patient_id: checkedIn.patient_id, date: nextDay, time: '17:00' });
    const skewedPath = 'appointments/' + skewed.id;
    const beforeReplay = Date.now();
    await request(skewedPath + '/status', 200, 'POST', {
      ...checkEarly, version: skewed.version, acknowledge_future: true, arrived_at: new Date(beforeReplay + 4 * 60_000).toISOString(),
    });
    const clampedTime = Date.parse((await request(skewedPath)).status_at);
    assert.ok(clampedTime >= beforeReplay && clampedTime <= Date.now());
    const slow = await request('appointments', 201, 'POST', { ...booking, patient_id: checkedIn.patient_id, date: nextDay, time: '15:00' });
    const slowPath = 'appointments/' + slow.id;
    const bookedAt = (await request(slowPath)).status_at;
    const slowConfirmed = await request(slowPath + '/status', 200, 'POST', { version: slow.version, status: 'confirmed' });
    const confirmedAt = (await request(slowPath)).status_at;
    assert.ok(Date.parse(confirmedAt) > Date.parse(bookedAt));
    await request(slowPath + '/status', 200, 'POST', {
      ...checkEarly, version: slowConfirmed.version, acknowledge_future: true, arrived_at: new Date(Date.parse(confirmedAt) - 4 * 60_000).toISOString(),
    });
    assert.equal((await request(slowPath)).status_at, confirmedAt);
    const earlyDoctor = await request(earlyPath + '/status', 200, 'POST', { version: earlyArrival.version, status: 'with_doctor' });
    const earlyReady = await request(earlyPath + '/status', 200, 'POST', { version: earlyDoctor.version, status: 'ready_for_checkout' });
    const unsignedPayment = { version: earlyReady.version, method: 'cash', lines: [
      { description: 'Exam', quantity: 1, unit_price_minor: 5500, override_reason: 'Early appointment special' },
    ] };
    assert.match((await request(earlyPath + '/checkout', 409, 'POST', unsignedPayment)).message, /SOAP note is unsigned/);
    assert.equal((await request(earlyPath + '/checkout')).receipt, null);
    const acknowledged = await request(earlyPath + '/checkout', 201, 'POST', { ...unsignedPayment, acknowledge_unsigned: true });
    assert.ok(Number.isFinite(Date.parse(acknowledged.recorded_at)));
    const status = (version, status, expected = 200) => request(path + '/status', expected, 'POST', { version, status });
    await status(moved.version, 'ready_for_checkout', 409);
    assert.ok(!(await request('board')).some(row => row.id === id));
    const wrongStaff = await fetch(base + path + '/status', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-ovc-expected-staff': randomUUID() },
      body: JSON.stringify({ version: moved.version, status: 'checked_in' }),
    });
    assert.equal(wrongStaff.status, 401);
    assert.equal((await request(path)).version, moved.version);
    const arrived = await status(moved.version, 'checked_in');
    assert.ok((await request('board')).some(row => row.id === id && row.status === 'checked_in'));
    assert.ok(!(await request('appointments?date=' + today)).some(row => row.id === id));
    assert.match((await status(moved.version, 'checked_in', 409)).message, /changed.*Refresh/);
    assert.equal((await request(path)).has_visit, true);
    assert.deepEqual(await request(path + '/visit'), { note: null });
    const stockTemplate = await request(path + '/visit/template');
    assert.match(stockTemplate.subjective, /Wellness exam/);
    const customTemplate = { subjective: 'Wellness history: diet and activity', objective: '', assessment: '', plan: '' };
    assert.deepEqual(await request(path + '/visit/template', 200, 'PUT', customTemplate), customTemplate);
    assert.deepEqual(await request(earlyPath + '/visit/template'), customTemplate);
    const otherType = seeded.find(appointment => appointment.has_visit && appointment.type_id !== booking.type_id);
    assert.ok(otherType);
    assert.notDeepEqual(await request('appointments/' + otherType.id + '/visit/template'), customTemplate);
    await request(path + '/visit/addenda', 409, 'POST', { body: 'Cannot amend an unsigned note.' });
    const note = { version: 0, subjective: 'Eating well.', objective: 'Bright and alert.', assessment: 'Healthy cat', plan: 'Annual follow-up', weight_kg: '27,5' };
    const vitals = { temperature_c: 38.4, heart_rate: 120, respiratory_rate: 28, mucous_membranes: 'Pink and moist',
      crt_seconds: 1.5, pain_score: 0, body_condition_score: 5 };
    assert.match((await request(path + '/visit/note', 400, 'PUT', { ...note, weight_kg: '2,7.5' })).message, /Enter a weight/);
    await request(path + '/visit/note', 400, 'PUT', { ...note, vitals: { ...vitals, body_condition_score: 10 } });
    const exam = { ...defaultExam, skin_coat: 'abnormal', neurologic: 'not_examined' };
    await request(path + '/visit/note', 400, 'PUT', { ...note, exam: { ...exam, skin_coat: 'unrecognized' } });
    const draftInput = { ...note, vitals, exam, draft_write_id: randomUUID() };
    const examOnly = { version: 0, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, sign: true };
    const examPath = 'appointments/' + otherType.id + '/visit/note';
    await request(examPath, 400, 'PUT', { ...examOnly, exam: defaultExam });
    const signedExam = await request(examPath, 200, 'PUT', { ...examOnly, exam });
    assert.ok(signedExam.signed_at);
    assert.deepEqual(signedExam.exam, exam);
    const draft = await request(path + '/visit/note', 200, 'PUT', draftInput);
    assert.deepEqual(await request(path + '/visit/note', 200, 'PUT', draftInput), draft);
    assert.deepEqual(draft.exam, exam);
    assert.deepEqual(draft.vitals, vitals);
    await request(path + '/visit/note', 409, 'PUT', note);
    assert.equal(draft.weight_kg, '27.500');
    const leadingDecimal = await request(path + '/visit/note', 200, 'PUT', { ...note, version: draft.version, weight_kg: '.5' });
    assert.equal(leadingDecimal.weight_kg, '0.500');
    const doctorLogin = await fetch(base + 'auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'maya@willowcreek.vet', password: 'demo1234' }),
    });
    assert.equal(doctorLogin.status, 200);
    const wrongAccountCookie = doctorLogin.headers.get('set-cookie').split(';')[0];
    const signingCookie = cookie;
    cookie = wrongAccountCookie;
    for (const sign of [false, true]) {
      assert.match((await request(path + '/visit/note', 403, 'PUT', {
        ...note, sign, version: leadingDecimal.version, expected_author_id: actor.id,
      })).message, /signed-in account changed/);
    }
    cookie = signingCookie;
    const signed = await request(path + '/visit/note', 200, 'PUT', { ...note, version: leadingDecimal.version, sign: true });
    assert.ok(signed.signed_at);
    assert.equal(signed.signer_name, actor.name);
    assert.deepEqual(signed.exam, exam);
    assert.deepEqual(signed.vitals, vitals);
    await request(path + '/visit/note', 409, 'PUT', { ...note, version: signed.version });
    assert.equal((await request(path + '/visit')).note.weight_kg, '27.500');
    const techLogin = await fetch(base + 'auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'jamie@willowcreek.vet', password: 'demo1234' }),
    });
    assert.equal(techLogin.status, 200);
    const { user: techUser } = await techLogin.json();
    const adminCookie = cookie;
    cookie = techLogin.headers.get('set-cookie').split(';')[0];
    await request(path + '/visit/template', 403, 'PUT', customTemplate);
    await request(path + '/visit/addenda', 403, 'POST', { body: 'Unauthorized correction.' });
    cookie = adminCookie;
    await request(path + '/visit/addenda', 400, 'POST', { body: '  ' });
    const correction = { id: randomUUID(), body: 'Correction: skin finding was on the left flank.' };
    cookie = wrongAccountCookie;
    assert.match((await request(path + '/visit/addenda', 403, 'POST', {
      ...correction, expected_author_id: actor.id,
    })).message, /signed-in account changed/);
    cookie = signingCookie;
    const amendment = await request(path + '/visit/addenda', 201, 'POST', correction);
    assert.equal(amendment.author_id, actor.id);
    assert.equal(amendment.author_name, actor.name);
    assert.ok(Date.parse(amendment.signed_at) >= Date.parse(signed.signed_at));
    assert.deepEqual(await request(path + '/visit/addenda', 201, 'POST', correction), amendment);
    await request(path + '/visit/addenda', 409, 'POST', { ...correction, body: 'Different correction.' });
    assert.deepEqual((await request(path + '/visit')).addenda, [amendment]);
    assert.deepEqual((await request(path + '/visit')).note, signed);
    const legalDb = new pg.Client({ connectionString: url.href });
    await legalDb.connect();
    try {
      await assert.rejects(legalDb.query("UPDATE clinical.note_addendum SET body='changed' WHERE id=$1", [amendment.id]), /Posted records cannot be changed/);
      await assert.rejects(legalDb.query('DELETE FROM clinical.note_addendum WHERE id=$1', [amendment.id]), /Posted records cannot be changed/);
      const { rows } = await legalDb.query(`SELECT action, actor_id FROM audit.event
        WHERE subject_id=$1 AND action='note.addendum_signed'`, [amendment.id]);
      assert.deepEqual(rows, [{ action: 'note.addendum_signed', actor_id: actor.id }]);
    } finally { await legalDb.end(); }
    const doctor = await status(arrived.version, 'with_doctor');
    const ready = await status(doctor.version, 'ready_for_checkout');
    assert.deepEqual(await request(path + '/checkout'), { receipt: null, note_signed: true, missed_charges: [],
      pending_orders: [], excluded_charges: [], duplicate_charges: [] });
    const charge = { version: ready.version, method: 'cash', lines: [
      { description: 'Wellness exam', quantity: 1, unit_price_minor: 6500, override_reason: 'Legacy exam rate' },
      { description: 'Nail trim', quantity: 2, unit_price_minor: 1050, override_reason: 'Unlisted nail trim' },
    ] };
    const paid = await request(path + '/checkout', 201, 'POST', charge);
    assert.equal(paid.total_minor, '8600');
    assert.equal(paid.amount_minor, '8600');
    assert.equal(paid.lines[1].total_minor, '2100');
    await request(path + '/checkout', 409, 'POST', charge);
    assert.equal((await request(path)).status, 'checked_out');
    assert.ok((await request('board')).some(row => row.id === id && row.status === 'checked_out'));
    assert.deepEqual((await request(path + '/checkout')).receipt, paid);

    const baseline = (await request(earlyPath + '/visit')).previous_weight;
    assert.deepEqual(baseline, { weight_kg: '27.500', date: today });
    assert.equal(isWeightWarning(30.25, Number(baseline.weight_kg)), false);
    assert.equal(isWeightWarning(30.251, Number(baseline.weight_kg)), true);
    assert.equal(isWeightWarning(24.749, Number(baseline.weight_kg)), true);
    assert.equal(kgToLb(0.45359237), 1);
    await request(earlyPath + '/visit/note', 200, 'PUT', { ...note, weight_kg: '30.251' });
    const followUp = await request('appointments', 201, 'POST', { ...booking, date: today, time: '15:00' });
    const followUpPath = 'appointments/' + followUp.id;
    await request(followUpPath + '/status', 200, 'POST', { version: followUp.version, status: 'checked_in' });
    assert.deepEqual((await request(followUpPath + '/visit')).previous_weight, { weight_kg: '30.251', date: today });

    const entry = { title: 'Recorded item', occurred_on: today, appointment_id: id };
    await request(chartPath + '/entries', 400, 'POST', { ...entry, kind: 'problem' });
    await request(chartPath + '/entries', 404, 'POST', { ...entry, kind: 'allergy', appointment_id: checkedIn.id });
    const entered = await Promise.all([
      ['allergy', 'Penicillin reaction'], ['problem', 'Chronic dermatitis', '1000'], ['medication', 'Current medication'],
      ['alert', 'DNR'], ['lab', 'CBC'], ['image', 'Chest radiograph'], ['diagnosis', 'Clinical diagnosis', '1001'],
      ['prescription', 'Prescription history'], ['vaccine', 'Rabies vaccine'], ['communication', 'Follow-up call'],
    ].map(([kind, title, venom_code]) => request(chartPath + '/entries', 201, 'POST', {
      ...entry, kind, title, venom_code, ...(kind === 'image' ? { image_data_url: photo } : {}),
    })));
    const summary = await request(chartPath);
    assert.deepEqual(summary.weights.map(row => row.weight_kg), ['30.251', '27.500']);
    assert.equal(summary.visits[0].appointment_id, early.id);
    assert.deepEqual(new Set(summary.entries.map(row => row.kind)), new Set(['allergy', 'problem', 'medication', 'alert', 'lab']));
    const banner = await request(identityPath);
    assert.equal(banner.latest_weight.date, today);
    assert.deepEqual(new Set(banner.safety.map(row => row.kind)), new Set(['allergy', 'problem', 'medication', 'alert']));
    const timeline = await request(chartPath + '/timeline');
    assert.deepEqual(new Set(timeline.map(row => row.kind)), new Set([...entered.map(row => row.kind), 'visit', 'note', 'invoice']));
    assert.ok(timeline.every((row, i) => !i || timeline[i - 1].occurred_on >= row.occurred_on));
    const diagnosis = entered.find(row => row.kind === 'diagnosis');
    assert.deepEqual(await request(chartPath + '/timeline?kind=diagnosis'), [diagnosis]);
    await assertViewAudit('chart.timeline.viewed', pet.id);
    const radiograph = entered.find(row => row.kind === 'image');
    assert.equal((await request(chartPath + '/images/' + radiograph.id)).image_data_url, photo);
    await assertViewAudit('chart.image.viewed', radiograph.id);
    await request(chartPath + '/timeline?kind=bogus', 400);
    await request(chartPath + '/entries/' + entered[0].id + '/resolve', 200, 'PATCH', {});
    assert.ok(!(await request(identityPath)).safety.some(row => row.kind === 'allergy'));
    assert.ok((await request(chartPath + '/timeline?kind=allergy'))[0].resolved_at);

    await request(followUpPath + '/visit/note', 200, 'PUT', { ...note, weight_kg: '40' });
    const reopened = await request(earlyPath + '/visit');
    assert.equal(reopened.note.weight_kg, '30.251');
    assert.deepEqual(reopened.previous_weight, { weight_kg: '40.000', date: today });
    assert.equal(isWeightWarning(28, Number(reopened.previous_weight.weight_kg)), true);

    const { id: itemId } = await request('catalog', 201, 'POST', {
      code: 'DRESS', description: 'Wound dressing', kind: 'product', category: 'Treatment', unit: 'each',
    });
    const feePath = 'catalog/' + itemId + '/fees';
    const fee = { level: 'standard', effective_on: yesterday, unit_price_minor: 1000, minimum_minor: 0,
      dispensing_minor: 100, discount_bps: 1000, tax_bps: 750 };
    const originalFee = await request(feePath, 201, 'POST', fee);
    await request(feePath, 409, 'POST', fee);
    await request(feePath, 201, 'POST', { ...fee, effective_on: nextDay, unit_price_minor: 3000 });
    const newService = { code: 'RECHECK', description: 'Recheck exam', kind: 'service', category: 'Treatment', unit: 'visit' };
    for (const unit of ['custom service unit', 'dose']) {
      const rejected = await request('catalog', 400, 'POST', { ...newService, unit });
      assert.match(rejected.message, /For service items, choose a dispense unit from: visit/);
    }
    assert.match((await request('catalog', 400, 'POST', { ...newService, unit: '' })).message, /unit is required/);
    await request('catalog', 400, 'POST', { ...newService, initial_fee: { ...fee, unit_price_minor: -1 } });
    assert.ok(!(await request('catalog')).some(row => row.code === newService.code));
    const initialFee = { ...fee, effective_on: today, unit_price_minor: 4500 };
    const { id: serviceId } = await request('catalog', 201, 'POST', { ...newService, initial_fee: initialFee });
    const savedService = (await request('catalog')).find(row => row.id === serviceId);
    assert.equal(savedService.fees.length, 1);
    assert.deepEqual(savedService.fees[0], { ...initialFee, id: savedService.fees[0].id });
    const servicePath = 'catalog/' + serviceId;
    const serviceUpdate = { ...newService, active: true };
    for (const unit of ['custom service unit', 'dose']) {
      const rejected = await request(servicePath, 400, 'PUT', { ...serviceUpdate, unit });
      assert.match(rejected.message, /For service items, choose a dispense unit from: visit/);
    }
    assert.match((await request(servicePath, 400, 'PUT', { ...serviceUpdate, unit: '' })).message, /unit is required/);
    const catalogDb = new pg.Client({ connectionString: url.href });
    await catalogDb.connect();
    try {
      await catalogDb.query('UPDATE billing.catalog_item SET unit=$2 WHERE id=$1', [serviceId, 'legacy encounter']);
      await request(servicePath, 200, 'PUT', { ...serviceUpdate, unit: 'legacy encounter', active: false });
      await request(servicePath, 400, 'PUT', { ...serviceUpdate, kind: 'product', unit: 'legacy encounter' });
    } finally { await catalogDb.end(); }
    await request(servicePath, 200, 'PUT', { ...serviceUpdate, unit: 'exam' });
    assert.equal((await request('catalog')).find(row => row.id === serviceId).unit, 'exam');
    await request('catalog/' + serviceId + '/fees', 409, 'POST', initialFee);
    const optional = (await request('catalog')).find(row => row.code === 'FLEA');
    const bookedForEstimate = await request('appointments', 201, 'POST', { ...booking, time: '17:45' });
    const estimateVisit = 'appointments/' + bookedForEstimate.id;
    const estimates = estimateVisit + '/estimates';
    const draftCharges = estimateVisit + '/charges';
    const estimateInput = { version: 0, expires_on: nextDay, level: 'standard', lines: [
      { item_id: itemId, low_quantity: 1, high_quantity: 2, optional: false },
      { item_id: optional.id, low_quantity: 1, high_quantity: 1, optional: true },
    ] };
    await request(estimates, 400, 'POST', { ...estimateInput, expires_on: yesterday });
    await request(estimates, 400, 'POST', { ...estimateInput, lines: [estimateInput.lines[0], estimateInput.lines[0]] });
    const v1 = await request(estimates, 201, 'POST', estimateInput);
    const techGrants = 'staff/' + techUser.id + '/grants';
    await request(techGrants, 200, 'PUT', { grants: [
      { permission: 'estimate.write', effect: 'grant' }, { permission: 'estimate.decide', effect: 'revoke' },
    ] });
    const estimateStaffCookie = cookie;
    cookie = techLogin.headers.get('set-cookie').split(';')[0];
    await request(estimates + '/share', 403, 'POST', { version: v1.version });
    cookie = estimateStaffCookie;
    await request(techGrants, 200, 'PUT', { grants: [] });
    const expiring = await request(estimates + '/share', 201, 'POST', { version: v1.version });
    const original = await request(estimates + '/share', 201, 'POST', { version: v1.version });
    const remoteEstimatePage = await fetch(original.url);
    assert.equal(remoteEstimatePage.status, 200);
    assert.equal(remoteEstimatePage.headers.get('cache-control'), 'no-store');
    assert.match(await remoteEstimatePage.text(), /Wound dressing.*Tax:/s);
    assert.equal((await fetch(original.url.slice(0, -1) + (original.url.endsWith('A') ? 'B' : 'A'))).status, 404);
    const hash = createHash('sha256').update(expiring.url.split('/').at(-1)).digest('hex');
    const linkDb = new pg.Client({ connectionString: url.href });
    await linkDb.connect();
    try { await linkDb.query("UPDATE billing.estimate_link SET expires_at=now() WHERE token_hash=$1", [hash]); }
    finally { await linkDb.end(); }
    assert.equal((await fetch(expiring.url)).status, 410);
    assert.equal(v1.lines[0].price.id, originalFee.id);
    const approval = { status: 'approved', signer: 'Taylor Updated', signature: 'Taylor Updated', authorized: true,
      selected_optional: [] };
    await request(estimates + '/decision', 400, 'POST', { ...approval, version: 1, authorized: false });
    const approvedV1 = await request(estimates + '/decision', 201, 'POST', { ...approval, version: 1 });
    assert.equal((await fetch(original.url)).status, 410);
    assert.ok(approvedV1.decided_at);
    const v2 = await request(estimates, 201, 'POST', { ...estimateInput, version: 1 });
    assert.equal(v2.status, 'draft');
    assert.equal((await request(draftCharges)).approved, null);
    await request(estimates + '/decision', 409, 'POST', { ...approval, version: 1 });
    const linkV2 = await request(estimates + '/share', 201, 'POST', { version: 2 });
    const decideRemotely = (link, status, extra = {}, headers = {}) => fetch(link.url + '/decision', {
      method: 'POST', headers, body: new URLSearchParams({ status, signer: 'Client Owner', signature: 'Client Owner', authorized: 'true', ...extra }),
    });
    assert.equal((await decideRemotely(linkV2, 'approved', { optional: itemId })).status, 400);
    assert.equal((await decideRemotely(linkV2, 'approved', {}, { 'sec-fetch-site': 'cross-site' })).status, 415);
    const approved = await decideRemotely(linkV2, 'approved');
    assert.equal(approved.status, 201);
    assert.match(await approved.text(), /Estimate approved/);
    assert.equal((await decideRemotely(linkV2, 'declined')).status, 410);
    assert.equal((await request(estimates))[0].decision_source, 'remote');
    const declinePath = followUpPath + '/estimates';
    const firstDraft = await request(declinePath, 201, 'POST', estimateInput);
    const stale = await request(declinePath + '/share', 201, 'POST', { version: firstDraft.version });
    const revised = await request(declinePath, 201, 'POST', { ...estimateInput, version: firstDraft.version });
    assert.equal((await fetch(stale.url)).status, 410);
    const toDecline = await request(declinePath + '/share', 201, 'POST', { version: revised.version });
    const declined = await decideRemotely(toDecline, 'declined');
    assert.equal(declined.status, 201);
    assert.match(await declined.text(), /Estimate declined/);
    assert.equal((await request(declinePath))[0].status, 'declined');
    await request(feePath, 201, 'POST', { ...fee, effective_on: today, unit_price_minor: 2000 });

    const moveStatus = (version, status) => request(estimateVisit + '/status', 200, 'POST', { version, status });
    const checked = await moveStatus(bookedForEstimate.version, 'checked_in');
    const treating = await moveStatus(checked.version, 'with_doctor');
    const checkoutReady = await moveStatus(treating.version, 'ready_for_checkout');
    await request(draftCharges + '/convert', 400, 'POST', { version: 2, lines: [{ item_id: optional.id, quantity: 1 }] });
    const converted = { version: 2, lines: [{ item_id: itemId, quantity: 3 }] };
    const [frozen] = await request(draftCharges + '/convert', 201, 'POST', converted);
    assert.equal(frozen.price.id, originalFee.id);
    assert.deepEqual(await request(draftCharges + '/convert', 201, 'POST', converted), [frozen]);
    const service = { item_id: optional.id, level: 'standard', quantity: 1, source_action: client.id };
    const completed = await request(draftCharges, 201, 'POST', service);
    assert.deepEqual(await request(draftCharges, 201, 'POST', service), completed);
    await request(draftCharges, 409, 'POST', { ...service, quantity: 2 });
    const excluded = await request(draftCharges + '/' + completed.id + '/exclude', 201, 'POST', { reason: 'Entered in error' });
    assert.equal(excluded.excluded, true);
    const stockNow = await request(draftCharges, 201, 'POST', { item_id: itemId, level: 'standard', quantity: 1 });
    assert.equal(stockNow.price.unit_price_minor, 2000);
    await request(draftCharges + '/' + stockNow.id + '/exclude', 201, 'POST', { reason: 'Work not performed' });

    const catalogPayment = { version: checkoutReady.version, method: 'check', charge_ids: [frozen.id],
      estimate_version: 2, acknowledge_unsigned: true };
    assert.match((await request(estimateVisit + '/checkout', 409, 'POST', { ...catalogPayment, charge_ids: [] })).message, /Charges or the approved estimate/);
    assert.match((await request(estimateVisit + '/checkout', 409, 'POST', catalogPayment)).message, /estimate overage/);
    const billed = await request(estimateVisit + '/checkout', 201, 'POST', { ...catalogPayment, acknowledge_variance: true });
    assert.equal(billed.total_minor, '2999');
    assert.equal(billed.lines.reduce((sum, line) => sum + BigInt(line.total_minor), 0n).toString(), billed.total_minor);
    assert.equal(billed.lines[0].fee_minor, '100');
    assert.equal(billed.lines[0].discount_minor, '310');
    assert.equal(billed.lines[0].tax_minor, '209');
    assert.equal(billed.lines[0].price_snapshot.id, originalFee.id);
    const dayTotals = await request('billing/reconciliation?date=' + today);
    assert.deepEqual(dayTotals, {
      cash: '14100', check: '2999', external_card: '0', card_not_present: '0', gift_card: '0', account_credit: '0',
      deposits: '0', refunds: '0',
      deposits_by_method: { cash: '0', check: '0', external_card: '0', card_not_present: '0', gift_card: '0', account_credit: '0' },
      refunds_by_method: { cash: '0', check: '0', external_card: '0', card_not_present: '0', gift_card: '0', account_credit: '0' },
    });
    const reconciled = await request('billing/reconciliation', 201, 'POST', { business_date: today, cash_count_minor: 14100, deposit_minor: 17099 });
    assert.deepEqual(reconciled.expected, dayTotals);

    const compedVisit = 'appointments/' + checkedIn.id;
    const compedDoctor = await request(compedVisit + '/status', 200, 'POST', { version: checkedIn.version, status: 'with_doctor' });
    const compedReady = await request(compedVisit + '/status', 200, 'POST', { version: compedDoctor.version, status: 'ready_for_checkout' });
    const compedPayment = { version: compedReady.version, acknowledge_unsigned: true };
    await request(compedVisit + '/checkout', 409, 'POST', compedPayment);
    await request(feePath, 201, 'POST', { ...fee, level: 'staff', discount_bps: 10000 });
    const compedCharge = await request(compedVisit + '/charges', 201, 'POST', { item_id: itemId, level: 'staff', quantity: 1 });
    const comped = await request(compedVisit + '/checkout', 201, 'POST', { ...compedPayment, charge_ids: [compedCharge.id] });
    assert.equal(comped.total_minor, '0');
    assert.equal(comped.method, null);
    assert.equal(comped.amount_minor, null);
    assert.equal((await request(compedVisit)).status, 'checked_out');
    assert.deepEqual((await request(compedVisit + '/checkout')).receipt, comped);
    assert.deepEqual(await request('billing/reconciliation?date=' + today), dayTotals);

    const freeExtras = 'appointments/' + seeded.find(row => row.status === 'ready_for_checkout').id;
    const freeVisit = await request(freeExtras);
    const freeDraft = await request(freeExtras + '/estimates', 201, 'POST', { ...estimateInput, lines: [estimateInput.lines[0]] });
    await request(freeExtras + '/estimates/decision', 201, 'POST', { ...approval, version: freeDraft.version });
    const [inRange] = await request(freeExtras + '/charges/convert', 201, 'POST', {
      version: freeDraft.version, lines: [{ item_id: itemId, quantity: 1 }],
    });
    const withFreeExtra = { version: freeVisit.version, method: 'check', acknowledge_unsigned: true,
      charge_ids: [inRange.id], estimate_version: freeDraft.version,
      lines: [{ description: 'Complimentary swab', quantity: 1, unit_price_minor: 0, override_reason: 'Courtesy' }],
    };
    assert.match((await request(freeExtras + '/checkout', 409, 'POST', withFreeExtra)).message, /estimate overage/);
    const withAcknowledgment = await request(freeExtras + '/checkout', 201, 'POST', { ...withFreeExtra, acknowledge_variance: true });
    assert.equal(withAcknowledgment.lines[1].total_minor, '0');

    const disconnected = await admin.query(
      "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname=$1 AND state='idle' AND query NOT LIKE 'LISTEN %'",
      [dbName],
    );
    assert.ok(disconnected.rowCount > 0);
    for (let i = 0; !logs.includes('Idle database connection lost:') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Idle database connection lost:/);
    assert.equal((await request(path)).status, 'checked_out');
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    try { await admin.query('DROP DATABASE IF EXISTS ' + dbName); }
    finally { await admin.end(); }
  }
});
