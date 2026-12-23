import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('one-step visit actions and clinical alert overrides', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const name = 'ovc_visit_actions_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + name);
    url.pathname = '/' + name;
    const port = Number(process.env.TEST_PORT ?? 3001) + 72;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    async function request(path, status = 200, method = 'GET', body, cookie = vet) {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
        method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
      });
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return path === 'auth/login' ? response.headers.get('set-cookie').split(';')[0] : data;
    }
    const login = name => request('auth/login', 200, 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' }, '');
    const [vet, manager, tech, reception] = await Promise.all(['maya', 'admin', 'jamie', 'avery'].map(login));
    const { location: { id: location, today } } = await request('inventory', 200, 'GET', undefined, manager);
    const { rows: visits } = await db.query(`SELECT a.id,a.version,a.patient_id,p.species FROM scheduling.appointment a
      JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
      JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
      WHERE a.status IN ('with_doctor','ready_for_checkout') ORDER BY a.starts_at`);
    const dog = visits.find(row => row.species === 'Dog' && row.id);
    const cat = visits.find(row => row.species === 'Cat');
    const path = row => 'appointments/' + row.id;
    const actions = row => path(row) + '/clinical-actions';
    const note = row => request(path(row) + '/visit');
    const submit = (row, body, status = 201, cookie = vet) => request(actions(row), status, 'POST', body, cookie);
    const catalog = body => request('catalog', 201, 'POST', body, manager);
    const service = (await request('catalog')).find(row => row.kind === 'service' && row.fees.some(fee => fee.level === 'standard'));
    const { id: product } = await catalog({ code: 'VISIT-DOSE', description: 'Visit vaccine', kind: 'product', category: 'Vaccines',
      unit: 'dose', track_stock: true, purchase_cost_minor: 1000, markup_bps: 2000 });
    await request('inventory/movements', 201, 'POST', { location_id: location, kind: 'receive', item_id: product,
      lot_number: 'VISIT-LOT', quantity: 5, reason: 'Integration fixture' }, manager);
    const { id: bundle } = await catalog({ code: 'VISIT-KIT', description: 'Visit care kit', kind: 'bundle', category: 'Kits',
      unit: 'kit', components: [{ item_id: product, quantity: 2 }, { item_id: service.id, quantity: 1 }] });
    const stock = async () => (await request(actions(dog))).lots.find(lot => lot.item_id === product);
    const alertReport = () => request('clinical-alerts/analytics', 200, 'GET', undefined, manager);
    const rule = (code, status, tier_override, expected = 201, cookie = manager) => request('clinical-alerts/rules/' + code,
      expected, 'POST', { status, tier_override, tuning_note: 'Review warning performance' }, cookie);

    await t.test('bundle note, draft charge and inventory commit together or all roll back', async () => {
      const initial = await request(actions(dog));
      assert.deepEqual(initial.actions, []);
      assert.equal(initial.catalog.find(row => row.id === bundle).components.length, 2);
      assert.deepEqual((await alertReport()).recent_overrides, []);
      await request(actions(dog), 403, 'GET', undefined, reception);
      const treatment = { kind: 'treatment', catalog_item_id: bundle };
      await submit(dog, { ...treatment, quantity: 3 }, 409);
      assert.deepEqual((await request(actions(dog))).actions, []);
      assert.equal((await stock()).on_hand, 5);
      const row = await submit(dog, treatment);
      assert.match((await note(dog)).note.plan, /Treatment: Visit care kit/);
      assert.deepEqual(row.stock_summary.map(move => move.quantity), [-2]);
      assert.equal((await stock()).on_hand, 3);
      const { rows: [charge] } = await db.query('SELECT price,source_action FROM billing.charge WHERE id=$1', [row.charge_id]);
      assert.equal(charge.price.components.length, 2);
      assert.equal(charge.source_action, 'visit_action:' + row.id);
    });

    await t.test('selected vaccine consumes one dose and stays linked to its own charge', async () => {
      const lot = await stock();
      const input = { kind: 'vaccine', catalog_item_id: product, vaccination: { vaccine_name: 'Visit vaccine', route: 'SC', site: 'Left shoulder' } };
      await submit(dog, input, 400);
      const row = await submit(dog, { ...input, vaccination: { ...input.vaccination, stock_lot_id: lot.id } });
      assert.match((await note(dog)).note.objective, /Vaccination: Visit vaccine \(lot VISIT-LOT, SC, Left shoulder\)/);
      assert.deepEqual(row.stock_summary.map(move => move.quantity), [-1]);
      assert.equal((await stock()).on_hand, 2);
      const { rows } = await db.query('SELECT charge_id FROM inventory.vaccination_charge WHERE vaccination_id=$1', [row.vaccination_id]);
      assert.equal(rows[0].charge_id, row.charge_id);
    });

    await t.test('one-step rabies vaccination passes the tag through to the signed certificate', async () => {
      await submit(dog, { kind: 'vaccine', vaccination: { vaccine_name: 'Distemper', tag_number: 'R-125' } }, 400);
      const row = await submit(dog, { kind: 'vaccine', vaccination: { vaccine_name: 'Rabies', tag_number: 'R-125' } });
      const vaccinePath = 'patients/' + dog.patient_id + '/vaccines/' + row.vaccination_id;
      await request(vaccinePath + '/sign', 201, 'POST', {});
      const { rows: [{ rabies_tag, certificate_lines }] } = await db.query(
        'SELECT rabies_tag,certificate_lines FROM clinical.vaccination WHERE id=$1', [row.vaccination_id]);
      assert.equal(rabies_tag, 'R-125');
      assert.ok(certificate_lines.some(line => line.includes('R-125')));
    });

    const rx = { drug: 'Baytril', ingredients: 'enrofloxacin', strength: '20', strength_unit: 'mg/tablet',
      dose: '20', dose_unit: 'mg', route: 'By mouth', frequency: 'Every 24 hours', weight_kg: '4',
      duration_days: 3, quantity: '3', quantity_unit: 'tablets', refills: 0 };
    await t.test('vaccinations default to the historical visit date and accept a different administration date', async () => {
      const { rows: [original] } = await db.query('SELECT starts_at,ends_at FROM scheduling.appointment WHERE id=$1', [dog.id]);
      const daysAgo = days => new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10);
      try {
        await db.query(`UPDATE scheduling.appointment SET starts_at=starts_at-interval '7 days',
          ends_at=ends_at-interval '7 days' WHERE id=$1`, [dog.id]);
        const record = vaccination => submit(dog, { kind: 'vaccine', vaccination: { vaccine_name: 'Rabies', ...vaccination } });
        const older = await record({ due_on: daysAgo(2), rabies_tag: 'LEGACY-TAG' });
        const specified = await record({ administered_on: daysAgo(6), due_on: daysAgo(1) });
        const { rows } = await db.query(`SELECT v.id,v.administered_on::text,v.rabies_tag,r.due_on::text
          FROM clinical.vaccination v JOIN scheduling.patient_recall r ON r.vaccination_id=v.id
          WHERE v.id=ANY($1::uuid[])`, [[older.vaccination_id, specified.vaccination_id]]);
        assert.deepEqual(rows.find(row => row.id === older.vaccination_id),
          { id: older.vaccination_id, administered_on: daysAgo(7), rabies_tag: 'LEGACY-TAG', due_on: daysAgo(2) });
        assert.equal(rows.find(row => row.id === specified.vaccination_id)?.administered_on, daysAgo(6));
      } finally {
        await db.query('UPDATE scheduling.appointment SET starts_at=$2,ends_at=$3 WHERE id=$1',
          [dog.id, original.starts_at, original.ends_at]);
      }
    });
    await t.test('replayed source UUIDs deduplicate regardless of case', async () => {
      const source = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
      const add = (source_action, quantity = 1, status = 201) => request(path(dog) + '/charges', status, 'POST', {
        item_id: service.id, level: 'standard', source_action, quantity,
      });
      const first = await add(source.toUpperCase());
      assert.deepEqual(await add(source), first);
      await add(source.toUpperCase(), 2, 409);
      const { rows } = await db.query('SELECT id,source_action FROM billing.charge WHERE appointment_id=$1 AND lower(source_action)=$2',
        [dog.id, source]);
      assert.deepEqual(rows, [{ id: first.id, source_action: source }]);
    });
    await t.test('one-step treatment claims a converted estimate charge and its original stock movement', async () => {
      const visitPath = path(dog);
      const { id: item } = await catalog({ code: 'EST-DOSE', description: 'Estimated treatment', kind: 'product',
        category: 'Treatments', unit: 'dose', track_stock: true, purchase_cost_minor: 1000, markup_bps: 2000 });
      await request('inventory/movements', 201, 'POST', { location_id: location, kind: 'receive', item_id: item,
        lot_number: 'EST-LOT', quantity: 3, reason: 'Integration fixture' }, manager);
      const onHand = async () => (await request(actions(dog))).lots.find(lot => lot.item_id === item).on_hand;
      const treatment = { kind: 'treatment', catalog_item_id: item };
      await request(visitPath + '/estimates', 201, 'POST', { version: 0, expires_on: today, level: 'standard',
        lines: [{ item_id: item, optional: false, low_quantity: 1, high_quantity: 1 }] });
      await request(visitPath + '/estimates/decision', 201, 'POST', { version: 1, status: 'approved', signer: 'Test',
        signature: 'Test', selected_optional: [], authorized: true });
      const charges = await request(visitPath + '/charges/convert', 201, 'POST', {
        version: 1, lines: [{ item_id: item, quantity: 1 }],
      });
      const converted = charges.find(charge => charge.item_id === item);
      assert.equal(converted.estimate_version, 1);
      const { rows: [move] } = await db.query('SELECT id FROM inventory.movement WHERE charge_id=$1', [converted.id]);
      assert.equal(await onHand(), 2);
      const linked = await submit(dog, treatment);
      assert.equal(linked.charge_id, converted.id);
      assert.deepEqual(linked.stock_summary.map(entry => entry.id), [move.id]);
      assert.equal(await onHand(), 2);
      const { rows } = await db.query('SELECT source_action FROM billing.charge WHERE appointment_id=$1 AND item_id=$2',
        [dog.id, item]);
      assert.deepEqual(rows, [{ source_action: 'visit_action:' + linked.id }]);
      assert.notEqual((await submit(dog, treatment)).charge_id, converted.id);
      assert.equal(await onHand(), 1);
    });
    const prescribe = (row, values, status, cookie) => submit(row, { kind: 'prescription', prescription: { ...rx, ...values } }, status, cookie);
    await t.test('fix events require write permission and a recent alert for the same patient and code', async () => {
      const event = { alert_code: 'dose_below_minimum', patient_id: dog.patient_id, source: 'prescription', outcome: 'fixed' };
      const record = (status, body = event, cookie = vet) => request('clinical-alerts/events', status, 'POST', body, cookie);
      const { rows: [{ id: reader }] } = await db.query("SELECT id FROM identity.staff WHERE email='avery@willowcreek.vet'");
      await request('staff/' + reader + '/grants', 200, 'PUT', { grants: [{ permission: 'clinical.read', effect: 'grant' }] }, manager);
      await record(403, event, reception);
      await record(404, { ...event, patient_id: randomUUID() });
      await record(409);
      await db.query(`INSERT INTO clinical.alert_event (tenant_id,location_id,alert_code,tier,outcome,patient_id,source,actor_id,created_at,context)
        SELECT tenant_id,$2,$3,'interruptive_warning','shown',id,'prescription',$4,now() - interval '31 minutes','{"preview":true}'
        FROM registry.patient WHERE id=$1`, [dog.patient_id, location, event.alert_code, reader]);
      await record(409);
      const rxPath = 'patients/' + dog.patient_id + '/prescriptions';
      await request(rxPath + '/calculate', 201, 'POST', { ...rx, rate_mg_kg: '4' });
      await record(409, { ...event, patient_id: cat.patient_id });
      await record(409, { ...event, alert_code: 'dose_above_maximum' });
      await record(201);
    });
    await t.test('hard stops, one-click fix event and passive information without acknowledgement', async () => {
      await prescribe(cat, {}, 403, tech);
      const blocked = await prescribe(cat, { dose: '24', override_reason: 'Cannot override' }, 409);
      const high = blocked.alerts.find(alert => alert.code === 'feline_enrofloxacin_max');
      assert.equal(high.tier, 'hard_stop');
      assert.equal(high.fix.label, 'Use 5 mg/kg max: set dose');
      assert.deepEqual((await request(actions(cat))).actions, []);
      await request('clinical-alerts/events', 201, 'POST', { alert_code: high.code, patient_id: cat.patient_id,
        appointment_id: cat.id, source: 'visit_action', outcome: 'fixed' });
      const corrected = await prescribe(cat, high.fix.patch);
      assert.ok(corrected.prescription_id);
      const { rows: [{ safety }] } = await db.query('SELECT safety FROM clinical.prescription WHERE id=$1', [corrected.prescription_id]);
      assert.deepEqual(safety.alerts.map(alert => alert.tier), ['passive_info']);
      const allergy = await request('patients/' + dog.patient_id + '/chart/entries', 201, 'POST',
        { kind: 'allergy', title: 'Fluoroquinolones', detail: 'Previous reaction', occurred_on: today });
      const allergic = await prescribe(dog, { override_reason: 'Cannot override' }, 409);
      assert.ok(allergic.alerts.some(alert => alert.code === 'allergy' && alert.tier === 'hard_stop'));
      await request('patients/' + dog.patient_id + '/chart/entries/' + allergy.id + '/resolve', 200, 'PATCH', {});
      assert.equal((await alertReport()).metrics.find(row => row.alert_code === high.code).fixed_count, 1);
    });

    await t.test('warnings require a reason and managers can tune or retire high-rate rules', async () => {
      const warning = { dose: '16' };
      const rejected = await prescribe(dog, { ...warning, review_warnings: true }, 400);
      assert.equal(rejected.alerts[0].code, 'dose_below_minimum');
      assert.equal(rejected.alerts[0].tier, 'interruptive_warning');
      assert.equal(rejected.alerts[0].fix.patch.dose, '20');
      for (let i = 0; i < 10; i++) await prescribe(dog, { ...warning, override_reason: 'Reviewed against current reference' });
      const report = await alertReport();
      const metric = report.metrics.find(row => row.alert_code === 'dose_below_minimum');
      assert.equal(metric.override_rate, 100 * 10 / 11);
      assert.equal(metric.needs_review, true);
      assert.equal(report.recent_overrides[0].actor_name, 'Dr. Maya Chen');
      assert.equal(report.recent_overrides[0].override_reason, 'Reviewed against current reference');
      await rule('dose_below_minimum', 'retired', undefined, 403, tech);
      await rule('feline_enrofloxacin_max', 'retired', undefined, 409);
      await rule('dose_below_minimum', 'retuned', 'passive_info');
      await prescribe(dog, warning);
      assert.equal((await alertReport()).metrics.find(row => row.alert_code === 'dose_below_minimum').effective_tier, 'passive_info');
      await rule('dose_below_minimum', 'retired');
      await prescribe(dog, warning);
      await rule('dose_below_minimum', 'active');
      await prescribe(dog, warning, 400);
    });

    await t.test('a signed note stays immutable and records an attributed addendum', async () => {
      const { note: draft } = await note(dog);
      const { version, subjective, objective, assessment, plan, weight_kg } = draft;
      await request(path(dog) + '/visit/note', 200, 'PUT', { version, subjective, objective, assessment, plan, weight_kg, sign: true });
      await submit(dog, { kind: 'vaccine', vaccination: { vaccine_name: 'No catalog vaccine' } }, 409, tech);
      const recorded = await submit(dog, { kind: 'vaccine', vaccination: { vaccine_name: 'No catalog vaccine' } });
      assert.equal(recorded.note_section, 'addendum');
      const fresh = await note(dog);
      assert.equal(fresh.note.objective, draft.objective);
      assert.match(fresh.addenda.at(-1).body, /No catalog vaccine/);
    });

    await t.test('patient merge relinks visit actions and alert events without rewriting the audit details', async () => {
      const { rows: [{ client_id }] } = await db.query('SELECT client_id FROM registry.patient WHERE id=$1', [dog.patient_id]);
      const survivor = await request('clients/' + client_id + '/patients', 201, 'POST', { name: 'Surviving dog', species: 'Dog' }, manager);
      const eventSnapshot = patientId => db.query(`SELECT to_jsonb(e) - 'patient_id' AS details FROM clinical.alert_event e
        WHERE patient_id=$1 ORDER BY e.id`, [patientId]).then(result => result.rows);
      const before = await eventSnapshot(dog.patient_id);
      const actionIds = (await request(actions(dog))).actions.map(row => row.id);
      assert.ok(before.length && actionIds.length);
      await request('clients/' + client_id + '/patients/' + dog.patient_id + '/merge', 201, 'POST', {
        target_id: survivor.id, reason: 'Verified duplicate patient',
      }, manager);
      assert.deepEqual(await eventSnapshot(survivor.id), before);
      const { rows } = await db.query('SELECT id,patient_id FROM clinical.visit_action WHERE appointment_id=$1', [dog.id]);
      assert.deepEqual(rows.map(row => row.id).sort(), actionIds.sort());
      assert.ok(rows.every(row => row.patient_id === survivor.id));
      assert.equal((await db.query('SELECT id FROM registry.patient WHERE id=$1', [dog.patient_id])).rowCount, 0);
      await assert.rejects(db.query("UPDATE clinical.alert_event SET source='edited' WHERE patient_id=$1", [survivor.id]),
        /Posted records cannot be changed/);
    });
  } finally {
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
