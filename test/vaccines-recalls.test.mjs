import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { execPath } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const day = (date, offset) => new Date(Date.parse(date) + offset * 86400000).toISOString().slice(0, 10);

test('vaccinations, signed certificates and preventive care recalls', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_recalls_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 6);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1',
      REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '', TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_FROM_NUMBER: '' };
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
    const [adminCookie, tech, vet, reception] = await Promise.all(['admin', 'jamie', 'maya', 'avery'].map(login));
    async function json(path, status = 200, method = 'GET', body, cookie = adminCookie) {
      const response = await request(path, cookie, method, body);
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return data;
    }
    const { today } = await json('clinic');
    const { id: rabiesItem } = (await json('catalog')).find(item => item.code === 'RABIES-1Y');
    const { id: dentalItem } = (await json('catalog')).find(item => item.code === 'DENTAL-CLEAN');
    const [, fig, , clover, biscuit] = (await db.query('SELECT id,client_id,name,species,breed,sex FROM registry.patient ORDER BY id')).rows;
    const figPath = 'patients/' + fig.id;
    const vaccines = figPath + '/vaccines';
    let current;

    await t.test('empty history, automatic recall, replacement and certificate permissions', async () => {
      assert.deepEqual(await json(vaccines), []);
      assert.deepEqual(await json('recalls?status=open&patient_id=' + fig.id), []);
      await json(vaccines, 403, 'POST', {}, reception);
      const payload = { vaccine_name: 'Rabies vaccine', antigen: 'Rabies', catalog_item_id: rabiesItem,
        administered_on: '2025-02-28', expiration_date: '2026-01-01', manufacturer: 'Example Biologics',
        lot_number: 'RB-2025(A)', dose: '1 mL', route: 'SC', site: 'Right hind leg', rabies_tag: 'TAG-1025' };
      await json(vaccines, 400, 'POST', { ...payload, due_on: '2025-01-01' }, tech);
      await json(vaccines, 400, 'POST', { vaccine_name: 'DHPP', administered_on: today, rabies_tag: 'NOT-RABIES' }, tech);
      const old = await json(vaccines, 201, 'POST', payload, tech);
      assert.equal(old.due_on, '2026-02-28');
      current = await json(vaccines, 201, 'POST', { ...payload, administered_on: today, due_on: day(today, 28), rabies_tag: 'TAG-1026' }, tech);
      assert.equal(current.due_on, day(today, 28));
      const recalls = await json('recalls?patient_id=' + fig.id);
      assert.equal(recalls.find(row => row.vaccination_id === old.id).status, 'completed');
      assert.equal(recalls.find(row => row.vaccination_id === current.id).status, 'open');
      const cert = vaccines + '/' + current.id + '/certificate.pdf';
      await json(cert, 409);
      await json(vaccines + '/' + current.id + '/sign', 403, 'POST', {}, tech);
      await json(vaccines + '/' + current.id + '/sign', 201, 'POST', {}, vet);
      await json(vaccines + '/' + current.id + '/sign', 409, 'POST', {}, vet);
      const response = await request(cert, vet);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.match(response.headers.get('content-disposition'), /attachment/);
      const pdf = Buffer.from(await response.arrayBuffer()).toString('ascii');
      assert.match(pdf, /^%PDF-1\.4/);
      assert.match(pdf, /Rabies Vaccination Certificate/);
      assert.match(pdf, /Fig/);
      assert.match(pdf, /TAG-1026/);
      assert.match(pdf, /RB-2025\\\(A\\\)/);
      assert.match(pdf, /Dr\. Maya Chen/);
      const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
      assert.equal(pdf.slice(xref, xref + 4), 'xref');
      const chart = await json(figPath + '/chart');
      assert.equal(chart.patient.rabies_tag, 'TAG-1026');
      assert.equal(chart.vaccinations.find(row => row.id === current.id).administered_by_name, 'Jamie Rivera');
      assert.equal(chart.recalls.length, 1);
      assert.ok((await json(figPath + '/chart/timeline?kind=vaccine')).some(row => row.id === current.id));
      assert.equal((await json(figPath + '/chart/timeline?kind=recall')).length, 1);
    });

    await t.test('backdated rabies records preserve the current tag and recall', async () => {
      const recent = (await json('recalls?status=open&patient_id=' + fig.id))[0];
      const backdated = await json(vaccines, 201, 'POST', {
        vaccine_name: 'Historic vaccine', antigen: 'RABIES', catalog_item_id: rabiesItem,
        administered_on: day(today, -120), due_on: day(today, 900), rabies_tag: 'HISTORIC-TAG',
      }, tech);
      const chart = await json(figPath + '/chart');
      assert.ok(chart.vaccinations.some(row => row.id === backdated.id));
      assert.equal(chart.patient.rabies_tag, 'TAG-1026');
      assert.deepEqual(chart.recalls.map(row => row.id), [recent.id]);
      await json(vaccines, 201, 'POST', {
        vaccine_name: 'Rabies correction', administered_on: today, rabies_tag: 'SAME-DAY-TAG',
      }, tech);
      assert.equal((await json(figPath + '/chart')).patient.rabies_tag, 'SAME-DAY-TAG');
    });

    await t.test('an untagged newer rabies dose allows backfilling a tag', async () => {
      const path = 'patients/' + clover.id;
      assert.equal((await json(path + '/chart')).patient.rabies_tag, '');
      await json(path + '/vaccines', 201, 'POST', { vaccine_name: 'Rabies', administered_on: today }, tech);
      await json(path + '/vaccines', 201, 'POST', {
        vaccine_name: 'Rabies', administered_on: day(today, -10), rabies_tag: 'BACKFILLED-TAG',
      }, tech);
      assert.equal((await json(path + '/chart')).patient.rabies_tag, 'BACKFILLED-TAG');
    });

    await t.test('switching rabies products completes the prior recall for the same antigen', async () => {
      const vaccinePath = 'patients/' + biscuit.id + '/vaccines';
      const { id: rabies3 } = (await json('catalog')).find(item => item.code === 'RABIES-3Y');
      const first = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'One-year formulation', antigen: 'Rabies', catalog_item_id: rabiesItem, administered_on: day(today, -3),
      }, tech);
      const renewal = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'Three-year formulation', antigen: 'rabies', catalog_item_id: rabies3, administered_on: day(today, -1),
      }, tech);
      const records = await json('recalls?patient_id=' + biscuit.id);
      assert.equal(records.find(row => row.vaccination_id === first.id).status, 'completed');
      assert.deepEqual(records.filter(row => row.status === 'open').map(row => row.vaccination_id), [renewal.id]);
      const shorter = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'One-year formulation', antigen: 'Rabies', catalog_item_id: rabiesItem, administered_on: today,
      }, tech);
      assert.ok(shorter.due_on < renewal.due_on);
      assert.deepEqual((await json('recalls?status=open&patient_id=' + biscuit.id)).map(row => row.vaccination_id), [shorter.id]);
    });

    await t.test('catalog rule management and a completed dental checkout', async () => {
      const rules = await json('recall-rules');
      const dental = rules.find(row => row.catalog_item_id === dentalItem);
      assert.equal(dental.catalog_code, 'DENTAL-CLEAN');
      await json('recall-rules/' + dental.id, 403, 'PUT', dental, tech);
      await json('recall-rules', 409, 'POST', dental);
      await json('recall-rules/' + dental.id, 400, 'PUT', { ...dental, first_notice_days: 0 });
      await json('recall-rules/' + dental.id, 200, 'PUT', { ...dental, name: 'Annual dental follow-up' });
      const { id: exam } = (await json('catalog')).find(item => item.code === 'EXAM');
      assert.equal((await json('recall-rules', 201, 'POST', { ...dental, catalog_item_id: exam, name: 'Wellness follow-up', active: false })).active, false);
      const visit = (await json('appointments?date=' + today)).find(row => row.status === 'ready_for_checkout');
      const path = 'appointments/' + visit.id;
      const charge = await json(path + '/charges', 201, 'POST', { item_id: dentalItem, level: 'standard', quantity: 1 });
      assert.deepEqual(await json('recalls?patient_id=' + visit.patient_id), []);
      const vaccinePath = 'patients/' + visit.patient_id + '/vaccines';
      const catalog = await json('catalog');
      const dhpp = catalog.find(item => item.code === 'DHPP');
      const rabies3 = catalog.find(item => item.code === 'RABIES-3Y');
      const preserved = await Promise.all([
        json(vaccinePath, 201, 'POST', { vaccine_name: 'Rabies vaccine', antigen: 'Rabies', catalog_item_id: rabiesItem,
          administered_on: visit.local_date, due_on: day(today, 100) }, tech),
        json(vaccinePath, 201, 'POST', { vaccine_name: dhpp.description, antigen: 'DHPP', appointment_id: visit.id,
          administered_on: day(today, -1), due_on: day(today, 120) }, tech),
      ]);
      const previous = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'Previous product', catalog_item_id: rabies3.id, administered_on: day(today, -2), due_on: day(today, 140),
      }, tech);
      const vaccineCharges = await Promise.all([rabiesItem, dhpp.id, rabies3.id].map(item_id =>
        json(path + '/charges', 201, 'POST', { item_id, level: 'standard', quantity: 1 })));
      await json(path + '/checkout', 201, 'POST', {
        version: visit.version, acknowledge_unsigned: true, charge_ids: [charge.id, ...vaccineCharges.map(row => row.id)], method: 'cash',
      });
      const recalls = await json('recalls?patient_id=' + visit.patient_id);
      const recall = recalls.find(row => row.catalog_item_id === dentalItem);
      assert.equal(recall.title, 'Annual dental follow-up');
      const { rows: [{ expected }] } = await db.query(
        "SELECT ($1::date + interval '12 months')::date::text AS expected", [visit.local_date]);
      assert.equal(recall.due_on, expected);
      assert.equal(recall.rule_id, dental.id);
      assert.equal(recalls.length, 5);
      assert.deepEqual(recalls.filter(row => row.vaccination_id && row.vaccination_id !== previous.id)
        .map(row => [row.vaccination_id, row.status, row.due_on]),
        preserved.map(row => [row.id, 'open', row.due_on]));
      assert.equal(recalls.find(row => row.vaccination_id === previous.id).status, 'completed');
      const invoiceRecall = recalls.find(row => row.catalog_item_id === rabies3.id && !row.vaccination_id);
      assert.equal(invoiceRecall.status, 'open');
      assert.ok(invoiceRecall.due_on > previous.due_on);
    });

    await t.test('reassigning a rule does not supersede recalls for its old product', async () => {
      const catalog = await json('catalog');
      const exam = catalog.find(item => item.code === 'EXAM');
      const flea = catalog.find(item => item.code === 'FLEA');
      const rule = (await json('recall-rules')).find(row => row.catalog_item_id === exam.id);
      const rulePath = 'recall-rules/' + rule.id;
      await json(rulePath, 200, 'PUT', { ...rule, active: true });
      const vaccinePath = 'patients/' + biscuit.id + '/vaccines';
      const first = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'Test product A', catalog_item_id: exam.id, administered_on: today, due_on: day(today, 700),
      }, tech);
      await json(rulePath, 200, 'PUT', { ...rule, catalog_item_id: flea.id, active: true });
      const second = await json(vaccinePath, 201, 'POST', {
        vaccine_name: 'Test product B', catalog_item_id: flea.id, administered_on: today, due_on: day(today, 701),
      }, tech);
      const recalls = await json('recalls?status=open&patient_id=' + biscuit.id);
      assert.ok(recalls.some(row => row.vaccination_id === first.id && row.catalog_item_id === exam.id));
      assert.ok(recalls.some(row => row.vaccination_id === second.id && row.catalog_item_id === flea.id));
    });

    await t.test('staged delivery, consent, postcard export and deceased suppression', async () => {
      const rabies = (await json('recall-rules')).find(row => row.catalog_item_id === rabiesItem);
      await json('recall-rules/' + rabies.id, 200, 'PUT', { ...rabies, email: true, sms: true });
      const { rows: [client] } = await db.query('SELECT * FROM registry.client WHERE id=$1', [fig.client_id]);
      await json('clients/' + fig.client_id, 200, 'PUT', {
        name: client.name, email: client.email, phone: '+13125550102', reminder_email: true, reminder_sms: false, version: client.version,
        addresses: ['12 Oak St, Chicago', 'Alternate address'],
      });
      const due = day(today, 28);
      const process = as_of => json('recalls/process', 201, 'POST', { as_of });
      await json('recalls/process', 403, 'POST', {}, tech);
      await json('recalls/process', 400, 'POST', { as_of: 'not-a-date' });
      const findRecall = async () => (await json('recalls?status=open&patient_id=' + fig.id + '&due_within_days=28'))[0];
      assert.equal((await findRecall()).stage, 'first_notice');
      execFileSync(execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { pool } from './dist/server/db.js';
        import { processRecalls } from './dist/server/recall-delivery.js';
        import { DeliveryFailure } from './dist/server/reminder-worker.js';
        let attempts = 0;
        try {
          const outcome = await processRecalls({
            email: async () => { attempts++; throw new DeliveryFailure('Temporary rejection', true); },
            sms: async () => assert.fail('SMS was not opted in'),
          }, process.env.TEST_AS_OF);
          assert.equal(outcome.failed, 1);
          assert.equal(attempts, 1);
        } finally { await pool.end(); }
      `], { env: { ...env, TEST_AS_OF: today }, timeout: 5000 });
      const failed = (await findRecall()).deliveries.find(row => row.channel === 'email');
      assert.equal(failed.status, 'failed');
      assert.equal(failed.detail, 'Temporary rejection');
      await process(today);
      await process(today);
      assert.equal((await findRecall()).deliveries.length, 2);
      const retried = (await findRecall()).deliveries.find(row => row.channel === 'email');
      assert.equal(retried.id, failed.id);
      assert.equal(retried.status, 'sent');
      await process(day(due, -7));
      await process(day(due, 7));
      const notices = (await findRecall()).deliveries;
      for (const stage of ['first_notice', 'second_notice', 'overdue']) {
        assert.equal(notices.find(row => row.stage === stage && row.channel === 'email').status, 'sent');
        assert.equal(notices.find(row => row.stage === stage && row.channel === 'sms').status, 'suppressed');
      }
      assert.equal(notices.length, 6);
      const crossSite = await fetch('http://127.0.0.1:' + port + '/api/v1/recalls/postcards.csv', {
        headers: { cookie: adminCookie, 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403);
      const csv = await request('recalls/postcards.csv', adminCookie);
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get('content-type'), /^text\/csv/);
      const contents = await csv.text();
      assert.match(contents, /"Mailing address"\r\n/);
      assert.match(contents, /"Marcus Lee","'\+13125550102","marcus@example\.test","Fig","Cat","Rabies booster \(1 year\)"/);
      assert.match(contents, /"first_notice","Willow Creek Veterinary","12 Oak St, Chicago"\r\n/);
      assert.equal((await (await request('recalls/postcards.csv', adminCookie)).text()).trim().split('\r\n').length, 1);
      assert.equal((await findRecall()).deliveries.find(row => row.channel === 'postcard').status, 'exported');
      const disposable = await json('patients/' + clover.id + '/recalls', 201, 'POST', { title: 'Follow-up', due_on: today }, tech);
      await json('recalls/' + disposable.id, 200, 'PATCH', { status: 'dismissed' }, tech);
      await json('recalls/' + disposable.id, 409, 'PATCH', { status: 'completed' }, tech);
      const active = await json('patients/' + clover.id + '/recalls', 201, 'POST', { title: 'Do not send', due_on: today }, tech);
      await json('clients/' + clover.client_id + '/patients/' + clover.id, 200, 'PUT', { ...clover, deceased: true });
      const [suppressed] = await json('recalls?status=suppressed&patient_id=' + clover.id);
      assert.equal(suppressed.id, active.id);
      assert.equal(suppressed.status_reason, 'Patient marked deceased');
      assert.deepEqual(suppressed.deliveries, []);
      assert.equal((await json('patients/' + clover.id + '/recalls', 201, 'POST', { title: 'No future contact', due_on: due }, tech)).status, 'suppressed');
      const { rows: actions } = await db.query("SELECT DISTINCT action FROM audit.event WHERE action LIKE 'vaccination.%' OR action LIKE 'recall.%'");
      for (const action of ['vaccination.created', 'vaccination.signed', 'vaccination.certificate.exported', 'recall.created', 'recall.postcards.exported']) {
        assert.ok(actions.some(row => row.action === action), action);
      }
    });
  } finally {
    await db?.end();
    if (server?.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
