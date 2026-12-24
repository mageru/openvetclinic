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
    const call = async (path, status = 200, method = 'GET', body, sessionCookie = cookie) => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { cookie: sessionCookie, 'content-type': 'application/json' },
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
    const adminCookie = cookie;
    await call('auth/login', 200, 'POST', { email: 'sam@willowcreek.vet', password: 'demo1234' });
    const kennelCookie = cookie;
    await call('auth/login', 200, 'POST', { email: 'avery@willowcreek.vet', password: 'demo1234' });
    const receptionistCookie = cookie;
    cookie = adminCookie;
    const clinic = await call('clinic');
    const day = addDays(clinic.today, 30);
    const provider_id = clinic.doctors[0].id;
    const technician_id = clinic.technicians[0].id;
    const owner = await call('clients', 201, 'POST', {
      name: 'Care Owner', email: 'care@example.test', phone: '+13125550132', reminder_email: true, reminder_sms: true,
    });
    const patient = await call(`clients/${owner.id}/patients`, 201, 'POST', { name: 'Juniper', species: 'Dog' });
    const other = await call(`clients/${owner.id}/patients`, 201, 'POST', { name: 'Peach', species: 'Cat' });
    const third = await call(`clients/${owner.id}/patients`, 201, 'POST', { name: 'Hazel', species: 'Dog' });
    const book = { patient_id: patient.id, provider_id, type_id: 'wellness', date: day, time: '11:00', reason: 'Follow-up' };
    const preflight = (input, status = 200, session = cookie) => call('appointments/check-conflicts', status, 'POST', input, session);
    const { reason, ...slot } = book;
    const sessionActivity = async () => (await db.query('SELECT last_activity_at::text FROM identity.session ORDER BY token_hash')).rows;
    const beforePreflight = await sessionActivity();
    assert.deepEqual(await preflight(slot), { conflicts: [] });
    assert.deepEqual(await sessionActivity(), beforePreflight);
    assert.deepEqual(await call('appointments?patient_id=' + patient.id), []);
    await preflight({ ...slot, time: 'invalid' }, 400);
    await preflight(slot, 403, kennelCookie);
    const placeNearNow = async (appointmentId, firstOffset, lastOffset) => {
      const { rowCount } = await db.query(`UPDATE scheduling.appointment a
        SET starts_at=slot.start,ends_at=slot.start+interval '30 minutes'
        FROM (SELECT now()+make_interval(mins=>i) AS start FROM generate_series($2::int,$3::int,30) i
          WHERE NOT EXISTS (SELECT FROM scheduling.appointment b JOIN scheduling.appointment target
            ON (b.tenant_id,b.location_id)=(target.tenant_id,target.location_id)
            WHERE target.id=$1 AND (b.provider_id=target.provider_id OR b.patient_id=target.patient_id)
              AND b.status NOT IN ('cancelled','no_show')
              AND tstzrange(b.starts_at,b.ends_at) && tstzrange(now()+make_interval(mins=>i),now()+make_interval(mins=>i+30)))
          ORDER BY start LIMIT 1) slot
        WHERE a.id=$1`,
      [appointmentId, firstOffset, lastOffset]);
      assert.equal(rowCount, 1);
    };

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
    const equipment = (await call('clinic-settings')).resources.find(row => row.name === 'Digital X-Ray');
    const laterSeries = await call('appointments/series', 201, 'POST', {
      ...book, date: addDays(day, 8), frequency: 'weekly', occurrences: 2, equipment_ids: [equipment.id],
    });
    const [later, following] = laterSeries.appointments;
    const opening = await call('appointments', 201, 'POST', { ...book, patient_id: other.id, date: addDays(day, 1) });
    const occupied = { ...slot, date: addDays(day, 1) };
    const providerWarning = (await preflight(occupied)).conflicts[0];
    assert.match(providerWarning.message, /already booked/);
    assert.equal(providerWarning.overridable, false);
    const patientWarning = (await preflight({ ...occupied, patient_id: other.id, provider_id: clinic.doctors[1].id })).conflicts[0];
    assert.match(patientWarning.message, /pets already has an appointment/);
    assert.equal(patientWarning.overridable, false);
    assert.deepEqual(await preflight({ date: occupied.date, time: slot.time, exclude_appointment_id: opening.id }), { conflicts: [] });
    assert.equal((await call('appointments/' + opening.id)).version, opening.version);
    assert.deepEqual((await call('appointments?patient_id=' + patient.id)).map(row => row.id), [procedure.id, later.id, following.id]);
    assert.deepEqual(await call('appointments?patient_id=' + randomUUID()), []);
    await call('appointments?patient_id=invalid', 400);
    const wait = await call('waitlist', 201, 'POST', {
      patient_id: patient.id, type_id: book.type_id, preferred_provider_id: provider_id, current_appointment_id: later.id,
      earliest_date: addDays(day, 1), latest_date: addDays(day, 8), preferred_time_window: 'morning',
    });
    const equipmentDay = addDays(day, 4);
    const equipmentOpening = await call('appointments', 201, 'POST', { ...book, patient_id: other.id, date: equipmentDay });
    await call('appointments', 201, 'POST', {
      ...book, patient_id: third.id, provider_id: clinic.doctors[1].id, date: equipmentDay, equipment_ids: [equipment.id],
    });
    await call('appointments/' + equipmentOpening.id + '/status', 200, 'POST', {
      version: equipmentOpening.version, status: 'cancelled', reason: 'Opening with unavailable equipment',
    });
    const equipmentWarning = (await preflight({ ...slot, date: equipmentDay, equipment_ids: [equipment.id] })).conflicts[0];
    assert.equal(equipmentWarning.message, equipment.name + ' is already booked at that time.');
    assert.equal(equipmentWarning.overridable, false);
    assert.equal((await call('waitlist'))[0].latest_offer, null);
    const blocked = await call('appointments', 201, 'POST', { ...book, patient_id: other.id, date: addDays(day, 3) });
    await call('staff-shifts', 201, 'POST', { staff_id: provider_id, shift_date: addDays(day, 3), start_time: '11:00', end_time: '11:30', kind: 'time_off' });
    await call('appointments/' + blocked.id + '/status', 200, 'POST', { version: blocked.version + 1, status: 'cancelled', reason: 'Provider on leave' });
    assert.equal((await call('waitlist'))[0].latest_offer, null);
    const shiftBooking = { ...book, patient_id: other.id, date: addDays(day, 3) };
    const shiftWarning = (await preflight(shiftBooking, 200, receptionistCookie)).conflicts[0];
    assert.equal(shiftWarning.overridable, true);
    const closure = { ...slot, time: '02:00' };
    const adminWarnings = (await preflight(closure)).conflicts;
    const receptionWarnings = (await preflight(closure, 200, receptionistCookie)).conflicts;
    assert.ok(adminWarnings.some(warning => /clinic/i.test(warning.message) && warning.overridable));
    assert.ok(receptionWarnings.some(warning => /clinic/i.test(warning.message) && !warning.overridable));
    assert.match((await call('appointments', 409, 'POST', shiftBooking, receptionistCookie)).message, /override reason/);
    const overrideBooking = await call('appointments', 201, 'POST', {
      ...shiftBooking, override_reason: 'Reception override for this shift',
    }, receptionistCookie);
    assert.equal(overrideBooking.shift_override_reason, 'Reception override for this shift');
    const shiftMove = { date: shiftBooking.date, time: '11:05', version: overrideBooking.version };
    assert.match((await call('appointments/' + overrideBooking.id, 409, 'PATCH', shiftMove, receptionistCookie)).message, /override reason/);
    const overrideMove = await call('appointments/' + overrideBooking.id, 200, 'PATCH', {
      ...shiftMove, override_reason: 'Reception override for the new start',
    }, receptionistCookie);
    assert.equal(overrideMove.shift_override_reason, 'Reception override for the new start');

    const estimates = 'appointments/' + later.id + '/estimates';
    const item = (await call('catalog')).find(row => row.code === 'EXAM');
    const draft = await call(estimates, 201, 'POST', { version: 0, expires_on: addDays(day, 20), level: 'standard',
      lines: [{ item_id: item.id, low_quantity: 1, high_quantity: 1, optional: false }] });
    await call(estimates + '/decision', 201, 'POST', { version: draft.version, status: 'approved', signer: owner.name,
      signature: owner.name, authorized: true, selected_optional: [] });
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
    const resized = await call('appointments/' + later.id, 200, 'PATCH', {
      date: addDays(day, 8), time: book.time, version: later.version, duration_minutes: 35,
    });
    const booked = await call('waitlist/offers/' + emailed.id + '/accept', 200, 'POST', {});
    assert.equal(booked.booked_appointment_id, later.id);
    const moved = await call('appointments/' + later.id);
    assert.equal(moved.status, 'booked');
    assert.equal(moved.version, resized.version + 1);
    assert.equal((Date.parse(moved.ends_at) - Date.parse(moved.starts_at)) / 60000, 35);
    assert.equal(moved.local_date, addDays(day, 2));
    assert.equal(moved.series_id, laterSeries.id);
    assert.equal(moved.occurrence_index, 1);
    assert.equal((await call('appointments/' + later.id + '/charges')).approved.version, draft.version);
    assert.equal((await call('waitlist'))[0].status, 'booked');
    await call('waitlist/offers/' + emailed.id + '/accept', 409, 'POST', {});

    const procedureWait = await call('waitlist', 201, 'POST', {
      patient_id: patient.id, type_id: 'dental', current_appointment_id: procedure.id,
      earliest_date: addDays(day, -3), latest_date: day,
    });
    const { hours } = await call('clinic-settings');
    const lateWeekday = new Date(addDays(day, -2)).getUTCDay();
    await call('clinic-settings/hours', 200, 'PUT', {
      hours: hours.map(row => row.weekday === lateWeekday ? { ...row, close_time: '23:00' } : row),
    });
    const dentalSlot = await call('waitlist/' + procedureWait.id + '/offer', 201, 'POST', {
      date: addDays(day, -2), time: '21:30', provider_id: clinic.doctors[1].id, technician_id, channel: 'email',
    });
    assert.equal(deliver().find(message => message.kind === 'waitlist')?.id, dentalSlot.id);
    assert.equal((await call('waitlist/offers/' + dentalSlot.id + '/accept', 200, 'POST', {})).booked_appointment_id, procedure.id);
    const movedProcedure = await call('appointments/' + procedure.id);
    assert.equal(movedProcedure.provider_id, clinic.doctors[1].id);
    assert.equal(movedProcedure.local_drop_off_time, '19:00');
    assert.equal(movedProcedure.local_pick_up_time, '00:30');
    assert.equal(movedProcedure.room_id, procedureDetail.room_id);
    assert.deepEqual(movedProcedure.equipment, procedureDetail.equipment);
    assert.equal(movedProcedure.fasting_hours, 10);
    const { rows: reminderVersions } = await db.query(`SELECT message_revision,status FROM scheduling.reminder
      WHERE appointment_id=$1 AND kind='reminder' ORDER BY message_revision`, [procedure.id]);
    assert.ok(reminderVersions.length >= 3);
    assert.ok(reminderVersions.filter(row => row.message_revision < 3).every(row => row.status === 'suppressed'));
    assert.ok(reminderVersions.some(row => row.message_revision === 3 && row.status === 'queued'));
    await db.query(`UPDATE scheduling.reminder SET next_attempt_at=now()
      WHERE appointment_id=$1 AND status='queued' AND kind='pre_op'`, [procedure.id]);
    const nextDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })
      .format(new Date(addDays(day, -1)));
    assert.ok(deliver().some(message => message.kind === 'pre_op' && message.body.includes(nextDay + ' at 12:30 AM')));

    await call('clinic-settings/appointment-types/dental', 200, 'PATCH', { is_procedure: false });
    const nonProcedureMove = { date: addDays(day, 1), time: '11:00', version: movedProcedure.version };
    await call('appointments/' + procedure.id, 400, 'PATCH', { ...nonProcedureMove, drop_off_time: '08:30' });
    const nonProcedure = await call('appointments/' + procedure.id, 200, 'PATCH', nonProcedureMove);
    assert.equal(nonProcedure.drop_off_at, null);
    assert.equal(nonProcedure.pick_up_at, null);
    assert.equal(nonProcedure.fasting_hours, null);
    assert.equal(nonProcedure.pre_op_instructions, '');

    assert.deepEqual(await call('triage'), []);
    const stable = await call('triage', 201, 'POST', { patient_id: other.id, priority: 'stable', chief_complaint: 'Limping' });
    const critical = await call('triage', 201, 'POST', { patient_id: patient.id, priority: 'critical', chief_complaint: 'Collapse',
      vitals_summary: 'Clinical vitals', triage_notes: 'Clinical assessment' });
    assert.deepEqual((await call('triage')).map(q => q.id), [critical.id, stable.id]);
    assert.equal((await call('triage'))[0].vitals_summary, 'Clinical vitals');
    assert.equal((await call('triage'))[0].triage_notes, 'Clinical assessment');
    const [redacted] = await call('triage', 200, 'GET', undefined, kennelCookie);
    assert.equal(redacted.chief_complaint, 'Collapse');
    assert.equal(redacted.vitals_summary, '');
    assert.equal(redacted.triage_notes, '');
    await call('triage/' + critical.id, 409, 'PATCH', { version: critical.version, status: 'discharged' });
    const treating = await call('triage/' + critical.id, 200, 'PATCH', { version: critical.version, status: 'in_treatment', assigned_provider_id: provider_id });
    assert.ok(treating.seen_at);
    const admitted = await call('triage/' + critical.id, 200, 'PATCH', { version: treating.version, status: 'admitted' });
    assert.ok(admitted.resolved_at);
    assert.deepEqual((await call('triage')).map(q => q.id), [stable.id]);
    const left = await call('triage/' + stable.id, 200, 'PATCH', { version: stable.version, status: 'left' });
    assert.ok(left.resolved_at);
    assert.equal(left.seen_at, null);
    assert.deepEqual(await call('triage'), []);
    assert.equal((await call('triage?include_resolved=true')).length, 2);

    assert.equal((await call('attendance/policy')).late_cancel_window_hours, 24);
    assert.deepEqual(await call('attendance/events?client_id=' + owner.id), []);
    await call('attendance/policy', 400, 'PUT', { late_cancel_window_hours: -1, no_show_fee_cents: 2500, late_cancel_fee_cents: 1500 });
    await call('attendance/policy', 200, 'PUT', { late_cancel_window_hours: 24, no_show_fee_cents: 2500, late_cancel_fee_cents: 1500 });
    const futureNoShow = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 11) });
    await call('appointments/' + futureNoShow.id + '/status', 200, 'POST', { version: futureNoShow.version, status: 'no_show' });
    assert.deepEqual(await call('attendance/events?client_id=' + owner.id), []);
    const noShow = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 12) });
    await placeNearNow(noShow.id, -720, -60);
    await call('appointments/' + noShow.id + '/status', 200, 'POST', { version: noShow.version, status: 'no_show' });
    const late = await call('appointments', 201, 'POST', { ...book, date: addDays(day, 13) });
    await placeNearNow(late.id, 60, 720);
    const cancelled = { version: late.version, status: 'cancelled', reason: 'Client called', waive_fee: true };
    await call('appointments/' + late.id + '/status', 403, 'POST', cancelled, receptionistCookie);
    await call('appointments/' + late.id + '/status', 200, 'POST', cancelled);
    const summary = await call('attendance/clients/' + owner.id);
    assert.equal(summary.no_show_count, 1);
    assert.equal(summary.late_cancel_count, 1);
    assert.equal(summary.total_assessed_fee_cents, 2500);
    assert.equal(summary.events[0].fee_status, 'waived');
    const eventId = summary.events[1].id;
    await call('attendance/events/' + eventId + '/waive', 403, 'POST', { reason: 'Courtesy waiver' }, receptionistCookie);
    await call('attendance/events/' + eventId + '/waive', 200, 'POST', { reason: 'Courtesy waiver' });
    await call('attendance/events/' + eventId + '/waive', 409, 'POST', { reason: 'Already waived' });
    assert.equal((await call('attendance/clients/' + owner.id)).total_assessed_fee_cents, 0);
    await placeNearNow(later.id, 120, 720);
    assert.equal((await call('appointments/series/' + laterSeries.id + '/cancel', 200, 'POST', {}, kennelCookie)).cancelled_count, 2);
    const seriesEvents = (await call('attendance/events?client_id=' + owner.id)).filter(event => [later.id, following.id].includes(event.appointment_id));
    assert.deepEqual(seriesEvents.map(event => [event.appointment_id, event.kind, event.fee_cents, event.fee_status]),
      [[later.id, 'late_cancel', 1500, 'assessed']]);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    if (db) await db.end();
    try { await admin.query('DROP DATABASE IF EXISTS ' + dbName); } finally { await admin.end(); }
  }
});
