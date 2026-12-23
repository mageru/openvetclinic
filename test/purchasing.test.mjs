import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('vendor catalogs, location reorder suggestions and purchase order receiving', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const name = 'ovc_purchasing_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server, db;
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit');
      server.kill();
      await exit;
    }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE ' + name);
  url.pathname = '/' + name;
  const port = Number(process.env.TEST_PORT ?? 3001) + 17;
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
    const payload = method === 'GET' ? undefined : body ?? {};
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method, headers: { ...(session ? { cookie: session } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
    return path === 'auth/login' ? response.headers.get('set-cookie').split(';')[0] : data;
  }
  const login = name => request('auth/login', 200, 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' }, '');
  cookie = await login('admin');
  const vet = await login('maya');
  const vendors = 'inventory/vendors';
  const reorder = 'inventory/reorder';
  const purchase = 'inventory/purchase-orders';
  for (const path of [vendors, reorder, purchase]) await request(path, 403, 'GET', undefined, vet);
  await request(vendors, 403, 'POST', { name: 'Supplier' }, vet);
  assert.deepEqual(await request(vendors), []);
  assert.deepEqual(await request(purchase), []);
  const vendor = await request(vendors, 201, 'POST', { name: 'Supplier', email: 'orders@example.test' });
  const vendorPath = vendors + '/' + vendor.id;
  await request(vendors, 409, 'POST', { name: 'supplier' });
  await request(vendorPath, 400, 'PATCH', {});
  assert.equal((await request(vendorPath, 200, 'PATCH', { account_number: 'A123' })).email, vendor.email);
  const original = await request(vendorPath, 200, 'PATCH', { active: false });
  assert.equal(original.active, false);
  const supplier = await request(vendors, 201, 'POST', { name: 'Supplier' });
  await request(vendorPath, 409, 'PATCH', { active: true });
  assert.deepEqual((await request(vendors)).map(row => row.active), [true, false]);

  const stock = 'inventory';
  const { location: { id: main, today } } = await request(stock);
  const annex = randomUUID();
  await db.query(`INSERT INTO identity.location (tenant_id,id,name,time_zone,currency)
    SELECT tenant_id,$2,'Annex',time_zone,currency FROM identity.location WHERE id=$1`, [main,annex]);
  const product = { code: 'PURCHASE-TEST', description: 'Tracked product', kind: 'product', category: 'Supplies',
    unit: 'dose', track_stock: true, purchase_unit: 'box', units_per_purchase: 10, purchase_cost_minor: 1250 };
  const { id: item } = await request('catalog', 201, 'POST', product);
  const supplierItems = vendors + '/' + supplier.id + '/items';
  assert.deepEqual(await request(supplierItems), []);
  await request(supplierItems + '/' + item, 403, 'PUT', { vendor_sku: 'VX12', unit_cost_minor: 1100 }, vet);
  await request(supplierItems + '/' + item, 200, 'PUT', { vendor_sku: 'VX12', unit_cost_minor: 1100 });
  assert.equal((await request(supplierItems))[0].vendor_sku, 'VX12');

  const getReorder = async (place = main) => (await request(reorder + '?location_id=' + place)).find(row => row.item_id === item);
  const levels = async (place = main) => {
    const { on_hand, on_order, low_stock, suggested_order_quantity } = await getReorder(place);
    return [on_hand, on_order, low_stock, suggested_order_quantity];
  };
  const rule = { location_id: annex, preferred_vendor_id: supplier.id, reorder_point: 15, par_level: 37 };
  assert.deepEqual(await levels(annex), [0, 0, false, 0]);
  await request(reorder + '/' + item, 403, 'PUT', rule, vet);
  await request(reorder + '/' + item, 400, 'PUT', { ...rule, par_level: 14 });
  await request(reorder + '/' + item, 400, 'PUT', { ...rule, preferred_vendor_id: vendor.id });
  await request(reorder + '/' + item, 200, 'PUT', rule);
  assert.equal((await getReorder(annex)).effective_vendor_sku, 'VX12');
  assert.deepEqual(await levels(annex), [0, 0, true, 4]);
  assert.deepEqual(await levels(), [0, 0, false, 0]);

  const orderInput = { location_id: annex, vendor_id: supplier.id, lines: [{ item_id: item, ordered_quantity: 2 }] };
  await request(purchase, 400, 'POST', { ...orderInput, lines: [] });
  await request(purchase, 400, 'POST', { ...orderInput, vendor_id: vendor.id });
  const draft = await request(purchase, 201, 'POST', orderInput);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.lines[0].vendor_sku, 'VX12');
  assert.equal(draft.lines[0].unit_cost_minor, 1100);
  assert.deepEqual(await levels(annex), [0, 0, true, 4]);
  assert.deepEqual(await request(purchase), []);
  assert.equal((await request(purchase + '?location_id=' + annex))[0].id, draft.id);
  const orderPath = purchase + '/' + draft.id;
  const edited = await request(orderPath, 200, 'PATCH', { ...orderInput, notes: 'Check backorder' });
  const line = edited.lines[0].id;
  const receive = (lines, status = 201, session = cookie) => request(orderPath + '/receive', status, 'POST', { lines }, session);
  const first = { line_id: line, lot_number: 'FIRST', quantity: 1 };
  await receive([first], 409);
  await request(orderPath + '/order', 403, 'POST', {}, vet);
  assert.equal((await request(orderPath + '/order', 201, 'POST')).status, 'ordered');
  await request(orderPath, 409, 'PATCH', { notes: 'No longer a draft' });
  await request('catalog/' + item, 409, 'PUT', { ...product, active: true, track_stock: false });
  await request('catalog/' + item, 200, 'PUT', { ...product, active: true, purchase_unit: 'case', units_per_purchase: 12 });
  const [outstanding] = await request(purchase + '?location_id=' + annex);
  assert.deepEqual([outstanding.lines[0].purchase_unit, outstanding.lines[0].units_per_purchase], ['box', 10]);
  assert.deepEqual(await levels(annex), [0, 20, true, 2]);
  await receive([first], 403, vet);
  await receive([], 400);
  await receive([{ ...first, quantity: 3 }], 409);
  await receive([{ ...first, line_id: randomUUID() }], 400);
  const past = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  await receive([first, { ...first, lot_number: 'EXPIRED', expires_on: past }], 400);
  assert.deepEqual((await request(stock + '?location_id=' + annex)).lots, []);
  const partial = await receive([first]);
  assert.equal(partial.status, 'partially_received');
  assert.equal(partial.lines[0].received_quantity, 1);
  assert.deepEqual([partial.lines[0].purchase_unit, partial.lines[0].units_per_purchase], ['box', 10]);
  assert.deepEqual(await levels(annex), [10, 10, true, 2]);
  await receive([{ ...first, expires_on: today }], 409);
  const full = await receive([{ ...first, lot_number: 'SECOND', expires_on: today }]);
  assert.equal(full.status, 'received');
  assert.ok(full.received_at);
  await receive([first], 409);
  assert.deepEqual(await levels(annex), [20, 0, false, 0]);
  const receivedStock = await request(stock + '?location_id=' + annex);
  assert.deepEqual(receivedStock.lots.map(row => row.on_hand), [10, 10]);
  assert.deepEqual(receivedStock.movements.map(row => [row.kind, row.quantity, row.purchase_order_line_id]),
    [['receive',10,line], ['receive',10,line]]);
  assert.equal((await request(stock)).lots.length, 0);

  const cancelled = await request(purchase, 201, 'POST', { ...orderInput, location_id: main });
  assert.notEqual(cancelled.order_number, draft.order_number);
  assert.deepEqual([cancelled.lines[0].purchase_unit, cancelled.lines[0].units_per_purchase], ['case', 12]);
  const cancelPath = purchase + '/' + cancelled.id;
  await request(cancelPath + '/order', 201, 'POST');
  assert.equal((await getReorder()).on_order, 24);
  await request(cancelPath + '/cancel', 400, 'POST', { reason: ' ' });
  assert.equal((await request(cancelPath + '/cancel', 201, 'POST', { reason: 'No longer needed' })).status, 'cancelled');
  assert.equal((await getReorder()).on_order, 0);
  await request(cancelPath + '/order', 409, 'POST');
  await request(supplierItems + '/' + item, 200, 'DELETE');
  assert.deepEqual(await request(supplierItems), []);
  const pending = await request(purchase, 201, 'POST', orderInput);
  await request(vendors + '/' + supplier.id, 200, 'PATCH', { active: false });
  const pendingPath = purchase + '/' + pending.id;
  const saved = await request(pendingPath, 200, 'PATCH', { ...orderInput, notes: 'Supplier inactive' });
  assert.equal(saved.vendor_id, supplier.id);
  assert.equal(saved.notes, 'Supplier inactive');
  const inactiveOrder = await request(pendingPath + '/order', 400, 'POST');
  assert.equal(inactiveOrder.message, 'Select an active vendor.');
  await request(pendingPath, 400, 'PATCH', { ...orderInput, vendor_id: vendor.id });
  const updatedRule = await request(reorder + '/' + item, 200, 'PUT', { ...rule, reorder_point: 16 });
  assert.equal(updatedRule.preferred_vendor_id, supplier.id);
  assert.equal(updatedRule.reorder_point, 16);
  await request(reorder + '/' + item, 400, 'PUT', { ...rule, location_id: main });
  const clearedRule = await request(reorder + '/' + item, 200, 'PUT', { ...rule, preferred_vendor_id: null });
  assert.equal(clearedRule.preferred_vendor_id, null);
});
