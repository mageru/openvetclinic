import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { stop } from '../scripts/benchmark-browser.mjs';
import { percentiles } from '../scripts/load-benchmark.mjs';

test('load benchmark percentiles use the nearest rank', () => {
  const samples = Array.from({ length: 200 }, (_, index) => 200 - index);
  assert.deepEqual(percentiles(samples), { p50: 100, p95: 190, p99: 198 });
  assert.deepEqual(percentiles([7]), { p50: 7, p95: 7, p99: 7 });
});

test('optimized search, calendar and board queries keep every match and day boundary', { timeout: 60000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_hot_queries_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let db, server;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 98);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    const origin = 'http://127.0.0.1:' + port + '/api/v1/';
    const login = await fetch(origin + 'auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@willowcreek.vet', password: 'demo1234' }) });
    assert.equal(login.status, 200);
    let cookie = login.headers.get('set-cookie').split(';')[0];
    const get = async path => {
      const response = await fetch(origin + path, { headers: { cookie } });
      assert.equal(response.status, 200, path + '\n' + logs);
      return response.json();
    };

    const scope = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const insert = async (sql, params) => (await db.query(sql, params)).rows[0];
    const client = await insert(`INSERT INTO registry.client (tenant_id,name,email,phone)
      VALUES ($1,'Quillon Vantablack','quill@example.test','+13125550188') RETURNING id`, [scope[0]]);
    const patient = await insert(`INSERT INTO registry.patient (tenant_id,client_id,name,species,rabies_tag)
      VALUES ($1,$2,'Zephyrine','Dog','RT-90871') RETURNING id`, [scope[0], client.id]);
    const provider = await insert(`INSERT INTO identity.staff (tenant_id,location_id,name,email,role)
      VALUES ($1,$2,'Dr. Boundary','boundary@example.test','veterinarian') RETURNING id`, scope);
    const { today, tomorrow } = await insert(`SELECT (now() AT TIME ZONE time_zone)::date::text AS today,
      ((now() AT TIME ZONE time_zone)::date + 1)::text AS tomorrow FROM identity.location WHERE tenant_id=$1 AND id=$2`, scope);
    const book = async (day, time, status, statusDay = day) => (await insert(`
      INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,
        reason,status,status_at)
      SELECT $1,$2,$3,$4,$5,'wellness',($6::date + $7::time) AT TIME ZONE time_zone,
        ($6::date + $7::time + interval '15 minutes') AT TIME ZONE time_zone,'Boundary',$8::scheduling.status,
        ($9::date + time '00:00') AT TIME ZONE time_zone
      FROM identity.location WHERE tenant_id=$1 AND id=$2 RETURNING id`,
    [...scope, client.id, patient.id, provider.id, day, time, status, statusDay])).id;
    const first = await book(today, '00:00', 'booked');
    const last = await book(today, '23:30', 'confirmed');
    const next = await book(tomorrow, '00:00', 'booked');
    const done = await book('2020-03-02', '09:00', 'checked_out', today);
    const stale = await book('2020-03-02', '10:00', 'checked_out');
    const waiting = await book('2020-03-02', '11:00', 'checked_in');

    await t.test('calendar and board ranges follow the clinic day', async () => {
      const ids = async path => (await get(path)).map(row => row.id).filter(id => [first, last, next, done, stale, waiting].includes(id));
      assert.deepEqual(await ids('appointments'), [first, last]);
      assert.deepEqual(await ids('appointments?date=' + tomorrow), [next]);
      assert.deepEqual(await ids('appointments?from=' + today + '&to=' + tomorrow), [first, last, next]);
      assert.deepEqual(await ids('board'), [done, waiting, first, last]);
    });

    await t.test('board keeps the first pass through a repeated midnight', async () => {
      // A POSIX zone whose clocks fall back from 01:00 to 00:00 today, so that midnight happens twice.
      const { day, date } = await insert(`SELECT extract(doy FROM d)::int - 1 AS day, d::text AS date
        FROM (SELECT (now() AT TIME ZONE 'UTC')::date AS d) today`);
      const { time_zone } = await insert('SELECT time_zone FROM identity.location WHERE tenant_id=$1 AND id=$2', scope);
      const setZone = zone => db.query('UPDATE identity.location SET time_zone=$3 WHERE tenant_id=$1 AND id=$2', [...scope, zone]);
      await setZone(`AAA0BBB,${(day + 180) % 365}/2,${day}/1`);
      try {
        const early = await insert(`INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,
            type_id,starts_at,ends_at,reason,status,status_at)
          SELECT $1,$2,$3,$4,$5,'wellness',at,at + interval '15 minutes','Repeated midnight','checked_out',at
          FROM (SELECT ($6::timestamp AT TIME ZONE 'UTC') - interval '30 minutes' AS at) first RETURNING id`,
        [...scope, client.id, patient.id, provider.id, date]);
        assert.ok((await get('board')).some(row => row.id === early.id));
        await db.query('DELETE FROM scheduling.appointment WHERE id=$1', [early.id]);
      } finally {
        await setZone(time_zone);
      }
    });

    const visit = await insert(`INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id)
      VALUES ($1,$2,$3,$4) RETURNING id`, [...scope, done, patient.id]);
    const invoice = await insert(`INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
      VALUES ($1,$2,$3,'USD',4200) RETURNING id, invoice_number::text AS number`, [...scope, visit.id]);

    await t.test('global search matches each indexed field and related owner or pet', async () => {
      for (const q of ['Vantablack', 'quill@', '5550188']) {
        assert.ok((await get('search?q=' + encodeURIComponent(q))).clients.some(row => row.id === client.id), q);
      }
      for (const q of ['Zephyrine', 'rt-90871', 'Vantablack']) {
        assert.ok((await get('search?q=' + encodeURIComponent(q))).pets.some(row => row.id === patient.id), q);
      }
      for (const q of ['Vantablack', 'Zephyrine', invoice.number, invoice.id]) {
        const [match] = (await get('search?q=' + encodeURIComponent(q))).invoices.filter(row => row.id === invoice.id);
        assert.equal(match?.total_minor, '4200', q);
      }
    });

    await t.test('client list matches by contact, pet or invoice number', async () => {
      for (const q of ['Vantablack', 'quill@', 'Zephyr', invoice.number]) {
        assert.ok((await get('clients?q=' + encodeURIComponent(q))).some(row => row.id === client.id), q);
      }
      assert.deepEqual((await get('clients?client=' + client.id)).map(row => row.id), [client.id]);
      assert.deepEqual(await get('clients?q=no-such-record'), []);
    });

    await t.test('billing-only staff search billing contacts and invoices, not pets', async () => {
      const staff = await insert(`INSERT INTO identity.staff (tenant_id,location_id,name,email,role)
        VALUES ($1,$2,'Ledger Only','ledger@example.test','accounting') RETURNING id`, scope);
      const token = randomUUID();
      await db.query(`INSERT INTO identity.session (token_hash,tenant_id,location_id,staff_id,expires_at)
        VALUES ($1,$2,$3,$4,now() + interval '1 hour')`,
      [createHash('sha256').update(token).digest('hex'), ...scope, staff.id]);
      cookie = 'ovc_session=' + token;
      for (const q of ['Vantablack', invoice.number]) {
        assert.ok((await get('clients?q=' + q)).some(row => row.id === client.id), q);
        assert.ok((await get('search?q=' + q)).invoices.some(row => row.id === invoice.id), q);
      }
      assert.deepEqual(await get('clients?q=Zephyrine'), []);
      assert.deepEqual(await get('search?q=Zephyrine'), { clients: [], pets: [], invoices: [] });
    });
  } finally {
    await stop(server);
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
