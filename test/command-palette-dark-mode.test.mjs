import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('staff theme preferences and permission-scoped workspace search', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_search_' + randomUUID().replaceAll('-', '');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server, db;
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit');
      server.kill();
      await exit;
    }
    await db?.end();
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName);
    await adminDb.end();
  });
  await adminDb.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = String(Number(process.env.TEST_PORT ?? 3001) + 16);
  const env = { ...process.env, PORT: port, HOST: '127.0.0.1', DATABASE_URL: url.href };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  await db.query(`INSERT INTO identity.staff (tenant_id,location_id,name,email,role,password_hash)
    SELECT tenant_id,location_id,'Billing reviewer','accounts@example.test','accounting',password_hash
    FROM identity.staff WHERE email='admin@willowcreek.vet'`);
  await db.query(`UPDATE registry.client SET tags=ARRAY['wellness-member'] WHERE name='Olivia Bennett'`);
  await db.query(`UPDATE registry.patient SET rabies_tag='RB-MAPLE-702' WHERE name='Maple'`);
  const { rows: [invoice] } = await db.query(`INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
    SELECT v.tenant_id,v.location_id,v.id,'USD',4500 FROM clinical.visit v
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    WHERE a.status='ready_for_checkout' RETURNING id,invoice_number`);

  server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  server.stdout.on('data', chunk => { logs += chunk; });
  server.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
  assert.match(logs, /Nest application successfully started/);

  const call = async (path, { cookie, method = 'GET', body, status = 200 } = {}) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}${response.status === 500 ? logs : ''}`);
    return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const login = async email => call('auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  const admin = await login('admin@willowcreek.vet');
  const tech = await login('jamie@willowcreek.vet');
  const accountant = await login('accounts@example.test');
  const me = async staff => (await call('auth/me', staff)).result.user;
  const update = (staff, body, status) => call('auth/preferences', { cookie: staff?.cookie, method: 'PATCH', body, status });
  const search = async (staff, q) => (await call('search?' + new URLSearchParams({ q }), staff)).result;
  const registry = async (staff, query) => (await call('clients?' + new URLSearchParams(query), staff)).result;

  await t.test('theme defaults, validation, persistence across login and staff isolation', async () => {
    assert.equal(admin.result.user.themePreference, 'light');
    assert.equal((await me(tech)).themePreference, 'light');
    await update(null, { themePreference: 'dark' }, 401);
    await update(admin, { themePreference: 'midnight' }, 400);
    await update(admin, { themePreference: 'dark', staffId: tech.result.user.id }, 400);
    assert.equal((await me(admin)).themePreference, 'light');
    assert.deepEqual((await update(admin, { themePreference: 'dark' })).result, { themePreference: 'dark' });
    assert.equal((await me(admin)).themePreference, 'dark');
    assert.equal((await login('admin@willowcreek.vet')).result.user.themePreference, 'dark');
    assert.equal((await me(tech)).themePreference, 'light');
    await update(admin, { themePreference: 'light' });
    assert.equal((await me(admin)).themePreference, 'light');
  });

  await t.test('search matches records, limits contact-only staff and protects invoices', async () => {
    const empty = { clients: [], pets: [], invoices: [] };
    await call('search?q=Olivia', { status: 401 });
    await call('search?q=' + 'a'.repeat(101), { cookie: admin.cookie, status: 400 });
    assert.deepEqual((await call('search', admin)).result, empty);
    assert.deepEqual(await search(admin, '  '), empty);
    assert.deepEqual(await search(admin, '%_'), empty);
    for (const term of ['Benn', '555-0101', 'olivia@example.test', 'wellness-member']) {
      assert.equal((await search(admin, term)).clients[0].name, 'Olivia Bennett');
    }
    for (const term of ['Mapl', '985141000000001', 'RB-MAPLE-702', 'Bennett']) {
      assert.deepEqual((await search(admin, term)).pets.map(pet => [pet.name, pet.microchip]), [['Maple', '985141000000001']]);
    }
    const number = '#' + invoice.invoice_number;
    for (const term of [number, invoice.invoice_number, invoice.id, 'Sofia Patel', 'Juniper']) {
      assert.deepEqual((await search(admin, term)).invoices.map(row => [row.id, row.total_minor, row.status, row.pet_name]),
        [[invoice.id, '4500', 'unpaid', 'Juniper']]);
    }
    assert.deepEqual((await search(admin, '9999999999999999999')).invoices, []);
    assert.deepEqual((await search(tech, number)).invoices, []);
    assert.deepEqual(await search(accountant, 'Juniper'), empty);
    assert.deepEqual(await search(accountant, '985141000000001'), empty);
    assert.deepEqual(await search(accountant, 'wellness-member'), empty);
    assert.equal((await search(accountant, 'Bennett')).clients[0].name, 'Olivia Bennett');
    assert.deepEqual((await search(accountant, number)).invoices.map(row => [row.id, row.pet_name]), [[invoice.id, null]]);
    assert.deepEqual((await registry(admin, { q: number })).map(client => client.name), ['Sofia Patel']);
    assert.deepEqual((await registry(accountant, { q: number })).map(client => [client.name, client.patients]), [['Sofia Patel', []]]);
    assert.deepEqual(await registry(tech, { q: number }), []);
    const [client] = (await search(admin, 'Bennett')).clients;
    assert.deepEqual((await registry(admin, { client: client.id })).map(row => row.id), [client.id]);
    await call('clients?client=not-a-uuid', { cookie: admin.cookie, status: 400 });
  });

  await t.test('registry ranks an exact invoice match above more than 100 phone matches', async () => {
    await db.query(`INSERT INTO registry.client (tenant_id,name,phone)
      SELECT tenant_id, 'Aaa phone match ' || n, $1
      FROM registry.client CROSS JOIN generate_series(1, 105) n WHERE name='Sofia Patel'`, [invoice.invoice_number]);
    for (const staff of [admin, accountant]) {
      const matches = await registry(staff, { q: invoice.invoice_number });
      assert.equal(matches.length, 100);
      assert.equal(matches[0].name, 'Sofia Patel');
      assert.match(matches[1].name, /^Aaa phone match /);
    }
    assert.match((await registry(tech, { q: invoice.invoice_number }))[0].name, /^Aaa phone match /);
  });
});
