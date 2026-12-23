import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const offset = (day, days) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);

test('per-location stock, lot traceability, bundle checkout and inventory reports', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const name = 'ovc_inventory_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + name);
    url.pathname = '/' + name;
    const port = Number(process.env.TEST_PORT ?? 3001) + 7;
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
    async function request(path, status = 200, method = 'GET', body, cookie = session) {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
      });
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return path === 'auth/login' ? response.headers.get('set-cookie').split(';')[0] : data;
    }
    const login = name => request('auth/login', 200, 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' }, '');
    const session = await login('admin');
    const vet = await login('maya');
    const { location: { id: main, today } } = await request('inventory');
    const annex = randomUUID();
    await db.query(`INSERT INTO identity.location (tenant_id,id,name,time_zone,currency)
      SELECT tenant_id,$2,'Annex',time_zone,currency FROM identity.location WHERE id=$1`, [main,annex]);
    const product = { code: 'TRACK-VAC', description: 'Tracked vaccine', kind: 'product', category: 'Vaccines', unit: 'dose',
      track_stock: true, barcode: '100001', purchase_unit: 'box', units_per_purchase: 10, purchase_cost_minor: 2000, markup_bps: 5000 };
    const { id: item } = await request('catalog', 201, 'POST', product);
    await request('catalog', 409, 'POST', { ...product, code: 'DUP' });
    assert.equal((await request('catalog')).find(row => row.id === item).purchase_unit, 'box');
    const move = (body, status = 201, cookie = session) => request('inventory/movements', status, 'POST',
      { location_id: main, reason: 'Inventory check', ...body }, cookie);
    const receive = { kind: 'receive', item_id: item, lot_number: 'SOON', expires_on: offset(today, 10), quantity: 1 };
    await move(receive, 403, vet);
    await move({ ...receive, expires_on: offset(today, -1) }, 400);
    await move(receive);
    await move({ ...receive, lot_number: 'LATER', expires_on: offset(today, 75) });
    await move({ ...receive, expires_on: offset(today, 11) }, 409);
    const stock = async (place = main) => (await request('inventory?location_id=' + place)).lots;
    const [soon, later] = await stock();
    assert.deepEqual([soon.on_hand, later.on_hand], [10, 10]);
    await move({ kind: 'transfer', lot_id: soon.id, destination_id: annex, quantity: 3 });
    await move({ kind: 'count', lot_id: soon.id, quantity: 6 });
    await move({ kind: 'adjust', lot_id: soon.id, quantity: -1 });
    await move({ kind: 'adjust', lot_id: soon.id, quantity: -6 }, 409);
    assert.equal((await stock(annex))[0].on_hand, 3);

    const { rows: [visit] } = await db.query("SELECT id,version,patient_id FROM scheduling.appointment WHERE status='ready_for_checkout' LIMIT 1");
    const vaccines = 'patients/' + visit.patient_id + '/vaccines';
    const { rows: [otherPatient] } = await db.query('SELECT id FROM registry.patient WHERE id<>$1 ORDER BY id LIMIT 1', [visit.patient_id]);
    const otherVaccines = 'patients/' + otherPatient.id + '/vaccines';
    const vaccination = { catalog_item_id: item, stock_lot_id: later.id, vaccine_name: 'Tracked vaccine',
      lot_number: 'Not the recorded lot', administered_on: today };
    await request(otherVaccines, 400, 'POST', { ...vaccination, stock_lot_id: null }, vet);
    await request(otherVaccines, 409, 'POST', { ...vaccination, stock_lot_id: soon.id, administered_on: offset(today, 11) }, vet);
    const administered = await request(otherVaccines, 201, 'POST', vaccination, vet);
    const recorded = (await request(otherVaccines, 200, 'GET', undefined, vet)).find(row => row.id === administered.id);
    assert.equal(recorded.stock_lot_id, later.id);
    assert.equal(recorded.lot_number, 'LATER');
    assert.equal((await stock())[1].on_hand, 9);

    const service = (await request('catalog')).find(row => row.kind === 'service' && row.fees.some(fee => fee.level === 'standard'));
    await request('recall-rules', 201, 'POST', { catalog_item_id: item, name: 'Tracked vaccine follow-up',
      interval_months: 12, template: 'Please contact the clinic to book.' });
    const kit = { code: 'CARE-KIT', description: 'Care kit', kind: 'bundle', category: 'Kits', unit: 'kit',
      components: [{ item_id: item, quantity: 2 }, { item_id: service.id, quantity: 1 }] };
    const { id: bundle } = await request('catalog', 201, 'POST', kit);
    await request('recall-rules', 201, 'POST', { catalog_item_id: bundle, name: 'Care kit follow-up',
      interval_months: 6, template: 'Please contact the clinic to book.' });
    await request('catalog', 400, 'POST', { ...kit, code: 'NESTED', components: [{ item_id: bundle, quantity: 1 }] });
    const path = 'appointments/' + visit.id;
    const tooth = await request(path + '/dental/teeth', 201, 'POST', {
      tooth_number: 109, procedure_code: 'extraction_simple', catalog_item_id: bundle,
    }, vet);
    const bundleIsMissing = async () => (await request(path + '/missed-charges')).some(row => row.source_action === tooth.id);
    assert.equal(await bundleIsMissing(), true);
    const { id: legacyBundle } = await request('catalog', 201, 'POST', { ...kit, code: 'LEGACY-KIT', components: [] });
    const legacyFee = await request('catalog/' + legacyBundle + '/fees', 201, 'POST', {
      level: 'standard', effective_on: today, unit_price_minor: 500, minimum_minor: 0, dispensing_minor: 0,
      discount_bps: 0, tax_bps: 0,
    });
    const legacyCharge = await request(path + '/charges', 201, 'POST', { item_id: legacyBundle, level: 'standard', quantity: 1 });
    assert.equal(legacyCharge.price.id, legacyFee.id);
    assert.equal(legacyCharge.price.components, undefined);
    await request(path + '/charges/' + legacyCharge.id + '/exclude', 201, 'POST', { reason: 'Compatibility check' });
    const { id: singleDose } = await request('catalog', 201, 'POST', {
      ...product, code: 'SINGLE-DOSE', barcode: null, units_per_purchase: 1,
    });
    await move({ ...receive, item_id: singleDose, lot_number: 'ONE', expires_on: null });
    const doseLot = (await stock()).find(row => row.item_id === singleDose);
    const oneDose = await request(vaccines, 201, 'POST', {
      ...vaccination, appointment_id: visit.id, catalog_item_id: singleDose, stock_lot_id: doseLot.id,
    }, vet);
    assert.ok(oneDose.id);
    const doseCharge = await request(path + '/charges', 201, 'POST', {
      item_id: singleDose, level: 'standard', quantity: 1,
    });
    await request(path + '/charges', 409, 'POST', { item_id: singleDose, level: 'standard', quantity: 1 });
    await request(path + '/charges/' + doseCharge.id + '/exclude', 201, 'POST', { reason: 'Billing correction' });
    assert.equal((await stock()).find(row => row.id === doseLot.id).on_hand, 0);
    const rebilled = await request(path + '/charges', 201, 'POST', { item_id: singleDose, level: 'standard', quantity: 1 });
    await request(path + '/charges/' + rebilled.id + '/exclude', 201, 'POST', { reason: 'Billing correction' });
    const estimate = await request(path + '/estimates', 201, 'POST', { version: 0, expires_on: today, level: 'standard',
      lines: [{ item_id: bundle, optional: false, low_quantity: 1, high_quantity: 2 }] });
    assert.equal(estimate.lines[0].price.components.find(part => part.item_id === item).price.unit_price_minor, 300);
    await request(path + '/estimates/decision', 201, 'POST', { version: 1, status: 'approved', signer: 'Test', signature: 'Test',
      selected_optional: [], authorized: true });
    const input = { item_id: item, quantity: 1, level: 'standard', source_action: randomUUID() };
    const charge = await request(path + '/charges', 201, 'POST', input);
    assert.deepEqual(await request(path + '/charges', 201, 'POST', input), charge);
    assert.equal((await stock())[0].on_hand, 4);
    await request(path + '/charges/' + charge.id + '/exclude', 201, 'POST', { reason: 'Incorrect entry' });
    assert.equal((await stock())[0].on_hand, 5);
    await request(path + '/charges', 409, 'POST', { ...input, quantity: 15, source_action: randomUUID() });
    assert.equal((await stock())[0].on_hand, 5);
    await request('catalog/' + bundle, 200, 'PUT', { ...kit, active: true, components: [{ item_id: service.id, quantity: 2 }] });
    const conversion = { version: 1, lines: [{ item_id: bundle, quantity: 2 }] };
    await request(path + '/charges/convert', 409, 'POST', { version: 1, lines: [{ item_id: bundle, quantity: 9 }] });
    assert.deepEqual((await request(path + '/charges')).charges, []);
    let converted = await request(path + '/charges/convert', 201, 'POST', conversion);
    assert.equal(converted.length, 2);
    assert.deepEqual(converted.map(row => [row.item_id,row.quantity]).sort(), [[item,4],[service.id,2]].sort());
    assert.ok(converted.every(row => row.estimate_version === 1 && row.estimate_bundle_id === bundle));
    assert.equal(converted.find(row => row.item_id === item).price.unit_price_minor, 300);
    assert.deepEqual(await request(path + '/charges/convert', 201, 'POST', conversion), converted);
    assert.equal(await bundleIsMissing(), false);
    await request(path + '/charges/' + converted.find(row => row.item_id === item).id + '/exclude', 201, 'POST', { reason: 'Check conversion correction' });
    assert.equal(await bundleIsMissing(), true);
    const correction = await request(path + '/charges/convert', 409, 'POST', { version: 1, lines: [{ item_id: bundle, quantity: 1 }] });
    assert.match(correction.message, /Exclude the remaining bundle components/);
    assert.deepEqual((await request(path + '/charges')).charges, converted.filter(row => row.item_id === service.id));
    converted = await request(path + '/charges/convert', 201, 'POST', conversion);
    assert.equal(await bundleIsMissing(), false);
    assert.equal((await stock())[0].on_hand, 1);
    const receipt = await request(path + '/checkout', 201, 'POST', { version: visit.version, method: 'cash', acknowledge_unsigned: true,
      charge_ids: converted.map(row => row.id), estimate_version: 1, acknowledge_missed_charges: true });
    assert.equal(receipt.lines.length, 2);
    assert.equal(receipt.lines.find(row => row.description === product.description).quantity, 4);
    assert.equal((await stock())[0].on_hand, 1);
    const recalls = await request('recalls?patient_id=' + visit.patient_id);
    assert.equal(recalls.filter(row => row.catalog_item_id === item && row.title === 'Tracked vaccine follow-up').length, 1);
    assert.equal(recalls.filter(row => row.catalog_item_id === bundle && row.title === 'Care kit follow-up').length, 1);

    const reportPath = 'inventory/report?from=' + today + '&to=' + today;
    await request(reportPath, 403, 'GET', undefined, vet);
    const report = await request(reportPath);
    const row = report.rows.find(row => row.item_id === item);
    assert.deepEqual([row.opening, row.closing, row.net_used, row.turnover, row.value_minor, row.shrinkage, row.shrinkage_minor],
      [0, 10, 5, 1, 2000, 2, 400]);
    assert.deepEqual(report.expiring.map(row => [row.lot_number,row.on_hand]), [['SOON',1]]);
    assert.equal((await request(reportPath + '&location_id=' + annex)).rows.find(row => row.item_id === item).closing, 3);
    assert.equal((await request(reportPath)).rows.find(row => row.item_id === item).closing, 10);

    const { rows: [nextVisit] } = await db.query("SELECT id,version FROM scheduling.appointment WHERE status='with_doctor' LIMIT 1");
    const nextPath = 'appointments/' + nextVisit.id;
    const ready = await request(nextPath + '/status', 200, 'POST', { version: nextVisit.version, status: 'ready_for_checkout' });
    const secondService = (await request('catalog')).find(row => row.kind === 'service' && row.id !== service.id
      && row.fees.some(fee => fee.level === 'standard'));
    const { id: largeKit } = await request('catalog', 201, 'POST', { ...kit, code: 'MULTI-KIT',
      components: [{ item_id: service.id, quantity: 1 }, { item_id: secondService.id, quantity: 1 }] });
    const chargeIds = [];
    for (let i = 0; i < 26; i++) {
      const row = await request(nextPath + '/charges', 201, 'POST', { item_id: largeKit, level: 'standard', quantity: 1 });
      chargeIds.push(row.id);
    }
    const expanded = await request(nextPath + '/checkout', 201, 'POST', {
      version: ready.version, method: 'cash', acknowledge_unsigned: true, charge_ids: chargeIds,
    });
    assert.equal(expanded.lines.length, 52);
  } finally {
    if (server?.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
