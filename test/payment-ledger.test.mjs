import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('immutable client ledger reconciles deposits, split payments, tax and corrections', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_ledger_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let server;
  let db;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 4);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const fetchApi = (path, cookie, method, body) => fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const login = async name => {
      const res = await fetchApi('auth/login', '', 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(res.status, 200);
      return res.headers.get('set-cookie').split(';')[0];
    };
    const [adminCookie, manager, receptionist] = await Promise.all(['admin', 'manager', 'avery'].map(login));
    const request = async (path, status = 200, method = 'GET', body, cookie = adminCookie) => {
      const response = await fetchApi(path, cookie, method, body);
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}\n${response.status === 500 ? logs : ''}`);
      return data;
    };
    const clinic = await request('clinic');
    const { today } = clinic;
    const appointments = await request('appointments?date=' + today);
    const taxable = appointments.find(row => row.status === 'ready_for_checkout');
    const exempt = appointments.find(row => row.status === 'checked_in');
    const clientPath = 'clients/' + taxable.client_id;
    const exemptPath = 'clients/' + exempt.client_id;
    const visit = 'appointments/' + taxable.id;
    const exemptVisit = 'appointments/' + exempt.id;
    await request(clientPath + '/account', 401, 'GET', undefined, '');
    const empty = await request(clientPath + '/account');
    assert.deepEqual([empty.available_credit_minor, empty.balance_due_minor, empty.invoices, empty.ledger], ['0', '0', [], []]);

    const cardLike = '4111-1111 1111-1111';
    const deposit = { method: 'check', amount_minor: 4000, payer_name: 'Sofia Patel', note: 'Prepayment for follow-up' };
    await request(clientPath + '/deposits', 400, 'POST', { ...deposit, amount_minor: 0 });
    assert.match((await request(clientPath + '/deposits', 400, 'POST', { ...deposit, note: cardLike })).message, /raw card numbers/);
    assert.match((await request(clientPath + '/deposits', 400, 'POST', { ...deposit, note: cardLike + ' 1234' })).message, /raw card numbers/);
    const recordedDeposit = await request(clientPath + '/deposits', 201, 'POST', deposit, receptionist);
    assert.ok(recordedDeposit.recorded_by);
    assert.equal((await request(clientPath + '/account')).available_credit_minor, '4000');
    await request(exemptPath + '/tax-exemption', 403, 'PUT', { tax_exempt: true, reason: 'Certificate' }, receptionist);
    await request(exemptPath + '/tax-exemption', 400, 'PUT', { tax_exempt: true }, manager);
    await request(exemptPath + '/tax-exemption', 200, 'PUT', { tax_exempt: true, reason: 'Rescue certificate' }, manager);
    await request(exemptPath + '/deposits', 201, 'POST', { method: 'gift_card', amount_minor: 1100 });

    async function catalog(code, tax_category, unit_price_minor) {
      const item = await request('catalog', 201, 'POST', { code, description: code, kind: 'service', category: 'Exam', unit: 'visit', tax_category });
      await request('catalog/' + item.id + '/fees', 201, 'POST', {
        level: 'standard', effective_on: today, unit_price_minor, minimum_minor: 0, dispensing_minor: 0, discount_bps: 0, tax_bps: 1000,
      });
      return item.id;
    }
    const taxableItem = await catalog('LEDGER-TAX', 'standard', 10000);
    const medicalItem = await catalog('LEDGER-MED', 'medical_exempt', 1000);
    const charge = (path, item_id) => request(path + '/charges', 201, 'POST', { item_id, level: 'standard', quantity: 1 });
    const taxableCharge = await charge(visit, taxableItem);
    const medicalCharge = await charge(visit, medicalItem);
    const instructions = { version: taxable.version, acknowledge_unsigned: true, charge_ids: [taxableCharge.id, medicalCharge.id] };
    const creditTender = { method: 'account_credit', amount_minor: 4000, payer_name: 'Sofia Patel' };
    const cashTender = { method: 'cash', amount_minor: 3000, payer_name: 'Another household member' };
    const cardTender = { method: 'external_card', amount_minor: 5000, payer_name: 'Sofia Patel', processor_ref: 'TERM-9012' };
    await request(visit + '/checkout', 409, 'POST', { ...instructions, payments: [{ ...cardTender, amount_minor: 12001 }] });
    assert.match((await request(visit + '/checkout', 409, 'POST', { ...instructions, payments: [{ ...creditTender, amount_minor: 4001 }] })).message, /available account credit/);
    assert.match((await request(visit + '/checkout', 400, 'POST', { ...instructions, payments: [{ ...cardTender, processor_ref: cardLike }] })).message, /raw card numbers/);
    for (const processor_ref of ['Terminal receipt approved', ' TERM-9012', 'TERM-9012\n', '%BTEST^EXAMPLE?', 'T'.repeat(65)]) {
      assert.match((await request(visit + '/checkout', 400, 'POST', {
        ...instructions, payments: [{ ...cardTender, processor_ref }],
      })).message, /processor-issued reference or token/);
    }
    assert.equal((await request(visit + '/checkout')).receipt, null);
    const billed = await request(visit + '/checkout', 201, 'POST', { ...instructions, payments: [creditTender, cashTender, cardTender] }, receptionist);
    assert.equal(billed.tax_exempt, false);
    assert.equal(billed.total_minor, '12000');
    assert.deepEqual(billed.lines.map(line => line.tax_minor).sort(), ['0', '1000']);
    assert.deepEqual(billed.payments.map(row => [row.method, row.amount_minor, row.payer_name]), [creditTender, cashTender, cardTender]
      .map(row => [row.method, String(row.amount_minor), row.payer_name]));
    assert.equal(billed.balance_due_minor, '0');
    assert.equal(billed.payments[2].processor_ref, 'TERM-9012');
    assert.deepEqual((await request(visit + '/checkout')).receipt, billed);
    const invoice = 'invoices/' + billed.invoice_id;
    const paid = await request(clientPath + '/account');
    assert.equal(paid.available_credit_minor, '0');
    assert.equal(paid.invoices[0].status, 'paid');
    assert.equal(paid.total_paid_minor, '12000');
    const refundCash = { method: 'cash', amount_minor: 3000, reason: 'Duplicate cash collection', payment_id: billed.payments[1].id };
    for (const [route, body] of [['refunds', refundCash], ['credit-notes', { amount_minor: 100, reason: 'Courtesy' }], ['void', { reason: 'Duplicate' }]]) {
      await request(invoice + '/' + route, 403, 'POST', body, receptionist);
    }
    assert.match((await request(invoice + '/void', 409, 'POST', { reason: 'Duplicate invoice' }, manager)).message, /Refund the remaining/);
    await request(invoice + '/refunds', 400, 'POST', { ...refundCash, reason: '' }, manager);
    await request(invoice + '/refunds', 400, 'POST', { ...refundCash, reason: cardLike }, manager);
    await request(invoice + '/refunds', 409, 'POST', { ...refundCash, amount_minor: 12001 }, manager);
    const partial = await request(invoice + '/refunds', 201, 'POST', refundCash, manager);
    assert.equal(partial.tax_minor, '250');
    const partialAccount = await request(clientPath + '/account');
    assert.equal(partialAccount.balance_due_minor, '3000');
    assert.equal(partialAccount.invoices[0].status, 'partial');
    await request(invoice + '/refunds', 409, 'POST', { ...refundCash, amount_minor: 1 }, manager);
    await request(invoice + '/refunds', 201, 'POST', { method: 'account_credit', amount_minor: 5000, reason: 'Transfer terminal payment to account credit', payment_id: billed.payments[2].id });
    await request(invoice + '/refunds', 409, 'POST', { method: 'cash', amount_minor: 4000, reason: 'Must not cash out account credit' });
    await request(invoice + '/refunds', 201, 'POST', { method: 'account_credit', amount_minor: 4000, reason: 'Restore account credit', payment_id: billed.payments[0].id });
    await request(invoice + '/void', 400, 'POST', { reason: cardLike }, manager);
    await request(invoice + '/void', 201, 'POST', { reason: 'Duplicate invoice' }, manager);
    await request(invoice + '/void', 409, 'POST', { reason: 'Duplicate invoice' }, manager);
    await request(invoice + '/payments', 409, 'POST', { payments: [creditTender] });
    const voided = (await request(visit + '/checkout')).receipt;
    assert.equal(voided.void_reason, 'Duplicate invoice');
    assert.equal(voided.balance_due_minor, '0');
    assert.equal(voided.refunds.reduce((total, row) => total + Number(row.tax_minor), 0), 1000);
    const finalAccount = await request(clientPath + '/account');
    assert.equal(finalAccount.available_credit_minor, '9000');
    assert.equal(finalAccount.invoices[0].status, 'voided');
    assert.deepEqual(finalAccount.ledger.map(row => row.kind), ['deposit', 'payment', 'payment', 'payment', 'refund', 'refund', 'refund', 'void']);

    const inCare = await request(exemptVisit + '/status', 200, 'POST', { version: exempt.version, status: 'with_doctor' });
    const ready = await request(exemptVisit + '/status', 200, 'POST', { version: inCare.version, status: 'ready_for_checkout' });
    const estimate = await request(exemptVisit + '/estimates', 201, 'POST', {
      version: 0, expires_on: today, level: 'standard', lines: [{ item_id: taxableItem, low_quantity: 1, high_quantity: 1, optional: false }],
    });
    assert.equal(estimate.tax_exempt, true);
    const exemptCharge = await charge(exemptVisit, taxableItem);
    const unpaid = await request(exemptVisit + '/checkout', 201, 'POST', {
      version: ready.version, acknowledge_unsigned: true, charge_ids: [exemptCharge.id], payments: [],
    });
    assert.equal(unpaid.tax_exempt, true);
    assert.equal(unpaid.lines[0].tax_minor, '0');
    assert.equal(unpaid.total_minor, '10000');
    assert.equal(unpaid.balance_due_minor, '10000');
    assert.deepEqual(unpaid.payments, []);
    assert.equal((await request(exemptPath + '/account')).invoices[0].status, 'unpaid');
    const other = 'invoices/' + unpaid.invoice_id;
    const concurrent = await Promise.all([1, 2].map(() => fetchApi(other + '/payments', receptionist, 'POST',
      { payments: [{ method: 'account_credit', amount_minor: 1000 }] })));
    assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);
    const hosted = await request(other + '/payments', 201, 'POST', {
      payments: [{ method: 'card_not_present', amount_minor: 9000, processor_ref: 'pi_3Qx123_abc' }],
    });
    assert.equal(hosted.payments[0].processor_ref, 'pi_3Qx123_abc');
    const note = { amount_minor: 2500, reason: 'Service adjustment' };
    await request(other + '/credit-notes', 409, 'POST', { ...note, amount_minor: 10001 }, manager);
    const issued = await request(other + '/credit-notes', 201, 'POST', note, manager);
    assert.deepEqual([issued.amount_minor, issued.tax_minor, issued.credit_minor], ['2500', '0', '2500']);
    const withCredit = await request(exemptPath + '/account');
    assert.equal(withCredit.available_credit_minor, '2600');
    assert.equal(withCredit.balance_due_minor, '0');
    assert.equal(withCredit.invoices[0].credit_note_minor, '2500');

    const totals = await request('billing/reconciliation?date=' + today);
    assert.deepEqual(totals, {
      cash: '3000', check: '0', external_card: '5000', card_not_present: '9000', gift_card: '0', account_credit: '5000',
      deposits: '5100', refunds: '12000',
      deposits_by_method: { cash: '0', check: '4000', external_card: '0', card_not_present: '0', gift_card: '1100', account_credit: '0' },
      refunds_by_method: { cash: '3000', check: '0', external_card: '0', card_not_present: '0', gift_card: '0', account_credit: '9000' },
    });

    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    for (const table of ['payment', 'deposit', 'refund', 'credit_note', 'invoice_void']) {
      await assert.rejects(db.query(`UPDATE billing.${table} SET recorded_at=recorded_at`), /Posted records cannot be changed/);
      await assert.rejects(db.query(`DELETE FROM billing.${table}`), /Posted records cannot be changed/);
    }
    const { rows: audit } = await db.query('SELECT action,subject_id,actor_id FROM audit.event WHERE subject_id = ANY($1)', [
      [recordedDeposit.id, billed.payments[0].id, partial.id, issued.id, billed.invoice_id, exempt.client_id],
    ]);
    assert.deepEqual(audit.map(row => row.action).sort(), [
      'client.tax_exemption_updated', 'credit_note.issued', 'deposit.recorded', 'invoice.posted', 'invoice.voided', 'payment.recorded', 'refund.recorded',
    ]);
    assert.equal(audit.find(row => row.action === 'deposit.recorded').actor_id, recordedDeposit.recorded_by);

    await t.test('an unlinked refund reduces the original payment even after replacement', async () => {
      const refunds = other + '/refunds';
      const refund = { method: 'card_not_present', reason: 'Original hosted payment reversed' };
      const unlinked = await request(refunds, 201, 'POST', { ...refund, amount_minor: 2000 });
      assert.equal(unlinked.payment_id, null);
      const replacement = await request(other + '/payments', 201, 'POST', {
        payments: [{ method: 'card_not_present', amount_minor: 2000 }],
      });
      const original = { ...refund, payment_id: hosted.payments[0].id };
      assert.match((await request(refunds, 409, 'POST', { ...original, amount_minor: 7001 })).message, /selected payment’s remaining balance/);
      await request(refunds, 201, 'POST', { ...original, amount_minor: 7000 });
      await request(refunds, 201, 'POST', { ...refund, amount_minor: 500, payment_id: replacement.payments[0].id });
    });

    await t.test('refunding a repaid taxable invoice refunds tax again without split rounding drift', async () => {
      const inCare = appointments.find(row => row.status === 'with_doctor');
      const path = 'appointments/' + inCare.id;
      const ready = await request(path + '/status', 200, 'POST', { version: inCare.version, status: 'ready_for_checkout' });
      const line = await charge(path, taxableItem);
      const receipt = await request(path + '/checkout', 201, 'POST', {
        version: ready.version, acknowledge_unsigned: true, charge_ids: [line.id], method: 'cash',
      });
      assert.deepEqual([receipt.total_minor, receipt.lines[0].tax_minor], ['11000', '1000']);
      const invoice = 'invoices/' + receipt.invoice_id;
      const refund = (amount_minor, reason) => request(invoice + '/refunds', 201, 'POST', { method: 'cash', amount_minor, reason });
      assert.equal((await refund(11000, 'Reverse original payment')).tax_minor, '1000');
      await request(invoice + '/payments', 201, 'POST', { payments: [{ method: 'cash', amount_minor: 11000 }] });
      assert.equal((await refund(6, 'Reverse a portion of replacement payment')).tax_minor, '1');
      assert.equal((await refund(6, 'Reverse another portion of replacement payment')).tax_minor, '0');
      assert.equal((await refund(10988, 'Reverse the rest of replacement payment')).tax_minor, '999');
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
