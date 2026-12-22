import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

test('doctor/technician scheduling, staff shifts/flagging, and boarding calendar + RBAC', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_sched_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 2);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });

    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    const call = async (cookie, path, expected = 200, method = 'GET', body) => {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(base + path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, expected, `${method} ${path} expected ${expected}, got ${response.status}: ${JSON.stringify(result)}`);
      return result;
    };

    const login = async (email, password = 'demo1234') => {
      const response = await fetch(base + 'auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie')?.split(';')[0] ?? '';
    };

    const adminCookie = await login('admin@willowcreek.vet');
    const managerCookie = await login('manager@willowcreek.vet');
    const vetCookie = await login('maya@willowcreek.vet');
    const techCookie = await login('jamie@willowcreek.vet');
    const receptionistCookie = await login('avery@willowcreek.vet');
    const kennelCookie = await login('sam@willowcreek.vet');

    const clinic = await call(adminCookie, 'clinic', 200);
    assert.ok(clinic.doctors.length >= 2);
    assert.ok(clinic.technicians.length >= 1);
    assert.ok(clinic.kennel_staff.length >= 1);
    assert.ok(clinic.types.some(t => t.id === 'tech_visit' && t.provider_role === 'technician'));
    assert.ok(clinic.types.some(t => t.id === 'dental' && t.requires_technician === true));

    const doctor1 = clinic.doctors[0];
    const tech1 = clinic.technicians[0];

    // Create two test patients (a dog and a cat)
    const client = await call(adminCookie, 'clients', 201, 'POST', { name: 'Schedule Owner', phone: '555-0199' });
    const dog = await call(adminCookie, `clients/${client.id}/patients`, 201, 'POST', { name: 'Rex', species: 'Dog', breed: 'Labrador' });
    const cat = await call(adminCookie, `clients/${client.id}/patients`, 201, 'POST', { name: 'Luna', species: 'Cat', breed: 'Tabby' });

    const futureDay = addDays(clinic.today, 14);

    // 1. Staff shifts & RBAC
    await call(receptionistCookie, `staff-shifts?start=${futureDay}&end=${futureDay}`, 200);
    await call(receptionistCookie, 'staff-shifts', 403, 'POST', {
      staff_id: doctor1.id, shift_date: futureDay, start_time: '09:00', end_time: '15:00', kind: 'shift',
    });
    const docShift = await call(managerCookie, 'staff-shifts', 201, 'POST', {
      staff_id: doctor1.id, shift_date: futureDay, start_time: '09:00', end_time: '15:00', kind: 'shift', notes: 'Day clinic',
    });
    await call(managerCookie, 'staff-shifts', 201, 'POST', {
      staff_id: doctor1.id, shift_date: futureDay, start_time: '12:00', end_time: '13:00', kind: 'break', notes: 'Lunch',
    });
    await call(managerCookie, 'staff-shifts', 201, 'POST', {
      staff_id: tech1.id, shift_date: futureDay, start_time: '09:00', end_time: '15:00', kind: 'shift',
    });

    // Coverage check: futureDay has 1 DVM + 1 Tech even when role=technician filter is active
    const roster = await call(vetCookie, `staff-shifts?start=${futureDay}&end=${addDays(futureDay, 1)}`, 200);
    assert.equal(roster.coverage[0].doctors, 1);
    assert.equal(roster.coverage[0].technicians, 1);
    assert.equal(roster.coverage[0].warnings.length, 0);
    assert.equal(roster.coverage[1].doctors, 0);
    assert.ok(roster.coverage[1].warnings.length >= 2);
    const techOnlyRoster = await call(vetCookie, `staff-shifts?start=${futureDay}&end=${futureDay}&role=technician`, 200);
    assert.equal(techOnlyRoster.coverage[0].doctors, 1);
    assert.equal(techOnlyRoster.coverage[0].technicians, 1);
    assert.equal(techOnlyRoster.coverage[0].warnings.length, 0);

    // Partial-day time_off can overlay an existing shift
    const leaveBlock = await call(managerCookie, 'staff-shifts', 201, 'POST', {
      staff_id: doctor1.id, shift_date: futureDay, start_time: '14:00', end_time: '15:00', kind: 'time_off', notes: 'CE webinar',
    });
    assert.equal(leaveBlock.kind, 'time_off');
    await call(managerCookie, 'staff-shifts/' + leaveBlock.id, 200, 'DELETE', {});

    // 2. Doctor + Technician appointment scheduling rules
    // Technician visit cannot be booked with a doctor
    await call(receptionistCookie, 'appointments', 400, 'POST', {
      patient_id: dog.id, provider_id: doctor1.id, type_id: 'tech_visit', date: futureDay, time: '09:30', reason: 'Nail trim',
    });
    // Dental requires an assisting technician
    await call(receptionistCookie, 'appointments', 400, 'POST', {
      patient_id: dog.id, provider_id: doctor1.id, type_id: 'dental', date: futureDay, time: '10:00', reason: 'Dental cleaning',
    });
    // Booking outside doctor's shift (16:00) is blocked without override_reason
    const outsideShift = await call(receptionistCookie, 'appointments', 409, 'POST', {
      patient_id: dog.id, provider_id: doctor1.id, type_id: 'wellness', date: futureDay, time: '16:00', reason: 'Late wellness',
    });
    assert.match(outsideShift.message, /only scheduled 09:00–15:00/);
    // Booking during doctor's lunch break (12:15) is blocked
    const duringBreak = await call(receptionistCookie, 'appointments', 409, 'POST', {
      patient_id: dog.id, provider_id: doctor1.id, type_id: 'wellness', date: futureDay, time: '12:15', reason: 'Lunchtime visit',
    });
    assert.match(duringBreak.message, /has a break/);
    // Booking outside shift WITH override_reason succeeds and persists the reason
    const overridden = await call(receptionistCookie, 'appointments', 201, 'POST', {
      patient_id: cat.id, provider_id: doctor1.id, type_id: 'recheck', date: futureDay, time: '16:00',
      reason: 'Urgent post-op check', override_reason: 'Doctor approved late squeeze-in',
    });
    assert.ok(overridden.id);
    assert.equal((await call(receptionistCookie, 'appointments/' + overridden.id, 200)).shift_override_reason, 'Doctor approved late squeeze-in');

    // Book dental (DVM + Tech) at 10:00–11:00
    const dental = await call(receptionistCookie, 'appointments', 201, 'POST', {
      patient_id: dog.id, provider_id: doctor1.id, technician_id: tech1.id, type_id: 'dental',
      date: futureDay, time: '10:00', reason: 'Dental prophylaxis',
    });
    assert.ok(dental.id);

    // Cross-role overlap: tech1 is assisting dental 10:00–11:00, so tech1 cannot take a tech_visit at 10:30
    await call(receptionistCookie, 'appointments', 409, 'POST', {
      patient_id: cat.id, provider_id: tech1.id, type_id: 'tech_visit',
      date: futureDay, time: '10:30', reason: 'Blood draw',
    });
    // Booking tech1 at 11:15 succeeds
    const techAppt = await call(receptionistCookie, 'appointments', 201, 'POST', {
      patient_id: cat.id, provider_id: tech1.id, type_id: 'tech_visit',
      date: futureDay, time: '11:15', reason: 'Blood draw',
    });
    assert.ok(techAppt.id);

    // Filtering by role=technician returns both dental (tech assisted) and tech_visit (tech led)
    const techFiltered = await call(techCookie, `appointments?date=${futureDay}&role=technician`, 200);
    assert.equal(techFiltered.length, 2);

    // 3. Shift change flags affected bookings instead of silently cancelling them
    const shortened = await call(managerCookie, 'staff-shifts/' + docShift.id, 200, 'PATCH', {
      shift_date: futureDay, start_time: '11:00', end_time: '15:00', kind: 'shift', notes: 'Starts at 11 now',
    });
    assert.ok(shortened.flagged_appointments.some(a => a.id === dental.id));
    const flaggedDental = await call(receptionistCookie, 'appointments/' + dental.id, 200);
    assert.equal(flaggedDental.needs_scheduling_review, true);
    assert.equal(flaggedDental.status, 'booked');
    // Resolve review clears the flag
    await call(receptionistCookie, `appointments/${dental.id}/resolve-review`, 200, 'POST', { version: flaggedDental.version });
    assert.equal((await call(receptionistCookie, 'appointments/' + dental.id, 200)).needs_scheduling_review, false);

    // Moving a provider's only shift to another day flags bookings on the original day
    const moved = await call(managerCookie, 'staff-shifts/' + docShift.id, 200, 'PATCH', {
      shift_date: addDays(futureDay, 2), start_time: '09:00', end_time: '15:00', kind: 'shift', notes: 'Moved day',
    });
    assert.ok(moved.flagged_appointments.some(a => a.id === dental.id));

    // Template application + flagging conflicts on newly templated days
    const templateWeek = addDays(clinic.today, 21);
    const tplAppt = await call(receptionistCookie, 'appointments', 201, 'POST', {
      patient_id: cat.id, provider_id: tech1.id, type_id: 'tech_visit',
      date: templateWeek, time: '17:00', reason: 'Late nail trim',
    });
    const tpl = await call(managerCookie, 'staff-shifts/apply-template', 201, 'POST', {
      staff_id: tech1.id, week_start: templateWeek, days: [0, 1, 2], start_time: '08:00', end_time: '16:30', notes: 'Standard',
    });
    assert.equal(tpl.created, 3);
    assert.equal(tpl.skipped, 0);
    assert.ok(tpl.flagged_appointments.some(a => a.id === tplAppt.id));
    const tplRepeat = await call(managerCookie, 'staff-shifts/apply-template', 201, 'POST', {
      staff_id: tech1.id, week_start: templateWeek, days: [0, 1, 2, 3], start_time: '08:00', end_time: '16:30',
    });
    assert.equal(tplRepeat.created, 1);
    assert.equal(tplRepeat.skipped, 3);

    // 4. Boarding: kennels, RBAC, species compatibility, overlaps, blocks, lifecycle & care logs
    const boardStart = addDays(clinic.today, 10);
    const boardEnd = addDays(boardStart, 7);
    const cal = await call(vetCookie, `boarding/calendar?start=${boardStart}&end=${boardEnd}`, 200);
    assert.ok(cal.kennels.length >= 6);
    const catCondo = cal.kennels.find(k => k.code === 'CAT-1');
    const dogRun = cal.kennels.find(k => k.code === 'R-1');
    const smallKennel = cal.kennels.find(k => k.code === 'K-1');
    assert.ok(catCondo && dogRun && smallKennel);

    // RBAC: vet & tech cannot create boarding reservations or blocks; kennel cannot create new kennels
    await call(vetCookie, 'boarding/reservations', 403, 'POST', {
      patient_id: dog.id, kennel_id: dogRun.id, check_in_date: boardStart, check_out_date: addDays(boardStart, 2),
    });
    await call(techCookie, 'boarding/blocks', 403, 'POST', {
      kennel_id: dogRun.id, starts_on: boardStart, ends_on: addDays(boardStart, 1), block_type: 'cleaning',
    });
    await call(kennelCookie, 'boarding/kennels', 403, 'POST', {
      code: 'R-9', name: 'Extra Run', size: 'large', species_allowed: 'dog', daily_rate_minor: 6500,
    });
    const newKennel = await call(managerCookie, 'boarding/kennels', 201, 'POST', {
      code: 'R-3', name: 'Large Run 3', size: 'large', species_allowed: 'dog', daily_rate_minor: 7000,
    });
    assert.equal(newKennel.code, 'R-3');

    // Species restriction: Dog cannot board in Cat Condo
    const wrongSpecies = await call(kennelCookie, 'boarding/reservations', 400, 'POST', {
      patient_id: dog.id, kennel_id: catCondo.id, check_in_date: boardStart, check_out_date: addDays(boardStart, 2),
    });
    assert.match(wrongSpecies.message, /restricted to cats/);

    // Book Dog in R-1 for 3 nights
    const stay1 = await call(kennelCookie, 'boarding/reservations', 201, 'POST', {
      patient_id: dog.id, kennel_id: dogRun.id, check_in_date: boardStart, check_out_date: addDays(boardStart, 3),
      feeding_instructions: '2 cups kibble', vaccines_verified: true,
    });
    // Overlapping reservation in R-1 fails 409
    await call(receptionistCookie, 'boarding/reservations', 409, 'POST', {
      patient_id: dog.id, kennel_id: dogRun.id, check_in_date: addDays(boardStart, 1), check_out_date: addDays(boardStart, 4),
    });
    // Same patient in a different kennel on overlapping dates fails 409
    await call(receptionistCookie, 'boarding/reservations', 409, 'POST', {
      patient_id: dog.id, kennel_id: smallKennel.id, check_in_date: addDays(boardStart, 1), check_out_date: addDays(boardStart, 2),
    });
    // Adjacent back-to-back reservation (starts on day stay1 checks out) succeeds!
    const stay2 = await call(receptionistCookie, 'boarding/reservations', 201, 'POST', {
      patient_id: dog.id, kennel_id: dogRun.id, check_in_date: addDays(boardStart, 3), check_out_date: addDays(boardStart, 5),
    });
    assert.ok(stay2.id);

    // Block conflict: cannot block R-1 during stay1
    await call(kennelCookie, 'boarding/blocks', 409, 'POST', {
      kennel_id: dogRun.id, starts_on: addDays(boardStart, 1), ends_on: addDays(boardStart, 2), block_type: 'inpatient', reason: 'IV fluids',
    });
    // Block CAT-1 for cleaning, then verify reservation during block is rejected
    const block = await call(kennelCookie, 'boarding/blocks', 201, 'POST', {
      kennel_id: catCondo.id, starts_on: boardStart, ends_on: addDays(boardStart, 2), block_type: 'cleaning', reason: 'Sanitize',
    });
    await call(kennelCookie, 'boarding/reservations', 409, 'POST', {
      patient_id: cat.id, kennel_id: catCondo.id, check_in_date: boardStart, check_out_date: addDays(boardStart, 3),
    });
    // Remove block -> now cat reservation succeeds
    await call(kennelCookie, 'boarding/blocks/' + block.id, 200, 'DELETE', {});
    const catStay = await call(kennelCookie, 'boarding/reservations', 201, 'POST', {
      patient_id: cat.id, kennel_id: catCondo.id, check_in_date: boardStart, check_out_date: addDays(boardStart, 3),
    });
    assert.ok(catStay.id);

    // Double check-in prevention: R-1 still has seeded Maple checked in, so checking in stay1 fails 409
    const doubleCheckIn = await call(kennelCookie, `boarding/reservations/${stay1.id}/status`, 409, 'POST', {
      version: stay1.version, status: 'checked_in',
    });
    assert.match(doubleCheckIn.message, /still occupied by Maple/);

    // Check out seeded Maple (also verifies checked-in boarder appears on checkout day)
    const todayCal = await call(kennelCookie, `boarding/calendar?start=${clinic.today}&end=${addDays(clinic.today, 7)}`, 200);
    const mapleStay = todayCal.reservations.find(r => r.kennel_code === 'R-1' && r.status === 'checked_in');
    assert.ok(mapleStay);
    const checkoutDayCal = await call(kennelCookie, `boarding/calendar?start=${mapleStay.check_out_date}&end=${addDays(mapleStay.check_out_date, 7)}`, 200);
    assert.ok(checkoutDayCal.reservations.some(r => r.id === mapleStay.id));
    await call(kennelCookie, `boarding/reservations/${mapleStay.id}/status`, 200, 'POST', {
      version: mapleStay.version, status: 'checked_out',
    });

    // Boarding status transitions + care log (now R-1 is free)
    const checkedIn = await call(kennelCookie, `boarding/reservations/${stay1.id}/status`, 200, 'POST', {
      version: stay1.version, status: 'checked_in',
    });
    assert.equal(checkedIn.status, 'checked_in');
    const care = await call(kennelCookie, `boarding/reservations/${stay1.id}/care-logs`, 201, 'POST', {
      category: 'feeding', status: 'completed', notes: 'Ate 100% of dinner',
    });
    assert.equal(care.category, 'feeding');
    const careList = await call(vetCookie, `boarding/reservations/${stay1.id}/care-logs`, 200);
    assert.equal(careList.length, 1);
    const checkedOut = await call(kennelCookie, `boarding/reservations/${stay1.id}/status`, 200, 'POST', {
      version: checkedIn.version, status: 'checked_out',
    });
    assert.equal(checkedOut.status, 'checked_out');
    // Cancelling stay2 requires a cancel_reason
    await call(kennelCookie, `boarding/reservations/${stay2.id}/status`, 400, 'POST', {
      version: stay2.version, status: 'cancelled',
    });
    const cancelled = await call(kennelCookie, `boarding/reservations/${stay2.id}/status`, 200, 'POST', {
      version: stay2.version, status: 'cancelled', cancel_reason: 'Owner changed travel plans',
    });
    assert.equal(cancelled.status, 'cancelled');
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    try { await adminDb.query('DROP DATABASE IF EXISTS ' + dbName); }
    finally { await adminDb.end(); }
  }
});
