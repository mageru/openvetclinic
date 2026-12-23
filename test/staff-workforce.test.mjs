import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const addDays = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);

test('staff credentials, scheduling requests, and time clock', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_workforce_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let db, server;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 41);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; i < 100 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    async function request(cookie, path, method, body) {
      const payload = method === 'GET' ? undefined : (body ?? {});
      return fetch(base + path, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
    }
    async function call(cookie, path, status = 200, method = 'GET', body) {
      const response = await request(cookie, path, method, body);
      const result = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}\n${response.status >= 500 ? logs : ''}`);
      return result;
    }
    async function login(name) {
      const res = await request(null, 'auth/login', 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(res.status, 200);
      return res.headers.get('set-cookie').split(';')[0];
    }

    const [manager, maya, ellis, jamie] = await Promise.all(['manager', 'maya', 'ellis', 'jamie'].map(login));
    const clinic = await call(manager, 'clinic');
    const doctor = clinic.doctors.find(staff => staff.name.includes('Maya'));
    const other = clinic.doctors.find(staff => staff.name.includes('Ellis'));
    const tech = clinic.technicians[0];
    const appointment = async (provider, date, time) => {
      const client = await call(manager, 'clients', 201, 'POST', { name: 'Workforce Owner', phone: '555-0134' });
      const pet = await call(manager, 'clients/' + client.id + '/patients', 201, 'POST', { name: 'Scout', species: 'Dog' });
      return call(manager, 'appointments', 201, 'POST', {
        provider_id: provider, date, time, patient_id: pet.id, type_id: 'wellness', reason: 'Exam',
      });
    };
    const shift = (staff_id, shift_date, start_time, end_time) =>
      call(manager, 'staff-shifts', 201, 'POST', { staff_id, shift_date, start_time, end_time });
    const approve = { decision: 'approved' };
    const deny = { decision: 'denied', review_note: 'Coverage not available' };

    await t.test('credential CRUD, skill replacement, expiry calculations, and scoped reads', async () => {
      await call(null, 'staff-credentials', 401);
      const alerts = (await call(manager, 'staff-credentials/alerts')).alerts;
      assert.ok(alerts.some(a => a.staff_id === other.id && a.alert_status === 'expired' && a.days_until_expiry < 0));
      assert.ok(alerts.some(a => a.staff_id === doctor.id && a.alert_status === 'expiring_soon' && a.days_until_expiry === 25));
      assert.equal((await call(maya, 'staff-credentials/alerts?days=0')).alerts.length, 0);
      assert.equal((await call(maya, 'staff-credentials/alerts')).alerts.length, 1);
      await call(maya, 'staff-credentials/alerts?days=-1', 400);
      await call(maya, 'staff-credentials?staff_id=' + other.id, 403);
      assert.deepEqual(await call(jamie, 'staff-credentials'), { credentials: [], skills: [] });

      const input = { staff_id: tech.id, credential_type: 'dea', title: 'Registration', credential_number: 'DEMO-DEA',
        issued_on: clinic.today, expires_on: addDays(clinic.today, 90) };
      await call(jamie, 'staff-credentials', 403, 'POST', input);
      await call(manager, 'staff-credentials', 400, 'POST', { ...input, expires_on: addDays(clinic.today, -1) });
      const created = await call(manager, 'staff-credentials', 201, 'POST', input);
      const path = 'staff-credentials/' + created.id;
      assert.equal(created.credential_number, input.credential_number);
      assert.equal((await call(jamie, 'staff-credentials')).credentials[0].alert_status, 'valid');
      await call(manager, path, 400, 'PATCH', { expires_on: addDays(clinic.today, -1) });
      await call(jamie, path, 403, 'PATCH', { title: 'No' });
      await call(manager, path, 200, 'PATCH', { expires_on: null });
      const profile = await call(manager, 'staff-credentials?staff_id=' + tech.id);
      assert.equal(profile.credentials[0].alert_status, 'no_expiry');
      await call(jamie, path, 403, 'DELETE');
      await call(manager, path, 200, 'DELETE');
      await call(manager, path, 404, 'DELETE');

      const skills = 'staff-credentials/skills/' + tech.id;
      await call(jamie, skills, 403, 'PUT', { skills: ['ultrasound'] });
      await call(manager, skills, 400, 'PUT', { skills: [' '] });
      assert.deepEqual((await call(manager, skills, 200, 'PUT', { skills: [' X  Ray ', 'Dental', 'dental'] })).skills, ['dental', 'x ray']);
      assert.equal((await call(jamie, 'staff-credentials')).skills.length, 2);
      await call(manager, skills, 200, 'PUT', { skills: [] });
      assert.deepEqual(await call(jamie, 'staff-credentials'), { credentials: [], skills: [] });
    });

    await t.test('time-off decisions insert calendar blocks and flag booked visits atomically', async () => {
      const day = addDays(clinic.today, 14);
      const next = addDays(day, 1);
      await shift(doctor.id, day, '09:00', '15:00');
      const booked = await appointment(doctor.id, day, '10:00');
      const input = { start_date: day, end_date: next, reason: 'Conference' };
      assert.deepEqual((await call(maya, 'time-off-requests')).requests, []);
      await call(maya, 'time-off-requests', 400, 'POST', { ...input, end_date: addDays(day, -1) });
      await call(maya, 'time-off-requests', 403, 'POST', { ...input, staff_id: other.id });
      const created = await call(maya, 'time-off-requests', 201, 'POST', input);
      const path = 'time-off-requests/' + created.id;
      assert.equal(created.status, 'pending');
      assert.deepEqual((await call(ellis, 'time-off-requests')).requests, []);
      assert.equal((await call(manager, 'time-off-requests')).requests[0].staff_name, doctor.name);
      await call(ellis, path + '/cancel', 403, 'POST');
      await call(maya, path + '/decide', 403, 'POST', approve);
      const updated = await call(manager, path + '/decide', 201, 'POST', approve);
      assert.equal(updated.status, 'approved');
      assert.ok(updated.flagged_appointments.some(a => a.id === booked.id));
      const shifts = (await call(maya, `staff-shifts?start=${day}&end=${next}&staff_id=${doctor.id}`)).shifts;
      assert.deepEqual(shifts.filter(s => s.kind === 'time_off').map(s => s.shift_date), [day, next]);
      assert.ok((await call(manager, 'appointments/' + booked.id)).needs_scheduling_review);
      await call(maya, path + '/cancel', 409, 'POST');

      const overlap = await call(manager, 'time-off-requests', 201, 'POST', { ...input, staff_id: doctor.id, start_date: addDays(day, -1) });
      const overlapPath = 'time-off-requests/' + overlap.id;
      await call(manager, overlapPath + '/decide', 409, 'POST', approve);
      assert.equal((await call(maya, 'time-off-requests')).requests.find(r => r.id === overlap.id).status, 'pending');
      assert.equal((await call(maya, `staff-shifts?start=${addDays(day, -1)}&end=${day}&staff_id=${doctor.id}`)).shifts
        .filter(s => s.kind === 'time_off').length, 1);
      assert.equal((await call(manager, overlapPath + '/decide', 201, 'POST', deny)).review_note, deny.review_note);
      const cancelled = await call(maya, 'time-off-requests', 201, 'POST', input);
      assert.equal((await call(maya, 'time-off-requests/' + cancelled.id + '/cancel', 201, 'POST')).status, 'cancelled');
    });

    await t.test('one- and two-way shift swaps, stale targets, RBAC, and booking review', async () => {
      const day = addDays(clinic.today, 18);
      const first = await shift(doctor.id, day, '09:00', '13:00');
      const second = await shift(other.id, day, '11:00', '15:00');
      const bookedFirst = await appointment(doctor.id, day, '09:30');
      const bookedSecond = await appointment(other.id, day, '14:00');
      const input = { requester_shift_id: first.id.toUpperCase(), target_staff_id: other.id, target_shift_id: second.id.toUpperCase() };

      assert.deepEqual((await call(maya, 'shift-swaps')).requests, []);
      await call(ellis, 'shift-swaps', 400, 'POST', { ...input, target_staff_id: doctor.id });
      const pending = await call(maya, 'shift-swaps', 201, 'POST', input);
      assert.equal((await call(ellis, 'shift-swaps')).requests[0].id, pending.id);
      assert.deepEqual((await call(jamie, 'shift-swaps')).requests, []);
      const path = 'shift-swaps/' + pending.id;
      await call(ellis, path + '/cancel', 403, 'POST');
      await call(maya, path + '/decide', 403, 'POST', approve);

      const coverage = await call(maya, 'shift-swaps', 201, 'POST', { ...input, target_shift_id: null });
      await call(manager, 'shift-swaps/' + coverage.id + '/decide', 409, 'POST', approve);
      assert.equal((await call(maya, 'shift-swaps/' + coverage.id + '/cancel', 201, 'POST')).status, 'cancelled');

      const updated = await call(manager, path + '/decide', 201, 'POST', approve);
      assert.equal(updated.status, 'approved');
      assert.deepEqual(new Set(updated.flagged_appointments.map(a => a.id)), new Set([bookedFirst.id, bookedSecond.id]));
      const swapped = (await call(manager, `staff-shifts?start=${day}&end=${day}`)).shifts;
      assert.equal(swapped.find(s => s.id === first.id).staff_id, other.id);
      assert.equal(swapped.find(s => s.id === second.id).staff_id, doctor.id);
      await call(manager, path + '/decide', 409, 'POST', approve);
      assert.ok((await call(manager, 'appointments/' + bookedFirst.id)).needs_scheduling_review);
      assert.ok((await call(manager, 'appointments/' + bookedSecond.id)).needs_scheduling_review);

      const stale = await call(maya, 'shift-swaps', 201, 'POST', { ...input, requester_shift_id: second.id, target_shift_id: first.id });
      await call(manager, 'staff-shifts/' + first.id, 200, 'DELETE');
      await call(manager, 'shift-swaps/' + stale.id + '/decide', 409, 'POST', approve);
      assert.equal((await call(manager, 'shift-swaps/' + stale.id + '/decide', 201, 'POST', deny)).status, 'denied');
      const oneWay = await call(maya, 'shift-swaps', 201, 'POST', { requester_shift_id: second.id, target_staff_id: other.id });
      await call(manager, 'shift-swaps/' + oneWay.id + '/decide', 201, 'POST', approve);
      assert.equal((await call(manager, `staff-shifts?start=${day}&end=${day}`)).shifts.find(s => s.id === second.id).staff_id, other.id);
    });

    await t.test('swap approval checks both incoming shift windows for approved leave', async () => {
      const day = addDays(clinic.today, 21);
      const next = addDays(day, 1);
      const first = await shift(doctor.id, day, '09:00', '13:00');
      const second = await shift(other.id, next, '11:00', '15:00');
      async function leave(staff_id, date, start_time, end_time) {
        const request = await call(manager, 'time-off-requests', 201, 'POST',
          { staff_id, start_date: date, end_date: date, start_time, end_time });
        await call(manager, 'time-off-requests/' + request.id + '/decide', 201, 'POST', approve);
      }
      async function requestSwap(target_shift_id) {
        const request = await call(maya, 'shift-swaps', 201, 'POST',
          { requester_shift_id: first.id, target_staff_id: other.id, target_shift_id });
        return 'shift-swaps/' + request.id + '/decide';
      }

      const twoWay = await requestSwap(second.id);
      await leave(other.id, day, '08:00', '09:00');
      await leave(doctor.id, next, '14:30', '16:00');
      const returnConflict = await call(manager, twoWay, 409, 'POST', approve);
      assert.match(returnConflict.message, /approved time off/);

      const oneWay = await requestSwap(null);
      assert.equal((await call(manager, oneWay, 201, 'POST', approve)).status, 'approved');
      const reverse = await call(ellis, 'shift-swaps', 201, 'POST',
        { requester_shift_id: first.id, target_staff_id: doctor.id });
      await leave(doctor.id, day, '12:00', '14:00');
      const incomingConflict = await call(manager, 'shift-swaps/' + reverse.id + '/decide', 409, 'POST', approve);
      assert.match(incomingConflict.message, /approved time off/);
      assert.equal((await call(ellis, 'shift-swaps')).requests.find(r => r.id === reverse.id).status, 'pending');
      const roster = await call(manager, `staff-shifts?start=${day}&end=${next}`);
      assert.equal(roster.shifts.find(s => s.id === first.id).staff_id, other.id);
      assert.equal(roster.shifts.find(s => s.id === second.id).staff_id, other.id);
    });

    await t.test('swap decisions reject changed dates and hours without rewriting the request', async () => {
      const day = addDays(clinic.today, 26);
      const next = addDays(day, 1);
      const first = await shift(doctor.id, day, '09:00', '13:00');
      const second = await shift(other.id, day, '11:00', '15:00');
      async function requestSwap(target_shift_id) {
        return call(maya, 'shift-swaps', 201, 'POST',
          { requester_shift_id: first.id, target_staff_id: other.id, target_shift_id });
      }
      async function assertStale(id) {
        const result = await call(manager, 'shift-swaps/' + id + '/decide', 409, 'POST', approve);
        assert.equal(result.message, 'The shift was rescheduled after this swap was requested.');
        const row = (await call(maya, 'shift-swaps')).requests.find(r => r.id === id);
        assert.equal(row.status, 'pending');
        return row;
      }

      const oneWay = await requestSwap(null);
      await call(manager, 'staff-shifts/' + first.id, 200, 'PATCH',
        { shift_date: next, start_time: '09:00', end_time: '13:00', kind: 'shift' });
      assert.equal((await assertStale(oneWay.id)).requester_shift_start, day + ' 09:00');

      const twoWay = await requestSwap(second.id);
      await call(manager, 'staff-shifts/' + second.id, 200, 'PATCH',
        { shift_date: day, start_time: '11:00', end_time: '16:00', kind: 'shift' });
      assert.equal((await assertStale(twoWay.id)).target_shift_start, day + ' 11:00');
      const roster = await call(manager, `staff-shifts?start=${day}&end=${next}`);
      assert.equal(roster.shifts.find(s => s.id === first.id).staff_id, doctor.id);
      assert.equal(roster.shifts.find(s => s.id === second.id).staff_id, other.id);
    });

    await t.test('clock operations, date range authorization, and payroll CSV', async () => {
      await call(null, 'time-clock', 401);
      assert.deepEqual(await call(maya, 'time-clock'), { entries: [], active: null });
      await call(maya, 'time-clock/break-start', 400, 'POST');
      await call(maya, 'time-clock/clock-out', 400, 'POST');
      await call(maya, 'time-clock?all=true', 403);
      await call(ellis, 'time-clock?staff_id=' + doctor.id, 403);
      const range = `start=${addDays(clinic.today, -1)}&end=${clinic.today}`;
      await call(maya, 'time-clock/export?' + range, 403);
      await call(manager, 'time-clock/export', 400);
      const empty = await request(manager, 'time-clock/export?' + range, 'GET');
      assert.equal((await empty.text()).trim().split('\r\n').length, 1);

      const notes = '=1+2,"reviewed"';
      const open = await call(maya, 'time-clock/clock-in', 201, 'POST', { notes });
      await call(maya, 'time-clock/clock-in', 409, 'POST');
      await call(maya, 'time-clock/break-end', 400, 'POST');
      await db.query("UPDATE scheduling.time_entry SET clock_in_at=now()-interval '121 minutes' WHERE id=$1", [open.id]);
      await call(maya, 'time-clock/break-start', 201, 'POST');
      await call(maya, 'time-clock/break-start', 400, 'POST');
      await db.query("UPDATE scheduling.time_entry SET break_start_at=now()-interval '7 minutes 35 seconds' WHERE id=$1", [open.id]);
      const firstBreak = await call(maya, 'time-clock/break-end', 201, 'POST');
      assert.ok(firstBreak.break_seconds >= 455 && firstBreak.break_seconds < 460);
      assert.equal(firstBreak.break_minutes, 7);
      await call(maya, 'time-clock/break-start', 201, 'POST');
      await db.query("UPDATE scheduling.time_entry SET break_start_at=now()-interval '3 minutes 40 seconds' WHERE id=$1", [open.id]);
      assert.equal((await call(maya, 'time-clock?' + range)).active.id, open.id);
      const closed = await call(maya, 'time-clock/clock-out', 201, 'POST');
      assert.ok(closed.break_seconds - firstBreak.break_seconds >= 220 && closed.break_seconds - firstBreak.break_seconds < 225);
      assert.equal(closed.break_minutes, 11);
      assert.equal(closed.break_start_at, null);
      assert.ok(closed.clock_out_at);
      await call(maya, 'time-clock/clock-out', 400, 'POST');
      await call(jamie, 'time-clock/clock-in', 201, 'POST');
      assert.equal((await call(ellis, 'time-clock')).entries.length, 0);
      const all = await call(manager, 'time-clock?all=true&' + range);
      assert.equal(all.entries.length, 2);
      assert.equal(all.active, null);
      const filtered = await call(manager, 'time-clock?staff_id=' + doctor.id + '&' + range);
      const { rows: [{ seconds }] } = await db.query(`
        SELECT floor(extract(epoch FROM clock_out_at - clock_in_at))::int AS seconds
        FROM scheduling.time_entry WHERE id=$1`, [closed.id]);
      const netSeconds = seconds - closed.break_seconds;
      const netHours = (netSeconds / 3600).toFixed(4);
      assert.equal(filtered.entries[0].break_seconds, closed.break_seconds);
      assert.ok(Math.abs(filtered.entries[0].net_minutes - netSeconds / 60) < 0.00001);
      assert.equal(filtered.entries[0].net_hours, Number(netHours));
      assert.equal((await call(manager, 'time-clock?all=true&start=' + addDays(clinic.today, 2))).entries.length, 0);

      const csv = await request(manager, 'time-clock/export?' + range, 'GET');
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get('content-type'), /text\/csv/);
      assert.match(csv.headers.get('content-disposition'), /attachment; filename="payroll-/);
      const text = await csv.text();
      assert.match(text, /Staff name,Role,Date,Clock in,Clock out,Break minutes,Net hours,Notes/);
      assert.match(text, /"Dr\. Maya Chen","veterinarian"/);
      assert.ok(text.includes(`"${Number((closed.break_seconds / 60).toFixed(4))}","${netHours}","'=1+2,""reviewed"""`));
      assert.doesNotMatch(text, /Jamie Rivera/);
    });

    const { rows } = await db.query(`SELECT DISTINCT action FROM audit.event
      WHERE action ~ '^(staff_credential|staff_skills|time_off_request|shift_swap_request|time_entry)'`);
    const actions = new Set(rows.map(row => row.action));
    for (const action of [
      'staff_credential.created', 'staff_credential.updated', 'staff_credential.deleted', 'staff_skills.updated',
      'time_off_request.created', 'time_off_request.approved', 'time_off_request.denied', 'time_off_request.cancelled',
      'shift_swap_request.created', 'shift_swap_request.approved', 'shift_swap_request.denied', 'shift_swap_request.cancelled',
      'time_entry.clocked_in', 'time_entry.clocked_out', 'time_entry.payroll_exported',
    ]) assert.ok(actions.has(action), 'missing audit action: ' + action);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    try {
      await db?.end();
      await admin.query('DROP DATABASE IF EXISTS ' + dbName);
    } finally { await admin.end(); }
  }
});
