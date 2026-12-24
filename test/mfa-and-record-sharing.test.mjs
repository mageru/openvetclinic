import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { extractText } from 'unpdf';
import { decodeBase32, encodeBase32, encryptTotpSecret, generateTotpCode, verifyTotpCode } from '../dist/server/totp.js';

test('RFC 6238 SHA-1 vectors truncated to six digits, and adjacent time step tolerance', () => {
  const bytes = Buffer.from('12345678901234567890');
  const secret = encodeBase32(bytes);
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(decodeBase32(secret), bytes);
  for (const [seconds, expected] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'],
    [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    const timeStep = Math.floor(seconds / 30);
    assert.equal(generateTotpCode(secret, timeStep), expected);
    assert.ok(verifyTotpCode(secret, expected, { timeStep: timeStep + 1 }));
    assert.ok(!verifyTotpCode(secret, expected, { timeStep: timeStep + 2 }));
  }
  assert.equal(verifyTotpCode(secret, ''), false);
  assert.throws(() => decodeBase32('***'), /Invalid Base32/);
});

test('MFA seed encryption uses a fresh nonce and rejects an invalid authentication tag', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const encrypted = encryptTotpSecret(secret);
  assert.notEqual(encrypted, encryptTotpSecret(secret));
  assert.ok(verifyTotpCode(encrypted, '287082', { timeStep: 1 }));
  const parts = encrypted.split(':');
  parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
  assert.equal(verifyTotpCode(parts.join(':'), '287082', { timeStep: 1 }), false);
});

