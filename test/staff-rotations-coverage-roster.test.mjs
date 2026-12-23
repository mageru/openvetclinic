import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const addDays = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
const weekday = day => (new Date(day).getUTCDay() + 6) % 7;
const range = (start, end = start) => `?start=${start}&end=${end}`;

test('staff rotations, rule alerts, emergency coverage and personal roster', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_rota_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let db, server;
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName);
    await admin.end();
  });
  await admin.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = Number(process.env.TEST_PORT ?? 3001) + 91;
  const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { rows: [accounting] } = await db.query(`INSERT INTO identity.staff (tenant_id,location_id,name,email,role,password_hash)
    SELECT tenant_id,location_id,'Rota test staff','accounts@willowcreek.vet','accounting',password_hash
    FROM identity.staff WHERE email='admin@willowcreek.vet' RETURNING id`);
  server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  server.stdout.on('data', chunk => { logs += chunk; });
  server.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; i < 100 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
  assert.match(logs, /Nest application successfully started/);

  async function request(cookie, path, method, body) {
    const payload = method === 'GET' ? undefined : body ?? {};
    return fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(payload),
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
  const [manager, maya, ellis, accounts] = await Promise.all(['manager', 'maya', 'ellis', 'accounts'].map(login));
  const { today, doctors, technicians } = await call(manager, 'clinic');
  const doctor = doctors.find(member => member.name.includes('Maya'));
  const other = doctors.find(member => member.name.includes('Ellis'));
  const tech = technicians[0];
  const shift = (staff_id, shift_date, start_time = '09:00', end_time = '13:00', kind = 'shift') =>
    call(manager, 'staff-shifts', 201, 'POST', { staff_id, shift_date, start_time, end_time, kind });
  const personal = (cookie, date) => call(cookie, 'my-roster' + (date ? range(date) : ''));

  await t.test('validates and applies multi-week templates without overwriting conflicting shifts', async () => {
    assert.deepEqual((await call(manager, 'staff-rotations')).templates, []);
    const day = addDays(today, 21);
    const slots = [
      { week_index: 0, weekday: weekday(day), start_time: '09:00', end_time: '12:00' },
      { week_index: 1, weekday: weekday(addDays(day, 2)), start_time: '11:00', end_time: '15:00', kind: 'on_call' },
    ];
    const input = { name: 'Alternating rota', cycle_weeks: 2, slots };
    await call(maya, 'staff-rotations', 403, 'POST', input);
    await call(manager, 'staff-rotations', 400, 'POST', { ...input, cycle_weeks: 1 });
    await call(manager, 'staff-rotations', 400, 'POST', { ...input, slots: [slots[0], slots[0]] });
    const template = await call(manager, 'staff-rotations', 201, 'POST', input);
    const path = `staff-rotations/${template.id}`;
    const renamed = await call(manager, path, 200, 'PATCH', { name: 'Alternating clinic rota', notes: 'Two-week pattern' });
    assert.equal(renamed.slots.length, 2);
    const shifted = await shift(doctor.id, day);
    const apply = { staff_id: doctor.id, start_date: day, weeks: 3 };
    await call(manager, path + '/apply', 400, 'POST', { ...apply, weeks: 0 });
    const result = await call(manager, path + '/apply', 201, 'POST', apply);
    assert.equal(result.created, 2);
    assert.equal(result.skipped, 1);
    const { shifts } = await call(manager, 'staff-shifts' + range(day, addDays(day, 20)) + '&staff_id=' + doctor.id);
    assert.deepEqual(shifts.map(s => [s.shift_date, s.kind]), [[day, 'shift'], [addDays(day, 9), 'on_call'], [addDays(day, 14), 'shift']]);
    assert.equal(shifts[0].id, shifted.id);
    assert.equal((await personal(maya, day)).notifications.filter(n => n.title === 'Rotation entry added').length, 2);
    await call(manager, path, 200, 'PATCH', { active: false });
    await call(manager, path + '/apply', 400, 'POST', apply);
    await call(manager, path, 200, 'DELETE');
    await call(manager, path + '/apply', 404, 'POST', apply);
    assert.equal((await personal(maya, addDays(day, 9))).shifts.length, 1);
  });

  await t.test('evaluates weekday headcounts and distinct skill counts across roster filters', async () => {
    const day = addDays(today, 42);
    const coverage = async date => (await call(manager, 'staff-shifts' + range(date) + '&role=veterinarian')).coverage[0];
    assert.deepEqual((await coverage(day)).warnings, ['No veterinarian scheduled', 'No technician scheduled']);
    const rule = { name: 'Surgery day', weekdays: [weekday(day)], min_doctors: 1, min_technicians: 2,
      min_kennel: 1, skill_requirements: [{ skill: ' Anesthesia ', min_count: 1 }] };
    await call(maya, 'coverage-rules', 403, 'POST', rule);
    await call(manager, 'coverage-rules', 400, 'POST', { ...rule, weekdays: [7] });
    const created = await call(manager, 'coverage-rules', 201, 'POST', rule);
    assert.equal(created.skill_requirements[0].skill, 'anesthesia');
    const below = await coverage(day);
    const breached = below.rule_alerts.filter(alert => alert.rule_id === created.id);
    assert.equal(breached.length, 4);
    assert.ok(breached.every(alert => alert.rule_name === rule.name));
    assert.ok(breached.some(alert => alert.message.includes('anesthesia')));
    const unmatched = await coverage(addDays(day, 1));
    assert.deepEqual(unmatched.rule_alerts, []);
    assert.deepEqual(unmatched.warnings, ['No veterinarian scheduled', 'No technician scheduled']);
    await call(manager, 'staff-credentials/skills/' + tech.id, 200, 'PUT', { skills: ['anesthesia'] });
    await shift(doctor.id, day);
    await shift(tech.id, day, '09:00', '11:00');
    await shift(tech.id, day, '11:00', '13:00', 'on_call');
    const after = await coverage(day);
    assert.equal(after.doctors, 1);
    assert.equal(after.technicians, 1);
    assert.equal(after.skills.anesthesia, 1);
    assert.equal(after.rule_alerts.filter(alert => alert.rule_id === created.id).length, 2);
    await call(manager, 'coverage-rules/' + created.id, 200, 'PATCH', { min_technicians: 1, min_kennel: 0 });
    assert.deepEqual((await coverage(day)).warnings, []);
    const leave = await shift(tech.id, day, '09:00', '11:00', 'time_off');
    const partlyAvailable = await coverage(day);
    assert.equal(partlyAvailable.technicians, 1);
    assert.equal(partlyAvailable.skills.anesthesia, 1);
    await call(manager, 'staff-shifts/' + leave.id, 200, 'PATCH', {
      shift_date: day, kind: 'time_off', start_time: '09:00', end_time: '13:00',
    });
    await shift(doctor.id, day, '11:00', '14:00', 'time_off');
    const morningLeave = await shift(doctor.id, day, '08:00', '10:30', 'time_off');
    assert.equal((await coverage(day)).doctors, 1);
    await call(manager, 'staff-shifts/' + morningLeave.id, 200, 'PATCH', {
      shift_date: day, kind: 'time_off', start_time: '08:00', end_time: '11:00',
    });
    const unavailable = await coverage(day);
    assert.equal(unavailable.doctors, 0);
    assert.equal(unavailable.technicians, 0);
    assert.equal(unavailable.skills.anesthesia, undefined);
    assert.ok(unavailable.rule_alerts.some(alert => alert.rule_id === created.id && alert.message.includes('anesthesia')));
    await call(manager, 'coverage-rules/' + created.id, 200, 'DELETE');
    await call(manager, 'coverage-rules/' + created.id, 404, 'DELETE');
  });

  await t.test('generates primary and backup duties, scopes acknowledgement and hands off safely', async () => {
    const day = addDays(today, 7);
    const path = 'on-call-rota';
    assert.deepEqual((await call(manager, path + range(day))).assignments, []);
    const input = { name: 'Emergency cover', tier: 'primary', staff_ids: [doctor.id, other.id], rotation_days: 2,
      start_time: '20:00', end_time: '23:00', notes: 'Call the emergency desk' };
    await call(maya, path + '/rotations', 403, 'POST', input);
    await call(manager, path + '/rotations', 400, 'POST', { ...input, staff_ids: [doctor.id, doctor.id] });
    const rotation = await call(manager, path + '/rotations', 201, 'POST', input);
    const generatePath = path + '/rotations/' + rotation.id + '/generate';
    const generation = { start_date: day, end_date: addDays(day, 3) };
    await call(manager, generatePath, 400, 'POST', { ...generation, end_date: addDays(day, -1) });
    const generated = await call(manager, generatePath, 201, 'POST', generation);
    assert.deepEqual(generated.assignments.map(duty => duty.staff_id), [doctor.id, doctor.id, other.id, other.id]);
    const repeated = await call(manager, generatePath, 201, 'POST', generation);
    assert.equal(repeated.created, 0);
    assert.equal(repeated.skipped, 4);
    const first = generated.assignments[0];
    const assignmentPath = `${path}/assignments/${first.id}`;
    assert.ok((await personal(maya, day)).assignments.some(duty => duty.id === first.id));
    await call(ellis, assignmentPath + '/acknowledge', 403, 'POST');
    const ack = await call(maya, assignmentPath + '/acknowledge', 201, 'POST');
    assert.equal(ack.acknowledged_by, doctor.id);
    assert.equal((await call(maya, assignmentPath + '/acknowledge', 201, 'POST')).acknowledged_at, ack.acknowledged_at);
    const listDuty = async (duty, date) => (await call(manager, path + range(date))).assignments.find(item => item.id === duty.id);
    assert.equal((await listDuty(first, day)).availability_warning, null);
    await shift(doctor.id, day, '18:00', '20:00', 'time_off');
    assert.equal((await listDuty(first, day)).has_time_off_conflict, false);
    const leave = await call(maya, 'time-off-requests', 201, 'POST', {
      start_date: day, end_date: day, start_time: '21:00', end_time: '22:00', reason: 'Unavailable for duty',
    });
    await call(manager, `time-off-requests/${leave.id}/decide`, 201, 'POST', { decision: 'approved' });
    const onLeave = await listDuty(first, day);
    assert.equal(onLeave.has_time_off_conflict, true);
    assert.equal(onLeave.availability_warning, 'Overlapping approved time off; reassign duty');
    assert.equal(onLeave.acknowledged_at, ack.acknowledged_at);
    assert.equal((await personal(maya, day)).assignments[0].availability_warning, onLeave.availability_warning);

    const inactiveDuty = generated.assignments[2];
    await db.query('UPDATE identity.staff SET active=false WHERE id=$1', [other.id]);
    try {
      const inactive = await listDuty(inactiveDuty, inactiveDuty.shift_date);
      assert.equal(inactive.has_time_off_conflict, false);
      assert.equal(inactive.staff_active, false);
      assert.equal(inactive.availability_warning, 'Staff member is inactive; reassign duty');
    } finally {
      await db.query('UPDATE identity.staff SET active=true WHERE id=$1', [other.id]);
    }
    const shiftEdit = { kind: 'on_call', start_time: first.start_time, end_time: first.end_time, notes: 'Updated escalation' };
    const collision = await call(manager, 'staff-shifts/' + first.shift_id, 409, 'PATCH', {
      ...shiftEdit, shift_date: inactiveDuty.shift_date,
    });
    assert.equal(collision.message, 'That on-call rotation already has a duty assigned on that date.');
    assert.equal((await listDuty(first, day)).escalation_notes, input.notes);
    await call(manager, 'staff-shifts/' + first.shift_id, 200, 'PATCH', { ...shiftEdit, shift_date: day });
    assert.equal((await listDuty(first, day)).escalation_notes, shiftEdit.notes);
    assert.equal((await personal(maya, day)).assignments[0].escalation_notes, shiftEdit.notes);
    const escalation = 'Call the emergency desk.\nIf unanswered, call the backup clinician.';
    await db.query('UPDATE scheduling.on_call_assignment SET escalation_notes=$2 WHERE id=$1', [first.id, escalation]);
    const timeEdit = await call(manager, 'staff-shifts/' + first.shift_id, 200, 'PATCH', {
      ...shiftEdit, shift_date: day, end_time: '23:30',
    });
    assert.equal(timeEdit.end_time, '23:30');
    assert.equal(timeEdit.notes, shiftEdit.notes);
    assert.equal((await listDuty(first, day)).escalation_notes, escalation);
    const moved = generated.assignments[1];
    const freeDay = addDays(day, 5);
    await call(manager, 'staff-shifts/' + moved.shift_id, 200, 'PATCH', { ...shiftEdit, shift_date: freeDay });
    assert.equal(await listDuty(moved, moved.shift_date), undefined);
    assert.equal((await listDuty(moved, freeDay)).escalation_notes, shiftEdit.notes);

    const backupInput = { ...input, tier: 'backup', staff_id: other.id, shift_date: day, escalation_notes: 'Backup desk' };
    await call(manager, path + '/assignments', 201, 'POST', backupInput);
    await call(manager, assignmentPath + '/reassign', 409, 'PATCH', { staff_id: other.id });
    await call(maya, assignmentPath + '/reassign', 403, 'PATCH', { staff_id: accounting.id });
    const handoff = await call(manager, assignmentPath + '/reassign', 200, 'PATCH',
      { staff_id: accounting.id, escalation_notes: 'Use the emergency line' });
    assert.equal(handoff.staff_id, accounting.id);
    assert.equal(handoff.acknowledged_at, null);
    assert.equal(handoff.escalation_notes, 'Use the emergency line');
    assert.equal(handoff.availability_warning, null);
    const former = await personal(maya, day);
    assert.ok(!former.shifts.some(s => s.id === first.shift_id));
    assert.ok(former.notifications.some(n => n.kind === 'on_call_reassigned' && n.shift_id === first.shift_id));
    const newAssignee = await personal(accounts, day);
    assert.ok(newAssignee.shifts.some(s => s.kind === 'on_call' && s.id === first.shift_id));
    assert.ok(newAssignee.notifications.some(n => n.kind === 'on_call_assigned' && n.shift_id === first.shift_id));
    await call(maya, assignmentPath + '/acknowledge', 403, 'POST');
    assert.equal((await call(accounts, assignmentPath + '/acknowledge', 201, 'POST')).acknowledged_by, accounting.id);
    await call(manager, path + '/rotations/' + rotation.id, 200, 'DELETE');
    const remaining = (await call(manager, path + range(day))).assignments;
    assert.deepEqual(new Set(remaining.map(duty => duty.tier)), new Set(['primary', 'backup']));
    assert.equal(remaining.find(duty => duty.id === first.id).rotation_id, null);
  });

  await t.test('notifies for direct edits, approved leave and swaps, and isolates notification reads', async () => {
    await call(null, 'my-roster', 401);
    await call(accounts, 'staff-shifts', 403);
    await call(accounts, 'on-call-rota', 403);
    await call(accounts, 'my-roster' + range(today, addDays(today, -1)), 400);
    const initial = await personal(accounts);
    assert.equal(initial.start, today);
    assert.equal(initial.end, addDays(today, 14));
    assert.deepEqual((await personal(accounts, addDays(today, 20))).shifts, []);
    const day = addDays(today, 10);
    const entry = await shift(accounting.id, day);
    assert.equal((await personal(accounts, day)).shifts[0].id, entry.id);
    await call(manager, 'staff-shifts/' + entry.id, 200, 'PATCH', {
      shift_date: day, kind: 'shift', start_time: '10:00', end_time: '13:00',
    });
    assert.equal((await personal(accounts, day)).shifts[0].start_time, '10:00');
    await call(manager, 'staff-shifts/' + entry.id, 200, 'DELETE');
    const roster = await personal(accounts, day);
    assert.deepEqual(roster.shifts, []);
    const notices = roster.notifications.filter(n => n.shift_date === day);
    assert.deepEqual(new Set(notices.map(n => n.kind)), new Set(['shift_created', 'shift_updated', 'shift_deleted']));
    assert.ok(notices.every(n => n.shift_id === null));
    const noticePath = 'my-roster/notifications/' + notices[0].id + '/read';
    await call(maya, noticePath, 404, 'POST');
    await call(accounts, noticePath, 201, 'POST');
    assert.equal((await personal(accounts, day)).unread_count, roster.unread_count - 1);
    await call(accounts, 'my-roster/notifications/read-all', 201, 'POST');
    assert.equal((await personal(accounts)).unread_count, 0);

    const leave = await call(maya, 'time-off-requests', 201, 'POST', { start_date: day, end_date: day, reason: 'Conference' });
    await call(manager, `time-off-requests/${leave.id}/decide`, 201, 'POST', { decision: 'approved' });
    assert.ok((await personal(maya, day)).notifications.some(n => n.kind === 'time_off_approved' && n.shift_date === day));
    const swapDay = addDays(day, 1);
    const work = await shift(doctor.id, swapDay, '20:00', '23:00');
    const swap = await call(maya, 'shift-swaps', 201, 'POST', { requester_shift_id: work.id, target_staff_id: other.id });
    await call(manager, `shift-swaps/${swap.id}/decide`, 201, 'POST', { decision: 'approved' });
    for (const cookie of [maya, ellis]) {
      assert.ok((await personal(cookie, swapDay)).notifications.some(n => n.kind === 'shift_swap_approved' && n.shift_id === work.id));
    }
    assert.equal((await personal(ellis, swapDay)).shifts.find(s => s.id === work.id).staff_id, other.id);
  });
});
