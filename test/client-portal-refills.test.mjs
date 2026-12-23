import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('household portal sign-in, records and staff decision queues', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_portal_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 62);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1', NODE_ENV: 'test',
      PORTAL_DEV_LINKS: 'true', REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 300 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    function request(path, cookie = '', body, headers = {}, method = body === undefined ? 'GET' : 'POST') {
      return fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    }
    async function json(path, status, cookie, body, headers, method) {
      const response = await request(path, cookie, body, headers, method);
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return data;
    }
    async function staff(name) {
      const response = await request('auth/login', '', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const [vet, tech, reception] = await Promise.all(['maya', 'jamie', 'avery'].map(staff));
    const { today } = await json('clinic', 200, vet);
    const [maple, fig] = (await db.query('SELECT tenant_id,id,client_id FROM registry.patient ORDER BY id LIMIT 2')).rows;
    const loginLink = email => json('portal/magic-link', 200, '', { email });
    async function client(email) {
      const { dev_token: token } = await loginLink(email);
      assert.match(token, /^[\w-]{43}$/);
      const response = await request('portal/verify', '', { token });
      assert.equal(response.status, 200, await response.clone().text());
      const cookie = response.headers.get('set-cookie');
      assert.match(cookie, /^ovc_portal_session=.*Path=\/api\/v1\/portal.*HttpOnly.*SameSite=Lax/);
      return { token, cookie: cookie.split(';')[0] };
    }
    const summary = cookie => json('portal/summary', 200, cookie);
    let mapleCookie;
    let figCookie;

    await t.test('unknown links, replay, delegated contacts and cookie isolation', async () => {
      assert.deepEqual(await loginLink('missing@example.test'), { ok: true });
      assert.deepEqual(await json('portal/magic-link', 200, '', { email: 'olivia@example.test' },
        { 'x-forwarded-for': '192.0.2.1' }), { ok: true });
      for (const [header, value] of [['x-forwarded-host', 'clinic.example.test'], ['x-forwarded-proto', 'https'],
        ['forwarded', 'for=192.0.2.1'], ['x-forwarded-for', '']]) {
        assert.deepEqual(await json('portal/magic-link', 200, '', { email: 'olivia@example.test' },
          { [header]: value }), { ok: true });
      }
      await db.query(`UPDATE registry.client SET additional_emails=ARRAY['second@example.test'] WHERE id=$1`, [maple.client_id]);
      await db.query(`INSERT INTO registry.household_member (tenant_id,client_id,name,email,roles)
        VALUES ($1,$2,'Delegated contact','primary@example.test',ARRAY['primary']),
          ($1,$2,'Pickup contact','pickup@example.test',ARRAY['authorized_pickup'])`, [maple.tenant_id, maple.client_id]);
      assert.deepEqual(await loginLink('pickup@example.test'), { ok: true });
      const delegated = await client('primary@example.test');
      assert.equal((await json('portal/me', 200, delegated.cookie)).display_name, 'Delegated contact');
      await db.query(`DELETE FROM registry.household_member WHERE email='primary@example.test'`);
      await json('portal/me', 401, delegated.cookie);
      const signedIn = await client(' SECOND@EXAMPLE.TEST ');
      mapleCookie = signedIn.cookie;
      await json('portal/verify', 401, '', { token: signedIn.token });
      const { dev_token: token } = await loginLink('olivia@example.test');
      const claims = await Promise.all([request('portal/verify', '', { token }), request('portal/verify', '', { token })]);
      assert.deepEqual(claims.map(r => r.status).sort(), [200, 401]);
      figCookie = (await client('marcus@example.test')).cookie;
      await json('portal/me', 401, vet);
      await json('portal/summary', 401, vet);
      await json('auth/me', 401, mapleCookie);
      await json('refill-requests', 401, mapleCookie);
      assert.equal((await json('portal/me', 200, vet + '; ' + mapleCookie)).client_id, maple.client_id);
    });

    await t.test('portal messages are shared with clinical staff and only the signed-in household', async () => {
      const path = 'portal/messages';
      const staffPath = 'clients/' + maple.client_id + '/portal-messages';
      await json(path, 401, '');
      await json(staffPath, 401, mapleCookie);
      await json(staffPath, 403, reception);
      await json(staffPath, 403, reception, { body: 'Forbidden reply' });
      assert.deepEqual(await json(path, 200, mapleCookie), []);
      assert.deepEqual(await json(staffPath, 200, vet), []);
      await json(path, 400, mapleCookie, { body: '  ' });
      await json(path, 404, mapleCookie, { body: 'Wrong household', patient_id: fig.id });
      await json(staffPath, 404, vet, { body: 'Wrong household', patient_id: fig.id });
      const sent = await json(path, 201, mapleCookie,
        { body: 'Could we discuss Maple’s care?', patient_id: maple.id, sender_type: 'staff', client_id: fig.client_id });
      assert.equal(sent.sender_type, 'client');
      assert.equal(sent.sender_name, (await json('portal/me', 200, mapleCookie)).display_name);
      assert.equal(sent.patient_name, 'Maple');
      const secondMember = await client('olivia@example.test');
      assert.deepEqual(await json(path, 200, secondMember.cookie), [sent]);
      assert.deepEqual(await json(staffPath, 200, vet), [sent]);
      const reply = await json(staffPath, 201, vet, { body: 'Yes, please call when convenient.' });
      assert.equal(reply.sender_type, 'staff');
      assert.equal(reply.patient_id, null);
      assert.deepEqual(await json(path, 200, mapleCookie), [sent, reply]);
      assert.deepEqual(await json(path, 200, figCookie), []);
      const { rows } = await db.query('SELECT action FROM audit.event WHERE subject_id IN ($1,$2) ORDER BY occurred_at',
        [sent.id, reply.id]);
      assert.deepEqual(rows.map(row => row.action), ['portal.message.sent', 'portal.message.replied']);
    });

    await t.test('portal documents are validated, household-scoped and available as chart attachments', async () => {
      const path = 'portal/patients/' + maple.id + '/attachments';
      const staffPath = 'patients/' + maple.id + '/attachments';
      const photo = { category: 'photo', title: 'Prior photo', file_name: 'maple.png', mime_type: 'image/png',
        content_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII=' };
      await json(path, 401, '');
      assert.deepEqual(await json(path, 200, mapleCookie), []);
      await json(path, 404, figCookie);
      await json(path, 404, figCookie, photo);
      await json(path, 400, mapleCookie, { ...photo, mime_type: 'text/html' });
      await json(path, 400, mapleCookie, { ...photo, mime_type: 'application/pdf' });
      await json(path, 400, mapleCookie, { ...photo, file_name: '../maple.png' });
      const saved = await json(path, 201, mapleCookie, { ...photo, notes: 'Prior vet photo' });
      const pdf = await json(path, 201, mapleCookie, { ...photo, category: 'pdf', title: 'Prior record',
        file_name: 'record.pdf', mime_type: 'application/pdf', content_base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64') });
      const list = await json(path, 200, mapleCookie);
      assert.deepEqual(list.map(row => row.id), [pdf.id, saved.id]);
      assert.ok(list.every(row => row.uploaded_by_portal && row.uploaded_by === null && !('content_base64' in row)));
      assert.equal(saved.uploaded_by_name, (await json('portal/me', 200, mapleCookie)).display_name);
      await json(staffPath, 401, mapleCookie);
      assert.deepEqual(await json(staffPath, 200, vet), list);
      const content = await request(staffPath + '/' + saved.id + '/content', vet);
      assert.equal(content.status, 200);
      assert.equal(Buffer.from(await content.arrayBuffer()).toString('base64'), photo.content_base64);
      await json(staffPath, 201, vet, { ...photo, title: 'Staff-only attachment' });
      assert.deepEqual(await json(path, 200, mapleCookie), list);
      assert.equal((await db.query(`SELECT 1 FROM audit.event
        WHERE action='portal.attachment.created' AND subject_id=$1`, [saved.id])).rowCount, 1);
    });

    await t.test('saved discharge instructions are visible only to the visit household', async () => {
      assert.deepEqual((await summary(mapleCookie)).discharge_instructions, []);
      const { rows: [visit] } = await db.query('SELECT appointment_id FROM clinical.visit WHERE patient_id=$1 LIMIT 1', [maple.id]);
      const saved = await json('appointments/' + visit.appointment_id + '/clinical-documents/discharge', 201, tech,
        { title: 'Home care', body: 'Resume regular meals tomorrow.' });
      const { discharge_instructions: [instruction] } = await summary(mapleCookie);
      assert.equal(instruction.id, saved.id);
      assert.equal(instruction.patient_id, maple.id);
      assert.equal(instruction.body, saved.body);
      assert.match(instruction.visit_date, /^\d{4}-\d{2}-\d{2}$/);
      assert.deepEqual((await summary(figCookie)).discharge_instructions, []);
    });

    await t.test('unchanged household profile saves preserve links and sessions; removing primary access revokes both', async () => {
      const path = 'clients/' + maple.client_id;
      const { rows: [profile] } = await db.query('SELECT name,email,phone,version FROM registry.client WHERE id=$1', [maple.client_id]);
      const member = { name: 'Delegated contact', email: 'primary@example.test', roles: ['primary'] };
      const pickup = { name: 'Pickup contact', email: 'pickup@example.test', roles: ['authorized_pickup'] };
      const save = (current, members) => json(path, 200, reception,
        { ...current, household: members }, {}, 'PUT');
      const before = await save(profile, [member, pickup]);
      const signedIn = await client(member.email);
      const { dev_token: savedLink } = await loginLink(member.email);
      const unchanged = await save(before, [member, pickup]);
      assert.equal((await json('portal/me', 200, signedIn.cookie)).display_name, member.name);
      assert.equal((await json('portal/verify', 200, '', { token: savedLink })).display_name, member.name);
      const { dev_token: renamedLink } = await loginLink(member.email);
      const renamed = { ...member, name: 'Renamed delegated contact' };
      const changed = await save(unchanged, [renamed, pickup]);
      assert.equal((await json('portal/me', 200, signedIn.cookie)).display_name, renamed.name);
      assert.equal((await json('portal/verify', 200, '', { token: renamedLink })).display_name, renamed.name);
      const { dev_token: revokedLink } = await loginLink(member.email);
      await save(changed, [{ ...renamed, roles: ['authorized_pickup'] }, pickup]);
      await json('portal/me', 401, signedIn.cookie);
      await json('portal/verify', 401, '', { token: revokedLink });
    });

    await t.test('scoped pets, upcoming bookings, invoices, receipts and signed PDF', async () => {
      const initial = await summary(mapleCookie);
      assert.deepEqual(initial.pets.map(p => p.name), ['Maple']);
      assert.equal(initial.branding.clinic_name, 'Willow Creek Veterinary');
      assert.deepEqual(initial.refill_requests, []);
      const { rows: [visit] } = await db.query('SELECT tenant_id,location_id,id FROM clinical.visit WHERE patient_id=$1 LIMIT 1', [fig.id]);
      const { rows: [invoice] } = await db.query(`INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
        VALUES ($1,$2,$3,'USD',1000) ON CONFLICT (tenant_id,location_id,visit_id) DO NOTHING RETURNING id`,
      [visit.tenant_id, visit.location_id, visit.id]);
      assert.ok(invoice, 'fixture visit has no invoice');
      const { rows: [payment] } = await db.query(`INSERT INTO billing.payment (tenant_id,location_id,invoice_id,amount_minor,method,client_id)
        VALUES ($1,$2,$3,250,'cash',$4) RETURNING id`, [visit.tenant_id, visit.location_id, invoice.id, fig.client_id]);
      async function vaccine(pet, sign) {
        const path = 'patients/' + pet.id + '/vaccines';
        const row = await json(path, 201, vet, { vaccine_name: 'Rabies vaccine', antigen: 'rabies', administered_on: today });
        if (sign) await json(path + '/' + row.id + '/sign', 201, vet, {});
        return 'portal/' + path + '/' + row.id + '/certificate.pdf';
      }
      const mapleCert = await vaccine(maple, true);
      const figCert = await vaccine(fig, true);
      const unsigned = await vaccine(maple, false);
      const result = await request(mapleCert, mapleCookie);
      assert.equal(result.status, 200);
      assert.match(result.headers.get('content-type'), /application\/pdf/);
      assert.equal(Buffer.from(await result.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
      await json(figCert, 404, mapleCookie);
      await json(unsigned, 404, mapleCookie);
      const [a, b] = await Promise.all([summary(mapleCookie), summary(figCookie)]);
      assert.ok(a.vaccinations.every(row => row.patient_id === maple.id));
      assert.ok(a.appointments.every(row => row.patient_id === maple.id));
      assert.ok(!a.invoices.some(row => row.id === invoice.id));
      assert.ok(!a.receipts.some(row => row.id === payment.id));
      assert.equal(b.invoices.find(row => row.id === invoice.id).balance_due_minor, '750');
      assert.equal(b.receipts.find(row => row.id === payment.id).amount_minor, '250');
    });

    await t.test('appointment requests can be cancelled or reviewed by staff', async () => {
      const path = 'portal/appointment-requests';
      const queue = 'portal-requests/appointments';
      const { appointment_types } = await summary(mapleCookie);
      const payload = { patient_id: maple.id, appointment_type: appointment_types[0].id,
        preferred_date: today, preferred_window: 'morning', reason: 'Wellness check' };
      assert.deepEqual(await json(queue, 200, reception), []);
      await json(path, 404, mapleCookie, { ...payload, patient_id: fig.id });
      await json(path, 400, mapleCookie, { ...payload, preferred_date: '2000-01-01' });
      const first = await json(path, 201, mapleCookie, payload);
      await json(path + '/' + first.id + '/cancel', 404, figCookie, {});
      await json(path + '/' + first.id + '/cancel', 201, mapleCookie, {});
      await json(path + '/' + first.id + '/cancel', 409, mapleCookie, {});
      const second = await json(path, 201, mapleCookie, payload);
      const { rows: [booking] } = await db.query(`INSERT INTO scheduling.appointment
        (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason)
        SELECT tenant_id,location_id,$1,$2,id,$3,now()+interval '7 days',now()+interval '7 days 30 minutes',$4
        FROM identity.staff WHERE email='maya@willowcreek.vet' RETURNING id`,
      [maple.client_id, maple.id, payload.appointment_type, payload.reason]);
      const pending = await json(queue, 200, reception);
      assert.deepEqual(pending.map(row => row.id), [second.id]);
      assert.equal(pending[0].bookings[0].id, booking.id);
      const third = await json(path, 201, mapleCookie, payload);
      const choices = await Promise.all([second, third].map(row =>
        request(queue + '/' + row.id + '/decide', reception, { status: 'scheduled', appointment_id: booking.id })));
      assert.deepEqual(choices.map(response => response.status).sort(), [201, 409]);
      const booked = choices[0].status === 201 ? second : third;
      const remaining = booked === second ? third : second;
      assert.match((await choices.find(response => response.status === 409).json()).message, /already fulfills/);
      const unfulfilled = await json(queue, 200, reception);
      assert.deepEqual(unfulfilled.map(row => [row.id, row.bookings]), [[remaining.id, []]]);
      await json(queue + '/' + remaining.id + '/decide', 201, reception, { status: 'declined', review_notes: 'Please call us.' });
      const data = await summary(mapleCookie);
      assert.equal(data.appointment_requests.find(row => row.id === first.id).status, 'cancelled');
      assert.equal(data.appointment_requests.find(row => row.id === booked.id).appointment_id, booking.id);
      assert.equal(data.appointment_requests.find(row => row.id === remaining.id).review_notes, 'Please call us.');
      assert.ok(data.appointments.some(row => row.id === booking.id));
    });

    await t.test('refill isolation, cancellation, concurrent review, limit, denial and audit', async () => {
      const payload = { drug: 'Gabapentin', ingredients: 'gabapentin', strength: '100', strength_unit: 'mg/capsule',
        dose: '1', dose_unit: 'capsules', route: 'By mouth', frequency: 'Every 24 hours', duration_days: 3,
        quantity: '3', quantity_unit: 'capsules', refills: 2, review_warnings: true };
      const issue = (pet, refills) => json('patients/' + pet.id + '/prescriptions', 201, vet, { ...payload, refills });
      const [rx, foreign, exhausted, denied] = await Promise.all([issue(maple, 1), issue(fig, 2), issue(maple, 0), issue(maple, 2)]);
      const path = 'portal/refill-requests';
      const queue = 'refill-requests';
      const send = (rx, status = 201) => json(path, status, mapleCookie, { prescription_id: rx.id });
      await send(foreign, 404);
      await send(exhausted, 409);
      assert.deepEqual(await json(queue, 200, vet), []);
      await json(queue, 403, reception);
      const cancelled = await send(rx);
      await json(path + '/' + cancelled.id + '/cancel', 404, figCookie, {});
      await json(path + '/' + cancelled.id + '/cancel', 201, mapleCookie, {});
      const renamedClient = 'Olivia Renamed';
      await db.query('UPDATE registry.client SET name=$2 WHERE id=$1', [maple.client_id, renamedClient]);
      const pending = await send(rx);
      await send(rx, 409);
      assert.ok(!(await summary(figCookie)).prescriptions.some(row => row.id === rx.id));
      assert.equal((await summary(mapleCookie)).prescriptions.find(row => row.id === rx.id).pending_request_id, pending.id);
      assert.equal((await json(queue, 200, tech))[0].id, pending.id);
      assert.equal((await json(queue, 200, vet))[0].requested_by_name, renamedClient);
      await json(queue + '/' + pending.id + '/approve', 403, tech, {});
      await json(queue + '/' + pending.id + '/deny', 403, tech, { decision_notes: 'Review needed.' });
      const results = await Promise.all([1, 2].map(() => request(queue + '/' + pending.id + '/approve', vet, {})));
      assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
      const approved = await results.find(r => r.status === 201).json();
      assert.equal(approved.refill_number, 1);
      await send(rx, 409);
      const rejected = await send(denied);
      await json(queue + '/' + rejected.id + '/deny', 400, vet, { decision_notes: '  ' });
      await json(queue + '/' + rejected.id + '/deny', 201, vet, { decision_notes: 'Exam needed first.' });
      const data = await summary(mapleCookie);
      assert.equal(data.prescriptions.find(row => row.id === rx.id).remaining_refills, 0);
      assert.equal(data.prescriptions.find(row => row.id === denied.id).remaining_refills, 2);
      assert.equal(data.refill_requests.find(row => row.id === rejected.id).decision_notes, 'Exam needed first.');
      assert.deepEqual((await json(queue + '?status=denied', 200, vet)).map(row => row.id), [rejected.id]);
      assert.deepEqual((await db.query(`SELECT action FROM audit.event WHERE subject_id IN ($1,$2)
        AND actor_id IS NOT NULL ORDER BY action`, [pending.id, rejected.id])).rows.map(row => row.action),
      ['prescription.refill.approved', 'prescription.refill.denied']);
    });

    await t.test('ownership transfer cancels pending requests and unblocks the new owner', async () => {
      const before = await summary(mapleCookie);
      const rx = before.prescriptions.find(row => row.remaining_refills > 0);
      const appointment = { patient_id: maple.id, appointment_type: before.appointment_types[0].id,
        preferred_date: today, reason: 'Follow-up visit' };
      const refill = await json('portal/refill-requests', 201, mapleCookie, { prescription_id: rx.id });
      const visit = await json('portal/appointment-requests', 201, mapleCookie, appointment);
      await json(`clients/${maple.client_id}/patients/${maple.id}/transfer`, 201, reception,
        { target_id: fig.client_id, reason: 'Confirmed change of ownership.' });
      const { rows: [cancelledRefill] } = await db.query(
        'SELECT status,decision_notes FROM clinical.prescription_refill_request WHERE id=$1', [refill.id]);
      const { rows: [cancelledVisit] } = await db.query(
        'SELECT status,review_notes FROM portal.appointment_request WHERE id=$1', [visit.id]);
      assert.equal(cancelledRefill.status, 'cancelled');
      assert.match(cancelledRefill.decision_notes, /changed owners/);
      assert.equal(cancelledVisit.status, 'cancelled');
      assert.match(cancelledVisit.review_notes, /changed owners/);
      await json('portal/refill-requests', 201, figCookie, { prescription_id: rx.id });
      await json('portal/appointment-requests', 201, figCookie, appointment);
    });

    await t.test('logout only revokes portal access', async () => {
      await json('portal/logout', 200, vet + '; ' + mapleCookie, {});
      await json('portal/me', 401, mapleCookie);
      await json('auth/me', 200, vet);
      await json('portal/me', 200, figCookie);
    });
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