test('staff MFA and direct clinical record sharing', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const maintenance = new pg.Client({ connectionString: url.href });
  const runId = randomBytes(8).toString('hex');
  const dbName = 'ovc_mfa_share_' + runId;
  const recipient = runId + '@example.test';
  let db, server, logs;
  await maintenance.connect();
  async function stopServer() {
    if (server?.exitCode === null && server?.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stopServer();
    await db?.end();
    await maintenance.query('DROP DATABASE IF EXISTS ' + dbName);
    await maintenance.end();
  });
  await maintenance.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = String(Number(process.env.TEST_PORT ?? '3001') + 96);
  const origin = 'http://127.0.0.1:' + port;
  const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1', APPOINTMENT_MESSAGE_ORIGIN: origin,
    APPOINTMENT_MESSAGE_KEY: 'record-sharing-test-key-not-for-deployment',
    REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'care@example.test' };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  async function startServer(overrides = {}) {
    logs = '';
    server = spawn(process.execPath, ['dist/server/main.js'], { env: { ...env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; i < 150 && server.exitCode === null; i++) {
      if (logs.includes('Nest application successfully started') && await fetch(origin, { method: 'HEAD' }).then(() => true, () => false)) return;
      await delay(50);
    }
    assert.fail('Test server did not start:\n' + logs);
  }
  await startServer();

  async function request(path, { cookie, status = 200, method = 'GET', body } = {}) {
    const res = await fetch(new URL(path.startsWith('/') ? path : '/api/v1/' + path, origin), {
      method, headers: { ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() :
      res.headers.get('content-type')?.includes('text/html') ? await res.text() : new Uint8Array(await res.arrayBuffer());
    assert.equal(res.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (res.status === 500 ? logs : ''));
    return { data, cookie: res.headers.get('set-cookie')?.split(';')[0], res };
  }
  const mutate = (path, cookie, body = {}, status = 200, method = 'POST') => request(path, { cookie, status, method, body });
  const password = 'demo1234';
  const login = name => mutate('auth/login', undefined, { email: name + '@willowcreek.vet', password });
  const admin = (await login('admin')).cookie;
  const staff = await login('jamie');
  const staffId = staff.data.user.id;
  const adminMfa = 'admin/staff/' + staffId + '/mfa/';
  const hash = token => createHash('sha256').update(token).digest('hex');

  await t.test('enrollment, restricted access, TOTP and recovery login, reset and disable', async () => {
    assert.deepEqual((await request('auth/mfa/status', { cookie: staff.cookie })).data,
      { enabled: false, required: false, enrolled_at: null, recovery_codes_remaining: 0 });
    await mutate(adminMfa + 'policy', staff.cookie, { mfa_required: true }, 403, 'PATCH');
    await mutate(adminMfa + 'policy', admin, { mfa_required: true }, 200, 'PATCH');
    assert.equal((await request('admin/staff', { cookie: admin })).data.find(member => member.id === staffId).mfa_required, true);
    assert.equal((await request('auth/me', { cookie: staff.cookie })).data.user.mfa_required, true);
    await request('board', { cookie: staff.cookie, status: 403 });
    await mutate('auth/mfa/enroll/confirm', staff.cookie, { code: '123456' }, 409);
    const start = (await mutate('auth/mfa/enroll/start', staff.cookie)).data;
    const uri = new URL(start.otpauth_uri);
    assert.equal(uri.protocol, 'otpauth:');
    assert.equal(uri.searchParams.get('secret'), start.secret);
    const persisted = async () => (await db.query('SELECT mfa_pending_secret,mfa_secret FROM identity.staff WHERE id=$1', [staffId])).rows[0];
    const pendingSeed = (await persisted()).mfa_pending_secret;
    assert.match(pendingSeed, /^enc:v1:/);
    assert.ok(!pendingSeed.includes(start.secret));
    const step = () => Math.floor(Date.now() / 30000);
    const code = offset => generateTotpCode(start.secret, step() + offset);
    const wrong = Array.from({ length: 4 }, (_, i) => String(i).padStart(6, '0')).find(value => !verifyTotpCode(start.secret, value));
    await mutate('auth/mfa/enroll/confirm', staff.cookie, { code: wrong }, 401);
    const confirm = (await mutate('auth/mfa/enroll/confirm', staff.cookie, { code: code(-1) })).data;
    assert.equal(confirm.enabled, true);
    assert.deepEqual(await persisted(), { mfa_pending_secret: null, mfa_secret: pendingSeed });
    assert.equal(new Set(confirm.recovery_codes).size, 8);
    await request('board', { cookie: staff.cookie });
    await mutate('auth/mfa/disable', staff.cookie, { password, code: code(0) }, 403);
    await mutate('auth/mfa/enroll/start', staff.cookie, {}, 409);

    async function challenge() {
      const result = await login('jamie');
      assert.equal(result.cookie, undefined);
      assert.equal(result.data.mfa_required, true);
      assert.ok(Date.parse(result.data.expires_at) > Date.now());
      const stored = await db.query('SELECT token_hash FROM identity.staff_mfa_challenge WHERE token_hash=$1', [hash(result.data.challenge_token)]);
      assert.equal(stored.rowCount, 1);
      return result.data.challenge_token;
    }
    const verify = (token, code, status) => mutate('auth/mfa/verify', undefined, { challenge_token: token, code }, status);
    const expired = await challenge();
    await db.query("UPDATE identity.staff_mfa_challenge SET expires_at=now()-interval '1 minute' WHERE token_hash=$1", [hash(expired)]);
    await verify(expired, code(0), 401);
    const current = code(0);
    await db.query("SELECT ops.activate_recovery_fence('MFA sign-in integration test')");
    let token, totp;
    try {
      token = await challenge();
      totp = await verify(token, current);
      await mutate('auth/mfa/enroll/start', totp.cookie, {}, 503);
    } finally {
      await db.query('UPDATE ops.recovery_fence SET released_at=clock_timestamp()');
    }
    assert.equal(totp.data.user.mfa_enabled, true);
    await verify(token, current, 401);
    await verify(await challenge(), current, 401);
    const recovery = await verify(await challenge(), confirm.recovery_codes[0].toLowerCase());
    assert.ok(recovery.cookie);
    await verify(await challenge(), confirm.recovery_codes[0], 401);
    assert.equal((await request('auth/mfa/status', { cookie: recovery.cookie })).data.recovery_codes_remaining, 7);
    await mutate('auth/mfa/recovery-codes/regenerate', recovery.cookie, { password: 'wrong password' }, 401);
    const regenerated = (await mutate('auth/mfa/recovery-codes/regenerate', recovery.cookie, { password })).data.recovery_codes;
    assert.equal(regenerated.length, 8);
    await verify(await challenge(), confirm.recovery_codes[1], 401);
    await verify(await challenge(), regenerated[0]);
    const pending = await challenge();
    await mutate(adminMfa + 'reset', admin);
    await verify(pending, regenerated[1], 401);
    await request('auth/me', { cookie: recovery.cookie, status: 401 });
    const restricted = await login('jamie');
    assert.equal(restricted.data.user.mfa_enabled, false);
    assert.equal(restricted.data.user.mfa_required, true);
    await request('board', { cookie: restricted.cookie, status: 403 });

    const next = (await mutate('auth/mfa/enroll/start', restricted.cookie)).data.secret;
    await mutate('auth/mfa/enroll/confirm', restricted.cookie, { code: generateTotpCode(next, step() - 1) });
    await mutate(adminMfa + 'policy', admin, { mfa_required: false }, 200, 'PATCH');
    await mutate('auth/mfa/disable', restricted.cookie, { password, code: generateTotpCode(next, step()) });
    assert.equal((await request('auth/mfa/status', { cookie: restricted.cookie })).data.recovery_codes_remaining, 0);
    assert.ok((await login('jamie')).cookie);
    const audit = new Set((await db.query('SELECT action FROM audit.event WHERE subject_id=$1', [staffId])).rows.map(row => row.action));
    for (const action of ['auth.mfa_enrolled', 'auth.mfa_challenge', 'auth.mfa_verified', 'auth.mfa_recovery_used', 'auth.mfa_failed',
      'auth.mfa_recovery_codes_regenerated', 'auth.mfa_disabled', 'staff.mfa_policy_updated', 'staff.mfa_reset']) assert.ok(audit.has(action), action);
  });

  const { rows: [patient, other] } = await db.query('SELECT id,name,tenant_id FROM registry.patient ORDER BY id LIMIT 2');
  const adminId = (await request('auth/me', { cookie: admin })).data.user.id;
  const { rows: [location] } = await db.query('SELECT id FROM identity.location WHERE tenant_id=$1', [patient.tenant_id]);
  const root = 'patients/' + patient.id + '/record-export/';
  const input = { recipient_email: recipient, recipient_name: 'Referral Clinic', recipient_type: 'clinic',
    message: '<Important> please review.', from: '2024-05-15', to: '2024-05-31', expires_in_days: 7 };
  const bytes = Buffer.from('%PDF-1.4\nTest attachment\n');
  const attach = async (id, title) => (await mutate('patients/' + id + '/attachments', admin, {
    category: 'pdf', title, file_name: title + '.pdf', mime_type: 'application/pdf', content_base64: bytes.toString('base64'),
  }, 201)).data.id;

  await t.test('scoped attachments, email, audited downloads, and revocation', async () => {
    for (const [date, title] of [['2024-05-16', 'Included chart entry'], ['2024-06-01', 'Excluded chart entry']]) {
      await db.query(`INSERT INTO clinical.chart_entry (tenant_id,location_id,patient_id,kind,title,occurred_on,author_id)
        VALUES ($1,$2,$3,'alert',$4,$5,$6)`, [patient.tenant_id, location.id, patient.id, title, date, adminId]);
    }
    const selected = await attach(patient.id, 'Selected report');
    const unselected = await attach(patient.id, 'Private report');
    const foreign = await attach(other.id, 'Different patient');
    await request(root + 'shares', { status: 401 });
    assert.deepEqual((await request(root + 'shares', { cookie: admin })).data, []);
    await mutate(root + 'share', (await login('jamie')).cookie, input, 403);
    await mutate(root + 'share', admin, { ...input, from: '2024-06-01' }, 400);
    await mutate(root + 'share', admin, { ...input, attachment_ids: [foreign] }, 400);
    const { data: share } = await mutate(root + 'share', admin, { ...input, attachment_ids: [selected] }, 201);
    assert.equal(share.status, 'sent');
    assert.equal(share.email_sent, true);
    assert.ok(!('token_hash' in share));
    assert.ok(!('summary_pdf' in share));
    await db.query(`INSERT INTO clinical.chart_entry (tenant_id,location_id,patient_id,kind,title,occurred_on,author_id)
      VALUES ($1,$2,$3,'alert','Later chart entry','2024-05-17',$4)`, [patient.tenant_id, location.id, patient.id, adminId]);
    const path = new URL(share.share_url).pathname;
    const token = path.split('/').at(-1).split('.')[0];
    const { rows: [stored] } = await db.query('SELECT token_hash FROM clinical.record_share WHERE id=$1', [share.id]);
    assert.equal(stored.token_hash, hash(token));
    const mailpit = 'http://127.0.0.1:8025/api/v1/';
    const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + recipient))).json();
    assert.equal(messages.length, 1);
    const mail = await (await fetch(mailpit + 'message/' + messages[0].ID)).json();
    assert.ok(mail.Text.includes(share.share_url));
    assert.ok(!mail.Text.includes(input.message));
    const { rows: [communication] } = await db.query(`SELECT direction,channel,delivery_status,contact_value,body FROM clinical.patient_communications
      WHERE patient_id=$1 AND category='record_share'`, [patient.id]);
    assert.deepEqual(communication, { direction: 'outbound', channel: 'email', delivery_status: 'sent', contact_value: recipient,
      body: 'Shared a date-filtered clinical record via an expiring link, with 1 selected attachment(s).' });

    const html = await request(path);
    assert.match(html.data, /Clinical record for/);
    assert.match(html.data, /2024-05-15 through 2024-05-31/);
    assert.match(html.data, /&lt;Important&gt; please review/);
    assert.match(html.data, /Selected report/);
    assert.doesNotMatch(html.data, /Private report|Different patient/);
    assert.equal(html.res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(html.res.headers.get('content-security-policy'), /sandbox/);
    const list = (await request(root + 'shares', { cookie: admin })).data;
    assert.equal(list[0].access_count, 1);
    assert.ok(list[0].last_accessed_at);
    assert.ok(!('share_url' in list[0]));
    assert.ok(!('summary_pdf' in list[0]));
    const summary = await request(path + '/summary.pdf');
    const { text } = await extractText(summary.data, { mergePages: true });
    assert.match(text, /Included chart entry/);
    assert.doesNotMatch(text, /Excluded chart entry/);
    assert.doesNotMatch(text, /Later chart entry/);
    const file = await request(path + '/attachments/' + selected);
    assert.equal(file.res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(file.res.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(Buffer.from(file.data), bytes);
    await request(path + '/attachments/' + unselected, { status: 404 });
    await request(path + '/attachments/' + foreign, { status: 404 });
    await request(path.slice(0, -1) + (path.endsWith('x') ? 'y' : 'x'), { status: 404 });
    await mutate(root + 'shares/' + share.id + '/revoke', admin);
    for (const suffix of ['', '/summary.pdf', '/attachments/' + selected]) await request(path + suffix, { status: 404 });
    const { rows } = await db.query('SELECT action FROM audit.event WHERE subject_id=$1 ORDER BY occurred_at', [share.id]);
    assert.deepEqual(rows.map(row => row.action), ['clinical_record.shared', 'clinical_record.share_revoked']);
  });

  await t.test('anonymization scrubs share history and revokes recipient access', async () => {
    const owner = (await mutate('clients', admin, { name: 'Privacy test owner', email: 'owner-' + recipient }, 201)).data;
    const duplicate = (await mutate('clients', admin, { name: 'Merged owner' }, 201)).data;
    const newOwner = (await mutate('clients', admin, { name: 'New owner', email: 'new-owner-' + recipient }, 201)).data;
    const pet = (await mutate('clients/' + owner.id + '/patients', admin, { name: 'Privacy test pet', species: 'Dog' }, 201)).data;
    const routes = 'patients/' + pet.id + '/record-export/';
    const share = (await mutate(routes + 'share', admin, { recipient_email: owner.email,
      recipient_name: owner.name, recipient_type: 'owner', message: owner.name }, 201)).data;
    const path = new URL(share.share_url).pathname;
    await request(path);
    await mutate('clients/' + owner.id + '/patients/' + pet.id + '/transfer', admin,
      { target_id: newOwner.id, reason: 'Verified ownership transfer' }, 201);
    await mutate('clients/' + owner.id + '/merge', admin, { target_id: duplicate.id, reason: 'Verified duplicate owner' }, 201);
    const newShare = (await mutate(routes + 'share', admin, { recipient_email: newOwner.email,
      recipient_name: newOwner.name, recipient_type: 'owner' }, 201)).data;
    const privacy = 'compliance/privacy-requests';
    const deletion = (await mutate(privacy, admin, { client_id: duplicate.id, request_type: 'deletion', regulation: 'gdpr' }, 201)).data;
    await mutate(privacy + '/' + deletion.id + '/execute-deletion', admin);
    const { data: shares } = await request(routes + 'shares', { cookie: admin });
    const history = shares.find(row => row.id === share.id);
    assert.equal(history.recipient_name, 'Anonymized');
    assert.equal(history.recipient_email, '');
    assert.equal(history.message, '');
    assert.ok(history.revoked_at);
    await request(path, { status: 404 });
    await request(path + '/summary.pdf', { status: 404 });
    assert.equal(shares.find(row => row.id === newShare.id).recipient_email, newOwner.email);
    await request(new URL(newShare.share_url).pathname);
  });

  await t.test('patient merge during delivery preserves share status and logs to the survivor', async () => {
    const smtp = createServer();
    await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));
    try {
      await stopServer();
      await startServer({ REMINDER_SMTP_URL: 'smtp://127.0.0.1:' + smtp.address().port });
      const owner = (await mutate('clients', admin, { name: 'Merge test owner' }, 201)).data;
      const newOwner = (await mutate('clients', admin, { name: 'Delivery test new owner' }, 201)).data;
      const pets = 'clients/' + owner.id + '/patients';
      const source = (await mutate(pets, admin, { name: 'Duplicate pet', species: 'Dog' }, 201)).data;
      const target = (await mutate(pets, admin, { name: 'Surviving pet', species: 'Dog' }, 201)).data;
      const pending = once(smtp, 'connection');
      const completed = mutate('patients/' + source.id + '/record-export/share', admin, { recipient_email: recipient }, 201);
      const [socket] = await Promise.race([pending, completed.then(() => assert.fail('Expected SMTP connection'))]);
      try {
        const { rows: [share] } = await db.query('SELECT status FROM clinical.record_share WHERE patient_id=$1', [source.id]);
        assert.equal(share.status, 'pending');
        await mutate(pets + '/' + source.id + '/merge', admin, { target_id: target.id, reason: 'Verified duplicate patient' }, 201);
        await mutate(pets + '/' + target.id + '/transfer', admin, { target_id: newOwner.id, reason: 'Verified ownership transfer' }, 201);
      } finally {
        socket.end('421 Delivery not accepted\r\n');
      }
      const { data: share } = await completed;
      assert.equal(share.status, 'unconfirmed');
      assert.equal(share.patient_id, target.id);
      assert.ok(share.revoked_at);
      const { rows } = await db.query(`SELECT patient_id,client_id,delivery_status,contact_value FROM clinical.patient_communications
        WHERE patient_id=$1 AND category='record_share'`, [target.id]);
      assert.deepEqual(rows, [{ patient_id: target.id, client_id: owner.id, delivery_status: 'failed', contact_value: recipient }]);
      await request(new URL(share.share_url).pathname, { status: 404 });
    } finally {
      await new Promise(resolve => smtp.close(resolve));
    }
  });

  await t.test('link-only delivery with no attachments and empty date range', async () => {
    await stopServer();
    await startServer({ REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '', APPOINTMENT_MESSAGE_ORIGIN: '', APPOINTMENT_MESSAGE_KEY: '' });
    const share = (await mutate(root + 'share', admin, { recipient_email: recipient, to: '1900-01-01' }, 201)).data;
    assert.equal(share.status, 'link_only');
    assert.equal(share.email_sent, false);
    const file = await request(share.share_url + '/summary.pdf');
    const { text } = await extractText(file.data, { mergePages: true });
    assert.match(text, /No clinical records in this date range/);
    await db.query("UPDATE clinical.record_share SET expires_at=now()-interval '1 day' WHERE id=$1", [share.id]);
    await request(share.share_url, { status: 404 });
  });
});
