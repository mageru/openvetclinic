import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { generateTotpCode } from '../dist/server/totp.js';

const clientId = 'staff-client';
const clientSecret = 'oidc-integration-secret';
const sha256 = value => createHash('sha256').update(value);
const jwtPart = part => Buffer.from(JSON.stringify(part)).toString('base64url');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function mockProvider(t) {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const alternate = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const authorizations = new Map();
  let next = {}, issuer, tokenCalls = 0;
  const app = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    function json(value, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    }
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        return json({
          issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks.json', token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
          code_challenge_methods_supported: ['S256'],
        });
      case '/jwks.json':
        return json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] });
      case '/authorize': {
        const params = Object.fromEntries(url.searchParams);
        if (params.client_id !== clientId || params.code_challenge_method !== 'S256' || params.response_type !== 'code' ||
          !params.state || !params.nonce || !params.code_challenge) return json({ error: 'invalid_request' }, 400);
        const code = randomBytes(16).toString('hex');
        authorizations.set(code, { params, next });
        const callback = new URL(params.redirect_uri);
        callback.searchParams.set('state', params.state);
        callback.searchParams.set('code', code);
        callback.searchParams.set('iss', issuer);
        return res.writeHead(302, { location: callback.href }).end();
      }
      case '/token': {
        tokenCalls++;
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        const authorization = authorizations.get(form.get('code'));
        if (!authorization) return json({ error: 'invalid_grant' }, 400);
        const { params, next } = authorization;
        if (next.postOnly && req.headers.authorization) return json({ error: 'invalid_client' }, next.postOnly);
        const validClient = next.postOnly ? !req.headers.authorization && form.get('client_id') === clientId &&
          form.get('client_secret') === clientSecret : next.publicClient ? form.get('client_id') === clientId :
          req.headers.authorization === 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
        if (form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== params.redirect_uri ||
          sha256(form.get('code_verifier') ?? '').digest('base64url') !== params.code_challenge || !validClient) {
          return json({ error: 'invalid_client_or_verifier' }, 400);
        }
        authorizations.delete(form.get('code'));
        const now = Math.floor(Date.now() / 1000);
        const payload = {
          iss: issuer, aud: clientId, exp: now + 300, iat: now, nonce: params.nonce,
          sub: 'jamie-oidc', email: 'JAMIE@WILLOWCREEK.VET', email_verified: true, ...next.claims,
        };
        const unsigned = jwtPart({ alg: 'RS256', kid: 'test-key' }) + '.' + jwtPart(payload);
        const signature = sign('sha256', Buffer.from(unsigned), next.badSignature ? alternate.privateKey : keys.privateKey);
        return json({ id_token: unsigned + '.' + signature.toString('base64url') });
      }
      default: return json({ error: 'not_found' }, 404);
    }
  });
  issuer = 'http://127.0.0.1:' + await listen(app);
  t.after(() => new Promise(resolve => app.close(resolve)));
  return { issuer, plan: options => { next = options; }, tokenCalls: () => tokenCalls };
}

