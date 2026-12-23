import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('admin-managed public API keys and signed webhook delivery', { timeout: 30_000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const maintenance = new pg.Client({ connectionString: url.href });
  const dbName = 'ovc_integrations_' + randomBytes(8).toString('hex');
  await maintenance.connect();
  let db, app, receiver;
  t.after(async () => {
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    if (receiver?.listening) await new Promise(resolve => receiver.close(resolve));
    await db?.end();
    await maintenance.query('DROP DATABASE IF EXISTS ' + dbName);
    await maintenance.end();
  });
  await maintenance.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = Number(process.env.TEST_PORT ?? 3001) + 70;
  const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: String(port), OVC_WEBHOOK_ALLOW_LOOPBACK: '1' };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  app = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  app.stdout.on('data', chunk => { logs += chunk; });
  app.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; !logs.includes('Nest application successfully started') && i < 120 && app.exitCode === null; i++) await delay(50);
  assert.match(logs, /Nest application successfully started/);

  let cookie;
  async function call(path, expected = 200, method = 'GET', body, headers) {
    const admin = path.startsWith('integrations/') && cookie;
    const payload = body ?? (method === 'GET' ? undefined : {});
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method, headers: { ...(admin ? { cookie } : {}), ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    assert.equal(response.status, expected, `${method} ${path}: expected ${expected}, got ${response.status}\n${response.status === 500 ? logs : ''}`);
    return { data: await response.json(), response };
  }
  const keyPath = 'integrations/api-keys', hooksPath = 'integrations/webhooks', deliveryPath = hooksPath + '/deliveries';
  const admin = await call('auth/login', 200, 'POST', { email: 'admin@willowcreek.vet', password: 'demo1234' });
  const manager = await call('auth/login', 200, 'POST', { email: 'manager@willowcreek.vet', password: 'demo1234' });
  const loginCookie = result => result.response.headers.get('set-cookie').split(';')[0];
  cookie = loginCookie(admin);
  const bearer = key => ({ authorization: 'Bearer ' + key });
  let writeKey;

  await t.test('keys are authorized, scoped, expiring, hashed, rotatable and audited', async () => {
    await call(keyPath, 403, 'GET', undefined, { cookie: loginCookie(manager) });
    assert.deepEqual((await call(keyPath)).data, []);
    assert.ok((await call('integrations/meta')).data.scopes.includes('clients:read'));
    await call(keyPath, 400, 'POST', { name: 'None', scopes: [] });
    await call(keyPath, 400, 'POST', { name: 'Expired', scopes: ['clients:read'], expires_at: '2000-01-01T00:00:00Z' });
    const { data: key } = await call(keyPath, 201, 'POST', { name: 'Read-only', scopes: ['clients:read'] });
    assert.match(key.key, /^ovc_live_[A-Za-z0-9_-]{43}$/);
    assert.equal(key.key_hash, undefined);
    const { rows: [stored] } = await db.query('SELECT key_hash FROM integrations.api_key WHERE id=$1', [key.id]);
    assert.equal(stored.key_hash, createHash('sha256').update(key.key).digest('hex'));
    const { data: [listed] } = await call(keyPath);
    assert.equal(listed.key, undefined);
    assert.equal(listed.key_hash, undefined);
    assert.equal(listed.last_used_at, null);
    await call('public/me', 401, 'GET', undefined, { cookie });
    await call('public/me', 401, 'GET', undefined, bearer('ovc_live_' + 'x'.repeat(43)));
    const { rowCount: anonymousDenials } = await db.query("SELECT 1 FROM audit.event WHERE action='public_api.denied'");
    assert.equal(anonymousDenials, 0);
    assert.equal((await call('public/me', 200, 'GET', undefined, { 'x-api-key': key.key })).data.id, key.id);
    const { data: [firstClient] } = await call('public/clients?limit=1', 200, 'GET', undefined, bearer(key.key));
    assert.ok(firstClient.id);
    assert.notEqual((await call('public/clients?limit=1&after=' + firstClient.id, 200, 'GET', undefined, bearer(key.key))).data[0]?.id, firstClient.id);
    assert.ok((await call(keyPath)).data[0].last_used_at);
    await call('public/clients', 403, 'POST', { name: 'Denied' }, bearer(key.key));
    await call('public/patients', 403, 'GET', undefined, bearer(key.key));
    const { data: replacement } = await call(keyPath + '/' + key.id + '/rotate', 201, 'POST');
    assert.equal(replacement.rotated_from_id, key.id);
    assert.notEqual(replacement.key, key.key);
    await call('public/me', 401, 'GET', undefined, bearer(key.key));
    await call('public/me', 200, 'GET', undefined, bearer(replacement.key));
    await call(keyPath + '/' + replacement.id + '/revoke', 201, 'POST', { reason: 'Test revocation' });
    await call('public/me', 401, 'GET', undefined, bearer(replacement.key));

    const { data: expired } = await call(keyPath, 201, 'POST',
      { name: 'Future expiry', scopes: ['clients:read'], expires_at: new Date(Date.now() + 60_000).toISOString() });
    await db.query("UPDATE integrations.api_key SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
    await call('public/me', 401, 'GET', undefined, bearer(expired.key));

    ({ data: writeKey } = await call(keyPath, 201, 'POST', { name: 'Full integration',
      scopes: ['clients:write', 'patients:read', 'appointments:read', 'billing:read'] }));
    for (const endpoint of ['patients', 'appointments', 'invoices']) {
      assert.ok(Array.isArray((await call('public/' + endpoint, 200, 'GET', undefined, bearer(writeKey.key))).data));
    }
    const { rows: events } = await db.query('SELECT action,outcome,reason,metadata FROM audit.event WHERE subject_id=ANY($1::uuid[])',
      [[key.id, replacement.id, expired.id]]);
    for (const action of ['integration.api_key.created', 'integration.api_key.rotated', 'integration.api_key.revoked', 'public_api.request']) {
      assert.ok(events.some(row => row.action === action && row.outcome === 'success'), action);
    }
    for (const reason of ['invalid_key', 'missing_scope']) {
      assert.ok(events.some(row => row.action === 'public_api.denied' && row.outcome === 'denied' && row.reason === reason));
    }
    assert.ok(!JSON.stringify(events).includes(key.key));
  });

  await t.test('webhooks match subscriptions, sign exact request bytes and retry failed deliveries', async () => {
    assert.deepEqual((await call(hooksPath)).data, []);
    assert.deepEqual((await call(deliveryPath)).data, []);
    await call(hooksPath, 400, 'POST', { name: 'No events', target_url: 'https://example.test', events: [] });
    await call(hooksPath, 400, 'POST', { name: 'Bad URL', target_url: 'http://example.test', events: ['client.created'] });

    const requests = [];
    let status = 200;
    receiver = createServer(async (req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) raw += chunk;
      requests.push({ raw, headers: req.headers });
      res.writeHead(status);
      res.end('receiver response');
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');

    const { data: hook } = await call(hooksPath, 201, 'POST', { name: 'Receiver',
      target_url: 'http://127.0.0.1:' + receiver.address().port + '/events',
      events: ['client.created'], max_retries: 1 });
    const path = hooksPath + '/' + hook.id;
    assert.match(hook.signing_secret, /^ovc_whsec_[A-Za-z0-9_-]{43}$/);
    assert.equal((await call(hooksPath)).data[0].signing_secret, undefined);

    async function until(predicate, description) {
      for (let i = 0; i < 100; i++) {
        const found = await predicate();
        if (found) return found;
        await delay(50);
      }
      assert.fail('Timed out waiting for ' + description);
    }
    async function delivery(eventId, desired) {
      return until(async () => (await call(deliveryPath)).data.find(row => row.event_id === eventId && row.status === desired), desired);
    }
    function verify(request, secret, event, eventId) {
      const signature = request.headers['x-ovc-signature'];
      assert.match(signature, /^t=\d+,v1=[0-9a-f]{64}$/);
      const timestamp = /^t=(\d+)/.exec(signature)[1];
      assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 30);
      assert.equal(signature, 't=' + timestamp + ',v1=' + createHmac('sha256', secret).update(timestamp + '.' + request.raw).digest('hex'));
      assert.equal(request.headers['x-ovc-event'], event);
      assert.equal(request.headers['x-ovc-event-id'], eventId);
      assert.equal(JSON.parse(request.raw).id, eventId);
    }

    const { data: sample } = await call(path + '/test', 201, 'POST');
    const first = await delivery(sample.event_id, 'delivered');
    assert.equal(first.last_http_status, 200);
    assert.equal(first.attempt_count, 1);
    assert.equal(first.last_response_body, 'receiver response');
    verify(requests[0], hook.signing_secret, 'webhook.test', sample.event_id);
    await call(deliveryPath + '/' + first.id + '/retry', 400, 'POST');

    status = 503;
    await call('public/clients', 400, 'POST', {}, bearer(writeKey.key));
    const { data: client } = await call('public/clients', 201, 'POST', { name: 'Webhook Client' },
      { ...bearer(writeKey.key), 'Sec-Fetch-Site': 'cross-site' });
    await until(() => requests[1], 'client event');
    const eventId = requests[1].headers['x-ovc-event-id'];
    verify(requests[1], hook.signing_secret, 'client.created', eventId);
    assert.equal(JSON.parse(requests[1].raw).data.id, client.id);
    const retry = await delivery(eventId, 'retrying');
    assert.equal(retry.attempt_count, 1);
    assert.equal(retry.last_http_status, 503);
    assert.ok(Date.parse(retry.next_attempt_at) - Date.parse(retry.updated_at) >= 30_000);
    await call(deliveryPath + '/process', 201, 'POST');
    assert.equal(requests.length, 2);
    await db.query('UPDATE integrations.webhook_delivery SET next_attempt_at=now() WHERE id=$1', [retry.id]);
    const failed = await delivery(eventId, 'failed');
    assert.equal(failed.attempt_count, 2);
    assert.equal(failed.next_attempt_at, null);

    const { data: rotated } = await call(path + '/rotate-secret', 201, 'POST');
    assert.notEqual(rotated.signing_secret, hook.signing_secret);
    status = 200;
    await call(deliveryPath + '/' + retry.id + '/retry', 201, 'POST');
    const delivered = await delivery(eventId, 'delivered');
    assert.equal(delivered.attempt_count, 1);
    verify(requests[3], rotated.signing_secret, 'client.created', eventId);
    assert.equal(requests[3].raw, requests[1].raw);

    const { data: patched } = await call(path, 200, 'PATCH', { active: false, name: 'Paused receiver' });
    assert.equal(patched.active, false);
    assert.equal(patched.signing_secret, undefined);
    await call('public/clients', 201, 'POST', { name: 'No active subscription' }, bearer(writeKey.key));
    assert.equal((await call(deliveryPath)).data.length, 2);
    await call(path, 200, 'DELETE');
    assert.deepEqual((await call(hooksPath)).data, []);
    assert.deepEqual((await call(deliveryPath)).data, []);
    await call(path + '/test', 404, 'POST');
    const { rows } = await db.query('SELECT action FROM audit.event WHERE subject_id IN ($1,$2)', [hook.id, retry.id]);
    for (const action of ['created', 'test_queued', 'updated', 'secret_rotated', 'delivery_retried', 'deleted']) {
      assert.ok(rows.some(row => row.action === 'integration.webhook.' + action), action);
    }

    const input = { name: 'Concurrent receiver', target_url: hook.target_url, events: ['client.created'] };
    const { data: deleting } = await call(hooksPath, 201, 'POST', input);
    const { data: survivor } = await call(hooksPath, 201, 'POST', input);
    await db.query('BEGIN');
    try {
      await db.query('DELETE FROM integrations.webhook_subscription WHERE id=$1', [deleting.id]);
      await call('public/clients', 201, 'POST', { name: 'Concurrent client' }, bearer(writeKey.key));
      const { data: queued } = await call(deliveryPath);
      assert.deepEqual(queued.map(row => row.subscription_id), [survivor.id]);
    } finally {
      await db.query('ROLLBACK');
    }
  });
});
