import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createWedgeScanner, parseScaleReading } from '../dist/shared/hardware.js';

test('scale capture normalizes supported scale frames and units to kg', () => {
  for (const [frame, unit, value, weightKg] of [
    ['12.50kg', 'kg', 12.5, 12.5],
    ['WT: 27.4 lb', 'lb', 27.4, 12.428430938],
    ['27.5 lbs', 'lb', 27.5, 12.473790175],
    ['450 g', 'g', 450, 0.45],
    ['16.0 oz', 'oz', 16, 0.45359237],
    ['S S     12.450 kg\r\n', 'kg', 12.45, 12.45],
    ['ST,GS,+  12.45 kg', 'kg', 12.45, 12.45],
    ['+ 12.45 kg G', 'kg', 12.45, 12.45],
  ]) {
    const reading = parseScaleReading(frame);
    assert.deepEqual({ unit: reading?.unit, value: reading?.value, stable: reading?.stable }, { unit, value, stable: true }, frame);
    assert.ok(Math.abs(reading.weightKg - weightKg) < 1e-9, frame);
  }
  for (const frame of ['', 'US,GS,+ 12.45 kg', 'S D 12.45 kg', 'WT: -1 kg', '0.000 kg', '123', 'junk 12 kg', 'OL']) {
    assert.equal(parseScaleReading(frame), null, frame);
  }
});

test('keyboard wedges require a rapid printable burst and terminator outside editable controls', () => {
  const codes = [];
  const scan = createWedgeScanner(code => codes.push(code));
  let timeStamp = 0;
  function burst(keys, gap, options, typing) {
    timeStamp += 200;
    return keys.map(key => scan({ key, timeStamp: timeStamp += gap, ...options }, typing)).at(-1);
  }
  assert.equal(burst(['Shift', ...'ABC-123', 'Enter'], 10), true);
  assert.equal(burst([...'2345', 'Tab'], 15), true);
  assert.equal(burst([...'2345', 'Enter'], 50), false);
  assert.equal(burst([...'ABC', 'Enter'], 10), false);
  assert.equal(burst([...'ABCD'], 10), false);
  assert.equal(burst(['Enter'], 10), false);
  assert.equal(burst([...'1234', 'Enter'], 10, { ctrlKey: true }), false);
  assert.equal(burst([...'1234', 'Enter'], 10, {}, true), false);
  assert.deepEqual(codes, ['ABC-123', '2345']);
});

