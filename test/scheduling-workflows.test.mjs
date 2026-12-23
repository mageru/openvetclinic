import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const addDays = (day, days) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);

test('recurrence, procedures, waitlist delivery, triage, and attendance', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const dbName = 'ovc_features_' + randomUUID().replaceAll('-', '');
  let server, db;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 40);
    const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: port };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', data => { logs += data; });
    server.stderr.on('data', data => { logs += data; });
    for (let i = 0; i < 100 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    let cookie = '';
    const call = async (path, status = 200, method = 'GET', body) => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}
${response.status >= 500 ? logs.slice(-4000) : ''}`);
      if (path === 'auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
      return result;
    };
    const deliver = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { deliverNext } from './dist/server/reminder-worker.js';
      import { pool } from './dist/server/db.js';
      const messages = [];
      const providers = Object.fromEntries(['sms','email'].map(channel => [channel,
        async message => { messages.push({ ...message, channel }); }]));
      try { while (await deliverNext(providers)) {} console.log(JSON.stringify(messages)); } finally { await pool.end(); }
    `], { env, encoding: 'utf8' }));
    await call('auth/login', 200, 'POST', { email: 'admin@willowcreek.vet', password: 'demo1234' });
    const clinic = await call('clinic');
    const day = addDays(clinic.today, 30);
    const provider_id = clinic.doctors[0].id;
    const technician_id = clinic.technicians[0].id;
    const owner = await call('clients', 201, 'POST', {
      name: 'Care Owner', email: 'care@example.test', phone: '+13125550132', reminder_email: true, reminder_sms: true,
    });
    const patient = await call(`clients/${owner.id}/patients`, 201, 'POST', { name: 'Juniper', species: 'Dog' });
    const other = await call(`clients/${owner.id}/patients`, 201, 'POST', { name: 'Peach', species: 'Cat' });
    const book = { patient_id: patient.id, provider_id, type_id: 'wellness', date: day, time: '11:00', reason: 'Follow-up' };

    const series = await call('appointments/series', 201, 'POST', { ...book, frequency: 'weekly', occurrences: 3 });
    const recurring = await call('appointments/series/' + series.id);
    assert.deepEqual(recurring.appointments.map(a => [a.local_date, a.local_time, a.occurrence_index]),
      [0, 7, 14].map((days, index) => [addDays(day, days), '11:00', index + 1]));
    assert.equal(recurring.appointments[1].series_id, series.id);
    await call('appointments/series', 409, 'POST', { ...book, date: addDays(day, -1), frequency: 'daily', occurrences: 2 });
    assert.equal((await db.query('SELECT count(*)::int AS count FROM scheduling.appointment_series')).rows[0].count, 1);
    assert.equal((await call('appointments/series/' + series.id + '/cancel', 200, 'POST', {})).cancelled_count, 3);
    assert.equal((await call('appointments/series/' + series.id)).appointments[0].status, 'cancelled');

    const dental = (await call('reminder-settings')).find(row => row.type_id === 'dental');
    assert.equal(dental.is_procedure, true);
    await call('reminder-settings/dental', 200, 'PUT', { ...dental, pre_op_email: true, fasting_email: true });
    await call('appointments', 400, 'POST', { ...book, drop_off_time: '10:00' });
    const procedure = await call('appointments', 201, 'POST', {
      ...book, technician_id, type_id: 'dental', drop_off_time: '08:00', pick_up_time: '14:00',
      fasting_hours: 10, pre_op_instructions: 'Bring the medication list.',
    });
    await call('appointments/' + procedure.id, 400, 'PATCH', { date: day, time: '11:00', version: procedure.version, pick_up_time: '10:00' });
    await call('appointments/' + procedure.id, 200, 'PATCH', { date: day, time: '11:00', version: procedure.version, drop_off_time: '08:30' });
    const procedureDetail = await call('appointments/' + procedure.id);
    assert.equal(procedureDetail.drop_off_time, '08:30');
    assert.equal(procedureDetail.local_drop_off_time, '08:30');
    assert.equal(procedureDetail.technician_id, technician_id);
    assert.equal(procedureDetail.pick_up_time, '14:00');
    assert.equal(procedureDetail.local_pick_up_time, '14:00');
    assert.equal(procedureDetail.fasting_hours, 10);
    assert.equal((await db.query(`SELECT count(*)::int AS count FROM scheduling.reminder
      WHERE appointment_id=$1 AND status='suppressed' AND kind IN ('pre_op','fasting')`, [procedure.id])).rows[0].count, 2);
    await db.query(`UPDATE scheduling.reminder SET next_attempt_at=now()
      WHERE appointment_id=$1 AND status='queued' AND kind IN ('pre_op','fasting')`, [procedure.id]);
    const instructions = deliver().filter(m => ['pre_op', 'fasting'].includes(m.kind));
    assert.match(instructions.find(m => m.kind === 'pre_op')?.body, /Juniper.*8:30 AM.*2:00 PM.*Bring the medication list/);
    assert.match(instructions.find(m => m.kind === 'fasting')?.body, /fast for 10 hours/);

    assert.deepEqual(await call('waitlist'), []);
    const later = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 8) });
    const opening = await call('appointments', 201, 'POST', { ...book, patient_id: other.id, date: addDays(day, 1) });
    assert.deepEqual((await call('appointments?patient_id=' + patient.id)).map(row => row.id), [procedure.id, later.id]);
    assert.deepEqual(await call('appointments?patient_id=' + randomUUID()), []);
    await call('appointments?patient_id=invalid', 400);
    const wait = await call('waitlist', 201, 'POST', {
      patient_id: patient.id, type_id: book.type_id, preferred_provider_id: provider_id, current_appointment_id: later.id,
      earliest_date: addDays(day, 1), latest_date: addDays(day, 8), preferred_time_window: 'morning',
    });
    await call('waitlist/' + wait.id + '/offer', 409, 'POST', { ...book, date: addDays(day, 2), time: '14:00', channel: 'email' });
    await call('appointments/' + opening.id + '/status', 200, 'POST', { version: opening.version, status: 'cancelled', reason: 'Schedule conflict' });
    const queued = (await call('waitlist'))[0].latest_offer;
    assert.equal(queued.status, 'queued');
    await call('waitlist/offers/' + queued.id + '/accept', 409, 'POST', {});
    assert.match(deliver().find(m => m.kind === 'waitlist' && m.channel === 'sms')?.body, /Juniper.*earliest|earlier appointment.*Juniper/);
    await call('waitlist/offers/' + queued.id + '/decline', 200, 'POST', {});
    await db.query(`INSERT INTO scheduling.sms_opt_out (tenant_id,phone) SELECT tenant_id,phone FROM registry.client WHERE id=$1`, [owner.id]);
    await call('waitlist/' + wait.id + '/offer', 409, 'POST', { ...book, date: addDays(day, 2), channel: 'sms' });
    const emailed = await call('waitlist/' + wait.id + '/offer', 201, 'POST', { ...book, date: addDays(day, 2), channel: 'email' });
    assert.equal(deliver().find(m => m.kind === 'waitlist')?.to, 'care@example.test');
    const booked = await call('waitlist/offers/' + emailed.id + '/accept', 200, 'POST', {});
    assert.ok(booked.booked_appointment_id);
    assert.equal((await call('appointments/' + later.id)).status, 'cancelled');
    assert.equal((await call('waitlist'))[0].status, 'booked');
    await call('waitlist/offers/' + emailed.id + '/accept', 409, 'POST', {});

    assert.deepEqual(await call('triage'), []);
    const stable = await call('triage', 201, 'POST', { patient_id: other.id, priority: 'stable', chief_complaint: 'Limping' });
    const critical = await call('triage', 201, 'POST', { patient_id: patient.id, priority: 'critical', chief_complaint: 'Collapse' });
    assert.deepEqual((await call('triage')).map(q => q.id), [critical.id, stable.id]);
    await call('triage/' + critical.id, 409, 'PATCH', { version: critical.version, status: 'discharged' });
    const treating = await call('triage/' + critical.id, 200, 'PATCH', { version: critical.version, status: 'in_treatment', assigned_provider_id: provider_id });
    assert.ok(treating.seen_at);
    const admitted = await call('triage/' + critical.id, 200, 'PATCH', { version: treating.version, status: 'admitted' });
    assert.ok(admitted.resolved_at);
    assert.deepEqual((await call('triage')).map(q => q.id), [stable.id]);
    assert.equal((await call('triage?include_resolved=true')).length, 2);

    assert.equal((await call('attendance/policy')).late_cancel_window_hours, 24);
    assert.deepEqual(await call('attendance/events?client_id=' + owner.id), []);
    await call('attendance/policy', 400, 'PUT', { late_cancel_window_hours: -1, no_show_fee_cents: 2500, late_cancel_fee_cents: 1500 });
    await call('attendance/policy', 200, 'PUT', { late_cancel_window_hours: 24, no_show_fee_cents: 2500, late_cancel_fee_cents: 1500 });
    const noShow = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 12) });
    await call('appointments/' + noShow.id + '/status', 200, 'POST', { version: noShow.version, status: 'no_show' });
    const late = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 13) });
    await db.query(`UPDATE scheduling.appointment SET starts_at=now()+interval '1 hour',ends_at=now()+interval '90 minutes' WHERE id=$1`, [late.id]);
    await call('appointments/' + late.id + '/status', 200, 'POST', { version: late.version, status: 'cancelled', reason: 'Client called', waive_fee: true });
    const summary = await call('attendance/clients/' + owner.id);
    assert.equal(summary.no_show_count, 1);
    assert.equal(summary.late_cancel_count, 1);
    assert.equal(summary.total_assessed_fee_cents, 2500);
    assert.equal(summary.events[0].fee_status, 'waived');
    const eventId = summary.events[1].id;
    await call('attendance/events/' + eventId + '/waive', 200, 'POST', { reason: 'Courtesy waiver' });
    await call('attendance/events/' + eventId + '/waive', 409, 'POST', { reason: 'Already waived' });
    assert.equal((await call('attendance/clients/' + owner.id)).total_assessed_fee_cents, 0);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    if (db) await db.end();
    try { await admin.query('DROP DATABASE IF EXISTS ' + dbName); } finally { await admin.end(); }
  }
});
