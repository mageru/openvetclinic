import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const addDays = (day, days) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);

test('staff, guest and portal booking with multiple pets and video visits', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const database = 'ovc_booking_' + randomUUID().replaceAll('-', '');
  let db, server;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 69);
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1', NODE_ENV: 'test',
      PORTAL_DEV_LINKS: 'true', REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '', TELEMEDICINE_VIDEO_BASE_URL: 'https://video.example.test/',
      TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_FROM_NUMBER: '' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 300 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    function request(path, { method = 'GET', cookie = '', body, headers } = {}) {
      return fetch(origin + '/api/v1/' + path, { method, headers: { cookie, ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    }
    async function call(path, status, options) {
      const response = await request(path, options);
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status >= 500 ? '\n' + logs.slice(-4000) : ''));
      return data;
    }
    const login = await request('auth/login', { method: 'POST', body: { email: 'manager@willowcreek.vet', password: 'demo1234' } });
    assert.equal(login.status, 200);
    await login.json();
    const staffCookie = login.headers.get('set-cookie').split(';')[0];
    const staff = (path, status = 200, body, method = body ? 'POST' : 'GET') => call(path, status, { method, cookie: staffCookie, body });
    const clinic = await staff('clinic');
    const [doctor, otherDoctor] = clinic.doctors;
    const technician = clinic.technicians[0];
    const [staffDay, onlineDay, nextDay] = [2, 3, 4].map(days => addDays(clinic.today, days));
    const clients = await staff('clients?q=olivia%40example.test');
    const household = clients.find(client => client.email === 'olivia@example.test');
    assert.ok(household);
    const pet = async (client, name, deceased = false) => staff('clients/' + client + '/patients', 201, { name, species: 'Dog', deceased });
    const primary = await pet(household.id, 'Atlas');
    const additional = await pet(household.id, 'Birch');
    const sameHouse = await pet(household.id, 'Clover');
    const deceased = await pet(household.id, 'Dove', true);
    const outsider = await staff('clients', 201, { name: 'Different household' });
    const outsidePet = await pet(outsider.id, 'Elm');
    const input = { patient_id: primary.id, provider_id: doctor.id, type_id: 'telemedicine',
      date: staffDay, time: '10:00', reason: 'Skin check' };
    const book = (body, status = 201, cookie) => call('online-booking/book', status, { method: 'POST', body, cookie });
    const requestCode = (contact, channel = 'email', status = 200, headers) => call('online-booking/request-code', status, {
      method: 'POST', body: { channel, contact }, headers,
    });
    async function slots(type, day, provider, status = 200) {
      return call('online-booking/slots?' + new URLSearchParams({ type_id: type, date: day, ...(provider ? { provider_id: provider } : {}) }), status);
    }

    await t.test('staff and recurring bookings validate every pet and accept only HTTPS video links', async () => {
      await staff('appointments', 400, { ...input, additional_patient_ids: [outsidePet.id] });
      await staff('appointments', 409, { ...input, additional_patient_ids: [deceased.id] });
      await staff('appointments', 400, { ...input, video_link: 'http://video.example.test/a' });
      const visit = await staff('appointments', 201, { ...input, additional_patient_ids: [additional.id, additional.id] });
      assert.deepEqual(visit.patients.map(pet => pet.name), ['Atlas', 'Birch']);
      assert.equal(visit.video_link, 'https://video.example.test/OpenVetClinic-' + visit.id);
      assert.equal(visit.booked_online, false);
      await staff('appointments', 409, { ...input, patient_id: sameHouse.id, provider_id: otherDoctor.id, additional_patient_ids: [additional.id] });
      const revised = await staff('appointments/' + visit.id, 200, {
        date: staffDay, time: '10:30', version: visit.version, additional_patient_ids: [], video_link: 'https://video.example.test/custom',
      }, 'PATCH');
      assert.deepEqual(revised.patients.map(pet => pet.id), [primary.id]);
      assert.equal(revised.video_link, 'https://video.example.test/custom');
      const detail = await staff('appointments/' + visit.id);
      assert.deepEqual(detail.patients.map(pet => pet.id), [primary.id]);
      assert.equal(detail.is_telemedicine, true);
      const series = await staff('appointments/series', 201, {
        ...input, type_id: 'wellness', time: '15:00', additional_patient_ids: [additional.id], frequency: 'daily', occurrences: 2,
      });
      assert.equal(series.appointments.length, 2);
      for (const occurrence of series.appointments) {
        assert.deepEqual(occurrence.patients.map(pet => pet.id), [primary.id, additional.id]);
        assert.equal(occurrence.video_link, null);
      }
    });

    const room = await staff('clinic-settings/resources', 201, { kind: 'room', category: 'booking-test', name: 'Booking test room' });
    const chair = await staff('clinic-settings/resources', 201, { kind: 'equipment', category: 'booking-test', name: 'Booking test equipment' });
    const type = await staff('clinic-settings/appointment-types', 201, {
      id: 'online-test', name: 'Online test visit', duration_minutes: 30, requires_technician: true,
      online_bookable: true, online_allow_new_clients: false, online_max_days_ahead: 4, online_lead_time_hours: 0,
      online_provider_ids: [doctor.id], online_deposit_cents: 2500, required_room_category: room.category, required_equipment_ids: [chair.id],
    });
    const draft = { type_id: type.id, date: onlineDay, time: '13:00', reason: 'A checkup', client_name: 'Booking guest',
      email: 'online-guest@example.test', pets: [{ name: 'Juniper', species: 'Dog' }, { name: 'Spruce', species: 'Cat' }] };

    await t.test('slots enforce online rules, clinic hours, closures, roster and resources', async () => {
      const config = await call('online-booking/config', 200);
      assert.equal(config.today, clinic.today);
      assert.ok(config.types.find(type => type.id === 'telemedicine').is_telemedicine);
      assert.ok(!config.types.some(type => type.id === 'sick'));
      assert.deepEqual(config.types.find(item => item.id === type.id).providers.map(item => item.id), [doctor.id]);
      await slots('sick', onlineDay, undefined, 404);
      await slots(type.id, onlineDay, otherDoctor.id, 400);
      assert.deepEqual((await slots(type.id, addDays(clinic.today, 5))).slots, []);
      assert.deepEqual((await slots(type.id, addDays(clinic.today, -1))).slots, []);
      await staff('clinic-settings/appointment-types/' + type.id, 200, { online_lead_time_hours: 168 }, 'PATCH');
      assert.deepEqual((await slots(type.id, onlineDay)).slots, []);
      await staff('clinic-settings/appointment-types/' + type.id, 200, { online_lead_time_hours: 0 }, 'PATCH');
      await staff('clinic-settings/closures', 201, { closure_date: onlineDay, all_day: false,
        start_time: '11:00', end_time: '11:45', reason: 'Private meeting' });
      await staff('clinic-settings/closures', 201, { closure_date: nextDay, reason: 'Clinic closed' });
      await staff('staff-shifts', 201, { staff_id: technician.id, shift_date: onlineDay, start_time: '12:00', end_time: '12:30', kind: 'break' });
      await staff('appointments', 201, { ...input, type_id: 'wellness', patient_id: outsidePet.id,
        provider_id: otherDoctor.id, date: onlineDay, time: '09:00', room_id: room.id });
      await staff('appointments', 201, { ...input, type_id: 'wellness', patient_id: outsidePet.id,
        provider_id: otherDoctor.id, date: onlineDay, time: '10:00', equipment_ids: [chair.id] });
      await staff('appointments', 201, { ...input, type_id: 'wellness', patient_id: outsidePet.id, date: onlineDay, time: '14:00' });
      const times = (await slots(type.id, onlineDay)).slots.map(slot => slot.time);
      for (const time of ['07:45', '09:00', '10:00', '10:45', '11:30', '12:00', '14:00', '17:45']) assert.ok(!times.includes(time), time);
      assert.ok(times.includes('13:00'));
      assert.deepEqual((await slots(type.id, nextDay)).slots, []);
      assert.equal((await slots(type.id, onlineDay)).slots.some(slot => slot.time === '18:00'), false);
    });

    await t.test('guest code is hashed, contact-bound, expires, and cannot be reused', async () => {
      await requestCode('other@example.test', 'email', 503, { 'x-forwarded-for': '192.0.2.1' });
      const verification = await requestCode(draft.email);
      assert.match(verification.dev_code, /^\d{6}$/);
      const wrongCode = verification.dev_code === '123456' ? '654321' : '123456';
      const data = { ...draft, verification_id: verification.verification_id, code: verification.dev_code };
      await book({ ...data, code: wrongCode }, 401);
      await book({ ...data, email: 'wrong@example.test' }, 401);
      const stored = (await db.query('SELECT code_hash,attempts FROM portal.booking_verification WHERE id=$1', [verification.verification_id])).rows[0];
      assert.match(stored.code_hash, /^[0-9a-f]{64}$/);
      assert.equal(stored.attempts, 2);
      await book(data, 403);
      await staff('clinic-settings/appointment-types/' + type.id, 200, { online_allow_new_clients: true }, 'PATCH');
      await book({ ...data, time: '09:00' }, 409);
      const result = await book(data);
      assert.deepEqual(result.patients.map(pet => pet.name), ['Juniper', 'Spruce']);
      assert.equal(result.room, room.name);
      assert.equal(result.provider.id, doctor.id);
      assert.equal(result.booked_online, true);
      assert.equal(result.deposit_required_cents, 2500);
      assert.equal((await staff('appointments/' + result.id)).booked_online, true);
      await book({ ...data, time: '13:30' }, 401);

      const sms = await requestCode('+1 (312) 555-0199', 'sms');
      const videoDraft = { ...draft, type_id: 'telemedicine', email: undefined, phone: '+13125550199',
        time: '16:00', verification_id: sms.verification_id, code: sms.dev_code };
      const racers = await Promise.all([videoDraft, { ...videoDraft, email: undefined }].map(body =>
        request('online-booking/book', { method: 'POST', body })));
      assert.deepEqual(racers.map(response => response.status).sort(), [201, 401]);
      const video = await racers.find(response => response.status === 201).json();
      assert.equal(video.video_link, 'https://video.example.test/OpenVetClinic-' + video.id);
      assert.deepEqual(video.patients.map(pet => pet.name), ['Juniper', 'Spruce']);

      const expired = await requestCode('expires@example.test');
      await db.query("UPDATE portal.booking_verification SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired.verification_id]);
      await book({ ...data, email: 'expires@example.test', verification_id: expired.verification_id, code: expired.dev_code }, 401);
      for (let i = 0; i < 3; i++) await requestCode(draft.email);
      await requestCode(draft.email, 'email', 429);
    });

    await t.test('portal session books only its pets and shows the same pets and video link', async () => {
      const { dev_token } = await call('portal/magic-link', 200, { method: 'POST', body: { email: household.email } });
      const signin = await request('portal/verify', { method: 'POST', body: { token: dev_token } });
      assert.equal(signin.status, 200);
      await signin.json();
      const cookies = signin.headers.getSetCookie();
      const bookingCookie = cookies.find(line => line.includes('Path=/api/v1/online-booking')).split(';')[0];
      const portalCookie = cookies.find(line => line.includes('Path=/api/v1/portal')).split(';')[0];
      const args = { type_id: 'telemedicine', date: onlineDay, time: '11:45', reason: 'Video follow-up', patient_ids: [primary.id, additional.id] };
      const preflight = (status, cookie, patient_ids = args.patient_ids) =>
        call('online-booking/check-pet-overlap', status, { method: 'POST', cookie, body: { ...args, patient_ids } });
      await preflight(401);
      await preflight(400, bookingCookie, [primary.id, outsidePet.id]);
      assert.deepEqual(await preflight(200, bookingCookie), { overlap: false });
      await book(args, 401);
      await book({ ...args, patient_ids: [primary.id, outsidePet.id] }, 400, bookingCookie);
      const video = await book(args, 201, bookingCookie);
      assert.deepEqual(await preflight(200, bookingCookie, [additional.id]), { overlap: true });
      await preflight(400, bookingCookie, [outsidePet.id]);
      const transferred = await pet(outsider.id, 'Recently transferred');
      const previousVisit = await staff('appointments', 201, {
        ...input, date: onlineDay, time: '16:30', patient_id: transferred.id,
      });
      assert.equal((await staff('appointments/' + previousVisit.id)).client_id, outsider.id);
      await db.query('UPDATE registry.patient SET client_id=$1 WHERE id=$2', [household.id, transferred.id]);
      assert.deepEqual(await call('online-booking/check-pet-overlap', 200, {
        method: 'POST', cookie: bookingCookie,
        body: { ...args, time: '16:30', patient_ids: [transferred.id] },
      }), { overlap: false });
      const summary = await call('portal/summary', 200, { cookie: portalCookie });
      const upcoming = summary.appointments.find(appointment => appointment.id === video.id);
      assert.equal(upcoming.video_link, video.video_link);
      assert.equal(upcoming.is_telemedicine, true);
      assert.deepEqual(upcoming.patients.map(pet => pet.id), [primary.id, additional.id]);
      const { rows: [activeVisitProvider] } = await db.query(`
        INSERT INTO identity.staff (tenant_id,location_id,name,email,role)
        SELECT tenant_id,location_id,'Active visit vet','active-visit@example.test','veterinarian'
        FROM scheduling.appointment WHERE id=$1 RETURNING id`, [video.id]);
      await db.query(`UPDATE scheduling.appointment SET provider_id=$2,starts_at=now()-interval '1 minute',
        ends_at=now()+interval '19 minutes' WHERE id=$1`, [video.id, activeVisitProvider.id]);
      const active = (await call('portal/summary', 200, { cookie: portalCookie })).appointments.find(a => a.id === video.id);
      assert.equal(active.video_link, video.video_link);
      await db.query("UPDATE scheduling.appointment SET starts_at=now()-interval '21 minutes', ends_at=now()-interval '1 minute' WHERE id=$1", [video.id]);
      const ended = (await call('portal/summary', 200, { cookie: portalCookie })).appointments.find(a => a.id === video.id);
      assert.equal(ended, undefined);
    });
    await t.test('transferring a primary or additional pet preserves the remaining household booking', async () => {
      const moving = await pet(household.id, 'Fig');
      const staying = await pet(household.id, 'Ginkgo');
      const transfer = id => staff(`clients/${household.id}/patients/${id}/transfer`, 201, {
        target_id: outsider.id, reason: 'Ownership changed',
      });
      const sharedPrimary = await staff('appointments', 201, { ...input, patient_id: moving.id,
        additional_patient_ids: [staying.id], time: '11:00' });
      const sharedAdditional = await staff('appointments', 201, { ...input, patient_id: staying.id,
        additional_patient_ids: [moving.id, additional.id], time: '11:30' });
      const single = await staff('appointments', 201, { ...input, type_id: 'wellness', patient_id: moving.id, time: '12:00' });
      await transfer(moving.id);
      for (const [booking, patientIds] of [[sharedPrimary, [staying.id]], [sharedAdditional, [staying.id, additional.id]]]) {
        const updated = await staff('appointments/' + booking.id);
        assert.equal(updated.client_id, household.id);
        assert.equal(updated.patient_id, staying.id);
        assert.deepEqual(updated.patients.map(p => p.id), patientIds);
        assert.equal(updated.status, 'booked');
      }
      const moved = await staff('appointments/' + single.id);
      assert.equal(moved.client_id, outsider.id);
      assert.deepEqual(moved.patients.map(p => p.id), [moving.id]);
      assert.equal(moved.video_link, null);
      assert.equal((await staff('appointments/' + sharedPrimary.id)).video_link, sharedPrimary.video_link);
    });

    await t.test('each transferred video appointment receives a fresh meeting URL', async () => {
      const moving = await pet(household.id, 'Hazel');
      const bookings = [
        await staff('appointments', 201, { ...input, patient_id: moving.id, time: '12:30' }),
        await staff('appointments', 201, { ...input, patient_id: moving.id, time: '13:00',
          video_link: 'https://video.example.test/custom-old-room' }),
      ];
      await staff(`clients/${household.id}/patients/${moving.id}/transfer`, 201, {
        target_id: outsider.id, reason: 'Ownership changed',
      });
      const links = await Promise.all(bookings.map(async booking => {
        const moved = await staff('appointments/' + booking.id);
        assert.equal(moved.client_id, outsider.id);
        assert.match(moved.video_link, /^https:\/\/video\.example\.test\/OpenVetClinic-[a-f0-9-]+$/);
        assert.ok(bookings.every(old => old.video_link !== moved.video_link));
        return moved.video_link;
      }));
      assert.equal(new Set(links).size, links.length);
    });
    await t.test('one booking contact cannot exhaust the code quota for other contacts on the same network', async () => {
      const first = 'shared-quota-0@example.test';
      for (let i = 0; i < 4; i++) await requestCode(first);
      await requestCode(first.toUpperCase(), 'email', 429);
      for (let i = 1; i <= 30; i++) await requestCode(`shared-quota-${i}@example.test`);
      await requestCode(first, 'email', 429);
    });
    await t.test('SMS verification matches a stored primary phone without the +1 prefix', async () => {
      const localPhone = '(312) 555-0177';
      const phone = '+13125550177';
      const client = await staff('clients', 201, { name: 'Local phone household', phone: localPhone });
      const existingPet = await pet(client.id, 'Oak');
      await staff('clinic-settings/appointment-types/' + type.id, 200, { online_allow_new_clients: false }, 'PATCH');
      const sms = await requestCode(phone, 'sms');
      const data = { ...draft, email: undefined, phone, time: '13:30', pets: [{ name: 'Oak', species: 'Dog' }],
        verification_id: sms.verification_id, code: sms.dev_code };
      const duplicate = await staff('clients', 201, { name: 'International phone household', phone });
      await book(data, 409);
      await db.query("UPDATE registry.client SET phone='' WHERE id=$1", [duplicate.id]);
      const booking = await book(data);
      assert.deepEqual(booking.patients.map(p => p.id), [existingPet.id]);
      assert.equal((await staff('appointments/' + booking.id)).client_id, client.id);
    });
    await t.test('bereavement preserves appointments for surviving pets and cancels solo bookings', async () => {
      const dying = await pet(household.id, 'Pine');
      const surviving = await pet(household.id, 'Quince');
      const sharedPrimary = await staff('appointments', 201, { ...input, patient_id: dying.id,
        additional_patient_ids: [surviving.id], type_id: 'dental', technician_id: technician.id, time: '13:30',
        drop_off_time: '13:00', pick_up_time: '14:45', fasting_hours: 8, pre_op_instructions: 'Pine-specific instructions' });
      const sharedAdditional = await staff('appointments', 201, { ...input, patient_id: surviving.id,
        additional_patient_ids: [dying.id], time: '14:30' });
      const solo = await staff('appointments', 201, { ...input, patient_id: dying.id, time: '16:00' });
      const path = 'appointments/' + sharedPrimary.id;
      await db.query(`INSERT INTO scheduling.reminder (tenant_id,location_id,appointment_id,appointment_start,booking_version,
        channel,kind,status,scheduled_at,next_attempt_at,template,message_revision)
        SELECT a.tenant_id,a.location_id,a.id,a.starts_at,a.version,'email',r.kind,r.status,a.starts_at,a.starts_at,'Test',
          a.message_revision FROM scheduling.appointment a
        CROSS JOIN (VALUES ('pre_op','queued'),('fasting','sending'),('confirmation','sent')) r(kind,status)
        WHERE a.id=$1 ON CONFLICT (tenant_id,location_id,appointment_id,booking_version,channel,kind)
        DO UPDATE SET status=excluded.status`, [sharedPrimary.id]);
      const { id: itemId } = (await staff('catalog')).find(item => item.code === 'EXAM');
      const estimate = { version: 0, expires_on: staffDay, level: 'standard',
        lines: [{ item_id: itemId, low_quantity: 1, high_quantity: 1, optional: false }] };
      const decision = { version: 1, status: 'approved', signer: household.name, signature: household.name,
        authorized: true, selected_optional: [] };
      await staff(path + '/estimates', 201, estimate);
      await staff(path + '/estimates/decision', 201, decision);
      assert.equal((await staff(path + '/charges')).approved.version, 1);
      const formInput = { form_type: 'history_questionnaire' };
      const submittedForm = await staff(path + '/intake-forms', 201, formInput);
      const openForm = await staff(path + '/intake-forms', 201, formInput);
      const submission = await fetch(submittedForm.link, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submitted_by_name: household.name, concerns: 'Only pertinent to Pine' }) });
      assert.equal(submission.status, 201);
      await submission.json();

      await db.query('UPDATE registry.client SET reminder_email=true WHERE id=$1', [household.id]);
      await db.query(`INSERT INTO scheduling.reminder_rule (tenant_id,location_id,type_id,email,sms,lead_minutes,template,
        confirmation_email,pre_op_email,fasting_email)
        SELECT tenant_id,location_id,type_id,true,false,1440,'Test',true,true,true FROM scheduling.appointment WHERE id=$1
        ON CONFLICT (tenant_id,location_id,type_id) DO UPDATE
        SET email=true,confirmation_email=true,pre_op_email=true,fasting_email=true`, [sharedPrimary.id]);
      await staff(`clients/${household.id}/patients/${dying.id}`, 200, { name: 'Pine', species: 'Dog', deceased: true }, 'PUT');
      for (const booking of [sharedPrimary, sharedAdditional]) {
        const updated = await staff('appointments/' + booking.id);
        assert.equal(updated.client_id, household.id);
        assert.equal(updated.status, 'booked');
        assert.equal(updated.patient_id, surviving.id);
        assert.deepEqual(updated.patients.map(p => p.id), [surviving.id]);
      }
      assert.equal((await staff('appointments/' + solo.id)).status, 'cancelled');
      const promoted = await staff(path);
      assert.equal(promoted.pre_op_instructions, '');
      assert.equal(promoted.fasting_hours, null);
      assert.equal(promoted.drop_off_at, null);
      assert.equal(promoted.pick_up_at, null);
      assert.equal(promoted.needs_scheduling_review, true);
      assert.equal(promoted.scheduling_review_note, 'Primary pet changed; review procedure instructions, estimates, and intake forms.');
      assert.equal((await staff('appointments/' + sharedAdditional.id)).needs_scheduling_review, false);
      const { rows: jobs } = await db.query(`SELECT kind,status FROM scheduling.reminder
        WHERE appointment_id=$1 AND channel='email' AND booking_version=$2`, [sharedPrimary.id, sharedPrimary.version]);
      assert.deepEqual(Object.fromEntries(jobs.map(job => [job.kind, job.status])),
        { confirmation: 'sent', fasting: 'suppressed', pre_op: 'suppressed' });
      const { rows: freshJobs } = await db.query(`SELECT r.kind,r.channel,r.status FROM scheduling.reminder r
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
        WHERE a.id=$1 AND r.booking_version=a.version AND r.message_revision=a.message_revision`, [sharedPrimary.id]);
      assert.deepEqual(freshJobs, [{ kind: 'reminder', channel: 'email', status: 'queued' }]);
      assert.equal((await staff(path + '/charges')).approved, null);
      assert.equal((await staff(path + '/estimates'))[0].superseded_by_transfer, true);
      assert.deepEqual(await staff('intake-forms?appointmentId=' + sharedPrimary.id), []);
      const expiredLink = await fetch(openForm.link);
      assert.equal(expiredLink.status, 404);
      await expiredLink.text();
      const replacementForm = await staff(path + '/intake-forms', 201, formInput);
      await staff(path + '/status', 200, { status: 'checked_in', version: promoted.version, acknowledge_future: true });
      const [attached] = await staff('intake-forms?appointmentId=' + sharedPrimary.id);
      assert.equal(attached.id, replacementForm.id);
      assert.ok(attached.visit_id);
      const oldForms = await staff('intake-forms?patientId=' + dying.id);
      const oldSubmission = oldForms.find(form => form.id === submittedForm.id);
      assert.equal(oldSubmission.visit_id, null);
      assert.equal(oldSubmission.appointment_id, null);
      assert.equal(oldSubmission.responses.concerns, 'Only pertinent to Pine');
      assert.equal(oldForms.find(form => form.id === openForm.id).status, 'revoked');
      await staff(path + '/charges/convert', 409, { version: 1, lines: [{ item_id: itemId, quantity: 1 }] });
      const replacementEstimate = await staff(path + '/estimates', 201, { ...estimate, version: 1 });
      await staff(path + '/estimates/decision', 201, { ...decision, version: replacementEstimate.version });
      assert.equal((await staff(path + '/charges')).approved.version, replacementEstimate.version);
    });
    await t.test('clinic-wide verification quota caps concurrent requests across different destinations', async () => {
      const recentRequests = async () => (await db.query(`SELECT count(*)::integer AS total FROM portal.booking_verification
        WHERE created_at>now()-interval '15 minutes'`)).rows[0].total;
      const remaining = 50 - await recentRequests();
      assert.ok(remaining > 0);
      const statuses = await Promise.all(Array.from({ length: remaining + 5 }, async (_, i) => {
        const body = i % 2 === 0 ? { channel: 'email', contact: `clinic-quota-${i}@example.test` }
          : { channel: 'sms', contact: '+13125559' + String(i).padStart(3, '0') };
        const response = await request('online-booking/request-code', { method: 'POST', body });
        await response.json();
        return response.status;
      }));
      assert.deepEqual(statuses.sort(), [...Array(remaining).fill(200), ...Array(5).fill(429)]);
      assert.equal(await recentRequests(), 50);
      await requestCode('over-clinic-quota@example.test', 'email', 429);
      await db.query(`UPDATE portal.booking_verification SET created_at=now()-interval '16 minutes'
        WHERE id=(SELECT id FROM portal.booking_verification ORDER BY created_at,id LIMIT 1)`);
      await requestCode('over-clinic-quota@example.test');
      assert.equal(await recentRequests(), 50);
    });
  } finally {
    if (db) await db.end();
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)');
    await admin.end();
  }
});

test('staff schedule shows the required deposit alongside the online booking badge', async () => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  try {
    const { Schedule } = await vite.ssrLoadModule('/web/schedule.tsx');
    const day = '2026-11-01';
    const clinic = { today: day, location: 'Main Clinic', time_zone: 'America/Chicago', currency: 'USD', doctors: [], technicians: [], types: [] };
    const row = { id: 'deposit-visit', patient: 'Oak', starts_at: day + 'T16:00:00Z', local_date: day,
      status: 'booked', provider: 'Dr. Smith', client: 'Client', type: 'Exam', species: 'Dog', booked_online: true };
    const noop = () => {};
    const render = deposit_required_cents => renderToStaticMarkup(createElement(Schedule, {
      clinic, day, view: 'list', rows: [{ ...row, deposit_required_cents }], setDay: noop, setView: noop, book: noop, onChange: noop,
    }));
    assert.match(render(2500), /Booked online<\/span><small>Deposit required: \$25\.00<\/small>/);
    assert.doesNotMatch(render(0), /Deposit required:/);
  } finally {
    await vite.close();
  }
});
