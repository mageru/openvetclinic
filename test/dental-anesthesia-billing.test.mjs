import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { teethFor } from '../dist/shared/dental-anesthesia.js';

test('adult Modified Triadan maps contain the correct species-specific teeth', () => {
  const numbers = species => teethFor(species).map(tooth => tooth.number);
  assert.equal(new Set(numbers('canine')).size, 42);
  assert.equal(new Set(numbers('feline')).size, 30);
  assert.equal(numbers('canine').includes(105), true);
  assert.equal(numbers('feline').includes(105), false);
  assert.equal(numbers('feline').includes(306), false);
  assert.equal(numbers('feline').includes(307), true);
  assert.equal(teethFor('canine').find(tooth => tooth.number === 411).quadrant, 'Lower right');
});

test('visit dental and anesthesia charts, missed-charge checkout and provider production', { timeout: 45000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const dbName = 'ovc_dental_' + randomBytes(8).toString('hex');
  let db, server;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = Number(process.env.TEST_PORT ?? 3001) + 16;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 160 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    let cookie;
    async function request(path, status = 200, method = 'GET', body, session = cookie) {
      const res = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, { method, headers: {
        ...(session ? { cookie: session } : {}), ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
      }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      const data = await res.json();
      assert.equal(res.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (res.status === 500 ? '\n' + logs : ''));
      return { data, session: res.headers.get('set-cookie')?.split(';')[0] };
    }
    const login = async name => (await request('auth/login', 200, 'POST', {
      email: name + '@willowcreek.vet', password: 'demo1234',
    })).session;
    cookie = await login('admin');
    const reception = await login('avery');
    const { rows: visits } = await db.query(`SELECT a.id,a.provider_id,a.version,p.species,p.id AS patient_id
      FROM clinical.visit v JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
      WHERE a.reason IN ('Annual wellness exam','Reduced appetite') ORDER BY a.starts_at`);
    const dog = visits.find(row => row.species.toLowerCase() === 'dog');
    const cat = visits.find(row => row.species.toLowerCase() === 'cat');
    assert.ok(dog && cat);
    const dogs = 'appointments/' + dog.id, cats = 'appointments/' + cat.id;
    const clinic = (await request('clinic')).data;
    const primary = clinic.providers.find(row => row.id === dog.provider_id);
    const other = clinic.doctors.find(row => row.id !== dog.provider_id);
    const { rows: items } = await db.query('SELECT id,code FROM billing.catalog_item');
    const item = code => items.find(row => row.code === code).id;
    const dentalItem = item('DENTAL-CLEAN'), exam = item('EXAM'), anesthesiaItem = item('IP-FLUIDS');

    assert.deepEqual((await request(dogs + '/dental')).data.entries, []);
    assert.equal((await request(dogs + '/dental')).data.species, 'canine');
    assert.equal((await request(cats + '/dental')).data.species, 'feline');
    assert.equal((await request(dogs + '/anesthesia')).data.record, null);
    assert.deepEqual((await request(dogs + '/missed-charges')).data, []);
    await request(dogs + '/dental', 403, 'PUT', { species: 'canine' }, reception);
    await request(cats + '/dental/teeth', 400, 'POST', { tooth_number: 105, finding: 'calculus' });
    await request(dogs + '/dental/teeth', 400, 'POST', { tooth_number: 105 });
    await request(dogs + '/dental', 200, 'PUT', { species: 'canine', notes: 'Full mouth chart' });
    const finding = (await request(dogs + '/dental/teeth', 201, 'POST', { tooth_number: 105, finding: 'calculus' })).data;
    assert.deepEqual((await request(dogs + '/missed-charges')).data, []);
    const tooth = (await request(dogs + '/dental/teeth', 201, 'POST', {
      tooth_number: 109, finding: 'fractured', procedure_code: 'extraction_simple', catalog_item_id: dentalItem, provider_id: other.id,
    })).data;
    assert.equal(tooth.procedure_label, 'Simple extraction');
    assert.equal((await request(dogs + '/dental')).data.chart.notes, 'Full mouth chart');
    await request(dogs + '/dental', 409, 'PUT', { species: 'feline' });
    await request(cats + '/dental/teeth/' + finding.id, 404, 'DELETE');
    await request(dogs + '/dental/teeth/' + finding.id, 200, 'DELETE');

    const time = '2026-03-01T16:00:00.000Z';
    const drug = { drug: 'Test drug', dose: '1 mL', route: 'IV', time };
    await request(dogs + '/anesthesia', 400, 'PUT', { asa_status: 6 });
    const anesthesiaInput = { asa_status: 2, pre_med: [drug],
      induction: [{ ...drug, drug: 'Induction drug' }], maintenance: [{ ...drug, drug: 'Maintenance drug' }],
      recovery_status: 'Alert', extubated_at: time, recovery_notes: 'Smooth recovery', fluid_rate_ml_hr: 10,
      airway_notes: 'Intubated', provider_id: other.id };
    await request(dogs + '/anesthesia', 200, 'PUT', anesthesiaInput);
    const initial = (await request(dogs + '/anesthesia')).data.record;
    const updated = (await request(dogs + '/anesthesia', 200, 'PUT', {
      ...anesthesiaInput, expected_updated_at: initial.updated_at, recovery_notes: 'Updated recovery',
    })).data;
    assert.notEqual(updated.updated_at, initial.updated_at);
    await request(dogs + '/anesthesia', 409, 'PUT', { ...anesthesiaInput, expected_updated_at: initial.updated_at });
    await request(dogs + '/anesthesia/monitoring', 400, 'POST', { recorded_at: time, spo2: 101 });
    await request(dogs + '/anesthesia/monitoring', 400, 'POST', { recorded_at: time });
    const later = (await request(dogs + '/anesthesia/monitoring', 201, 'POST', {
      recorded_at: '2026-03-01T16:05:00.000Z', heart_rate: 94,
    })).data;
    const first = (await request(dogs + '/anesthesia/monitoring', 201, 'POST', {
      recorded_at: time, heart_rate: 92, spo2: 98.5, etco2: 39, vaporizer_pct: 1.5, plane: 'Surgical',
    })).data;
    const log = (await request(dogs + '/anesthesia')).data;
    assert.deepEqual(log.record.pre_med, [drug]);
    assert.equal(log.record.induction[0].drug, 'Induction drug');
    assert.equal(log.record.maintenance[0].drug, 'Maintenance drug');
    assert.equal(log.record.recovery_status, 'Alert');
    assert.equal(log.record.recovery_notes, 'Updated recovery');
    assert.equal(log.record.extubated_at, time);
    assert.deepEqual(log.monitoring.map(row => row.id), [first.id, later.id]);
    assert.equal(log.monitoring[0].spo2, 98.5);
    await request(dogs + '/anesthesia/monitoring/' + later.id, 200, 'DELETE');
    for (const heart_rate of [95, 96]) {
      const before = Date.now();
      const current = (await request(dogs + '/anesthesia/monitoring', 201, 'POST', { heart_rate })).data;
      assert.ok(Date.parse(current.recorded_at) >= before && Date.parse(current.recorded_at) <= Date.now());
    }
    const reads = await db.query(`SELECT DISTINCT action FROM audit.event
      WHERE subject_id=$1 AND subject_type='appointment' AND action IN ('dental.viewed','anesthesia.viewed')
      ORDER BY action`, [dog.id]);
    assert.deepEqual(reads.rows.map(row => row.action), ['anesthesia.viewed', 'dental.viewed']);

    // Use the seeded clinical visits, independently of scheduling and the wall clock.
    await db.query("UPDATE scheduling.appointment SET status='ready_for_checkout' WHERE id IN ($1,$2)", [dog.id, cat.id]);
    const checkout = { version: dog.version, method: 'cash', acknowledge_unsigned: true };
    const missing = (await request(dogs + '/missed-charges')).data;
    assert.deepEqual(missing.map(row => [row.kind, row.source_action]), [['anesthesia', dog.id], ['dental', tooth.id]]);
    assert.deepEqual((await request(dogs + '/checkout')).data.missed_charges, missing);
    assert.match((await request(dogs + '/checkout', 409, 'POST', checkout)).data.message, /missed charges/);
    const base = { item_id: dentalItem, quantity: 1, level: 'standard' };
    await request(dogs + '/charges', 400, 'POST', { ...base, provider_id: randomUUID() });
    const secondTooth = (await request(dogs + '/dental/teeth', 201, 'POST', {
      tooth_number: 108, procedure_code: 'extraction_simple', catalog_item_id: dentalItem,
    })).data;
    const linkedToothCharge = (await request(dogs + '/charges', 201, 'POST', { ...base, source_action: tooth.id })).data;
    const missingDental = async () => (await request(dogs + '/missed-charges')).data
      .filter(row => row.kind === 'dental').map(row => row.source_action);
    assert.deepEqual(await missingDental(), [secondTooth.id], 'A source-linked unit must not cover another tooth');
    const dental = (await request(dogs + '/charges', 201, 'POST', base)).data;
    assert.deepEqual(await missingDental(), [], 'A separate catalog charge covers the second tooth');
    await request(dogs + '/dental/teeth/' + tooth.id, 200, 'DELETE');
    const { rows: [excludedToothCharge] } = await db.query('SELECT excluded_at,exclusion_reason FROM billing.charge WHERE id=$1', [linkedToothCharge.id]);
    assert.ok(excludedToothCharge.excluded_at);
    assert.equal(excludedToothCharge.exclusion_reason, 'Dental tooth entry deleted');
    assert.equal((await db.query("SELECT 1 FROM audit.event WHERE action='charge.excluded' AND subject_id=$1", [linkedToothCharge.id])).rowCount, 1);
    assert.deepEqual((await request(dogs + '/charges')).data.charges.map(row => row.id), [dental.id]);
    const thirdTooth = (await request(dogs + '/dental/teeth', 201, 'POST', {
      tooth_number: 110, procedure_label: 'Additional extraction', catalog_item_id: dentalItem,
    })).data;
    assert.deepEqual(await missingDental(), [thirdTooth.id], 'One catalog-only unit covers just one tooth');
    const extraUnits = (await request(dogs + '/charges', 201, 'POST', { ...base, quantity: 2 })).data;
    assert.deepEqual(await missingDental(), []);
    await request(dogs + '/charges/' + extraUnits.id + '/exclude', 201, 'POST', { reason: 'Restore one-unit fixture' });
    await request(dogs + '/dental/teeth/' + thirdTooth.id, 200, 'DELETE');
    assert.equal(dental.provider_id, primary.id);
    await request(dogs + '/charges/' + dental.id, 400, 'PATCH', { provider_id: randomUUID() });
    await request(dogs + '/charges/' + dental.id, 200, 'PATCH', { provider_id: other.id });
    assert.equal((await request(dogs + '/charges')).data.charges[0].provider_name, other.name);
    assert.deepEqual((await request(dogs + '/missed-charges')).data.map(row => row.kind), ['anesthesia']);
    const anesthesia = (await request(dogs + '/charges', 201, 'POST', {
      ...base, item_id: anesthesiaItem, source_action: dog.id, provider_id: other.id,
    })).data;
    await request(dogs + '/charges/' + anesthesia.id + '/exclude', 201, 'POST', { reason: 'Correction' });
    assert.deepEqual((await request(dogs + '/missed-charges')).data.map(row => row.kind), ['anesthesia']);
    const capture = (await request(dogs + '/charges', 201, 'POST', {
      ...base, item_id: anesthesiaItem, source_action: dog.id, provider_id: other.id,
    })).data;
    assert.notEqual(capture.id, anesthesia.id);
    assert.deepEqual((await request(dogs + '/missed-charges')).data, []);
    const invoice = (await request(dogs + '/checkout', 201, 'POST', { ...checkout, charge_ids: [dental.id, capture.id],
      lines: [{ description: 'Custom service', quantity: 1, unit_price_minor: 1000, override_reason: 'Completed', provider_id: primary.id }],
    })).data;
    assert.deepEqual(invoice.lines.map(row => row.provider_id), [other.id, other.id, primary.id]);
    assert.equal(invoice.lines[0].provider_name, other.name);
    const financial = () => request('reports/financial');
    const revenue = (report, provider) => report.data.sections.find(row => row.title === 'Revenue by provider')
      .rows.find(row => row.label === provider.name)?.revenue;
    assert.equal(revenue(await financial(), other), '36700');
    assert.equal(revenue(await financial(), primary), '1000');
    await request('invoices/' + invoice.invoice_id + '/credit-notes', 201, 'POST', { amount_minor: 377, reason: 'Production test' });
    assert.equal(revenue(await financial(), other), '36333');
    assert.equal(revenue(await financial(), primary), '990');

    await request(cats + '/anesthesia/monitoring', 201, 'POST', { recorded_at: time, heart_rate: 110 });
    await request('patients/' + cat.patient_id + '/vaccines', 201, 'POST', {
      appointment_id: cat.id, vaccine_name: 'Test vaccine', administered_on: clinic.today,
    });
    assert.deepEqual((await request(cats + '/missed-charges')).data.map(row => row.kind), ['anesthesia', 'vaccination']);
    const bill = (await request(cats + '/charges', 201, 'POST', { ...base, item_id: exam })).data;
    const catCheckout = { ...checkout, version: cat.version, charge_ids: [bill.id] };
    assert.match((await request(cats + '/checkout', 409, 'POST', catCheckout)).data.message, /missed charges/);
    await request(cats + '/checkout', 201, 'POST', { ...catCheckout, acknowledge_missed_charges: true });
    assert.equal((await db.query("SELECT 1 FROM audit.event WHERE action='invoice.missed_charges_acknowledged'")).rowCount, 1);
    await request(cats + '/charges/' + bill.id, 409, 'PATCH', { provider_id: other.id });
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName);
    await admin.end();
  }
});
