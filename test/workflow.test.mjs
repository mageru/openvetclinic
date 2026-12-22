import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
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
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    const request = async (path, expected = 200, method = 'GET', body) => {
      const response = await fetch(base + path, { method, ...(body && {
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }) });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    const { today, providers } = await request('clinic');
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
    assert.match((await request(path, 409, 'PATCH', reschedule)).message, /Refresh the schedule/);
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
    const signed = await request(path + '/visit/note', 200, 'PUT', { ...note, version: draft.version, sign: true });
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
