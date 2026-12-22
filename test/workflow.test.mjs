import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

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
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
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
    cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.match(cookie, /^ovc_session=/);
    const { today, providers } = await request('clinic');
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
    const { version: confirmedVersion } = await request(deliveryPath);
    await request(deliveryPath, 200, 'PATCH', { date: futureDay, time: deliveryBooking.time, version: confirmedVersion });
    assert.deepEqual(await request(deliveryPath + '/reminders'), sentHistory);
    const pending = await request('appointments', 201, 'POST', { ...deliveryBooking, time: '17:30' });
    await request('clients/' + owner.id + '/patients/' + reminderPet.id, 200, 'PUT', { ...reminderPet, deceased: true });
    assert.equal((await request('appointments/' + pending.id + '/reminders'))[0].status, 'suppressed');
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
      { name: 'Miso', species: 'Cat', microchip: '123456', birth_date: '2021-06-14' });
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
    const validTime = await request('appointments', 201, 'POST', { ...booking, date: '2027-03-14', time: '03:30' });
    assert.equal((await request('appointments/' + validTime.id)).starts_at, '2027-03-14T08:30:00.000Z');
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
    const earlyArrival = await request(earlyPath + '/status', 200, 'POST', { ...checkEarly, acknowledge_future: true });
    const earlyDoctor = await request(earlyPath + '/status', 200, 'POST', { version: earlyArrival.version, status: 'with_doctor' });
    const earlyReady = await request(earlyPath + '/status', 200, 'POST', { version: earlyDoctor.version, status: 'ready_for_checkout' });
    const unsignedPayment = { version: earlyReady.version, method: 'cash', lines: [{ description: 'Exam', quantity: 1, unit_price_minor: 5500 }] };
    assert.match((await request(earlyPath + '/checkout', 409, 'POST', unsignedPayment)).message, /SOAP note is unsigned/);
    assert.equal((await request(earlyPath + '/checkout')).receipt, null);
    const acknowledged = await request(earlyPath + '/checkout', 201, 'POST', { ...unsignedPayment, acknowledge_unsigned: true });
    assert.ok(Number.isFinite(Date.parse(acknowledged.recorded_at)));
    const status = (version, status, expected = 200) => request(path + '/status', expected, 'POST', { version, status });
    await status(moved.version, 'ready_for_checkout', 409);
    assert.ok(!(await request('board')).some(row => row.id === id));
    const arrived = await status(moved.version, 'checked_in');
    assert.ok((await request('board')).some(row => row.id === id && row.status === 'checked_in'));
    assert.ok(!(await request('appointments?date=' + today)).some(row => row.id === id));
    assert.match((await status(moved.version, 'checked_in', 409)).message, /changed.*Refresh/);
    assert.equal((await request(path)).has_visit, true);
    assert.deepEqual(await request(path + '/visit'), { note: null });
    const note = { version: 0, subjective: 'Eating well.', objective: 'Bright and alert.', assessment: 'Healthy cat', plan: 'Annual follow-up', weight_kg: '27,5' };
    assert.match((await request(path + '/visit/note', 400, 'PUT', { ...note, weight_kg: '2,7.5' })).message, /Enter a weight/);
    const draft = await request(path + '/visit/note', 200, 'PUT', note);
    await request(path + '/visit/note', 409, 'PUT', note);
    assert.equal(draft.weight_kg, '27.500');
    const leadingDecimal = await request(path + '/visit/note', 200, 'PUT', { ...note, version: draft.version, weight_kg: '.5' });
    assert.equal(leadingDecimal.weight_kg, '0.500');
    const signed = await request(path + '/visit/note', 200, 'PUT', { ...note, version: leadingDecimal.version, sign: true });
    assert.ok(signed.signed_at);
    await request(path + '/visit/note', 409, 'PUT', { ...note, version: signed.version });
    assert.equal((await request(path + '/visit')).note.weight_kg, '27.500');
    const doctor = await status(arrived.version, 'with_doctor');
    const ready = await status(doctor.version, 'ready_for_checkout');
    assert.deepEqual(await request(path + '/checkout'), { receipt: null, note_signed: true });
    const charge = { version: ready.version, method: 'cash', lines: [
      { description: 'Wellness exam', quantity: 1, unit_price_minor: 6500 },
      { description: 'Nail trim', quantity: 2, unit_price_minor: 1050 },
    ] };
    const paid = await request(path + '/checkout', 201, 'POST', charge);
    assert.equal(paid.total_minor, '8600');
    assert.equal(paid.amount_minor, '8600');
    assert.equal(paid.lines[1].total_minor, '2100');
    await request(path + '/checkout', 409, 'POST', charge);
    assert.equal((await request(path)).status, 'checked_out');
    assert.ok((await request('board')).some(row => row.id === id && row.status === 'checked_out'));
    assert.deepEqual((await request(path + '/checkout')).receipt, paid);

    const disconnected = await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND state='idle' AND query NOT LIKE 'LISTEN %'",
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