test('exact scan lookup scopes patient, appointment and inventory results', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_hardware_' + randomUUID().replaceAll('-', '');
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
  const port = String(Number(process.env.TEST_PORT ?? 3001) + 97);
  const env = { ...process.env, PORT: port, HOST: '127.0.0.1', DATABASE_URL: url.href };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  await db.query(`UPDATE registry.patient SET rabies_tag=' RB-BISCUIT ' WHERE name IN ('Biscuit','Maple');
    INSERT INTO scheduling.appointment_patient (tenant_id,location_id,appointment_id,patient_id)
    SELECT a.tenant_id,a.location_id,a.id,p.id FROM scheduling.appointment a
    JOIN registry.patient p ON p.tenant_id=a.tenant_id AND p.name='Maple'
    WHERE a.reason='Vaccination visit' AND a.status='booked';
    INSERT INTO identity.staff (tenant_id,location_id,name,email,role,password_hash)
    SELECT tenant_id,location_id,'Scan reviewer','accounts@example.test','accounting',password_hash
    FROM identity.staff WHERE email='admin@willowcreek.vet';
    UPDATE billing.catalog_item SET track_stock=true,barcode=' Barcode-AbC-123 ' WHERE code='FLEA';
    UPDATE billing.catalog_item SET track_stock=true WHERE code='DHPP';
    INSERT INTO inventory.lot (tenant_id,catalog_location_id,item_id,lot_number,expires_on)
    SELECT tenant_id,location_id,id,'FLEA-LOT-01',DATE '2030-01-01' FROM billing.catalog_item WHERE code='FLEA';
    INSERT INTO inventory.movement (tenant_id,catalog_location_id,location_id,lot_id,kind,quantity,reason,actor_id)
    SELECT l.tenant_id,l.catalog_location_id,l.catalog_location_id,l.id,'receive',12,'Hardware test',s.id
    FROM inventory.lot l JOIN identity.staff s ON (s.tenant_id,s.location_id)=(l.tenant_id,l.catalog_location_id)
    WHERE l.lot_number='FLEA-LOT-01' AND s.email='admin@willowcreek.vet'`);
  await db.query(`INSERT INTO inventory.lot (tenant_id,catalog_location_id,item_id,lot_number,expires_on)
    SELECT tenant_id,location_id,id,'FLEA-LOT-01',DATE '2031-01-01' FROM billing.catalog_item WHERE code='DHPP'`);

  server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  server.stdout.on('data', chunk => { logs += chunk; });
  server.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
  assert.match(logs, /Nest application successfully started/);

  async function call(path, { cookie, body, status = body ? 201 : 200 } = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(result) + (response.status === 500 ? logs : ''));
    return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async email => (await call('auth/login', { body: { email, password: 'demo1234' }, status: 200 })).cookie;
  const admin = await login('admin@willowcreek.vet');
  const accountant = await login('accounts@example.test');
  const technician = await login('jamie@willowcreek.vet');
  const path = code => 'search/scan?' + new URLSearchParams({ code });
  const scan = async (cookie, code) => (await call(path(code), { cookie })).result;
  const empty = code => ({ code, patients: [], inventory_items: [] });

  await call(path('FLEA'), { status: 401 });
  await call(path('a'.repeat(101)), { cookie: admin, status: 400 });
  for (const code of ['', 'unknown', 'FLE', 'FLEA%', '98514100000000']) assert.deepEqual(await scan(admin, code), empty(code));
  assert.deepEqual(await scan(accountant, '985141000000005'), empty('985141000000005'));
  for (const code of ['FLEA', 'FLEA-LOT-01', 'Barcode-AbC-123']) {
    assert.deepEqual(await scan(accountant, code), empty(code));
  }
  assert.deepEqual(await scan(technician, 'FLEA'), empty('FLEA'));
  const { patients: [patient] } = await scan(admin, ' 985141000000005 ');
  const booked = patient.check_in_appointment;
  assert.equal(patient.name, 'Biscuit');
  assert.equal(booked.status, 'booked');
  assert.equal(booked.reason, 'Vaccination visit');
  assert.equal(booked.primary_patient_name, 'Biscuit');
  assert.equal(booked.is_shared_booking, false);
  assert.ok(booked.starts_at);
  const sharedTag = (await scan(admin, 'rb-biscuit')).patients;
  assert.deepEqual(sharedTag.map(match => [match.name, match.check_in_appointment?.id ?? null]),
    [['Biscuit', booked.id], ['Maple', booked.id]]);
  assert.equal(sharedTag[0].id, patient.id);
  const [secondary] = (await scan(admin, '985141000000001')).patients;
  assert.equal(secondary.name, 'Maple');
  const shared = secondary.check_in_appointment;
  assert.deepEqual(shared, { ...booked, is_shared_booking: true });
  const { result: checkIn } = await call('appointments/' + shared.id + '/status', {
    cookie: admin, body: { status: 'checked_in', version: shared.version }, status: 200,
  });
  assert.equal(checkIn.status, 'checked_in');
  const { rows: [visit] } = await db.query('SELECT patient_id FROM clinical.visit WHERE appointment_id=$1', [shared.id]);
  assert.equal(visit.patient_id, patient.id);
  assert.deepEqual((await scan(admin, 'rb-biscuit')).patients.map(match => match.check_in_appointment), [null, null]);
  const [sku] = (await scan(admin, ' flea ')).inventory_items;
  assert.deepEqual({ ...sku, id: undefined }, {
    id: undefined, code: 'FLEA', name: 'Flea prevention', category: 'Pharmacy', track_stock: true, on_hand: 12, lot: null,
  });
  assert.deepEqual((await scan(admin, ' barcode-abc-123 ')).inventory_items, [sku]);
  const [lot, secondLot] = (await scan(admin, ' flea-lot-01 ')).inventory_items;
  assert.equal(lot.id, sku.id);
  assert.deepEqual({ ...lot.lot, id: undefined }, { id: undefined, lot_number: 'FLEA-LOT-01', expires_on: '2030-01-01', on_hand: 12 });
  assert.equal(secondLot.code, 'DHPP');
  assert.equal(secondLot.lot.expires_on, '2031-01-01');
  assert.equal(secondLot.lot.on_hand, 0);
});
