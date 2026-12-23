import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { amountText, rectalTemperature } from '../dist/shared/medication.js';

test('ISMP amount notation and species-specific vital references', () => {
  assert.equal(amountText('.500', 'mg'), '0.5 mg');
  assert.equal(amountText('5.000000', 'mL'), '5 mL');
  assert.equal(amountText('000.5000', 'mg'), '0.5 mg');
  assert.equal(amountText('0.100010', 'mg'), '0.10001 mg');
  assert.deepEqual(rectalTemperature('Canine'), [37.5, 39.2]);
  assert.deepEqual(rectalTemperature('Cat'), [38.1, 39.2]);
  assert.equal(rectalTemperature('Snake'), undefined);
});

test('issuing prescriptions, dose checks and witnessed controlled drug ledger', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_rx_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = Number(process.env.TEST_PORT ?? '3001') + 12;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    const request = (path, cookie, method = 'GET', body) => fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    async function login(name) {
      const response = await request('auth/login', '', 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const [vet, tech, reception] = await Promise.all(['maya', 'jamie', 'avery'].map(login));
    async function json(path, status = 200, method = 'GET', body, cookie = vet) {
      const response = await request(path, cookie, method, body);
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return data;
    }
    const { today } = await json('clinic');
    const { rows: [dog] } = await db.query("SELECT id FROM registry.patient WHERE species='Dog' ORDER BY id LIMIT 1");
    const { rows: [cat] } = await db.query("SELECT id FROM registry.patient WHERE species='Cat' ORDER BY id LIMIT 1");
    const patientPath = id => 'patients/' + id;
    const rxPath = id => patientPath(id) + '/prescriptions';
    const calculate = (id, input) => json(rxPath(id) + '/calculate', 201, 'POST', input, tech);
    const base = { drug: 'Baytril', ingredients: 'enrofloxacin', route: 'By mouth', frequency: 'Every 24 hours' };
    const dosage = { ...base, weight_kg: '4.00', rate_mg_kg: '7.500' };
    const rx = { ...base, strength: '22.700000', strength_unit: 'mg/tablet', dose: '.500', dose_unit: 'tablets',
      duration_days: 3, quantity: '2.000000', quantity_unit: 'tablets', refills: 0, review_warnings: true };

    await t.test('species-specific ranges, contraindications and free-text chart allergy blocks', async () => {
      const result = await calculate(dog.id, dosage);
      assert.equal(result.dose_mg, '30');
      assert.deepEqual([result.range.min, result.range.max], [5, 20]);
      assert.match((await calculate(dog.id, { ...dosage, rate_mg_kg: '4' })).warnings.join(), /Below/);
      assert.match((await calculate(dog.id, { ...dosage, rate_mg_kg: '21' })).warnings.join(), /Above/);
      const feline = await calculate(cat.id, dosage);
      assert.equal(feline.dose_mg, null);
      assert.equal(feline.range.max, 5);
      assert.match(feline.blocks.join(), /feline maximum/);
      assert.match((await json(rxPath(cat.id), 409, 'POST',
        { ...rx, dose: '1', weight_kg: '4', frequency: 'Every 12 hours' })).message, /feline maximum/);
      assert.match((await json(rxPath(cat.id), 409, 'POST', { ...rx, dose: '1' })).message, /weight and a dose convertible to mg/);
      assert.match((await json(rxPath(cat.id), 409, 'POST',
        { ...rx, weight_kg: '4', dose_unit: 'drops' })).message, /weight and a dose convertible to mg/);
      const unsafe = await calculate(cat.id, { ...dosage, drug: 'K9 Advantix', ingredients: 'permethrin, imidacloprid' });
      assert.match(unsafe.blocks.join(), /contraindicated/);
      assert.match((await calculate(dog.id, { ...dosage, ingredients: 'enrofloxacin, xylitol' })).blocks.join(), /Xylitol/);
      const allergy = await json(patientPath(dog.id) + '/chart/entries', 201, 'POST', {
        kind: 'allergy', title: 'Fluoroquinolones', detail: 'Prior reaction to enrofloxacin.', occurred_on: today,
      }, tech);
      const blocked = await calculate(dog.id, dosage);
      assert.equal(blocked.dose_mg, null);
      assert.match(blocked.blocks.join(), /Active chart allergy: Fluoroquinolones/);
      assert.match((await json(rxPath(dog.id), 409, 'POST', rx)).message, /Active chart allergy/);
      await json(patientPath(dog.id) + '/chart/entries/' + allergy.id + '/resolve', 200, 'PATCH', {});
      assert.equal((await calculate(dog.id, dosage)).dose_mg, '30');
      const noRange = await calculate(dog.id, { ...dosage, drug: 'Custom drug', ingredients: 'Custom compound',
        weight_kg: '.001', rate_mg_kg: '.001' });
      assert.equal(noRange.dose_mg, '0.000001');
      assert.match(noRange.warnings.join(), /No verified dose range/);
    });

    await t.test('feline enrofloxacin percentage w/v is converted to mg before checking the daily limit', async () => {
      const liquid = { ...rx, strength: '2.27', strength_unit: '%', dose: '1', dose_unit: 'mL',
        weight_kg: '4.54', quantity: '2', quantity_unit: 'mL' };
      await json(rxPath(cat.id), 201, 'POST', liquid);
      assert.match((await json(rxPath(cat.id), 409, 'POST', { ...liquid, dose: '1.01' })).message, /feline maximum/);
      assert.match((await json(rxPath(cat.id), 409, 'POST', { ...liquid, dose_unit: 'drops' })).message,
        /weight and a dose convertible to mg/);
    });

    await t.test('hyphenated NSAID allergy blocks a recognized drug class member', async () => {
      await json(patientPath(dog.id) + '/chart/entries', 201, 'POST', {
        kind: 'allergy', title: 'Non-steroidal anti-inflammatory drugs', occurred_on: today,
      }, tech);
      const carprofen = { ...dosage, drug: 'Rimadyl', ingredients: 'carprofen', rate_mg_kg: '4.4' };
      const result = await calculate(dog.id, carprofen);
      assert.equal(result.dose_mg, null);
      assert.match(result.blocks.join(), /Active chart allergy: Non-steroidal anti-inflammatory drugs/);
      assert.match((await json(rxPath(dog.id), 409, 'POST', { ...rx, drug: 'Rimadyl', ingredients: 'carprofen' })).message,
        /Active chart allergy: Non-steroidal anti-inflammatory drugs/);
    });

    let issued;
    await t.test('signing permission, signed patient timeline and printable normalized PDF label', async () => {
      await json(rxPath(dog.id), 403, 'POST', rx, tech);
      await json(rxPath(dog.id), 403, 'GET', undefined, reception);
      await json(rxPath(dog.id), 400, 'POST', { ...rx, review_warnings: false });
      const payload = { ...rx, drug: 'hydromorphone', ingredients: 'hydromorphone', strength: '2.000000', strength_unit: 'mg/mL',
        dose_unit: 'mL', quantity_unit: 'mL' };
      issued = await json(rxPath(dog.id), 201, 'POST', payload);
      const [recorded] = await json(rxPath(dog.id));
      assert.equal(recorded.prescriber_name, 'Dr. Maya Chen');
      assert.equal(recorded.id, issued.id);
      const timeline = await json(patientPath(dog.id) + '/chart/timeline?kind=prescription');
      assert.equal(timeline[0].id, issued.id);
      const label = '/' + issued.id + '/label.pdf';
      await json(rxPath(cat.id) + label, 404);
      const response = await request(rxPath(dog.id) + label, tech);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      const pdf = Buffer.from(await response.arrayBuffer()).toString('ascii');
      assert.match(pdf, /\(Give 0\.5 mL/);
      assert.match(pdf, /\(Strength: 2 mg\/mL\)/);
      assert.match(pdf, /\(Quantity: 2 mL\)/);
    });

    await t.test('staged entries, distinct witness, exact balance, discrepancy and inspection export', async () => {
      const path = 'controlled-drugs';
      const payload = { bottle_code: 'B-001', drug: 'Hydromorphone', strength: '2', strength_unit: 'mg/mL', schedule: 'II',
        lot: 'LOT-01', unit: 'mL', opening_quantity: '10.000', received_on: today,
        supplier_name: 'Test Pharmacy', supplier_address: 'Example supplier address', supplier_registration: 'TEST SUPPLIER',
        receipt_reference: 'RCPT-1', registrant_name: 'Example Clinic', registrant_address: 'Example clinic address', registrant_number: 'TEST REGISTRANT' };
      await json(path, 403, 'POST', payload, tech);
      const { id: bottle } = await json(path, 201, 'POST', payload);
      const refillable = { ...rx, drug: payload.drug, ingredients: 'hydromorphone', strength: payload.strength,
        strength_unit: payload.strength_unit, dose_unit: 'mL', quantity_unit: 'mL', refills: 1 };
      assert.match((await json(rxPath(dog.id), 400, 'POST', refillable)).message, /Schedule II prescriptions cannot authorize refills/);
      assert.match((await json(rxPath(dog.id), 400, 'POST', { ...refillable, drug: 'Unstocked product', schedule: 'II' })).message,
        /Schedule II prescriptions cannot authorize refills/);
      const bottlePath = path + '/' + bottle;
      const ledger = bottlePath + '/entries';
      const movement = (body, status = 201) => json(ledger, status, 'POST', body, tech);
      const witness = (entry, status = 201, cookie = vet) => json(ledger + '/' + entry.id + '/witness', status, 'POST', {}, cookie);
      const bottleInfo = async () => (await json(path)).find(row => row.id === bottle);
      assert.equal((await json(bottlePath + '/prescriptions', 200, 'GET', undefined, tech))[0].id, issued.id);
      const dispense = { kind: 'dispense', amount: '1.200', reference: 'RX-123', client_address: 'Example client address', prescription_id: issued.id };
      await movement({ ...dispense, client_address: '' }, 400);
      await movement({ ...dispense, amount: '2.1' }, 400);
      const pending = await movement(dispense);
      assert.equal((await bottleInfo()).balance, '10.000000');
      assert.equal((await bottleInfo()).pending, true);
      assert.equal((await json(ledger))[0].witnessed_at, null);
      await witness(pending, 403, tech);
      await witness(pending, 403, reception);
      await movement({ kind: 'waste', amount: '.100', reference: 'Spillage' }, 409);
      await witness(pending);
      await witness(pending, 409);
      assert.equal((await bottleInfo()).balance, '8.800000');
      await assert.rejects(db.query('UPDATE clinical.controlled_entry SET reference=$2 WHERE id=$1', [pending.id, 'altered']), /only be witnessed or cancelled once/);
      const waste = await movement({ kind: 'waste', amount: '.100', reference: 'Spillage' });
      await witness(waste);
      assert.equal((await bottleInfo()).balance, '8.700000');
      await movement({ kind: 'waste', amount: '9', reference: 'Impossible amount' }, 400);
      await witness(await movement({ kind: 'count', amount: '8.65', reference: 'End of shift count' }));
      assert.equal((await bottleInfo()).discrepancy, true);
      assert.equal((await bottleInfo()).balance, '8.700000');
      await witness(await movement({ kind: 'count', amount: '8.7', reference: 'Verified recount' }));
      assert.equal((await bottleInfo()).discrepancy, false);
      const report = await request(bottlePath + '/report.csv', vet);
      const csv = await report.text();
      assert.equal(report.status, 200);
      assert.match(csv, /"Receipt","Received"/);
      assert.match(csv, /"dispense","Witnessed".*"1.2 mL".*"8.8 mL".*"Example client address".*"Dr. Maya Chen"/);
      assert.match(csv, /"waste","Witnessed".*"0.1 mL".*"8.7 mL"/);
      assert.match(csv, /"count","Witnessed".*"8.65 mL".*"Yes"/);
      await json(bottlePath + '/report.csv', 403, 'GET', undefined, tech);
    });
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
