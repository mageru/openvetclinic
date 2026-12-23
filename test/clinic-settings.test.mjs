import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createServer } from 'vite';

const addDays = (day, days) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);

test('appointment type allowlist options exclude inactive and reassigned staff', async () => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  try {
    const { eligibleStaffOptions } = await vite.ssrLoadModule('/web/clinic-settings.tsx');
    const staff = [
      { id: 'doctor', role: 'veterinarian', active: true },
      { id: 'primary', role: 'technician', active: true },
      { id: 'assistant', role: 'technician', active: true },
      { id: 'inactive', role: 'technician', active: false },
      { id: 'reassigned', role: 'receptionist', active: true },
    ];
    assert.deepEqual(eligibleStaffOptions(staff, 'technician').map(person => person.id), ['primary', 'assistant']);
    assert.deepEqual(eligibleStaffOptions(staff, 'veterinarian').map(person => person.id), ['doctor', 'primary', 'assistant']);
    assert.deepEqual(eligibleStaffOptions([], 'technician'), []);
  } finally {
    await vite.close();
  }
});

test('clinic settings, calendar ranges, and resource and closure conflicts', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const dbName = 'ovc_clinic_' + randomUUID().replaceAll('-', '');
  let server, db;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 58);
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
    let manager;
    const request = async (path, method = 'GET', body, cookie = manager) => {
      return fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { cookie: cookie ?? '', 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
    };
    const call = async (path, status = 200, method = 'GET', body, cookie) => {
      const response = await request(path, method, body, cookie);
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}\n${response.status >= 500 ? logs.slice(-4000) : ''}`);
      return data;
    };
    const login = async email => {
      const response = await request('auth/login', 'POST', { email, password: 'demo1234' });
      assert.equal(response.status, 200);
      await response.json();
      return response.headers.get('set-cookie').split(';')[0];
    };
    manager = await login('manager@willowcreek.vet');
    const reception = await login('avery@willowcreek.vet');
    const clinic = await call('clinic');
    const settings = await call('clinic-settings', 200, 'GET', undefined, reception);
    assert.equal(settings.hours.length, 7);
    assert.ok(settings.closures.some(c => c.all_day && c.closure_date > clinic.today));
    assert.ok(settings.appointment_types.find(t => t.id === 'dental').required_equipment_ids.length);
    const day = addDays(clinic.today, 65);
    const defaultRoom = { kind: 'room', category: 'isolation' };
    const room = await call('clinic-settings/resources', 201, 'POST', { ...defaultRoom, name: 'Isolation 1' });
    const otherRoom = await call('clinic-settings/resources', 201, 'POST', { ...defaultRoom, name: 'Isolation 2' });
    const equipment = await call('clinic-settings/resources', 201, 'POST', { kind: 'equipment', name: 'Isolation monitor' });
    await call('clinic-settings/resources', 409, 'POST', { ...defaultRoom, name: 'isolation 1' });
    assert.equal((await call('clinic-settings/resources/' + room.id, 200, 'PATCH', { notes: 'Rear corridor' })).notes, 'Rear corridor');
    const type = { id: 'isolation', name: 'Isolation exam', duration_minutes: 30, required_room_category: 'isolation' };
    await call('clinic-settings/appointment-types', 400, 'POST', { ...type, required_equipment_ids: [room.id] });
    await call('clinic-settings/appointment-types', 201, 'POST', type);
    const equipmentType = await call('clinic-settings/appointment-types', 201, 'POST', {
      ...type, id: 'monitored', required_equipment_ids: [equipment.id],
    });
    assert.deepEqual(equipmentType.required_equipment_ids, [equipment.id]);
    await call('clinic-settings/hours', 403, 'PUT', { hours: settings.hours }, reception);
    await call('clinic-settings/hours', 400, 'PUT', { hours: [] });
    const owner = await call('clients', 201, 'POST', { name: 'Calendar owner' });
    const pet = async name => (await call('clients/' + owner.id + '/patients', 201, 'POST', { name, species: 'Dog' })).id;
    const booking = { patient_id: await pet('Ada'), provider_id: clinic.doctors[0].id, type_id: type.id, date: day, time: '11:00', reason: 'Exam' };
    const parallel = { ...booking, patient_id: await pet('Beau'), provider_id: clinic.doctors[1].id };
    const first = await call('appointments', 201, 'POST', { ...booking, equipment_ids: [equipment.id] });
    assert.equal(first.room_id, room.id);
    await call('appointments', 409, 'POST', { ...parallel, room_id: room.id, override_reason: 'Try anyway' });
    await call('appointments', 409, 'POST', { ...parallel, type_id: equipmentType.id });
    const second = await call('appointments', 201, 'POST', parallel);
    assert.equal(second.room_id, otherRoom.id);
    const rows = await call(`appointments?from=${addDays(day, -6)}&to=${day}`);
    assert.equal(rows.find(row => row.id === first.id).room_name, room.name);
    assert.deepEqual(rows.find(row => row.id === first.id).equipment, [{ id: equipment.id, name: equipment.name, category: equipment.category }]);
    assert.deepEqual(rows.find(row => row.id === second.id).equipment, []);
    assert.deepEqual(await call(`appointments?date=${addDays(day, -1)}`), []);
    await call(`appointments?from=${day}&to=${addDays(day, 14)}`, 400);
    await call(`appointments?date=${day}&from=${day}&to=${day}`, 400);
    await call(`appointments?from=${day}`, 400);
    const closure = { closure_date: day, all_day: false, start_time: '11:15', end_time: '12:00', reason: 'Facility inspection' };
    await call('clinic-settings/closures', 400, 'POST', { ...closure, end_time: '11:00' });
    const added = await call('clinic-settings/closures', 201, 'POST', closure);
    assert.deepEqual(new Set(added.flagged_appointments.map(row => row.id)), new Set([first.id, second.id]));
    const flagged = await call('appointments/' + first.id);
    assert.equal(flagged.needs_scheduling_review, true);
    assert.match(flagged.scheduling_review_note, /Facility inspection/);
    const move = { date: day, time: '10:45', version: flagged.version, duration_minutes: 45 };
    assert.match((await call('appointments/' + first.id, 409, 'PATCH', move)).message, /Facility inspection/);
    await call('appointments/' + first.id, 409, 'PATCH', { ...move, override_reason: 'Not authorized' }, reception);
    const moved = await call('appointments/' + first.id, 200, 'PATCH', { ...move, override_reason: 'Manager approved' });
    assert.equal(moved.shift_override_reason, 'Manager approved');
    assert.equal(Date.parse(moved.ends_at) - Date.parse(moved.starts_at), 45 * 60000);
    assert.deepEqual(moved.equipment_ids, [equipment.id]);
    await call('clinic-settings/closures/' + added.id, 200, 'DELETE');
    await call('clinic-settings/closures/' + added.id, 404, 'DELETE');
    await call('appointments', 201, 'POST', { ...parallel, time: '12:00', room_id: room.id });
    const alternate = await call('appointments/' + first.id, 200, 'PATCH', { date: day, time: '12:00', version: moved.version });
    assert.equal(alternate.room_id, otherRoom.id);
    const nearClose = { ...parallel, time: '18:45', duration_minutes: 90 };
    assert.match((await call('appointments', 409, 'POST', nearClose)).message, /outside clinic opening hours/);
    const closedSeries = await call('clinic-settings/closures', 201, 'POST', { closure_date: addDays(day, 2), reason: 'Holiday' });
    const series = { ...booking, date: addDays(day, 1), frequency: 'daily', occurrences: 2 };
    await call('appointments/series', 409, 'POST', series);
    assert.deepEqual(await call(`appointments?date=${series.date}`), []);
    await call('clinic-settings/closures/' + closedSeries.id, 200, 'DELETE');
    const bookedSeries = await call('appointments/series', 201, 'POST', series);
    assert.ok(bookedSeries.appointments.every(row => row.room_id === room.id));
    await call('clinic-settings/appointment-types/' + type.id, 200, 'PATCH', { active: false });
    assert.ok(!(await call('clinic')).types.some(row => row.id === type.id));
    await call('appointments', 409, 'POST', { ...booking, date: addDays(day, 3) });
    const race = await Promise.all([booking, parallel].map(entry =>
      request('appointments', 'POST', { ...entry, type_id: 'wellness', date: addDays(day, 3), equipment_ids: [equipment.id] })));
    assert.deepEqual(race.map(row => row.status).sort(), [201, 409]);
    await Promise.all(race.map(row => row.json()));
    await call('clinic-settings/resources/' + equipment.id, 200, 'PATCH', { active: false });
    await call('appointments', 409, 'POST', { ...booking, type_id: equipmentType.id, date: addDays(day, 4) });
    const { rows: audit } = await db.query("SELECT action,reason,metadata FROM audit.event WHERE action='appointment.shift_override' OR action LIKE 'clinic.%'");
    assert.ok(audit.some(row => row.action === 'clinic.closure.created'));
    assert.ok(audit.some(row => row.action === 'clinic.appointment_type.updated' && row.metadata.appointment_type_id === type.id));

    const [allowedDoctor, otherDoctor] = clinic.doctors;
    const [allowedTech] = clinic.technicians;
    const { rows: [otherTech] } = await db.query(`INSERT INTO identity.staff (tenant_id,location_id,name,role,email)
      SELECT tenant_id,location_id,'Second Technician','technician','second-tech@example.test'
      FROM identity.staff WHERE id=$1 RETURNING id`, [allowedTech.id]);
    const createType = 'clinic-settings/appointment-types';
    const restricted = { id: 'restricted', name: 'Restricted exam', duration_minutes: 30, requires_technician: true };
    await call(createType, 400, 'POST', { ...restricted, eligible_provider_ids: [room.id] });
    assert.match((await call(createType, 400, 'POST', { ...restricted, eligible_provider_ids: [allowedTech.id] })).message,
      /required primary provider role/);
    const ids = [allowedDoctor.id, allowedTech.id].sort();
    assert.deepEqual((await call(createType, 201, 'POST', { ...restricted, eligible_provider_ids: ids })).eligible_provider_ids, ids);
    const getType = async () => (await call('clinic-settings')).appointment_types.find(row => row.id === restricted.id);
    assert.deepEqual((await getType()).eligible_provider_ids, ids);
    assert.deepEqual((await call('clinic')).types.find(row => row.id === restricted.id).eligible_provider_ids, ids);
    const visit = { ...booking, type_id: restricted.id, date: addDays(day, 5), time: '13:00',
      patient_id: await pet('Restricted'), provider_id: allowedDoctor.id, technician_id: allowedTech.id };
    assert.match((await call('appointments', 400, 'POST', { ...visit, provider_id: otherDoctor.id })).message, /eligible provider list/);
    assert.match((await call('appointments', 400, 'POST', { ...visit, technician_id: otherTech.id })).message, /eligible provider list/);
    const eligibleVisit = await call('appointments', 201, 'POST', visit);
    const edit = 'appointments/' + eligibleVisit.id;
    const reschedule = { date: visit.date, time: '14:00', version: eligibleVisit.version };
    await call(edit, 400, 'PATCH', { ...reschedule, provider_id: otherDoctor.id });
    await call(edit, 400, 'PATCH', { ...reschedule, technician_id: otherTech.id });
    assert.equal((await call(edit, 200, 'PATCH', reschedule)).provider_id, allowedDoctor.id);
    assert.match((await call(createType + '/' + restricted.id, 400, 'PATCH', { eligible_provider_ids: [allowedTech.id] })).message,
      /required primary provider role/);
    assert.deepEqual((await getType()).eligible_provider_ids, ids);
    await call('appointments', 400, 'POST', { ...visit, time: '15:00', provider_id: otherDoctor.id });
    await call(createType + '/' + restricted.id, 200, 'PATCH', { eligible_provider_ids: [] });
    assert.deepEqual((await getType()).eligible_provider_ids, []);
    await call('appointments', 201, 'POST', { ...visit, time: '16:00', provider_id: otherDoctor.id, technician_id: otherTech.id });
    const { rows: [unlistedTech] } = await db.query(`INSERT INTO identity.staff (tenant_id,location_id,name,role,email)
      SELECT tenant_id,location_id,'Third Technician','technician','third-tech@example.test'
      FROM identity.staff WHERE id=$1 RETURNING id`, [allowedTech.id]);
    const techTypeInput = {
      ...restricted, id: 'restricted-tech', name: 'Restricted technician visit', provider_role: 'technician',
    };
    assert.match((await call(createType, 400, 'POST', {
      ...techTypeInput, eligible_provider_ids: [allowedTech.id, allowedTech.id],
    })).message, /two distinct active eligible technicians/);
    const techType = await call(createType, 201, 'POST', {
      ...techTypeInput, requires_technician: false, eligible_provider_ids: [allowedTech.id],
    });
    assert.match((await call(createType + '/' + techType.id, 400, 'PATCH', { requires_technician: true })).message,
      /two distinct active eligible technicians/);
    await call(createType + '/' + techType.id, 200, 'PATCH', {
      requires_technician: true, eligible_provider_ids: [allowedTech.id, otherTech.id],
    });
    const techVisit = { ...visit, type_id: techType.id, time: '17:00', provider_id: allowedTech.id, technician_id: otherTech.id };
    assert.match((await call('appointments', 400, 'POST', { ...techVisit, technician_id: unlistedTech.id })).message,
      /assisting technician is not on the eligible provider list/);
    const bookedTechVisit = await call('appointments', 201, 'POST', techVisit);
    await call('appointments/' + bookedTechVisit.id, 400, 'PATCH', {
      date: techVisit.date, time: '17:45', version: bookedTechVisit.version, technician_id: unlistedTech.id,
    });
    await call(createType + '/' + restricted.id, 200, 'PATCH', { eligible_provider_ids: [allowedDoctor.id], online_bookable: true });
    assert.deepEqual((await call('online-booking/config')).types.find(row => row.id === restricted.id).providers.map(row => row.id),
      [allowedDoctor.id]);
    await db.query("UPDATE identity.staff SET role='receptionist' WHERE id=$1", [allowedDoctor.id]);
    const changedRole = await getType();
    assert.deepEqual(changedRole.eligible_provider_ids, [allowedDoctor.id]);
    assert.deepEqual(changedRole.eligible_primary_provider_ids, []);
    assert.match((await call('appointments', 400, 'POST', { ...visit, time: '15:00', provider_id: otherDoctor.id })).message,
      /provider is not on the eligible provider list/);
    assert.deepEqual((await call('online-booking/config')).types.find(row => row.id === restricted.id).providers, []);
    assert.ok(audit.some(row => row.reason === 'Manager approved' && /Facility inspection/.test(row.metadata.clinic_conflict)));
  } finally {
    if (db) await db.end();
    if (server?.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
