import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('inpatient admission, hourly care, invoice capture, discharge, and wall board permissions', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_inpatient_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let db;
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 13);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    const request = (path, cookie, method, body) => fetch(base + path, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    async function login(name) {
      const response = await request('auth/login', '', 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const [admin, tech, front] = await Promise.all(['admin', 'jamie', 'avery'].map(login));
    async function call(path, status = 200, method = 'GET', body, cookie = admin) {
      const response = await request(path, cookie, method, body);
      const data = await response.json();
      assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return data;
    }

    const clinic = await call('clinic');
    const { today } = clinic;
    const { rows: [{ yesterday, tomorrow, after_tomorrow, four_days_out }] } = await db.query(
      'SELECT ($1::date-1)::text AS yesterday,($1::date+1)::text AS tomorrow,($1::date+2)::text AS after_tomorrow,($1::date+4)::text AS four_days_out',
      [today]);
    const root = 'inpatient/admissions';
    const ops = 'inpatient/admission-options';
    await call(root, 401, 'GET', undefined, '');
    await call(root, 403, 'GET', undefined, front);
    await call(ops, 403, 'GET', undefined, front);
    const client = await call('clients', 201, 'POST', { name: 'Inpatient test owner', phone: '555-0198' });
    const patient = await call('clients/' + client.id + '/patients', 201, 'POST', { name: 'Inpatient test patient', species: 'Dog', breed: 'Mixed' });
    const { rows: [appt] } = await db.query(`INSERT INTO scheduling.appointment
      (tenant_id, location_id, client_id, patient_id, provider_id, type_id, starts_at, ends_at, reason, status)
      SELECT tenant_id,id,$1,$2,$3,'wellness',($4::date+time '03:00') AT TIME ZONE time_zone,
        ($4::date+time '03:30') AT TIME ZONE time_zone,'Observation','checked_in' FROM identity.location
      RETURNING tenant_id,location_id,id,patient_id,version`, [client.id, patient.id, clinic.doctors[0].id, yesterday]);
    await db.query('INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id) VALUES ($1,$2,$3,$4)',
      [appt.tenant_id, appt.location_id, appt.id, appt.patient_id]);
    const options = await call(ops + '?expected_discharge_on=' + tomorrow);
    const { id: kennel } = options.kennels.find(row => row.code === 'K-1');
    const { id: otherKennel } = options.kennels.find(row => row.code === 'K-2');
    const { appointments } = options;
    assert.ok(appointments.some(row => row.id === appt.id));
    assert.ok(!(await call(ops)).kennels.some(row => row.code === 'ISO-1'));
    const item = (await call('catalog')).find(row => row.code === 'IP-FLUIDS');
    const appointment = 'appointments/' + appt.id;
    const onSite = () => call('board/on-site', 200, 'GET', undefined, front);
    const findOnSite = async id => (await onSite()).patients.find(row => row.patient_id === id);
    assert.equal((await findOnSite(appt.patient_id)).physical_location, 'Lobby');
    await call(appointment + '/location', 400, 'PATCH', { physical_location: 'Imaginary room' });
    const movedToTreatment = await call(appointment + '/location', 200, 'PATCH', { physical_location: 'Treatment' });
    assert.ok(movedToTreatment.location_updated_at);
    assert.equal((await findOnSite(appt.patient_id)).area, 'treatment');
    assert.equal((await call('board')).find(row => row.id === appt.id).physical_location, 'Treatment');
    await call(appointment + '/location', 200, 'PATCH', { physical_location: null });
    assert.equal((await findOnSite(appt.patient_id)).physical_location, 'Lobby');
    const estimate = await call(appointment + '/estimates', 201, 'POST', {
      version: 0, expires_on: tomorrow, level: 'standard',
      lines: [{ item_id: item.id, low_quantity: 1, high_quantity: 3, optional: false }],
    });
    const input = { patient_id: appt.patient_id, appointment_id: appt.id, kennel_id: kennel, ward: 'ICU', reason: 'Observation',
      attending_vet_id: clinic.doctors[0].id, assigned_tech_id: clinic.technicians[0].id, expected_discharge_on: tomorrow,
      estimate_version: estimate.version };
    await call(root, 403, 'POST', input, front);
    await call(root, 403, 'POST', { ...input, deposit: { amount_minor: 1000, method: 'cash' } }, tech);
    await call(root, 404, 'POST', { ...input, estimate_version: 100 });
    await call(root, 409, 'POST', { ...input, kennel_id: '00000000-0000-4000-8000-000000000103' });
    const block = await call('boarding/blocks', 201, 'POST', {
      kennel_id: kennel, block_type: 'maintenance', starts_on: tomorrow, ends_on: after_tomorrow,
    });
    await call(root, 409, 'POST', input);
    assert.ok(!(await call(ops + '?expected_discharge_on=' + tomorrow)).kennels.some(row => row.id === kennel));
    await call('boarding/blocks/' + block.id, 200, 'DELETE', {});

    const admitted = await call(root, 201, 'POST', { ...input, deposit: { amount_minor: 5000, method: 'cash' } });
    assert.equal(admitted.estimate_version, estimate.version);
    assert.equal(admitted.deposit_amount_minor, '5000');
    assert.equal(admitted.kennel_code, 'K-1');
    assert.equal(admitted.ward, 'ICU');
    const linkedOptions = await call(ops + '/' + appt.id);
    assert.equal(linkedOptions.estimates[0].version, estimate.version);
    assert.ok(linkedOptions.deposits.some(row => row.id === admitted.deposit_id));
    const clinicalOptions = await call(ops + '/' + appt.id, 200, 'GET', undefined, tech);
    assert.deepEqual(clinicalOptions.deposits, []);
    assert.deepEqual(clinicalOptions.estimates, linkedOptions.estimates);
    await call(root, 409, 'POST', { ...input, kennel_id: otherKennel });
    const second = appointments.find(row => row.patient === 'Juniper');
    await call(root, 409, 'POST', { ...input, appointment_id: second.id, patient_id: second.patient_id, estimate_version: null });
    const boardDates = { check_in_date: after_tomorrow, check_out_date: four_days_out };
    const inpatientReservation = await call('boarding/reservations', 201, 'POST', {
      ...boardDates, patient_id: appt.patient_id, kennel_id: otherKennel,
    });
    assert.match((await call('boarding/reservations/' + inpatientReservation.id + '/status', 409, 'POST', {
      version: inpatientReservation.version, status: 'checked_in',
    })).message, /Discharge the inpatient/);
    const futureReservation = 'boarding/reservations/' + inpatientReservation.id;
    const moved = await call(futureReservation, 200, 'PATCH', {
      ...boardDates, version: inpatientReservation.version, kennel_id: kennel,
    });
    assert.equal(moved.version, inpatientReservation.version + 1);
    assert.match((await call(futureReservation, 409, 'PATCH', {
      ...boardDates, check_in_date: today, version: moved.version, kennel_id: kennel,
    })).message, /still occupied by an inpatient/);
    const boarder = await call('clients/' + client.id + '/patients', 201, 'POST', { name: 'Boarding test patient', species: 'Dog' });
    const { id: thirdKennel } = await call('boarding/kennels', 201, 'POST', {
      code: 'TEST-BOARD', name: 'Test Boarding', size: 'medium', species_allowed: 'any',
    });
    const reservation = await call('boarding/reservations', 201, 'POST', {
      ...boardDates, patient_id: boarder.id, kennel_id: thirdKennel,
    });
    const transfer = 'boarding/reservations/' + reservation.id;
    const { rows: [boarderVisit] } = await db.query(`INSERT INTO scheduling.appointment
      (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
      SELECT tenant_id,location_id,client_id,$2,provider_id,type_id,ends_at,ends_at+interval '30 minutes','Boarding exam','checked_in'
      FROM scheduling.appointment WHERE id=$1 RETURNING id,version`, [appt.id, boarder.id]);
    const boarderAppointment = 'appointments/' + boarderVisit.id;
    await call(boarderAppointment + '/location', 200, 'PATCH', { physical_location: 'Exam room' });
    assert.equal((await findOnSite(boarder.id)).physical_location, 'Exam room');
    const boarded = await call(transfer + '/status', 200, 'POST', { version: reservation.version, status: 'checked_in' });
    const onSiteBoarder = await findOnSite(boarder.id);
    assert.equal(onSiteBoarder.kind, 'boarding');
    assert.match(onSiteBoarder.physical_location, /TEST-BOARD/);
    assert.equal((await findOnSite(boarder.id)).kind, 'boarding');
    await call(boarderAppointment + '/location', 200, 'PATCH', { physical_location: 'Treatment' });
    assert.equal((await findOnSite(boarder.id)).physical_location, 'Treatment');
    await call(boarderAppointment + '/location', 200, 'PATCH', { physical_location: null });
    assert.equal((await findOnSite(boarder.id)).kind, 'boarding');
    const boarderExam = await call(boarderAppointment + '/status', 200, 'POST', {
      version: boarderVisit.version, status: 'with_doctor',
    });
    assert.equal((await findOnSite(boarder.id)).physical_location, 'Exam room');
    assert.equal((await onSite()).patients.filter(row => row.patient_id === boarder.id).length, 1);
    await call(boarderAppointment + '/status', 200, 'POST', { version: boarderExam.version, status: 'ready_for_checkout' });
    assert.equal((await findOnSite(boarder.id)).kind, 'boarding');
    const onSiteInpatient = await findOnSite(appt.patient_id);
    assert.equal(onSiteInpatient.kind, 'inpatient');
    assert.equal(onSiteInpatient.physical_location, 'ICU · Kennel K-1');
    assert.ok(onSiteInpatient.provider && onSiteInpatient.technician && onSiteInpatient.status_at);
    assert.equal((await onSite()).patients.filter(row => row.patient_id === appt.patient_id).length, 1);
    assert.match((await call(transfer, 409, 'PATCH', { ...boardDates, version: boarded.version, kennel_id: kennel })).message,
      /still occupied by an inpatient/);
    await call('boarding/blocks/' + admitted.kennel_block_id, 409, 'DELETE', {});
    await call(appointment + '/status', 409, 'POST', { version: appt.version, status: 'cancelled', reason: 'Cancelled' });
    const wall = (await call('inpatient/wall', 200, 'GET', undefined, front)).find(row => row.id === admitted.id);
    assert.equal(wall.ward, 'ICU');
    assert.equal(wall.reason, undefined);
    assert.equal(wall.deposit_amount_minor, undefined);
    assert.equal(wall.client_id, undefined);

    const path = root + '/' + admitted.id;
    const sheet = day => path + '/flowsheet?date=' + day;
    assert.deepEqual((await call(sheet(today))).orders, []);
    await call(sheet('invalid'), 400);
    await call(sheet(today), 403, 'GET', undefined, front);
    const newOrder = { category: 'fluids', title: 'Fluid therapy', scheduled_hours: [0, 4, 12], catalog_item_id: item.id, quantity: 2 };
    await call(path + '/orders', 403, 'POST', newOrder, front);
    await call(path + '/orders', 400, 'POST', { ...newOrder, scheduled_hours: [] }, tech);
    await call(path + '/orders', 400, 'POST', { ...newOrder, scheduled_hours: [24] }, tech);
    const unpriced = await call('catalog', 201, 'POST', {
      code: 'NO-FEE', description: 'Service without a fee', kind: 'service', category: 'Inpatient', unit: 'treatment',
    });
    assert.match((await call(path + '/orders', 400, 'POST', { ...newOrder, catalog_item_id: unpriced.id }, tech)).message,
      /current fee/);
    const order = await call(path + '/orders', 201, 'POST', newOrder, tech);
    const vitalOrder = await call(path + '/orders', 201, 'POST', { category: 'vitals', title: 'Vitals', scheduled_hours: [6] }, tech);
    await db.query(`UPDATE inpatient.admission SET admitted_at=now()-interval '3 days' WHERE id=$1`, [admitted.id]);
    await db.query(`UPDATE inpatient.treatment_order SET created_at=now()-interval '3 days' WHERE admission_id=$1`, [admitted.id]);
    const grid = await call(sheet(yesterday));
    assert.equal(grid.entries.length, 4);
    assert.ok(grid.entries.every(row => row.status === 'scheduled' && row.overdue));
    const wardBefore = (await call('inpatient/wall')).find(row => row.id === admitted.id);
    assert.ok(wardBefore.overdue_count >= 4);
    const [doneSlot, skipSlot] = grid.entries.filter(row => row.order_id === order.id);
    const [futureSlot] = (await call(sheet(tomorrow))).entries;
    const treatment = { order_id: order.id, scheduled_for: doneSlot.scheduled_for, status: 'done', notes: 'Administered' };
    const record = (input, status = 201, cookie = tech) => call(path + '/entries', status, 'POST', input, cookie);
    await record(treatment, 403, front);
    const techGrants = 'staff/' + clinic.technicians[0].id + '/grants';
    await call(techGrants, 200, 'PUT', { grants: [{ permission: 'charges.write', effect: 'revoke' }] });
    assert.match((await record(treatment, 403)).message, /permission to record charges/);
    assert.equal((await call(sheet(yesterday))).entries.find(row => row.order_id === order.id && row.scheduled_for === doneSlot.scheduled_for).status,
      'scheduled');
    assert.deepEqual((await call(appointment + '/charges')).charges, []);
    await call(techGrants, 200, 'PUT', { grants: [] });
    await record({ ...treatment, scheduled_for: futureSlot.scheduled_for }, 400);
    await record({ ...treatment, scheduled_for: new Date(Date.parse(doneSlot.scheduled_for) + 60000).toISOString() }, 400);
    const [done, savedAgain] = await Promise.all([record(treatment), record(treatment)]);
    assert.ok(done.charge_id);
    assert.equal(savedAgain.charge_id, done.charge_id);
    assert.equal((done.charge ?? savedAgain.charge).quantity, 2);
    await record({ ...treatment, status: 'skipped' }, 409);
    const skipped = await record({ ...treatment, scheduled_for: skipSlot.scheduled_for, status: 'skipped', notes: 'Vet instructed hold' });
    assert.equal(skipped.charge_id, null);
    const vitalsSlot = grid.entries.find(row => row.order_id === vitalOrder.id);
    const vitalEntry = { ...treatment, order_id: vitalOrder.id, scheduled_for: vitalsSlot.scheduled_for };
    await record({ ...vitalEntry, vitals: { heart_rate: -1 } }, 400);
    assert.deepEqual((await record({ ...vitalEntry, vitals: { heart_rate: 65 } })).vitals, { heart_rate: 65 });
    const after = await call(sheet(yesterday));
    assert.equal(after.entries.filter(row => row.overdue).length, 1);
    const wardAfter = (await call('inpatient/wall')).find(row => row.id === admitted.id);
    assert.equal(wardAfter.overdue_count, wardBefore.overdue_count - 3);
    const { charges } = await call(appointment + '/charges');
    assert.equal(charges.length, 1);
    assert.equal(charges[0].id, done.charge_id);
    const { rows: [source] } = await db.query('SELECT source_action FROM billing.charge WHERE id=$1', [done.charge_id]);
    assert.equal(source.source_action, done.id);

    const stopPath = path + '/orders/' + order.id + '/stop';
    await call(stopPath, 403, 'POST', {}, front);
    const stopped = await call(stopPath, 201, 'POST', {}, tech);
    assert.equal(stopped.active, false);
    await call(stopPath, 404, 'POST', {}, tech);
    const stoppedGrid = await call(sheet(yesterday));
    assert.equal(stoppedGrid.orders.find(row => row.id === order.id).active, false);
    const history = stoppedGrid.entries.filter(row => row.order_id === order.id);
    assert.deepEqual(history.map(row => [row.status, row.charge_id, row.overdue]), [
      ['done', done.charge_id, false], ['skipped', null, false],
    ]);
    assert.ok(!(await call(sheet(tomorrow))).entries.some(row => row.order_id === order.id));
    const wardStopped = (await call('inpatient/wall')).find(row => row.id === admitted.id);
    assert.ok(wardStopped.overdue_count < wardAfter.overdue_count);
    await record(treatment, 400);
    const inCare = await call(appointment + '/status', 200, 'POST', { version: appt.version, status: 'with_doctor' });
    const ready = await call(appointment + '/status', 200, 'POST', { version: inCare.version, status: 'ready_for_checkout' });
    const checkout = { version: ready.version, charge_ids: [done.charge_id], acknowledge_unsigned: true, payments: [] };
    assert.match((await call(appointment + '/checkout', 409, 'POST', checkout)).message, /Discharge the inpatient/);
    const discharge = () => call(path + '/discharge', 201, 'POST', { discharge_notes: 'Stable at discharge' }, tech);
    const discharged = await discharge();
    assert.equal(discharged.status, 'discharged');
    assert.equal(discharged.kennel_block_id, null);
    assert.equal(discharged.discharge_notes, 'Stable at discharge');
    assert.ok((await call(ops)).kennels.some(row => row.id === kennel));
    assert.ok(!(await call('inpatient/wall')).some(row => row.id === admitted.id));
    assert.ok((await call(root + '?status=all')).some(row => row.id === admitted.id && row.status === 'discharged'));
    await record(treatment, 409);
    const readmitted = await call(root, 201, 'POST', { ...input, deposit_id: admitted.deposit_id }, tech);
    assert.equal(readmitted.deposit_id, admitted.deposit_id);
    await call(root + '/' + readmitted.id + '/discharge', 201, 'POST', {});
    const receipt = await call(appointment + '/checkout', 201, 'POST', checkout);
    assert.equal(receipt.lines[0].description, 'Inpatient fluid therapy');
    assert.equal(receipt.lines[0].quantity, 2);
    const { rows: audited } = await db.query("SELECT DISTINCT action FROM audit.event WHERE action LIKE 'inpatient.%'");
    assert.deepEqual(new Set(audited.map(row => row.action)), new Set([
      'inpatient.admitted', 'inpatient.discharged', 'inpatient.order_created', 'inpatient.order_stopped',
      'inpatient.treatment_done', 'inpatient.treatment_skipped',
    ]));
  } finally {
    if (server && server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await db?.end();
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName);
    await adminDb.end();
  }
});