test('optional staff OIDC sign-on', { timeout: 45_000 }, async t => {
  const provider = await mockProvider(t);
  const portFinder = createServer();
  const port = await listen(portFinder);
  await new Promise(resolve => portFinder.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const database = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const maintenance = new pg.Client({ connectionString: database.href });
  const dbName = 'ovc_oidc_' + randomBytes(8).toString('hex');
  await maintenance.connect();
  let db, app, logs = '';
  t.after(async () => {
    if (app?.exitCode === null && app?.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    await db?.end();
    await maintenance.query('DROP DATABASE IF EXISTS ' + dbName);
    await maintenance.end();
  });
  await maintenance.query('CREATE DATABASE ' + dbName);
  database.pathname = '/' + dbName;
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: database.href,
    OIDC_CALLBACK_ORIGIN: origin, OIDC_ENCRYPTION_KEY: 'oidc-integration-key', MFA_ENCRYPTION_KEY: 'mfa-oidc-integration-key' };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: database.href });
  await db.connect();
  app = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [app.stdout, app.stderr]) stream.on('data', chunk => { logs += chunk; });
  let ready = false;
  for (let i = 0; i < 150 && app.exitCode === null; i++) {
    if (logs.includes('Nest application successfully started') &&
      await fetch(origin, { method: 'HEAD' }).then(() => true, () => false)) { ready = true; break; }
    await delay(50);
  }
  assert(ready, 'Test server did not start:\n' + logs);

  async function request(path, { cookie, method = 'GET', body, status = 200 } = {}) {
    const url = new URL(path.startsWith('/') || path.startsWith('http:') ? path : '/api/v1/' + path, origin);
    const res = await fetch(url, { method, redirect: 'manual', headers: {
      ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    assert.equal(res.status, status, method + ' ' + url.pathname + ': ' + JSON.stringify(data) + (res.status === 500 ? logs : ''));
    return { headers: res.headers, data, cookie: res.headers.getSetCookie().find(value => value.startsWith('ovc_session='))?.split(';')[0] };
  }
  const login = name => request('auth/login', {
    method: 'POST', body: { email: name + '@willowcreek.vet', password: 'demo1234' },
  });
  const settings = { enabled: true, issuer_url: provider.issuer, provider_name: 'Clinic SSO', client_id: clientId,
    scopes: 'openid email profile', auto_link_by_email: true };
  let admin, staffId, mayaId;
  const save = (body = {}, status = 200, cookie = admin) => request('admin/oidc', {
    method: 'PUT', cookie, status, body: { ...settings, ...body },
  });

  await t.test('fallback works with no configuration or provider, including password plus TOTP', async () => {
    assert.deepEqual((await request('auth/oidc/status')).data, { enabled: false });
    assert.equal((await request('auth/oidc/start', { status: 302 })).headers.get('location'), '/?sso_error=signin');
    admin = (await login('admin')).cookie;
    staffId = (await login('jamie')).data.user.id;
    const maya = await login('maya');
    mayaId = maya.data.user.id;
    const { data: { secret } } = await request('auth/mfa/enroll/start', { method: 'POST', cookie: maya.cookie, body: {} });
    await request('auth/mfa/enroll/confirm', { method: 'POST', cookie: maya.cookie, body: { code: generateTotpCode(secret) } });
    await db.query('UPDATE identity.staff SET mfa_last_step=NULL WHERE id=$1', [mayaId]);
    const { data, cookie } = await login('maya');
    assert.equal(cookie, undefined);
    assert.equal(data.mfa_required, true);
    const verified = await request('auth/mfa/verify', {
      method: 'POST', body: { challenge_token: data.challenge_token, code: generateTotpCode(secret) },
    });
    assert.ok(verified.cookie);
    await db.query('UPDATE identity.staff SET mfa_enabled=false,mfa_secret=NULL WHERE id=$1', [mayaId]);
  });

  await t.test('admin config, discovery, permissions and secret redaction', async () => {
    const path = 'admin/oidc';
    await request(path, { status: 401 });
    await request(path, { cookie: (await login('jamie')).cookie, status: 403 });
    await save({}, 403, (await login('manager')).cookie);
    const defaults = (await request(path, { cookie: admin })).data;
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.has_client_secret, false);
    assert.deepEqual(defaults.links, []);
    assert.equal(defaults.callback_url, origin + '/api/v1/auth/oidc/callback');
    await save({ issuer_url: 'http://example.com' }, 400);
    await save({ scopes: 'email profile' }, 400);
    const { data } = await save({ client_secret: clientSecret });
    assert.equal(data.has_client_secret, true);
    assert(!JSON.stringify(data).includes(clientSecret));
    assert(!('client_secret_encrypted' in data));
    const { rows: [row] } = await db.query('SELECT client_secret_encrypted FROM identity.oidc_provider');
    assert.match(row.client_secret_encrypted, /^enc:v1:/);
    assert(!row.client_secret_encrypted.includes(clientSecret));
    assert.equal((await save({ client_secret: '   ' })).data.has_client_secret, true);
    assert.equal((await save()).data.has_client_secret, true);
    const metadata = await request(path + '/test', { method: 'POST', cookie: admin, body: {} });
    assert.equal(metadata.data.jwks_uri, provider.issuer + '/jwks.json');
    await request(path + '/test', { method: 'POST', cookie: admin, body: { issuer_url: provider.issuer + '/missing' }, status: 400 });
    assert.deepEqual((await request('auth/oidc/status')).data, { enabled: true, provider_name: 'Clinic SSO' });
  });

  async function authorize(options = {}) {
    provider.plan(options);
    const { headers } = await request('auth/oidc/start', { status: 302 });
    const authUrl = new URL(headers.get('location'));
    assert.equal(authUrl.origin, provider.issuer);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const cookie = headers.getSetCookie()[0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    const stateCookie = cookie.split(';')[0];
    assert.equal(stateCookie, 'ovc_oidc_state=' + sha256(authUrl.searchParams.get('state')).digest('hex'));
    const redirect = await request(authUrl.href, { status: 302 });
    return { callbackUrl: redirect.headers.get('location'), stateCookie };
  }

  async function complete(attempt, expected = '/?sso_login=1') {
    const result = await request(attempt.callbackUrl, { cookie: attempt.stateCookie, status: 302 });
    assert.equal(result.headers.get('location'), expected);
    assert(result.headers.getSetCookie().some(value => value.startsWith('ovc_oidc_state=;')));
    if (expected !== '/?sso_login=1') assert.equal(result.cookie, undefined);
    return result.cookie;
  }

  await t.test('start redirects to the callback origin before setting a cookie or creating authorization state', async () => {
    const startPath = '/api/v1/auth/oidc/start';
    const before = (await db.query('SELECT count(*) FROM identity.oidc_auth_state')).rows[0].count;
    const alternateHost = origin.replace('127.0.0.1', 'localhost');
    const redirect = await request(alternateHost + startPath, { status: 302 });
    assert.equal(redirect.headers.get('location'), origin + startPath + '?canonical=1');
    assert.deepEqual(redirect.headers.getSetCookie(), []);
    assert.equal((await db.query('SELECT count(*) FROM identity.oidc_auth_state')).rows[0].count, before);
    const canonical = await request(redirect.headers.get('location'), { status: 302 });
    assert.equal(new URL(canonical.headers.get('location')).origin, provider.issuer);
    assert(canonical.headers.getSetCookie().some(value => value.startsWith('ovc_oidc_state=')));
    const rewritten = await request(alternateHost + startPath + '?canonical=1', { status: 302 });
    const authorization = new URL(rewritten.headers.get('location'));
    assert.equal(authorization.origin, provider.issuer);
    assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/api/v1/auth/oidc/callback');
    assert(rewritten.headers.getSetCookie().some(value => value.startsWith('ovc_oidc_state=')));
  });

  await t.test('PKCE login auto-links a verified email and subsequently uses subject', async () => {
    const attempt = await authorize();
    const cookie = await complete(attempt);
    assert.equal((await request('auth/me', { cookie })).data.user.id, staffId);
    const { rows: [state] } = await db.query('SELECT used_at,code_verifier FROM identity.oidc_auth_state WHERE state_hash=$1',
      [attempt.stateCookie.split('=')[1]]);
    assert(state.used_at);
    assert.equal(state.code_verifier, '');
    const { data: { links } } = await request('admin/oidc', { cookie: admin });
    assert.equal(links[0].staff_id, staffId);
    assert.equal(links[0].subject, 'jamie-oidc');
    assert.ok(links[0].last_login_at);
    const repeat = await complete(await authorize({ claims: { email: undefined, email_verified: undefined } }));
    assert.equal((await request('auth/me', { cookie: repeat })).data.user.id, staffId);
    const calls = provider.tokenCalls();
    await complete(attempt, '/?sso_error=signin');
    assert.equal(provider.tokenCalls(), calls);
  });

  await t.test('enrolled staff complete local MFA unless a signed ID token asserts MFA', async () => {
    const cookie = await complete(await authorize());
    const { data: { secret } } = await request('auth/mfa/enroll/start', { method: 'POST', cookie, body: {} });
    await request('auth/mfa/enroll/confirm', { method: 'POST', cookie, body: { code: generateTotpCode(secret) } });
    await db.query('UPDATE identity.staff SET mfa_last_step=NULL WHERE id=$1', [staffId]);

    const attempt = await authorize();
    const challenged = await request(attempt.callbackUrl, { cookie: attempt.stateCookie, status: 302 });
    assert.equal(challenged.cookie, undefined);
    assert(challenged.headers.getSetCookie().some(value => value.startsWith('ovc_oidc_state=;')));
    assert.equal(challenged.headers.get('location'), '/?sso_mfa=1');
    const mfaCookie = challenged.headers.getSetCookie().find(value => value.startsWith('ovc_oidc_mfa='));
    assert.match(mfaCookie, /^ovc_oidc_mfa=[A-Za-z0-9_-]{43};/);
    for (const attribute of ['Path=/api/v1/auth', 'Max-Age=300', 'HttpOnly', 'SameSite=Lax']) assert(mfaCookie.includes(attribute));
    const verifyMfa = (code, status) => request('auth/mfa/verify', { method: 'POST', cookie: mfaCookie.split(';')[0], body: { code }, status });
    await request('auth/mfa/verify', { method: 'POST', body: { code: generateTotpCode(secret) }, status: 400 });
    assert.equal((await verifyMfa('not-a-code', 401)).cookie, undefined);
    const verified = await verifyMfa(generateTotpCode(secret), 200);
    assert.equal(verified.data.user.id, staffId);
    assert(verified.cookie);
    assert(verified.headers.getSetCookie().some(value => value.startsWith('ovc_oidc_mfa=;') && value.includes('Path=/api/v1/auth')));
    await verifyMfa(generateTotpCode(secret), 401);
    assert.equal((await db.query("SELECT 1 FROM audit.event WHERE action='auth.oidc_mfa_challenge' AND subject_id=$1", [staffId])).rowCount, 1);

    const direct = await complete(await authorize({ claims: { amr: ['pwd', 'mfa'] } }));
    assert.equal((await request('auth/me', { cookie: direct })).data.user.id, staffId);

    const pendingAttempt = await authorize();
    const pendingResponse = await request(pendingAttempt.callbackUrl, { cookie: pendingAttempt.stateCookie, status: 302 });
    const pendingMfaCookie = pendingResponse.headers.getSetCookie().find(value => value.startsWith('ovc_oidc_mfa=')).split(';')[0];
    await request('admin/staff/' + staffId + '/oidc-link', { method: 'DELETE', cookie: admin, body: {} });
    assert.equal((await db.query('SELECT 1 FROM identity.staff_mfa_challenge WHERE staff_id=$1', [staffId])).rowCount, 0);
    const revoked = await request('auth/mfa/verify', {
      method: 'POST', cookie: pendingMfaCookie, body: { code: generateTotpCode(secret) }, status: 401,
    });
    assert.equal(revoked.cookie, undefined);

    await request('admin/staff/' + staffId + '/mfa/reset', { method: 'POST', cookie: admin, body: {} });
  });

  await t.test('a confidential client registered for POST retries once after Basic is rejected', async () => {
    for (const postOnly of [400, 401]) {
      const calls = provider.tokenCalls();
      const cookie = await complete(await authorize({ postOnly }));
      assert.equal(provider.tokenCalls(), calls + 2);
      assert.equal((await request('auth/me', { cookie })).data.user.id, staffId);
    }
    const calls = provider.tokenCalls();
    await complete(await authorize({ postOnly: 500 }), '/?sso_error=signin');
    assert.equal(provider.tokenCalls(), calls + 1);
  });

  await t.test('missing or invalid state; nonce, signature and claim failures', async () => {
    const attempt = await authorize();
    const calls = provider.tokenCalls();
    await complete({ ...attempt, stateCookie: undefined }, '/?sso_error=signin');
    const invalidState = new URL(attempt.callbackUrl);
    invalidState.searchParams.set('state', 'A'.repeat(43));
    await complete({ ...attempt, callbackUrl: invalidState.href }, '/?sso_error=signin');
    assert.equal(provider.tokenCalls(), calls);
    for (const options of [
      { claims: { nonce: 'bad-nonce' } }, { badSignature: true }, { claims: { aud: 'different-client' } },
      { claims: { iss: 'https://different.example.org' } }, { claims: { exp: 1 } },
      { claims: { iat: Math.floor(Date.now() / 1000) + 120 } },
    ]) await complete(await authorize(options), '/?sso_error=signin');
  });

  await t.test('inactive, unverified and unlinked staff are denied; manual assignments are scoped and audited', async () => {
    await db.query('UPDATE identity.staff SET active=false WHERE id=$1', [staffId]);
    await complete(await authorize(), '/?sso_error=account');
    await db.query('UPDATE identity.staff SET active=true WHERE id=$1', [staffId]);
    for (const email_verified of [false, undefined]) {
      await complete(await authorize({ claims: { sub: 'maya-oidc', email: 'maya@willowcreek.vet', email_verified } }), '/?sso_error=account');
    }
    const stale = await authorize();
    await save({ auto_link_by_email: false });
    await complete(stale, '/?sso_error=signin');
    const maya = { claims: { sub: 'maya-oidc', email: 'maya@willowcreek.vet' } };
    await complete(await authorize(maya), '/?sso_error=account');
    const url = 'admin/staff/' + mayaId + '/oidc-link';
    await request(url, { method: 'PUT', cookie: admin, body: { subject: 'jamie-oidc' }, status: 409 });
    const { data: linked } = await request(url, { method: 'PUT', cookie: admin, body: { subject: 'maya-oidc' } });
    assert.equal(linked.staff_id, mayaId);
    const cookie = await complete(await authorize(maya));
    assert.equal((await request('auth/me', { cookie })).data.user.id, mayaId);
    await request(url, { method: 'DELETE', cookie: admin, body: {} });
    await request(url, { method: 'DELETE', cookie: admin, body: {}, status: 404 });
    await complete(await authorize(maya), '/?sso_error=account');
    assert.equal((await save({ clear_client_secret: true })).data.has_client_secret, false);
    const publicLogin = await complete(await authorize({ publicClient: true }));
    assert.equal((await request('auth/me', { cookie: publicLogin })).data.user.id, staffId);
    await save({ enabled: false });
    assert.deepEqual((await request('auth/oidc/status')).data, { enabled: false });
    assert.ok((await login('admin')).cookie);
    const { rows } = await db.query("SELECT action,outcome,metadata FROM audit.event WHERE action LIKE '%.oidc%'");
    for (const action of ['admin.oidc_config_updated', 'admin.oidc_identity_linked', 'admin.oidc_identity_unlinked',
      'auth.oidc_identity_linked', 'auth.oidc_login', 'auth.oidc_login_failed']) {
      assert(rows.some(row => row.action === action && row.outcome === (action.endsWith('failed') ? 'failure' : 'success')), action);
    }
    assert(!JSON.stringify(rows).includes(clientSecret));
  });
});
