import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { extractText } from 'unpdf';
import { readCsv } from '../dist/server/import-csv.js';
import { importFields, importFiles } from '../dist/shared/clinic-import.js';

const cutoverZeros = { clients: 0, patients: 0, catalog: 0, opening_balances: 0, appointments: 0, reminders: 0 };

test('wellness plans, pet insurance and CSV registry import', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const database = 'ovc_extension_' + randomBytes(8).toString('hex');
  let db, server;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    const port = Number(process.env.TEST_PORT ?? 3001) + 43;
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
    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    let adminCookie;
    async function request(path, method = 'GET', body, status = 200, cookie = adminCookie) {
      const response = await fetch(base + path, { method, headers: {
        ...(cookie ? { cookie } : {}), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const type = response.headers.get('content-type') ?? '';
      const data = type.includes('json') ? JSON.parse(new TextDecoder().decode(bytes)) : bytes;
      assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return { data, headers: response.headers, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const login = async name => (await request('auth/login', 'POST',
      { email: name + '@willowcreek.vet', password: 'demo1234' }, 200)).cookie;
    adminCookie = await login('admin');
    const reception = await login('avery');
    const { data: clinic } = await request('clinic');
    const { rows: [dog, cat] } = await db.query(`SELECT a.id,a.version,a.patient_id,a.client_id
      FROM scheduling.appointment a WHERE a.reason IN ('Annual wellness exam','Reduced appetite') ORDER BY a.starts_at`);
    const { rows: [{ id: exam }] } = await db.query("SELECT id FROM billing.catalog_item WHERE code='EXAM'");
    const enrollPath = 'patients/' + dog.patient_id + '/wellness-enrollments';
    let receipt, signedClaimText;

    await t.test('wellness consent, plan ledger, partial line coverage, conflicting checkout, and void recovery', async () => {
      const plan = { name: 'Essential Dog Wellness', price_minor: 12000, term_days: 365, species: 'Dog',
        renewal_terms: 'Renew with fresh consent.', cancellation_terms: 'Cancel through reception.',
        services: [{ item_id: exam, quantity: 1 }] };
      await request('wellness-plans', 'POST', plan, 403, reception);
      const { data: tier } = await request('wellness-plans', 'POST', plan, 201);
      await request('wellness-plans', 'POST', { ...plan, name: plan.name.toUpperCase() }, 409);
      const input = { plan_id: tier.id, owner_id: dog.client_id, consent_name: 'Olivia Bennett', owner_consented: true };
      await request(enrollPath, 'POST', { ...input, owner_consented: false }, 400);
      await request('patients/' + cat.patient_id + '/wellness-enrollments', 'POST', { ...input, owner_id: cat.client_id }, 409);
      const { data: enrollment } = await request(enrollPath, 'POST', input, 201);
      await request(enrollPath, 'POST', input, 409);
      await request(enrollPath + '/' + enrollment.id + '/transactions', 'POST',
        { kind: 'payment', amount_minor: 12000, method: 'cash', reference: 'Plan receipt 102' }, 201);
      await request(enrollPath + '/' + enrollment.id + '/transactions', 'POST',
        { kind: 'refund', amount_minor: 12001, method: 'cash', reference: 'Too much' }, 409);
      await request(enrollPath + '/' + enrollment.id + '/transactions', 'POST',
        { kind: 'refund', amount_minor: 1000, method: 'cash', reference: 'Plan adjustment' }, 201);
      const { rows: [second] } = await db.query(`
        WITH added AS (
          INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
          SELECT tenant_id,location_id,client_id,patient_id,provider_id,type_id,
            starts_at+interval '8 hours',ends_at+interval '8 hours','Second wellness visit','ready_for_checkout'
          FROM scheduling.appointment WHERE id=$1 RETURNING *
        ), visit AS (
          INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id)
          SELECT tenant_id,location_id,id,patient_id FROM added
        ) SELECT id,version FROM added`, [dog.id]);
      await db.query("UPDATE scheduling.appointment SET status='ready_for_checkout' WHERE id=$1", [dog.id]);
      const prepare = async visit => {
        const path = 'appointments/' + visit.id;
        const { data: charge } = await request(path + '/charges', 'POST', { item_id: exam, quantity: 2, level: 'standard' }, 201);
        assert.equal((await request(path + '/checkout?include=account')).data.wellness.services[0].remaining, 1);
        const payload = { version: visit.version, acknowledge_unsigned: true, payments: [], charge_ids: [charge.id],
          wellness: { enrollment_id: enrollment.id, redemptions: [{ charge_id: charge.id, component: 0, quantity: 1 }] } };
        return { path, payload, charge };
      };
      const first = await prepare(dog), next = await prepare(second);
      await request(next.path + '/visit/note', 'PUT', {
        version: 0, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, sign: true,
        exam: { general: 'normal', eyes_ears: 'normal', oral: 'abnormal', cardiovascular: 'normal', respiratory: 'normal',
          abdomen: 'normal', skin_coat: 'normal', musculoskeletal: 'normal', neurologic: 'normal', urogenital: 'not_examined' },
      });
      await request(next.path + '/visit/addenda', 'POST', { body: 'Here for a routine wellness exam.' }, 201);
      await request(first.path + '/checkout', 'POST', { ...first.payload, wellness: {
        ...first.payload.wellness, redemptions: [{ ...first.payload.wellness.redemptions[0], quantity: 2 }],
      } }, 409);
      ({ data: receipt } = await request(first.path + '/checkout', 'POST', first.payload, 201));
      assert.equal(receipt.lines[0].quantity, 2);
      assert.equal(receipt.lines[0].wellness_quantity, 1);
      assert.equal(Number(receipt.total_minor), Number(receipt.lines[0].wellness_savings_minor));
      assert.equal(Number(receipt.total_minor), Number(receipt.lines[0].amount_minor));
      await request(first.path + '/checkout', 'POST', first.payload, 409);
      await request(next.path + '/checkout', 'POST', next.payload, 409);
      const { data: rows } = await request(enrollPath);
      assert.equal(rows[0].plan.id, tier.id);
      assert.equal(rows[0].services[0].remaining, 0);
      assert.deepEqual(rows[0].transactions.map(entry => entry.kind), ['payment', 'refund']);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM billing.payment')).rows[0].n, 0);
      await request('invoices/' + receipt.invoice_id + '/void', 'POST', { reason: 'Incorrect invoice' }, 201);
      assert.equal((await request(enrollPath)).data[0].services[0].remaining, 1);
      ({ data: receipt } = await request(next.path + '/checkout', 'POST', next.payload, 201));
      await request(enrollPath + '/' + enrollment.id + '/cancel', 'PUT', { reason: 'Owner requested cancellation' });
      assert.equal((await request(enrollPath)).data[0].status, 'cancelled');
    });

    await t.test('wellness cash payments and refunds appear in reconciliation', async () => {
      const { data } = await request('billing/reconciliation?date=' + clinic.today);
      assert.equal(data.cash, '12000');
      assert.equal(data.refunds_by_method.cash, '1000');
    });

    await t.test('insurance policy eligibility, invoice-linked claims, and an audited form', async () => {
      const policy = { insurer: 'Example Pet Insurance', policy_number: 'PET-101', holder: 'Olivia Bennett', starts_on: clinic.today };
      const policyPath = 'patients/' + dog.patient_id + '/insurance-policies';
      const { data: own } = await request(policyPath, 'POST', policy, 201);
      await request(policyPath, 'POST', policy, 409);
      const { data: other } = await request('patients/' + cat.patient_id + '/insurance-policies', 'POST', policy, 201);
      const { data: expired } = await request(policyPath, 'POST', { ...policy, policy_number: 'OLD-1', starts_on: null, ends_on: '2020-01-01' }, 201);
      const path = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      await request(path, 'POST', { policy_id: other.id }, 404);
      await request(path, 'POST', { policy_id: expired.id }, 404);
      let { data: claim } = await request(path, 'POST', { policy_id: own.id }, 201);
      await request(path, 'POST', { policy_id: own.id }, 409);
      await request(path + '/' + claim.id, 'PUT', { status: 'paid', version: claim.version, notes: '', claim_reference: '' }, 409);
      for (const status of ['submitted', 'denied', 'submitted', 'approved', 'paid']) {
        ({ data: claim } = await request(path + '/' + claim.id, 'PUT',
          { status, version: claim.version, claim_reference: 'INS-985', notes: 'Tracked externally.' }));
      }
      assert.equal((await request(path)).data.claims[0].status, 'paid');
      const form = path + '/' + claim.id + '/form.pdf';
      await request(form, 'GET', undefined, 403, reception);
      const { data: pdf } = await request(form);
      const { text } = await extractText(pdf, { mergePages: true });
      assert.match(text, /Pet insurance claim form/);
      assert.match(text, /PET-101/);
      assert.match(text, /Invoice #/);
      assert.match(text, /Visit records/);
      assert.match(text, /Here for a routine wellness exam/);
      signedClaimText = text;
      assert.equal((await db.query('SELECT count(*)::int AS n FROM billing.payment')).rows[0].n, 0);
    });

    await t.test('claim forms include signed structured exam findings without blank SOAP sections', () => {
      assert.match(signedClaimText, /Signed by:/);
      assert.match(signedClaimText, /Oral & dental: Abnormal/);
      assert.match(signedClaimText, /Urogenital: Not examined/);
      assert.doesNotMatch(signedClaimText, /(?:Subjective|Objective|Assessment|Plan):/);
    });

    await t.test('policy corrections refresh draft claims but do not alter submitted forms', async () => {
      const policies = 'patients/' + dog.patient_id + '/insurance-policies';
      const claims = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      const { data: policy } = await request(policies, 'POST', { insurer: 'Correction test', policy_number: 'TYPO-415' }, 201);
      const { data: draft } = await request(claims, 'POST', { policy_id: policy.id }, 201);
      const policyPath = policies + '/' + policy.id;
      const claimPath = claims + '/' + draft.id;
      const { data: corrected } = await request(policyPath, 'PUT', { ...policy, policy_number: 'CORRECT-415' });
      const pdfText = async () => (await extractText((await request(claimPath + '/form.pdf')).data, { mergePages: true })).text;
      assert.match(await pdfText(), /Policy number: CORRECT-415/);
      const submit = { status: 'submitted', version: draft.version, notes: '', claim_reference: '' };
      await request(claimPath, 'PUT', submit, 409);
      await request(claimPath, 'PUT', { ...submit, version: draft.version + 1 });
      await request(policyPath, 'PUT', { ...corrected, policy_number: 'RENEWED-415' });
      assert.match(await pdfText(), /Policy number: CORRECT-415/);
    });

    await t.test('changing a policy outside the visit date does not rewrite draft claim forms', async () => {
      const policies = 'patients/' + dog.patient_id + '/insurance-policies';
      const claims = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      const { data: policy } = await request(policies, 'POST', { insurer: 'Renewal test', policy_number: 'ORIGINAL-910' }, 201);
      const { data: draft } = await request(claims, 'POST', { policy_id: policy.id }, 201);
      const policyPath = policies + '/' + policy.id;
      const form = claims + '/' + draft.id + '/form.pdf';
      const pdfText = async () => (await extractText((await request(form)).data, { mergePages: true })).text;
      const { data: renewed } = await request(policyPath, 'PUT', { ...policy, policy_number: 'FUTURE-910', starts_on: '2099-01-01' });
      assert.match(await pdfText(), /Policy number: ORIGINAL-910/);
      await request(policyPath, 'PUT', { ...renewed, policy_number: 'EXPIRED-910', starts_on: null, ends_on: '2000-01-01' });
      assert.match(await pdfText(), /Policy number: ORIGINAL-910/);
    });

    await t.test('refreshing a draft does not take another claim’s policy snapshot', async () => {
      const policies = 'patients/' + dog.patient_id + '/insurance-policies';
      const claims = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      const { data: original } = await request(policies, 'POST', { insurer: 'Draft collision test', policy_number: 'DRAFT-843' }, 201);
      const { data: first } = await request(claims, 'POST', { policy_id: original.id }, 201);
      await request(policies + '/' + original.id, 'PUT', { ...original, policy_number: 'RENEWED-843', starts_on: '2099-01-01' });
      const { data: other } = await request(policies, 'POST', { insurer: original.insurer, policy_number: 'OTHER-843' }, 201);
      const { data: second } = await request(claims, 'POST', { policy_id: other.id }, 201);
      await request(policies + '/' + other.id, 'PUT', { ...other, policy_number: 'draft-843' });
      const { data } = await request(claims);
      const drafts = data.claims.filter(claim => claim.id === first.id || claim.id === second.id);
      assert.deepEqual(drafts.map(claim => claim.policy_number).sort(), ['DRAFT-843', 'OTHER-843']);
      for (const draft of [first, second]) {
        await request(claims + '/' + draft.id, 'PUT',
          { status: 'submitted', version: draft.version, notes: '', claim_reference: '' });
      }
    });

    await t.test('chart demographics use current insurance policies instead of legacy text', async () => {
      const patient = 'patients/' + cat.patient_id;
      await db.query("UPDATE registry.patient SET insurer='Legacy Insurer',insurance_policy='LEGACY-1' WHERE id=$1", [cat.patient_id]);
      const policies = await request(patient + '/insurance-policies');
      const policy = policies.data.find(row => row.policy_number === 'PET-101');
      assert.ok(policy);
      const chart = async () => (await request(patient + '/chart')).data.insurance_policies;
      assert.deepEqual(await chart(), [{ id: policy.id, insurer: policy.insurer, policy_number: 'PET-101' }]);
      await request(patient + '/insurance-policies/' + policy.id, 'PUT', { ...policy, policy_number: 'FELINE-101' });
      assert.deepEqual(await chart(), [{ id: policy.id, insurer: policy.insurer, policy_number: 'FELINE-101' }]);
    });

    await t.test('a duplicate policy inherited from a merged patient cannot start a second claim', async () => {
      const pets = 'clients/' + dog.client_id + '/patients';
      const { data: duplicate } = await request(pets, 'POST', { name: 'Duplicate wellness patient', species: 'Dog' }, 201);
      const { data: policy } = await request('patients/' + duplicate.id + '/insurance-policies', 'POST',
        { insurer: 'EXAMPLE PET INSURANCE', policy_number: 'pet-101' }, 201);
      await request(pets + '/' + duplicate.id + '/merge', 'POST',
        { target_id: dog.patient_id, reason: 'Duplicate patient record' }, 201);
      const path = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      await request(path, 'POST', { policy_id: policy.id }, 409);
    });

    await t.test('duplicate claims match the submitted policy snapshot, not the edited policy', async () => {
      const insurer = 'Snapshot Insurance';
      const policyPath = 'patients/' + dog.patient_id + '/insurance-policies';
      const claims = 'invoices/' + receipt.invoice_id + '/insurance-claims';
      const { data: original } = await request(policyPath, 'POST', { insurer, policy_number: 'SUBMITTED-683' }, 201);
      const { data: draft } = await request(claims, 'POST', { policy_id: original.id }, 201);
      await request(claims + '/' + draft.id, 'PUT',
        { status: 'submitted', version: draft.version, notes: '', claim_reference: '' });
      await request(policyPath + '/' + original.id, 'PUT', { ...original, policy_number: 'OTHER-683' });
      const pets = 'clients/' + dog.client_id + '/patients';
      const { data: duplicate } = await request(pets, 'POST', { name: 'Snapshot duplicate patient', species: 'Dog' }, 201);
      const sourcePolicies = 'patients/' + duplicate.id + '/insurance-policies';
      const { data: eligible } = await request(sourcePolicies, 'POST', { insurer, policy_number: 'OTHER-683' }, 201);
      const { data: alreadyClaimed } = await request(sourcePolicies, 'POST', { insurer, policy_number: 'submitted-683' }, 201);
      await request(pets + '/' + duplicate.id + '/merge', 'POST', { target_id: dog.patient_id, reason: 'Duplicate patient record' }, 201);
      await request(claims, 'POST', { policy_id: eligible.id }, 201);
      await request(claims, 'POST', { policy_id: alreadyClaimed.id }, 409);
    });

    await t.test('CSV mapping, rejected and duplicate rows, dry run, atomic apply, and safe rerun', async () => {
      const clients = '\uFEFFLegacy ID,Full Name,Email\r\nC-9,"Ada ""AJ"", Jones",ada@example.test\r\n';
      const patients = 'source_id,client_source_id,name,species,birth_date,microchip\nP-9,C-9,Luna,Cat,2020-01-02,CSV-CHIP-9';
      const payload = { source: 'Legacy sample', clients, patients,
        mapping: { clients: { source_id: 'Legacy ID', name: 'Full Name', email: 'Email' } } };
      await request('clinic-import/preview', 'POST', payload, 403, reception);
      const { data: invalid } = await request('clinic-import/preview', 'POST', {
        ...payload, clients: clients + 'C-10,Existing Contact,olivia@example.test\nC-11,Invalid,not-an-email',
        patients: patients + '\nP-10,C-9,Copy,Cat,,985141000000001\nP-11,unknown,Lost,Cat,,\nP-12,C-9,Future,Cat,9999-01-01,',
      }, 201);
      assert.deepEqual(invalid.clients.map(row => row.status), ['ready', 'duplicate', 'rejected']);
      assert.deepEqual(invalid.patients.map(row => row.status), ['ready', 'duplicate', 'rejected', 'rejected']);
      assert.equal(invalid.can_apply, false);
      await request('clinic-import/apply', 'POST', { ...payload, patients: patients + '\nP-10,C-9,Copy,Cat,,985141000000001' }, 409);
      await request('clinic-import/preview', 'POST', { ...payload, clients: 'source_id,name\nC-9,"Unclosed', mapping: {} }, 400);
      const { data: dry } = await request('clinic-import/preview', 'POST', payload, 201);
      assert.equal(dry.clients[0].name, 'Ada "AJ", Jones');
      assert.equal(dry.can_apply, true);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM registry.csv_import_record')).rows[0].n, 0);
      const { data: result } = await request('clinic-import/apply', 'POST', payload, 201);
      assert.deepEqual(result.created, { ...cutoverZeros, clients: 1, patients: 1 });
      assert.ok(result.batch_id);
      const { rows: [pet] } = await db.query(`SELECT p.name,c.name AS owner,r.source FROM registry.csv_import_record r
        JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.record_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id) WHERE r.source_id='P-9'`);
      assert.deepEqual(pet, { name: 'Luna', owner: 'Ada "AJ", Jones', source: 'legacy sample' });
      const { data: rerun } = await request('clinic-import/apply', 'POST', payload, 201);
      assert.deepEqual(rerun.created, cutoverZeros);
      assert.equal(rerun.clients[0].status, 'already imported');
      assert.equal(rerun.patients[0].status, 'already imported');
      const { data: later } = await request('clinic-import/apply', 'POST',
        { source: payload.source, patients: 'source_id,client_source_id,name,species\nP-10,C-9,Link,Dog' }, 201);
      assert.deepEqual(later.created, { ...cutoverZeros, patients: 1 });
    });

    await t.test('clinic cutover requires the permissions for each requested dataset', async () => {
      const manager = await login('manager');
      const { data: { user } } = await request('auth/me', 'GET', undefined, 200, manager);
      const grantPath = 'staff/' + user.id + '/grants';
      const grants = (permission) => request(grantPath, 'PUT', { grants: permission ? [{ permission, effect: 'revoke' }] : [] });
      const permissions = {
        clients: [['clients.write'], 'clients.read'], patients: [['clients.write'], 'clients.read'],
        catalog: [['catalog.manage'], 'catalog.read'], opening_balances: [['billing.write'], 'billing.read'],
        appointments: [['appointments.book', 'appointments.status'], 'appointments.read'],
        reminders: [['reminders.manage'], 'appointments.read'],
      };
      try {
        for (const [kind, [write, read]] of Object.entries(permissions)) {
          const csv = importFields[kind].required.join(',') + '\n' + importFields[kind].required.map(() => 'x').join(',');
          for (const permission of write) {
            await grants(permission);
            for (const action of ['preview', 'apply']) {
              await request('clinic-import/' + action, 'POST', { source: 'Permission test', [kind]: csv }, 403, manager);
            }
          }
          await grants(read);
          await request('clinic-import/export/' + kind, 'GET', undefined, 403, manager);
        }
        await grants('clients.write');
        const { data } = await request('clinic-import/preview', 'POST', {
          source: 'Permission test', catalog: 'source_id,code,description,kind,category,unit,unit_price_minor\nI,PERM-TEST,Permission test,service,Care,visit,100',
        }, 201, manager);
        assert.equal(data.can_apply, true);
        await request('clinic-import/export/clients', 'GET', undefined, 200, manager);
      } finally {
        await grants();
      }
    });

    await t.test('six-dataset clinic cutover validates, rolls back, reuses provenance, and exports with an audit', async () => {
      const csv = rows => rows.map(row => row.map(value => '"' + String(value).replaceAll('"', '""') + '"').join(',')).join('\r\n');
      const source = 'Cutover six';
      const start = '2090-07-23T08:00:00.123456-04:00';
      const end = '2090-07-23T08:30:00-04:00';
      const schedule = '2090-07-22T12:00:00Z';
      const provider = 'maya@willowcreek.vet';
      const headers = Object.fromEntries(importFiles.map(kind => [kind, [...importFields[kind].required, ...importFields[kind].optional]]));
      const files = {
        clients: [['=C6', 'Cutover household', 'cutover@example.test', '+15551230033']],
        patients: [['P6', '=C6', 'Cutover pet', 'Dog']],
        catalog: [['I6', 'CUTOVER-FEE', 'Cutover examination', 'service', 'Care', 'visit', 2450,
          '', '', '', '', '', '', 750, 'medical_exempt']],
        opening_balances: [['B6', '=C6', '2090-07-01', -450, '', 'Prior credit', "''=legacy-note"]],
        appointments: [['A6', 'P6', provider.toUpperCase(), 'wellness', start, end, 'Cutover appointment']],
        reminders: [['R6', 'A6', 'email', schedule, 'Cutover reminder']],
      };
      const encode = (kind, rows) => csv([headers[kind], ...rows.map(row => headers[kind].map((_, index) => row[index] ?? ''))]);
      const payload = { source, ...Object.fromEntries(importFiles.map(kind => [kind, encode(kind, files[kind])])) };
      const counts = async () => (await db.query(`SELECT
        (SELECT count(*)::int FROM registry.client) AS clients,
        (SELECT count(*)::int FROM registry.patient) AS patients,
        (SELECT count(*)::int FROM billing.catalog_item) AS catalog,
        (SELECT count(*)::int FROM billing.fee) AS fees,
        (SELECT count(*)::int FROM billing.opening_balance) AS balances,
        (SELECT count(*)::int FROM scheduling.appointment) AS appointments,
        (SELECT count(*)::int FROM scheduling.transition) AS transitions,
        (SELECT count(*)::int FROM scheduling.reminder) AS reminders,
        (SELECT count(*)::int FROM registry.csv_import_batch) AS batches,
        (SELECT count(*)::int FROM registry.csv_import_record) AS provenance,
        (SELECT count(*)::int FROM audit.event WHERE action='registry.csv_import_applied') AS audits`)).rows[0];
      const decode = (data, kind) => readCsv(new TextDecoder().decode(data), kind).map(row => row.cells);
      const empty = await request('clinic-import/export/opening_balances');
      assert.deepEqual(decode(empty.data, 'opening_balances'), [headers.opening_balances]);
      await request('clinic-import/preview', 'POST', { source, clients: encode('clients', []) }, 400);
      const before = await counts();
      const duplicate = (id, row) => [id, ...row.slice(1)];
      const { data: invalid } = await request('clinic-import/preview', 'POST', {
        ...payload,
        catalog: encode('catalog', [...files.catalog, ['I7', 'cutover-fee', 'Clash', 'service', 'Care', 'visit', 100],
          ['I8', 'C-8', 'Invalid', 'product', 'Care', 'dose', -100], ['I9', 'eXaM', 'Existing', 'service', 'Care', 'visit', 10]]),
        opening_balances: encode('opening_balances', [...files.opening_balances, duplicate('B7', files.opening_balances[0]),
          ['B8', 'missing', '2090-07-01', 100], ['B9', '=C6', '2090-07-01', 0]]),
        appointments: encode('appointments', [...files.appointments, duplicate('A7', files.appointments[0]),
          [...duplicate('A8', files.appointments[0]), 'cancelled'],
          ['A9', 'P6', 'missing@example.test', 'invalid', end, start, 'Invalid']]),
        reminders: encode('reminders', [['R8', 'missing', 'sms', schedule, 'Missing appointment'],
          ['R9', 'A8', 'fax', schedule, 'Invalid channel'], ['R10', 'A8', 'email', schedule, 'One'],
          ['R11', 'A8', 'email', schedule, 'Two']]),
      }, 201);
      assert.equal(invalid.can_apply, false);
      const statuses = (report, kind) => report[kind].map(row => row.status);
      assert.deepEqual(statuses(invalid, 'catalog'), ['duplicate', 'duplicate', 'rejected', 'duplicate']);
      assert.deepEqual(statuses(invalid, 'opening_balances'), ['duplicate', 'duplicate', 'rejected', 'rejected']);
      assert.deepEqual(statuses(invalid, 'appointments'), ['duplicate', 'duplicate', 'ready', 'rejected']);
      assert.deepEqual(statuses(invalid, 'reminders'), ['rejected', 'rejected', 'duplicate', 'duplicate']);
      await request('clinic-import/apply', 'POST', { ...payload, reminders: encode('reminders', [['RX', 'A6', 'email', schedule, '']]) }, 409);
      const { data: preview } = await request('clinic-import/preview', 'POST', payload, 201);
      assert.equal(preview.can_apply, true);
      assert.deepEqual(preview.created, cutoverZeros);
      for (const kind of importFiles) assert.deepEqual(statuses(preview, kind), ['ready']);
      assert.deepEqual(await counts(), before);

      await db.query(`CREATE UNIQUE INDEX cutover_test_rollback ON scheduling.reminder(template) WHERE template='Cutover reminder'`);
      try {
        await request('clinic-import/apply', 'POST', {
          ...payload, reminders: encode('reminders', [...files.reminders, ['R7', 'A6', 'sms', schedule, 'Cutover reminder']]),
        }, 409);
        assert.deepEqual(await counts(), before);
      } finally {
        await db.query('DROP INDEX scheduling.cutover_test_rollback');
      }
      const { data: applied } = await request('clinic-import/apply', 'POST', payload, 201);
      const ones = Object.fromEntries(importFiles.map(kind => [kind, 1]));
      assert.deepEqual(applied.created, ones);
      const { rows: [batch] } = await db.query(`SELECT client_count,patient_count,catalog_count,opening_balance_count,appointment_count,
        reminder_count FROM registry.csv_import_batch WHERE id=$1`, [applied.batch_id]);
      assert.deepEqual(Object.values(batch), [1, 1, 1, 1, 1, 1]);
      const { rows: [importAudit] } = await db.query(`SELECT metadata FROM audit.event WHERE action='registry.csv_import_applied'
        AND subject_id=$1`, [applied.batch_id]);
      assert.deepEqual(importAudit.metadata, { source: source.toLowerCase(), ...ones });
      const { rows: [stored] } = await db.query(`SELECT i.active,f.level,f.unit_price_minor,f.minimum_minor,f.dispensing_minor,f.discount_bps,
          f.tax_bps,f.effective_on = (now() AT TIME ZONE l.time_zone)::date AS local_today,b.amount_minor,b.currency=l.currency AS local_currency,
          b.notes,a.status AS booking_status,t.status AS transition_status,t.version,r.status AS reminder_status,
          r.booking_version,r.appointment_start=a.starts_at AS linked_time,r.next_attempt_at=r.scheduled_at AS scheduled
        FROM billing.catalog_item i JOIN billing.fee f ON (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)
        JOIN billing.opening_balance b ON (b.tenant_id,b.location_id)=(i.tenant_id,i.location_id)
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.client_id)=(b.tenant_id,b.location_id,b.client_id)
        JOIN scheduling.transition t ON (t.tenant_id,t.location_id,t.appointment_id)=(a.tenant_id,a.location_id,a.id)
        JOIN scheduling.reminder r ON (r.tenant_id,r.location_id,r.appointment_id)=(a.tenant_id,a.location_id,a.id)
        WHERE i.code='CUTOVER-FEE' AND a.reason='Cutover appointment'`);
      assert.deepEqual(stored, { active: true, level: 'standard', unit_price_minor: 2450, minimum_minor: 0,
        dispensing_minor: 0, discount_bps: 0, tax_bps: 750, local_today: true, amount_minor: -450, local_currency: true,
        notes: "'=legacy-note", booking_status: 'booked', transition_status: 'booked', version: 1, reminder_status: 'queued',
        booking_version: 1, linked_time: true, scheduled: true });
      const after = await counts();
      const { data: rerun } = await request('clinic-import/apply', 'POST', payload, 201);
      assert.deepEqual(rerun.created, cutoverZeros);
      assert.equal(rerun.batch_id, null);
      for (const kind of importFiles) assert.deepEqual(statuses(rerun, kind), ['already imported']);
      assert.deepEqual(await counts(), after);
      const { data: conflicts } = await request('clinic-import/preview', 'POST', {
        source,
        opening_balances: encode('opening_balances', [duplicate('B7', files.opening_balances[0])]),
        appointments: encode('appointments', [duplicate('A7', files.appointments[0])]),
        reminders: encode('reminders', [duplicate('R7', files.reminders[0])]),
      }, 201);
      for (const kind of ['opening_balances', 'appointments', 'reminders']) assert.deepEqual(statuses(conflicts, kind), ['duplicate']);
      const { data: later } = await request('clinic-import/apply', 'POST', {
        source,
        opening_balances: encode('opening_balances', [['B8', '=C6', '2090-07-01', 100]]),
        appointments: encode('appointments', [
          ['A8', 'P6', provider, 'telemedicine', end, '2090-07-23T09:00:00-04:00', 'Next slot', 'checked_in'],
          ['A9', 'P6', provider, 'wellness', '2000-07-23T08:00:00.123456-04:00', '2000-07-23T09:00:00-04:00', 'Past slot', 'checked_out'],
        ]),
        reminders: encode('reminders', [['R8', 'A6', 'sms', schedule, 'Other channel']]),
      }, 201);
      assert.deepEqual(later.created, { ...cutoverZeros, opening_balances: 1, appointments: 2, reminders: 1 });
      const { rows: visits } = await db.query(`SELECT a.status,v.patient_id=a.patient_id AS linked,
        v.opened_at=a.starts_at AS opened_at_appointment_start, v.opened_at<=now() AS opened_not_in_future
        FROM clinical.visit v
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        WHERE a.reason IN ('Cutover appointment','Next slot','Past slot') ORDER BY a.starts_at`);
      assert.deepEqual(visits, [
        { status: 'checked_out', linked: true, opened_at_appointment_start: true, opened_not_in_future: true },
        { status: 'checked_in', linked: true, opened_at_appointment_start: false, opened_not_in_future: true },
      ]);
      const { rows: [inPerson, video] } = await db.query(`SELECT id,video_link FROM scheduling.appointment
        WHERE reason IN ('Cutover appointment','Next slot') ORDER BY starts_at`);
      assert.equal(inPerson.video_link, null);
      const joinLink = new URL(video.video_link);
      assert.equal(joinLink.protocol, 'https:');
      assert.ok(joinLink.pathname.endsWith('/OpenVetClinic-' + video.id));

      const expected = {
        clients: ["'=C6", 'Cutover household', 'cutover@example.test', "'+15551230033"],
        patients: ['P6', "'=C6", 'Cutover pet', 'Dog'],
        catalog: ['I6', 'CUTOVER-FEE', 'Cutover examination', 'service', 'Care', 'visit', '2450', 'true', 'standard'],
        opening_balances: ['B6', "'=C6", '2090-07-01', '-450', clinic.currency, 'Prior credit', "''=legacy-note"],
        appointments: ['A6', 'P6', provider, 'wellness', '2090-07-23T12:00:00.123456Z', '2090-07-23T12:30:00.000000Z',
          'Cutover appointment', 'booked'],
        reminders: ['R6', 'A6', 'email', '2090-07-22T12:00:00.000000Z', 'Cutover reminder', 'queued'],
      };
      const exportRoundTrip = { source };
      const expectedAudits = [{ kind: 'opening_balances', rows: 0 }];
      for (const kind of importFiles) {
        const { data, headers: responseHeaders } = await request('clinic-import/export/' + kind);
        assert.match(responseHeaders.get('content-type'), /^text\/csv;\s*charset=utf-8$/i);
        assert.equal(responseHeaders.get('content-disposition'), 'attachment; filename="clinic-' + kind + '-export.csv"');
        const [header, ...rows] = decode(data, kind);
        assert.deepEqual(header, headers[kind]);
        const imported = rows.find(row => row[0] === expected[kind][0]);
        assert.deepEqual(imported?.slice(0, expected[kind].length), expected[kind]);
        if (kind === 'catalog') {
          assert.equal(imported[header.indexOf('tax_category')], 'medical_exempt');
          const copy = imported.slice();
          copy[header.indexOf('code')] = 'CUTOVER-TAX-COPY';
          await request('clinic-import/apply', 'POST', { source: 'Catalog tax round trip', catalog: csv([header, copy]) }, 201);
          const { rows: taxes } = await db.query(`SELECT tax_category FROM billing.catalog_item
            WHERE code IN ('CUTOVER-FEE','CUTOVER-TAX-COPY') ORDER BY code`);
          assert.deepEqual(taxes, [{ tax_category: 'medical_exempt' }, { tax_category: 'medical_exempt' }]);
        }
        expectedAudits.push({ kind, rows: rows.length });
        exportRoundTrip[kind] = csv([header, imported]);
        await request('clinic-import/export/' + kind, 'GET', undefined, 403, reception);
      }
      await request('clinic-import/export/not-a-dataset', 'GET', undefined, 400);
      const { data: roundtrip } = await request('clinic-import/preview', 'POST', exportRoundTrip, 201);
      assert.equal(roundtrip.can_apply, true);
      for (const kind of importFiles) assert.deepEqual(statuses(roundtrip, kind), ['already imported']);
      const { rows: exports } = await db.query(`SELECT actor_email,subject_type,metadata FROM audit.event
        WHERE action='registry.csv_export_downloaded' AND actor_email='admin@willowcreek.vet' ORDER BY occurred_at,id`);
      assert.deepEqual(exports, expectedAudits.map(metadata => ({ actor_email: 'admin@willowcreek.vet', subject_type: 'csv_export', metadata })));
      const { rows: [owner] } = await db.query("SELECT id FROM registry.client WHERE email='cutover@example.test'");
      await request('clients/' + owner.id + '/merge', 'POST', { target_id: dog.client_id, reason: 'Reconcile cutover owner' }, 201);
      const { rows: [balance] } = await db.query("SELECT client_id FROM billing.opening_balance WHERE source_id='B6'");
      assert.equal(balance.client_id, dog.client_id);
    });

    await t.test('cutover catalog round-trips bundle pricing components by catalog code', async () => {
      const header = [...importFields.catalog.required, ...importFields.catalog.optional];
      const csv = rows => [header, ...rows].map(row => row.map(value => '"' + String(value).replaceAll('"', '""') + '"').join(',')).join('\n');
      const row = (source_id, code, kind, unit, unit_price_minor, components, active = 'true') => header.map(key => ({
        source_id, code, kind, unit, unit_price_minor, active, description: code, category: 'Cutover',
        bundle_components: components ? JSON.stringify(components) : '',
      })[key] ?? '');
      const source = 'Bundle cutover';
      const parts = [{ code: 'EXAM', quantity: 2 }, { code: 'CUTOVER-PART', quantity: 3 }];
      const bundle = row('bundle', 'CUTOVER-BUNDLE', 'bundle', 'bundle', '', parts);
      const part = row('part', 'CUTOVER-PART', 'product', 'dose', 200, undefined, 'false');
      const { data: invalid } = await request('clinic-import/preview', 'POST', { source, catalog: csv([bundle]) }, 201);
      assert.equal(invalid.can_apply, false);
      assert.match(invalid.catalog[0].messages.join(' '), /service or product: CUTOVER-PART/);
      const { data: applied } = await request('clinic-import/apply', 'POST', { source, catalog: csv([bundle, part]) }, 201);
      assert.equal(applied.created.catalog, 2);
      const download = await request('clinic-import/export/catalog');
      const [exportHeader, ...rows] = readCsv(new TextDecoder().decode(download.data), 'catalog').map(entry => entry.cells);
      assert.deepEqual(exportHeader, header);
      const exported = rows.find(entry => entry[0] === 'bundle');
      assert.deepEqual(JSON.parse(exported[header.indexOf('bundle_components')]), parts.toReversed());
      assert.equal(exported[header.indexOf('unit_price_minor')], '');
      exported[header.indexOf('code')] = 'CUTOVER-BUNDLE-COPY';
      await request('clinic-import/apply', 'POST', { source: 'Bundle cutover copy', catalog: csv([exported]) }, 201);
      const { rows: links } = await db.query(`SELECT bundle.code AS bundle,item.code AS component,b.quantity,item.active
        FROM billing.bundle_component b JOIN billing.catalog_item bundle ON (bundle.tenant_id,bundle.location_id,bundle.id)=(b.tenant_id,b.location_id,b.bundle_id)
        JOIN billing.catalog_item item ON (item.tenant_id,item.location_id,item.id)=(b.tenant_id,b.location_id,b.item_id)
        WHERE bundle.code IN ('CUTOVER-BUNDLE','CUTOVER-BUNDLE-COPY') ORDER BY bundle.code,item.code`);
      assert.deepEqual(links, ['CUTOVER-BUNDLE', 'CUTOVER-BUNDLE-COPY'].flatMap(bundle =>
        parts.toReversed().map(({ code: component, quantity }) => ({ bundle, component, quantity, active: component !== 'CUTOVER-PART' }))));
    });
  } finally {
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + database);
    await admin.end();
  }
});
