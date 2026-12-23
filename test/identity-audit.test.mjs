import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('staff identity, scoped permissions, sessions and audit review', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_identity_' + randomBytes(8).toString('hex');
  const maintenance = new pg.Client({ connectionString: url.href });
  let db, server;
  await maintenance.connect();
  t.after(async () => {
    if (server?.exitCode === null && server?.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    await db?.end();
    await maintenance.query('DROP DATABASE IF EXISTS ' + dbName);
    await maintenance.end();
  });
  await maintenance.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = String(Number(process.env.TEST_PORT ?? '3001') + 3);
  const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1', SESSION_IDLE_TIMEOUT_SECONDS: '120' };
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
  async function call(cookie, path, expected = 200, method = 'GET', body, extraHeaders) {
    const response = await fetch(base + path, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
    assert.equal(response.status, expected, `${method} ${path.split('?')[0]}: ${JSON.stringify(result)}\n${response.status === 500 ? logs : ''}`);
    return { result, response };
  }
  async function login(email, password = 'demo1234') {
    const { result, response } = await call('', 'auth/login', 200, 'POST', { email, password });
    assert.equal(result.session.idle_timeout_seconds, 120);
    assert.ok(Date.parse(result.session.expires_at) > Date.now());
    return { cookie: response.headers.get('set-cookie').split(';')[0], user: result.user };
  }
  const authHash = cookie => createHash('sha256').update(cookie.split('=')[1]).digest('hex');
  const admin = await login('admin@willowcreek.vet');
  const manager = await login('manager@willowcreek.vet');
  const email = 'accounting@example.test';
  const { result: staff } = await call(admin.cookie, 'staff', 201, 'POST', {
    name: '=Accounting, "Review"', email, role: 'accounting',
  });
  const staffPath = 'staff/' + staff.id;
  assert.equal(staff.active, false);

  await t.test('invitations are scoped, expiring, hashed, and can be used only once', async () => {
    await call(manager.cookie, 'staff/' + admin.user.id + '/tokens', 403, 'POST', { purpose: 'recovery' });
    await call(admin.cookie, staffPath + '/tokens', 409, 'POST', { purpose: 'recovery' });
    const { result: expired } = await call(admin.cookie, staffPath + '/tokens', 201, 'POST', { purpose: 'invite' });
    await db.query("UPDATE identity.staff_token SET expires_at=now() - interval '1 second' WHERE staff_id=$1", [staff.id]);
    await call('', 'auth/token-info?token=' + expired.token, 401);
    const { result: invite } = await call(admin.cookie, staffPath + '/tokens', 201, 'POST', { purpose: 'invite' });
    assert.equal(invite.path, '#token/' + invite.token);
    assert.ok(Date.parse(invite.expires_at) > Date.now() + 23 * 3600 * 1000);
    const { rows: [stored] } = await db.query('SELECT token_hash FROM identity.staff_token WHERE staff_id=$1 AND used_at IS NULL', [staff.id]);
    assert.equal(stored.token_hash, createHash('sha256').update(invite.token).digest('hex'));
    assert.equal((await call('', 'auth/token-info?token=' + invite.token)).result.purpose, 'invite');
    await call('', 'auth/complete-token', 400, 'POST', { token: invite.token, password: 'short' });
    const complete = expected => call('', 'auth/complete-token', expected, 'POST', { token: invite.token, password: 'initial-test-password' });
    await complete(200);
    await complete(401);
  });
  const accountant = await login(email, 'initial-test-password');

  await t.test('accounting is read-only by default; grant changes apply to the existing session and board', async () => {
    assert.deepEqual(accountant.user.permissions, ['clients.read', 'billing.read', 'catalog.read', 'estimate.read',
      'reports.financial', 'reports.export']);
    const { result: contacts } = await call(accountant.cookie, 'clients');
    assert.ok(contacts.length > 0);
    assert.ok(contacts.every(contact => contact.patients.length === 0));
    await call(accountant.cookie, 'clients', 403, 'POST', {});
    const { rows: [ready] } = await db.query("SELECT id FROM scheduling.appointment WHERE status='ready_for_checkout' LIMIT 1");
    const { result: detail } = await call(accountant.cookie, 'appointments/' + ready.id);
    assert.equal(detail.id, ready.id);
    assert.ok(!('alerts' in detail) && !('reason' in detail));
    await call(accountant.cookie, 'appointments/' + ready.id + '/estimates');
    await call(accountant.cookie, 'appointments/' + ready.id + '/checkout');
    await call(accountant.cookie, 'appointments', 403);
    await call(accountant.cookie, 'appointments/' + ready.id + '/visit', 403);
    await call(accountant.cookie, 'audit', 403);
    await call(accountant.cookie, 'board/events', 403);
    await call(manager.cookie, staffPath + '/grants', 403, 'PUT', { grants: [] });
    await call(admin.cookie, staffPath + '/grants', 400, 'PUT', { grants: [{ permission: 'unknown', effect: 'grant' }] });
    await call(admin.cookie, 'staff/' + admin.user.id + '/grants', 403, 'PUT', { grants: [] });
    const grants = [{ permission: 'appointments.book', effect: 'grant', reason: 'Booking cover' },
      { permission: 'appointments.read', effect: 'grant', reason: 'Board cover' },
      { permission: 'clients.read', effect: 'revoke', reason: 'No registry access' }];
    await call(admin.cookie, staffPath + '/grants', 200, 'PUT', { grants });
    const { result: me } = await call(accountant.cookie, 'auth/me');
    assert.equal(me.session.idle_timeout_seconds, 120);
    assert.ok(me.user.permissions.includes('appointments.read'));
    assert.ok(!me.user.permissions.includes('clients.read'));
    await call(accountant.cookie, 'clients', 403);
    const stream = await fetch(base + 'board/events', {
      headers: { cookie: accountant.cookie, accept: 'text/event-stream' }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let event = '';
    while (!event.includes('event: board')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      event += Buffer.from(value).toString();
    }
    await call(admin.cookie, staffPath + '/grants', 200, 'PUT', { grants: [] });
    while (!(await reader.read()).done) {}
    await call(accountant.cookie, 'board/events', 403);
    const delegates = [{ permission: 'staff.manage', effect: 'grant' }, { permission: 'appointments.book', effect: 'grant' }];
    await call(admin.cookie, staffPath + '/grants', 200, 'PUT', { grants: delegates });
    const { result: withPatients } = await call(accountant.cookie, 'clients');
    assert.ok(withPatients.some(contact => contact.patients.length > 0));
    const byEmail = withPatients.find(contact => contact.email && contact.patients.length > 0);
    assert.ok(byEmail);
    const { result: matches } = await call(accountant.cookie, 'clients?q=' + encodeURIComponent(byEmail.email));
    assert.ok(matches.some(contact => contact.id === byEmail.id && contact.patients.length > 0));
    const delegatedInput = { name: 'Delegated Account', email: 'delegated@example.test', role: 'manager' };
    await call(accountant.cookie, 'staff', 403, 'POST', delegatedInput);
    await call(accountant.cookie, staffPath, 403, 'PUT', { name: staff.name, email, role: 'manager', active: true });
    await call(accountant.cookie, 'staff/' + manager.user.id + '/tokens', 403, 'POST', { purpose: 'recovery' });
    await call(manager.cookie, 'staff', 403, 'POST', { ...delegatedInput, role: 'veterinarian' });
    await call(manager.cookie, 'staff', 201, 'POST', { ...delegatedInput, role: 'accounting' });
    await call(admin.cookie, staffPath + '/grants', 200, 'PUT', { grants: [] });
  });

  await t.test('billing can read and finalize prepared charges without permission to change them', async () => {
    const receptionist = await login('avery@willowcreek.vet');
    const { rows: [ready] } = await db.query("SELECT id, version FROM scheduling.appointment WHERE status='ready_for_checkout' LIMIT 1");
    const path = 'appointments/' + ready.id;
    const { result: catalog } = await call(admin.cookie, 'catalog');
    const input = { item_id: catalog[0].id, level: 'standard', quantity: 1 };
    const { result: clinic } = await call(admin.cookie, 'clinic');
    const { result: estimate } = await call(admin.cookie, path + '/estimates', 201, 'POST', {
      version: 0, expires_on: clinic.today, level: 'standard',
      lines: [{ item_id: input.item_id, low_quantity: 1, high_quantity: 1, optional: false }],
    });
    await call(admin.cookie, path + '/estimates/decision', 201, 'POST', {
      version: estimate.version, status: 'approved', signer: 'Test client', signature: 'Test client',
      authorized: true, selected_optional: [],
    });
    const { result: [charge] } = await call(admin.cookie, path + '/charges/convert', 201, 'POST', {
      version: estimate.version, lines: [{ item_id: input.item_id, quantity: input.quantity }],
    });
    assert.equal((await call(receptionist.cookie, path + '/charges')).result.approved.version, estimate.version);
    assert.equal((await call(receptionist.cookie, path)).result.tax_exempt, false);
    await call(admin.cookie, 'staff/' + receptionist.user.id + '/grants', 200, 'PUT', {
      grants: [{ permission: 'charges.write', effect: 'revoke' }, { permission: 'estimate.read', effect: 'revoke' }],
    });
    const { result: prepared } = await call(receptionist.cookie, path + '/charges');
    assert.ok(prepared.charges.some(item => item.id === charge.id));
    assert.equal(prepared.charges.find(item => item.id === charge.id).estimate_version, estimate.version);
    assert.equal(prepared.approved, null);
    const { result: checkout } = await call(receptionist.cookie, path + '/checkout');
    assert.equal(checkout.estimate_version, estimate.version);
    const { result: accountCheckout } = await call(receptionist.cookie, path + '/checkout?include=account');
    assert.equal(accountCheckout.estimate_version, estimate.version);
    assert.equal(accountCheckout.tax_exempt, false);
    await call(receptionist.cookie, path + '/charges', 403, 'POST', input);
    await call(receptionist.cookie, path + '/checkout', 409, 'POST', {
      version: ready.version, method: 'cash', acknowledge_unsigned: true, charge_ids: prepared.charges.map(item => item.id),
      estimate_version: null,
    });
    await call(receptionist.cookie, path + '/checkout', 201, 'POST', {
      version: ready.version, method: 'cash', acknowledge_unsigned: true, charge_ids: prepared.charges.map(item => item.id),
      estimate_version: accountCheckout.estimate_version,
    });
    const { result } = await call(accountant.cookie, path + '/checkout');
    assert.ok(result.receipt?.invoice_number);
    const { result: billingAppointment } = await call(accountant.cookie, path);
    assert.equal(billingAppointment.tax_exempt, false);
    assert.ok(!Object.hasOwn(billingAppointment, 'patient_id'));
    await call(admin.cookie, 'staff/' + receptionist.user.id + '/grants', 200, 'PUT', {
      grants: [{ permission: 'billing.read', effect: 'revoke' }, { permission: 'estimate.read', effect: 'revoke' }],
    });
    assert.ok(!Object.hasOwn((await call(receptionist.cookie, path)).result, 'tax_exempt'));
    const { rows: [patient] } = await db.query('SELECT patient_id FROM scheduling.appointment WHERE id=$1', [ready.id]);
    const patientPath = 'patients/' + patient.patient_id;
    await call(accountant.cookie, patientPath + '/identity', 403);
    await call(admin.cookie, patientPath + '/insurance-policies', 201, 'POST', { insurer: 'Test Insurance', policy_number: 'TEST-53' });
    const { result: claims } = await call(accountant.cookie, 'invoices/' + result.receipt.invoice_id + '/insurance-claims');
    assert.equal(claims.patient_id, patient.patient_id);
    const { result: policies } = await call(accountant.cookie, 'patients/' + claims.patient_id + '/insurance-policies');
    assert.ok(policies.some(policy => policy.policy_number === 'TEST-53'));
    const veterinarian = await login('maya@willowcreek.vet');
    const invoices = patientPath + '/chart/timeline?kind=invoice';
    assert.ok((await call(veterinarian.cookie, invoices)).result.length > 0);
    await call(admin.cookie, 'staff/' + veterinarian.user.id + '/grants', 200, 'PUT', {
      grants: [{ permission: 'billing.read', effect: 'revoke' }, { permission: 'clinical.sign', effect: 'revoke' }],
    });
    assert.deepEqual((await call(veterinarian.cookie, invoices)).result, []);
    await call(veterinarian.cookie, patientPath + '/chart/entries', 403, 'POST', {
      kind: 'prescription', title: 'Prescription history', occurred_on: clinic.today,
    });
    const technician = await login('jamie@willowcreek.vet');
    await call(admin.cookie, 'staff/' + technician.user.id + '/grants', 200, 'PUT', {
      grants: [{ permission: 'clinical.sign', effect: 'grant' }],
    });
    const { result: prescription } = await call(technician.cookie, patientPath + '/chart/entries', 201, 'POST', {
      kind: 'prescription', title: 'Prescription history', occurred_on: clinic.today,
    });
    assert.equal(prescription.kind, 'prescription');
  });

  await t.test('a staff self-edit preserves the actor identity that authorized it', async () => {
    const path = 'staff/' + manager.user.id;
    await call(manager.cookie, path, 200, 'PUT', {
      name: 'New Manager Name', email: 'new-manager@example.test', role: 'accounting', active: true,
    });
    const { result } = await call(admin.cookie, 'audit?action=staff.updated&subject_id=' + manager.user.id);
    assert.equal(result.total, 1);
    assert.equal(result.items[0].actor_name, manager.user.name);
    assert.equal(result.items[0].actor_email, manager.user.email);
    assert.equal(result.items[0].actor_role, 'manager');
    assert.equal(result.items[0].metadata.after.role, 'accounting');
  });

  await t.test('recovery and both session revocation controls revoke existing sessions', async () => {
    const { result: recovery } = await call(admin.cookie, staffPath + '/tokens', 201, 'POST', { purpose: 'recovery' });
    await call('', 'auth/complete-token', 200, 'POST', { token: recovery.token, password: 'changed-test-password' });
    await call('', 'auth/token-info?token=' + recovery.token, 401);
    await call(accountant.cookie, 'auth/me', 401);
    await call('', 'auth/login', 401, 'POST', { email, password: 'initial-test-password' });
    const first = await login(email, 'changed-test-password');
    const second = await login(email, 'changed-test-password');
    const { result: sessions } = await call(first.cookie, 'auth/sessions');
    assert.deepEqual(sessions.map(s => s.current), [true, false]);
    assert.ok(sessions.every(s => !('token_hash' in s)));
    assert.equal((await call(first.cookie, 'auth/sessions/revoke-others', 200, 'POST', {})).result.revoked, 1);
    await call(first.cookie, 'auth/me');
    await call(second.cookie, 'auth/me', 401);
    const { result: team } = await call(admin.cookie, 'staff');
    assert.deepEqual(team.find(member => member.id === staff.id).grants, []);
    assert.equal(team.find(member => member.id === staff.id).active_session_count, 1);
    await call(manager.cookie, 'staff/' + admin.user.id + '/sessions/revoke', 403, 'POST', {});
    assert.equal((await call(admin.cookie, staffPath + '/sessions/revoke', 200, 'POST', {})).result.revoked, 1);
    await call(first.cookie, 'auth/me', 401);
  });

  await t.test('passive polling does not refresh inactivity and expiration is audited once', async () => {
    const idle = await login(email, 'changed-test-password');
    const key = authHash(idle.cookie);
    const activity = async () => (await db.query('SELECT last_activity_at, revoked_at FROM identity.session WHERE token_hash=$1', [key])).rows[0];
    const before = await activity();
    await call(idle.cookie, 'auth/me', 200, 'GET', undefined, { 'x-ovc-passive': '1' });
    assert.deepEqual(await activity(), before);
    await db.query("UPDATE identity.session SET last_activity_at=now() - interval '121 seconds' WHERE token_hash=$1", [key]);
    const { result } = await call(idle.cookie, 'auth/me', 401);
    assert.match(result.message, /timed out due to inactivity/);
    assert.ok((await activity()).revoked_at);
    await call(idle.cookie, 'auth/me', 401);
    assert.equal((await call(admin.cookie, 'audit?action=auth.session_idle_expired&actor_id=' + staff.id)).result.total, 1);
  });

  await t.test('audit search, pagination, clinical access, denied actions, safe CSV and immutability', async () => {
    await call('', 'auth/login', 401, 'POST', { email: 'unknown@example.test', password: 'not-stored-sensitive' });
    const { rows: [visit] } = await db.query('SELECT appointment_id FROM clinical.visit LIMIT 1');
    assert.ok(visit);
    await call(admin.cookie, 'appointments/' + visit.appointment_id + '/visit');
    const clinical = (await call(admin.cookie, 'audit?action=clinical.read&outcome=success&subject_id=' + visit.appointment_id)).result;
    assert.equal(clinical.total, 1);
    assert.equal(clinical.items[0].actor_role, 'admin');
    assert.equal(clinical.items[0].subject_type, 'appointment');
    const failure = (await call(admin.cookie, 'audit?action=auth.login_failed&outcome=failure&q=unknown%40example.test')).result;
    assert.equal(failure.total, 1);
    assert.equal(failure.items[0].actor_id, null);
    assert.deepEqual(failure.items[0].metadata, { email: 'unknown@example.test' });
    const knownFailure = (await call(admin.cookie, 'audit?action=auth.login_failed&subject_id=' + staff.id)).result;
    assert.equal(knownFailure.total, 1);
    assert.equal(knownFailure.items[0].actor_id, null);
    assert.equal(knownFailure.items[0].actor_email, null);
    assert.deepEqual(knownFailure.items[0].metadata, { email });
    const denied = (await call(admin.cookie, 'audit?action=auth.permission_denied&outcome=denied&actor_id=' + staff.id)).result;
    assert.ok(denied.items.some(event => event.metadata.permission === 'clients.read' && event.metadata.method === 'GET'));
    const grantChange = (await call(admin.cookie, 'audit?action=staff.grants_updated&subject_id=' + staff.id)).result;
    assert.equal(grantChange.total, 4);
    assert.equal(grantChange.items[0].metadata.before.length, 2);
    await call(admin.cookie, staffPath, 200, 'PUT', {
      name: 'Renamed Clinician', email: 'renamed@example.test', role: 'technician', active: true,
    });
    const snapshot = (await call(admin.cookie, 'audit?action=auth.login&actor_id=' + staff.id +
      '&q=' + encodeURIComponent('=Accounting, "Review"'))).result;
    assert.ok(snapshot.total > 0);
    assert.equal(snapshot.items[0].actor_email, email);
    assert.equal(snapshot.items[0].actor_role, 'accounting');
    assert.equal((await call(admin.cookie, 'audit?action=auth.login&actor_id=' + staff.id + '&q=Renamed')).result.total, 0);
    const first = (await call(admin.cookie, 'audit?limit=1')).result;
    const page2 = (await call(admin.cookie, 'audit?limit=1&offset=1')).result;
    assert.equal(first.total, page2.total);
    assert.notEqual(first.items[0].id, page2.items[0].id);
    assert.deepEqual((await call(admin.cookie, 'audit?to=1990-01-01')).result, { total: 0, items: [] });
    await call(admin.cookie, 'audit?limit=201', 400);
    await call(admin.cookie, 'audit?outcome=invalid', 400);
    await call(manager.cookie, 'audit/export', 403);
    const { result: csv, response } = await call(admin.cookie, 'audit/export?actor_id=' + staff.id);
    assert.match(response.headers.get('content-type'), /^text\/csv/);
    assert.match(response.headers.get('content-disposition'), /attachment; filename="audit-log.csv"/);
    assert.ok(csv.includes(`"'=Accounting, ""Review"""`));
    assert.ok(!csv.includes('changed-test-password'));
    const exports = (await call(admin.cookie, 'audit?action=audit.exported&actor_id=' + admin.user.id)).result;
    assert.equal(exports.total, 1);
    assert.ok(exports.items[0].metadata.count > 0);
    await assert.rejects(db.query("UPDATE audit.event SET outcome='denied' WHERE id=$1", [first.items[0].id]), /Posted records cannot be changed/);
    await assert.rejects(db.query('DELETE FROM audit.event WHERE id=$1', [first.items[0].id]), /Posted records cannot be changed/);
  });
});
