import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('prospective clinical orders preserve approved prices and reconcile performed work at checkout', { timeout: 60000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const database = 'ovc_clinical_orders_' + randomBytes(8).toString('hex');
  await admin.connect();
  let server, db;
  try {
    await admin.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    const port = Number(process.env.TEST_PORT ?? 3001) + 65;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 240 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    let cookie;
    async function request(path, expected = 200, method = 'GET', body, session = cookie) {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { ...(session ? { cookie: session } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const result = response.headers.get('content-type')?.includes('text/csv') ? await response.text() : await response.json();
      assert.equal(response.status, expected, method + ' ' + path + ': ' + JSON.stringify(result) +
        (response.status === 500 ? '\n' + logs : ''));
      if (path === 'auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
      if (path.endsWith('.csv') && expected === 200) assert.match(response.headers.get('content-disposition'), /attachment; filename=".+\.csv"/);
      return result;
    }
    const post = (path, body, expected = 201) => request(path, expected, 'POST', body);
    const patch = (path, body, expected = 200) => request(path, expected, 'PATCH', body);
    await post('auth/login', { email: 'admin@willowcreek.vet', password: 'demo1234' }, 200);
    const { rows: [visit] } = await db.query(`SELECT id,patient_id,provider_id,version FROM scheduling.appointment
      WHERE status='ready_for_checkout' ORDER BY starts_at LIMIT 1`);
    assert.ok(visit);
    const path = 'appointments/' + visit.id;
    const orderPath = path + '/orders';
    const { today, doctors } = await request('clinic');
    const provider = doctors.find(row => row.id !== visit.provider_id);
    assert.ok(provider);
    const reconcile = () => request(path + '/charge-reconciliation');
    const charges = async () => (await request(path + '/charges')).charges;
    const move = (order, status, expected = 201, reason) => post(orderPath + '/' + order.id + '/status', { status, reason }, expected);
    const empty = { missed_charges: [], pending_orders: [], excluded_charges: [], duplicate_charges: [] };
    assert.deepEqual(await request(orderPath), []);
    assert.deepEqual(await reconcile(), empty);
    const emptyExport = await request(orderPath + '.csv');
    assert.match(emptyExport, /^"id","appointment_id","patient_id"/);
    assert.equal(emptyExport.trimEnd().split('\r\n').length, 1);
    await request(orderPath + '.csv', 401, 'GET', undefined, null);
    await post(orderPath, {}, 400);
    await post(orderPath, { description: 'Wrong provider', provider_id: randomUUID() }, 400);
    const adminCookie = cookie;
    const frontDesk = await post('auth/login', { email: 'avery@willowcreek.vet', password: 'demo1234' }, 200);
    const billingCookie = cookie;
    cookie = adminCookie;
    assert.ok(!frontDesk.user.permissions.includes('clinical.read'));
    const clinicalNote = 'Private order instructions';
    const noted = await post(orderPath, { description: 'Order with instructions', notes: clinicalNote });
    const billingGet = endpoint => request(endpoint, 200, 'GET', undefined, billingCookie);
    assert.equal((await request(orderPath))[0].notes, clinicalNote);
    assert.equal((await billingGet(orderPath))[0].notes, '');
    assert.equal((await billingGet(path + '/charges')).orders[0].notes, '');
    assert.equal((await billingGet(path + '/charge-reconciliation')).pending_orders[0].notes, '');
    assert.equal((await billingGet(path + '/checkout')).pending_orders[0].notes, '');
    assert.match(await request(orderPath + '.csv'), /Private order instructions/);
    assert.doesNotMatch(await billingGet(orderPath + '.csv'), /Private order instructions/);
    const billingCsv = await billingGet(path + '/charge-reconciliation.csv');
    assert.match(billingCsv, /Order with instructions/);
    assert.doesNotMatch(billingCsv, /Private order instructions/);
    assert.equal((await request(orderPath + '/' + noted.id, 200, 'PATCH', { quantity: 2 }, billingCookie)).notes, '');
    assert.equal((await request(orderPath))[0].notes, clinicalNote);
    await move(noted, 'cancelled', 201, 'No longer needed');

    const catalog = await request('catalog');
    const exam = catalog.find(row => row.code === 'EXAM');
    const procedure = catalog.find(row => row.code === 'DENTAL-CLEAN');
    const lab = catalog.find(row => row.code === 'LAB-CBC');
    const correctedItem = catalog.find(row => row.code === 'IP-FLUIDS');
    const bundle = await post('catalog', { code: 'ORD-KIT', description: 'Order test kit', kind: 'bundle', category: 'Kits',
      unit: 'kit', components: [{ item_id: exam.id, quantity: 2 }, { item_id: procedure.id, quantity: 1 }] });
    const line = (item_id, optional = false) => ({ item_id, low_quantity: 1, high_quantity: 3, optional });
    const estimate = await post(path + '/estimates', {
      version: 0, expires_on: today, level: 'standard', lines: [line(exam.id), line(bundle.id), line(procedure.id, true)],
    });
    const conversion = { version: estimate.version, lines: [
      { item_id: exam.id, quantity: 1, order_type: 'lab', provider_id: provider.id }, { item_id: bundle.id, quantity: 2 },
    ] };
    await post(orderPath + '/from-estimate', conversion, 409);
    await post(path + '/estimates/decision', {
      version: estimate.version, status: 'approved', signer: 'Test', signature: 'Test', selected_optional: [], authorized: true,
    });
    await post(orderPath + '/from-estimate', { ...conversion, lines: [...conversion.lines, { item_id: procedure.id, quantity: 1 }] }, 400);
    assert.deepEqual((await request(orderPath)).map(row => row.id), [noted.id]);
    await post(orderPath + '/from-estimate', { ...conversion, lines: [{ item_id: bundle.id, quantity: 500 }] }, 400);
    const saved = (await post(orderPath + '/from-estimate', conversion)).filter(row => row.estimate_version === estimate.version);
    assert.equal(saved.length, 3);
    assert.deepEqual((await post(orderPath + '/from-estimate', conversion)).filter(row => row.estimate_version === estimate.version), saved);
    assert.deepEqual(await charges(), []);
    const standalone = saved.find(row => row.estimate_bundle_id === null);
    const originalComponents = saved.filter(row => row.estimate_bundle_id === bundle.id);
    assert.equal(standalone.order_type, 'lab');
    assert.equal(standalone.patient_id, visit.patient_id);
    assert.equal(standalone.provider_name, provider.name);
    assert.equal(originalComponents.find(row => row.catalog_item_id === exam.id).quantity, 4);
    const cancelledPart = originalComponents.find(row => row.catalog_item_id === procedure.id);
    assert.equal(cancelledPart.order_type, 'procedure');
    await move(cancelledPart, 'cancelled', 201, 'Replacement needed');
    const beforeReplacement = await request(orderPath);
    const mixedQuantity = await post(orderPath + '/from-estimate', {
      version: estimate.version, lines: [{ item_id: bundle.id, quantity: 1 }],
    }, 409);
    assert.equal(mixedQuantity.message, 'Cancel the remaining bundle orders before ordering a different quantity.');
    assert.deepEqual(await request(orderPath), beforeReplacement);
    const replaced = await post(orderPath + '/from-estimate', conversion);
    const components = replaced.filter(row => row.estimate_bundle_id === bundle.id && row.status !== 'cancelled');
    const replacement = components.find(row => row.catalog_item_id === procedure.id);
    assert.equal(components.length, 2);
    assert.notEqual(replacement.id, cancelledPart.id);
    assert.equal(replacement.status, 'ordered');
    assert.deepEqual(replacement.price_snapshot, cancelledPart.price_snapshot);
    assert.equal(components.find(row => row.catalog_item_id === exam.id).id,
      originalComponents.find(row => row.catalog_item_id === exam.id).id);
    assert.deepEqual(await post(orderPath + '/from-estimate', conversion), replaced);
    assert.equal((await request(path + '/checkout')).pending_orders.length, 3);
    assert.equal((await post(path + '/checkout', { version: visit.version, acknowledge_unsigned: true }, 409)).message,
      'Complete or cancel pending clinical orders before checkout.');

    const [converted] = await post(path + '/charges/convert', {
      version: estimate.version, lines: [{ item_id: exam.id, quantity: 1 }],
    });
    const oneStep = await post(path + '/charges', { item_id: exam.id, quantity: 1, level: 'standard', source_action: randomUUID() });
    assert.equal((await request(orderPath)).find(row => row.id === standalone.id).status, 'ordered');
    assert.deepEqual(new Set((await charges()).map(row => row.id)), new Set([oneStep.id, converted.id]));

    const fees = { level: 'standard', effective_on: today, minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 0 };
    await post('catalog/' + exam.id + '/fees', { ...fees, unit_price_minor: 12345 });
    const started = await move(standalone, 'in_progress');
    assert.ok(started.started_at);
    assert.deepEqual(await move(standalone, 'in_progress'), started);
    const [completed, replay] = await Promise.all([move(standalone, 'completed'), move(standalone, 'completed')]);
    assert.deepEqual(replay, completed);
    assert.ok(completed.completed_by && completed.completed_at && completed.charge_id);
    await move(standalone, 'cancelled', 409, 'Already completed');
    const attributed = (await charges()).find(row => row.id === completed.charge_id);
    assert.equal(attributed.provider_id, provider.id);
    assert.deepEqual(attributed.price, standalone.price_snapshot);
    assert.notEqual(attributed.price.unit_price_minor, 12345);
    for (const order of components) {
      const captured = await move(order, 'completed');
      const charge = (await charges()).find(row => row.id === captured.charge_id);
      assert.equal(charge.estimate_bundle_id, bundle.id);
      assert.equal(charge.estimate_version, estimate.version);
      assert.equal(charge.quantity, order.quantity);
      assert.equal(charge.provider_id, visit.provider_id);
      assert.deepEqual(charge.price, order.price_snapshot);
    }
    await request(path + '/dental', 200, 'PUT', { species: 'canine' });
    await post(path + '/dental/teeth', {
      tooth_number: 109, procedure_code: 'extraction_simple', catalog_item_id: procedure.id,
    });
    assert.deepEqual((await reconcile()).missed_charges, []);

    const cancelled = await post(orderPath, { description: 'Abandoned service', catalog_item_id: exam.id });
    await move(cancelled, 'cancelled', 400, ' ');
    const closed = await move(cancelled, 'cancelled', 201, 'No longer needed');
    assert.ok(closed.cancelled_at && closed.cancelled_by);
    assert.equal(closed.cancelled_reason, 'No longer needed');
    assert.equal(closed.charge_id, null);
    await patch(orderPath + '/' + closed.id, { notes: 'Not allowed' }, 409);
    await move(closed, 'completed', 409);
    const missing = await post(orderPath, { description: '=Unmapped Follow-up', quantity: 2, order_type: 'service' });
    const finished = await move(missing, 'completed');
    assert.equal(finished.charge_id, null);
    assert.deepEqual((await reconcile()).missed_charges.map(row => [row.order_id, row.issue]), [[missing.id, 'missing_mapping']]);
    const mapped = await patch(orderPath + '/' + missing.id, { catalog_item_id: lab.id, provider_id: provider.id });
    assert.equal(mapped.charge_status, 'included');
    assert.equal((await charges()).find(row => row.id === mapped.charge_id).price.unit_price_minor,
      lab.fees.find(row => row.level === 'standard').unit_price_minor);
    assert.deepEqual((await reconcile()).missed_charges, []);
    assert.equal((await patch(orderPath + '/' + missing.id, { catalog_item_id: lab.id })).charge_id, mapped.charge_id);
    await patch(orderPath + '/' + missing.id, { catalog_item_id: correctedItem.id }, 409);
    assert.equal((await charges()).filter(row => row.id === mapped.charge_id)[0].quantity, 2);
    const examCharges = (await charges()).filter(row => row.item_id === exam.id);
    assert.equal(examCharges.length, 4);
    assert.ok(examCharges.some(row => row.estimate_bundle_id === bundle.id));
    assert.ok(examCharges.some(row => row.id === completed.charge_id));
    assert.deepEqual((await reconcile()).duplicate_charges.map(row => row.id).sort(), examCharges.map(row => row.id).sort());
    await post(path + '/charges/' + mapped.charge_id + '/exclude', { reason: 'Incorrect mapping' });
    const summary = await reconcile();
    assert.deepEqual(summary.missed_charges.map(row => [row.order_id, row.issue]), [[missing.id, 'uncharged']]);
    assert.equal(summary.missed_charges[0].estimate_version, null);
    assert.equal(summary.missed_charges[0].catalog_item_id, lab.id);
    assert.deepEqual(summary.excluded_charges.map(row => row.id), [mapped.charge_id]);
    assert.deepEqual(summary.duplicate_charges.map(row => row.id).sort(), examCharges.map(row => row.id).sort());
    const checkoutSummary = await request(path + '/checkout');
    for (const [key, value] of Object.entries(summary)) assert.deepEqual(checkoutSummary[key], value);
    const exportOrders = await request(orderPath + '.csv');
    assert.ok(exportOrders.includes('"\'=Unmapped Follow-up"'));
    assert.match(exportOrders, /"cancelled"/);
    assert.match(exportOrders, /"excluded"/);
    const exportReconciliation = await request(path + '/charge-reconciliation.csv');
    assert.match(exportReconciliation, /"clinical_order".*"uncharged"/);
    assert.match(exportReconciliation, /"excluded_charge".*"Incorrect mapping"/);
    const duplicateRows = exportReconciliation.split('\r\n').filter(row => row.startsWith('"duplicate_charge",'));
    assert.equal(duplicateRows.length, examCharges.length);
    for (const charge of examCharges) {
      assert.ok(duplicateRows.some(row => row.startsWith('"duplicate_charge","' + charge.id + '",')));
    }
    await post(path + '/charges/' + oneStep.id + '/exclude', { reason: 'Reconcile earlier capture' });
    await post(path + '/charges/' + converted.id + '/exclude', { reason: 'Reconcile direct estimate charge' });
    assert.deepEqual((await reconcile()).duplicate_charges.map(row => row.id).sort(),
      examCharges.filter(row => row.id !== oneStep.id && row.id !== converted.id).map(row => row.id).sort());
    const { rowCount: excludedAudit } = await db.query(
      "SELECT 1 FROM audit.event WHERE subject_id=$1 AND action='charge.excluded'", [oneStep.id]);
    assert.equal(excludedAudit, 1);
    const recaptured = await patch(orderPath + '/' + missing.id, { catalog_item_id: correctedItem.id });
    assert.notEqual(recaptured.charge_id, mapped.charge_id);
    assert.equal(recaptured.catalog_item_id, correctedItem.id);
    assert.equal(recaptured.charge_status, 'included');
    assert.equal((await charges()).find(row => row.id === recaptured.charge_id).item_id, correctedItem.id);
    assert.ok((await reconcile()).excluded_charges.some(row => row.id === mapped.charge_id && row.item_id === lab.id));
    assert.deepEqual((await reconcile()).missed_charges, []);
    const { rows: [audit] } = await db.query(`SELECT count(*)::int AS count FROM audit.event
      WHERE subject_id=$1 AND action='clinical_order.completed'`, [completed.id]);
    assert.equal(audit.count, 1);
    const invoice = await post(path + '/checkout', {
      version: visit.version, acknowledge_unsigned: true, acknowledge_variance: true, payments: [],
      charge_ids: (await charges()).map(row => row.id), estimate_version: estimate.version,
    });
    assert.equal(invoice.lines.length, 4);
    assert.equal(invoice.lines.find(row => row.unit_price_minor === String(standalone.price_snapshot.unit_price_minor)
      && row.quantity === 1).provider_id, provider.id);

    const { rows: [otherVisit] } = await db.query(`SELECT a.id,a.provider_id FROM scheduling.appointment a JOIN clinical.visit v
      ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE a.status IN ('checked_in','with_doctor') ORDER BY a.id LIMIT 1`);
    const otherPath = 'appointments/' + otherVisit.id;
    const otherEstimate = { version: 0, expires_on: today, level: 'standard', lines: [line(lab.id), line(bundle.id)] };
    const approve = version => post(otherPath + '/estimates/decision', {
      version, status: 'approved', signer: 'Test', signature: 'Test', selected_optional: [], authorized: true,
    });
    const original = await post(otherPath + '/estimates', otherEstimate);
    await approve(original.version);
    const [outdated] = await post(otherPath + '/orders/from-estimate', {
      version: original.version, lines: [{ item_id: lab.id, quantity: 1 }],
    });
    const revised = await post(otherPath + '/estimates', { ...otherEstimate, version: original.version });
    await approve(revised.version);
    assert.match((await post(otherPath + '/orders/' + outdated.id + '/status', { status: 'completed' }, 409)).message,
      /Cancel this outdated estimate order/);
    assert.deepEqual((await request(otherPath + '/charges')).charges, []);
    assert.equal((await request(otherPath + '/orders'))[0].status, 'ordered');

    const treatment = await post(otherPath + '/clinical-actions', { kind: 'treatment', catalog_item_id: lab.id });
    const finishStandalone = (order, expected = 201) => post(otherPath + '/orders/' + order.id + '/status', { status: 'completed' }, expected);
    const alternateProvider = doctors.find(row => row.id !== otherVisit.provider_id);
    const newStandalone = provider_id => post(otherPath + '/orders', { catalog_item_id: lab.id, provider_id });
    const separate = await Promise.all([newStandalone(alternateProvider.id), newStandalone()]);
    const captured = await Promise.all(separate.map(order => finishStandalone(order)));
    assert.deepEqual(await finishStandalone(separate[0]), captured[0]);
    assert.equal(new Set([treatment.charge_id, ...captured.map(row => row.charge_id)]).size, 3);
    assert.ok(captured.every(row => row.charge_status === 'included'));
    const { duplicate_charges: overlapping } = await request(otherPath + '/charge-reconciliation');
    assert.deepEqual(new Set(overlapping.map(row => row.id)),
      new Set([treatment.charge_id, ...captured.map(row => row.charge_id)]));
    assert.deepEqual(captured.map(row => overlapping.find(charge => charge.id === row.charge_id).provider_id),
      [alternateProvider.id, otherVisit.provider_id]);
    assert.deepEqual(captured.map(row => overlapping.find(charge => charge.id === row.charge_id).source_action),
      separate.map(row => 'order:' + row.id));

    const bundleConversion = { version: revised.version, lines: [{ item_id: bundle.id, quantity: 2 }] };
    const bundleCharges = (await post(otherPath + '/charges/convert', bundleConversion))
      .filter(row => row.estimate_bundle_id === bundle.id);
    assert.equal(bundleCharges.length, 2);
    const activePart = bundleCharges.find(row => row.item_id === exam.id);
    const excludedPart = bundleCharges.find(row => row.item_id === procedure.id);
    await post(otherPath + '/charges/' + excludedPart.id + '/exclude', { reason: 'Reconcile one bundle component' });
    const beforeBundleOrders = await request(otherPath + '/orders');
    const mismatchedConversion = await post(otherPath + '/orders/from-estimate', {
      ...bundleConversion, lines: [{ item_id: bundle.id, quantity: 1 }],
    }, 409);
    assert.equal(mismatchedConversion.message, 'Exclude the remaining bundle charges before ordering a different quantity.');
    assert.deepEqual(await request(otherPath + '/orders'), beforeBundleOrders);
    const plannedParts = (await post(otherPath + '/orders/from-estimate', {
      ...bundleConversion, lines: [{ ...bundleConversion.lines[0], provider_id: alternateProvider.id }],
    })).filter(row => row.estimate_bundle_id === bundle.id);
    assert.equal(plannedParts.length, 2);
    const activePartOrder = plannedParts.find(row => row.catalog_item_id === activePart.item_id);
    const activePartOrderPath = otherPath + '/orders/' + activePartOrder.id;
    const editedPart = await patch(activePartOrderPath, { quantity: activePartOrder.quantity + 1 });
    const mismatchedCapture = await finishStandalone(editedPart, 409);
    assert.equal(mismatchedCapture.message, 'Exclude the existing bundle charge with a different quantity before completing this order.');
    assert.deepEqual((await request(otherPath + '/orders')).find(row => row.id === editedPart.id), editedPart);
    assert.deepEqual((await request(otherPath + '/charges')).charges.find(row => row.id === activePart.id), activePart);
    await patch(activePartOrderPath, { quantity: activePartOrder.quantity });
    const linkedPart = await finishStandalone(activePartOrder);
    assert.equal(linkedPart.status, 'completed');
    assert.equal(linkedPart.charge_status, 'included');
    assert.equal(linkedPart.charge_id, activePart.id);
    assert.deepEqual(await finishStandalone(activePartOrder), linkedPart);
    const activeBundleCharges = async () => (await request(otherPath + '/charges')).charges
      .filter(row => row.estimate_bundle_id === bundle.id);
    assert.deepEqual(await activeBundleCharges(), [{
      ...activePart, provider_id: alternateProvider.id, provider_name: alternateProvider.name,
    }]);
    const replacedPart = await finishStandalone(plannedParts.find(row => row.catalog_item_id === excludedPart.item_id));
    assert.equal(replacedPart.charge_status, 'included');
    assert.notEqual(replacedPart.charge_id, excludedPart.id);
    assert.deepEqual((await activeBundleCharges()).map(row => row.id).sort(), [activePart.id, replacedPart.charge_id].sort());
    assert.ok((await request(otherPath + '/charge-reconciliation')).excluded_charges.some(row => row.id === excludedPart.id));
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)');
    await admin.end();
  }
});
