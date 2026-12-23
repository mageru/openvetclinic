import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { extractText } from 'unpdf';

test('AR aging, statements and collections, accounting exports, and clinical compliance', { timeout: 45000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  const key = randomBytes(8).toString('hex');
  const database = 'ovc_ar_' + key;
  const recipient = key + '@example.test';
  let db, server;
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    const port = Number(process.env.TEST_PORT ?? 3001) + 42;
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1',
      REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'billing@example.test' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 160 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    async function request(path, { cookie, method = 'GET', body, status = 200 } = {}) {
      const response = await fetch(origin + '/api/v1/' + path, { method, headers: {
        ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
      }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, status, method + ' ' + path + ': ' + bytes + (response.status === 500 ? '\n' + logs : ''));
      const type = response.headers.get('content-type');
      return { response, data: type.includes('json') ? JSON.parse(bytes) : type.includes('pdf') ? bytes : bytes.toString() };
    }
    const login = async name => {
      const { response } = await request('auth/login', { method: 'POST',
        body: { email: name + '@willowcreek.vet', password: 'demo1234' } });
      return response.headers.get('set-cookie').split(';')[0];
    };
    const [writer, vet, kennel, manager] = await Promise.all(['admin', 'maya', 'sam', 'manager'].map(login));
    const { today } = (await request('clinic', { cookie: writer })).data;
    const age = async (query = '') => (await request('ar/aging' + query, { cookie: writer })).data;
    const report = async (query = '') => (await request('reports/clinical' + query, { cookie: writer })).data;
    const section = (result, title) => result.sections.find(item => item.title === title).rows;
    assert.deepEqual(await age(), { as_of_date: today, currency: 'USD', buckets_minor: ['0', '0', '0', '0'], total_due_minor: '0', clients: [] });
    await request('ar/aging', { status: 401 });
    await request('ar/aging', { cookie: kennel, status: 403 });
    await request('ar/aging?bucket=invalid', { cookie: writer, status: 400 });
    await db.query(`INSERT INTO identity.staff_permission_grant (tenant_id,location_id,staff_id,permission,effect)
      SELECT tenant_id,location_id,id,'reports.export','revoke' FROM identity.staff WHERE email='manager@willowcreek.vet'
      UNION ALL SELECT tenant_id,location_id,id,'billing.read','revoke' FROM identity.staff WHERE email='manager@willowcreek.vet'`);
    await request('ar/aging', { cookie: manager });

    const { rows: [client, other] } = await db.query("SELECT id FROM registry.client WHERE name IN ('Olivia Bennett','Marcus Lee') ORDER BY name DESC");
    await db.query("UPDATE registry.client SET name='=Client, \"Quoted\"',email=$2 WHERE id=$1", [client.id, recipient]);
    await db.query(`
      WITH bookings AS (
        INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
        SELECT a.tenant_id,a.location_id,a.client_id,a.patient_id,a.provider_id,a.type_id,
          ($1::date-d.days+time '04:00') AT TIME ZONE l.time_zone,
          ($1::date-d.days+time '04:20') AT TIME ZONE l.time_zone,d.days::text,'checked_out'
        FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        JOIN (VALUES (0),(30),(31),(60),(61),(90),(91),(92)) d(days)
          ON (d.days=60 AND a.reason='Reduced appetite') OR (d.days<>60 AND a.reason='Annual wellness exam')
        RETURNING *
      ), bundle AS (
        INSERT INTO billing.catalog_item (tenant_id,location_id,code,description,kind,category,unit)
        SELECT tenant_id,location_id,'TEST-BUNDLE','Parent wellness bundle','bundle','Wellness','each'
        FROM bookings WHERE reason='30' RETURNING *
      ), bundle_charge AS (
        INSERT INTO billing.charge (tenant_id,location_id,appointment_id,item_id,quantity,price)
        SELECT b.tenant_id,b.location_id,b.id,c.id,1,'{"components":[{"price":{"description":"Bundled diagnostic"}}]}'
        FROM bookings b JOIN bundle c USING (tenant_id,location_id) WHERE b.reason='30' RETURNING *
      ), visits AS (
        INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
        SELECT tenant_id,location_id,id,patient_id,starts_at FROM bookings RETURNING *
      ), invoices AS (
        INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor,posted_at)
        SELECT tenant_id,location_id,id,'USD',1000,opened_at FROM visits RETURNING *
      ), lines AS (
        INSERT INTO billing.invoice_line (tenant_id,location_id,invoice_id,position,description,quantity,unit_price_minor,
          tax_minor,discount_minor,charge_id,price_snapshot)
        SELECT i.tenant_id,i.location_id,i.id,1,CASE WHEN c.id IS NOT NULL THEN 'Bundled diagnostic' ELSE '@Diagnostic, exam' END,
          CASE WHEN b.reason='30' THEN 999 ELSE 2 END,CASE WHEN b.reason='30' THEN 1 ELSE 500 END,
          CASE WHEN b.reason='30' THEN 2 ELSE 100 END,CASE WHEN b.reason='30' THEN 1 ELSE 100 END,
          c.id,c.price->'components'->0->'price'
        FROM invoices i JOIN visits v ON v.id=i.visit_id JOIN bookings b ON b.id=v.appointment_id
        LEFT JOIN bundle_charge c ON c.appointment_id=b.id
      )
      SELECT count(*) FROM invoices`, [today]);
    const { rows: [current] } = await db.query(`SELECT i.*,a.provider_id FROM billing.invoice_account i
      JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(i.tenant_id,i.location_id,i.appointment_id) WHERE a.reason='0'`);
    const target = [current.tenant_id, current.location_id, current.id, current.client_id, current.provider_id];
    await db.query(`INSERT INTO billing.payment (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,method,processor_ref)
      VALUES ($1,$2,$3,$4,$5,300,'cash','+cash-ref')`, target);
    await db.query(`INSERT INTO billing.credit_note (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,credit_minor,tax_minor,reason)
      VALUES ($1,$2,$3,$4,$5,100,0,10,'Credit adjustment')`, target);
    await db.query(`INSERT INTO billing.refund (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,external_source_minor,
      tax_minor,method,reason,processor_ref) VALUES ($1,$2,$3,$4,$5,50,50,5,'cash','Partial refund','refund-processor-ref')`, target);
    await db.query(`INSERT INTO billing.deposit (tenant_id,location_id,client_id,recorded_by,amount_minor,method)
      VALUES ($1,$2,$3,$4,200,'check')`, [target[0], target[1], target[3], target[4]]);
    const { rows: [voided] } = await db.query(`
      WITH fixture AS (
        SELECT i.*,a.provider_id,l.time_zone
        FROM billing.invoice_account i
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(i.tenant_id,i.location_id,i.appointment_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id) WHERE a.reason='92'
      ), credit AS (
        INSERT INTO billing.credit_note (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,credit_minor,
          tax_minor,reason,recorded_at)
        SELECT tenant_id,location_id,id,client_id,provider_id,100,0,10,'Credit before void',posted_at FROM fixture
      ), reversal AS (
        INSERT INTO billing.invoice_void (tenant_id,location_id,invoice_id,reason,recorded_by,recorded_at)
        SELECT tenant_id,location_id,id,'Void fixture',provider_id,
          ($1::date-1+time '12:00') AT TIME ZONE time_zone FROM fixture
        RETURNING recorded_at
      )
      SELECT invoice_number,(posted_at AT TIME ZONE time_zone)::date::text AS posted_on,
        (recorded_at AT TIME ZONE time_zone)::date::text AS voided_on FROM fixture CROSS JOIN reversal`, [today]);

    const receivables = await age();
    assert.deepEqual(receivables.buckets_minor, ['1650', '2000', '2000', '1000']);
    assert.equal(receivables.total_due_minor, '6650');
    const account = receivables.clients.find(row => row.id === client.id);
    assert.deepEqual(account.buckets_minor, ['1650', '1000', '2000', '1000']);
    assert.equal(account.open_invoice_count, 6);
    assert.equal(account.available_credit_minor, '200');
    assert.deepEqual(account.open_invoices.map(i => i.bucket), [3, 2, 2, 1, 0, 0]);
    assert.deepEqual((await age('?bucket=91%2B')).clients.map(row => row.id), [client.id]);
    assert.deepEqual((await age('?collections_only=true')).clients, []);
    const prefix = 'ar/clients/' + client.id;
    const flag = options => request(prefix + '/collections-flag', { method: 'PATCH', ...options });
    const follow = options => request(prefix + '/collections', options);
    await flag({ cookie: vet, body: { collections_flag: true }, status: 403 });
    await flag({ cookie: writer, body: { collections_flag: true } });
    assert.equal((await age('?collections_only=true')).clients[0].collections_flag, true);
    assert.deepEqual((await follow({ cookie: vet })).data, []);
    await follow({ cookie: manager, status: 403 });
    await follow({ cookie: writer, method: 'POST', body: { channel: 'bad' }, status: 400 });
    const entry = (await follow({ cookie: writer, method: 'POST', status: 201, body: {
      channel: 'phone', outcome: 'Left message', note: 'Call next week', next_follow_up_on: '2099-02-05',
    } })).data;
    assert.deepEqual((await follow({ cookie: vet })).data, [entry]);
    assert.equal((await age('?collections_only=true')).clients[0].next_follow_up_on, '2099-02-05');
    await flag({ cookie: writer, body: { collections_flag: false } });
    assert.deepEqual((await age('?collections_only=true')).clients, []);
    await assert.rejects(db.query('DELETE FROM billing.collections_log WHERE id=$1', [entry.id]), /Posted records cannot be changed/);

    await request(prefix + '/statement.pdf', { cookie: kennel, status: 403 });
    const pdf = await request(prefix + '/statement.pdf', { cookie: manager });
    assert.equal(pdf.response.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.response.headers.get('content-disposition'), /attachment; filename="account-statement-/);
    assert.equal(pdf.data.subarray(0, 4).toString(), '%PDF');
    const { text: statement } = await extractText(Uint8Array.from(pdf.data), { mergePages: true });
    assert.match(statement, /Invoiced: USD 10\.00\s+\|\s+Paid: USD 3\.00\s+\|\s+Balance: USD 6\.50/);
    assert.match(statement, /Credit notes: −USD 1\.00\s+\|\s+Refunds: \+USD 0\.50/);
    assert.equal(statement.match(/Credit notes:/g)?.length, 1);
    const email = prefix + '/statement/email';
    await request(email, { cookie: vet, method: 'POST', status: 403 });
    await db.query("UPDATE registry.client SET email='' WHERE id=$1", [other.id]);
    await request('ar/clients/' + other.id + '/statement/email', { cookie: writer, method: 'POST', status: 400 });
    assert.deepEqual((await request(email, { cookie: writer, method: 'POST', status: 201 })).data, { sent: true });
    const mailpit = 'http://127.0.0.1:8025/api/v1/';
    const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + recipient))).json();
    assert.equal(messages.length, 1);
    const message = await (await fetch(mailpit + 'message/' + messages[0].ID)).json();
    assert.equal(message.Subject, 'Your account statement');
    assert.equal(message.Attachments[0].ContentType, 'application/pdf');
    assert.deepEqual((await db.query(`SELECT delivery_method,as_of_date::text,recipient_email,total_due_minor
      FROM billing.statement_log WHERE client_id=$1 ORDER BY created_at`, [client.id])).rows, [
      { delivery_method: 'pdf', as_of_date: today, recipient_email: null, total_due_minor: '5450' },
      { delivery_method: 'email', as_of_date: today, recipient_email: recipient, total_due_minor: '5450' },
    ]);
    assert.equal((await age()).clients.find(row => row.id === client.id).last_statement_on, today);
    assert.deepEqual((await db.query(`SELECT action FROM audit.event WHERE subject_id=$1 AND action LIKE 'ar.%' ORDER BY occurred_at`, [client.id])).rows
      .map(row => row.action), ['ar.collections_flag_updated', 'ar.follow_up_logged', 'ar.collections_flag_updated', 'ar.statement_generated', 'ar.statement_emailed']);

    const write = (path, body, status = 201, method = 'POST') => request(path, { cookie: writer, method, body, status });
    const plans = prefix + '/payment-plans';
    const fees = prefix + '/late-fees';
    const policy = 'ar/late-fee-policy';
    assert.deepEqual((await request(plans, { cookie: vet })).data, []);
    assert.deepEqual((await request(fees, { cookie: vet })).data, []);
    assert.equal((await request(policy, { cookie: writer })).data.enabled, false);
    assert.match((await write(fees, {}, 400)).data.message, /enable a late fee policy/i);
    const planFields = { title: 'Three installments', invoice_id: current.id, total_minor: 650,
      installment_count: 3, start_date: '2028-01-31', cadence: 'monthly', notes: 'Agreed by phone' };
    const foreignInvoice = receivables.clients.find(row => row.id === other.id).open_invoices[0].id;
    await write(plans, { ...planFields, invoice_id: foreignInvoice }, 400);
    await write(plans, { ...planFields, total_minor: 2 }, 400);
    const { data: plan } = await write(plans, planFields);
    assert.deepEqual(plan.installments.map(row => [row.installment_number, row.due_date, row.amount_minor, row.paid_minor]),
      [[1, '2028-01-31', '216', '0'], [2, '2028-02-29', '216', '0'], [3, '2028-03-31', '218', '0']]);
    const arRow = async () => (await age()).clients.find(row => row.id === client.id);
    assert.equal((await arRow()).active_plan_count, 1);
    assert.equal((await arRow()).next_installment_due_on, '2028-01-31');
    const pay = (index, amount, status = 201) => write(`ar/payment-plans/${plan.id}/installments/${plan.installments[index].id}/pay`,
      { amount_minor: amount, payment_reference: 'Receipt 18' }, status);
    const partial = await pay(0, 116);
    assert.equal(partial.data.installments[0].paid_minor, '116');
    assert.equal(partial.data.installments[0].payment_reference, 'Receipt 18');
    await pay(0, 101, 400);
    await pay(0, 100);
    assert.equal((await arRow()).next_installment_due_on, '2028-02-29');
    await pay(1, 216);
    assert.equal((await pay(2, 218)).data.status, 'completed');
    await pay(2, 1, 400);
    const { data: secondPlan } = await write(plans, { ...planFields, invoice_id: null, cadence: 'biweekly' });
    assert.deepEqual(secondPlan.installments.map(row => row.due_date), ['2028-01-31', '2028-02-14', '2028-02-28']);
    const cancel = 'ar/payment-plans/' + secondPlan.id + '/cancel';
    assert.equal((await write(cancel, {}, 200, 'PATCH')).data.status, 'canceled');
    await write(cancel, {}, 400, 'PATCH');
    assert.equal((await arRow()).active_plan_count, 0);
    assert.equal((await arRow()).next_installment_due_on, null);
    assert.equal((await request(plans, { cookie: vet })).data.length, 2);
    const flatPolicy = { enabled: true, grace_days: 30, fee_type: 'flat', flat_fee_minor: 125, monthly_interest_bps: 0 };
    await write(policy, { ...flatPolicy, flat_fee_minor: 0 }, 400, 'PUT');
    assert.equal((await write(policy, flatPolicy, 200, 'PUT')).data.flat_fee_minor, '125');
    assert.deepEqual((await request(policy, { cookie: writer })).data, { ...flatPolicy, flat_fee_minor: '125' });
    await write(fees, { invoice_id: current.id }, 400);
    await write(fees, { invoice_id: foreignInvoice, fee_type: 'flat', amount_minor: 100 }, 400);
    const oldInvoice = account.open_invoices[0];
    const { data: fee } = await write(fees, { invoice_id: oldInvoice.id, reason: 'Invoice overdue' });
    assert.equal(fee.amount_minor, '125');
    assert.equal(fee.status, 'assessed');
    assert.ok(fee.assessed_by_name);
    assert.match((await write(fees, { invoice_id: oldInvoice.id }, 409)).data.message, /current billing period/);
    const { data: customFee } = await write(fees, { fee_type: 'flat', amount_minor: 80 });
    assert.equal(customFee.amount_minor, '80');
    await write(policy, { ...flatPolicy, fee_type: 'percent', monthly_interest_bps: 500 }, 200, 'PUT');
    const { data: interest } = await write(fees, { invoice_id: account.open_invoices[1].id });
    assert.equal(interest.amount_minor, '50');
    assert.equal((await arRow()).late_fees_due_minor, '255');
    const { data: feePdf } = await request(prefix + '/statement.pdf', { cookie: writer });
    const { text: feeStatement } = await extractText(Uint8Array.from(feePdf), { mergePages: true });
    assert.match(feeStatement, /Open late fees and interest: USD 2\.55/);
    assert.match(feeStatement, /Net amount due: USD 57\.05/);
    const waive = 'ar/late-fees/' + fee.id + '/waive';
    await write(waive, { reason: '  ' }, 400);
    const { data: waived } = await write(waive, { reason: 'Courtesy adjustment' });
    assert.equal(waived.status, 'waived');
    assert.equal(waived.waived_by_name, waived.assessed_by_name);
    assert.ok(waived.waived_at);
    assert.equal((await arRow()).late_fees_due_minor, '130');
    await write(waive, { reason: 'Duplicate waiver' }, 400);
    const payFee = id => 'ar/late-fees/' + id + '/pay';
    await request(payFee(customFee.id), { cookie: vet, method: 'POST', status: 403 });
    assert.equal((await write(payFee(customFee.id), {})).data.status, 'paid');
    assert.equal((await arRow()).late_fees_due_minor, '50');
    await write(payFee(customFee.id), {}, 400);
    await write(payFee(fee.id), {}, 400);
    const feeList = (await request(fees, { cookie: vet })).data;
    assert.equal(feeList.length, 3);
    assert.equal(feeList.find(item => item.id === fee.id).waiver_reason, 'Courtesy adjustment');
    const { data: reassessed } = await write(fees, { invoice_id: oldInvoice.id });
    assert.equal(reassessed.amount_minor, '50');
    assert.equal(reassessed.status, 'assessed');
    const { rows: arAudit } = await db.query(`SELECT action,subject_id,actor_name,reason,metadata FROM audit.event
      WHERE action =ANY($1::text[]) ORDER BY occurred_at`, [[
      'ar.late_fee_policy_updated', 'ar.payment_plan_created', 'ar.installment_paid',
      'ar.payment_plan_canceled', 'ar.late_fee_assessed', 'ar.late_fee_waived', 'ar.late_fee_paid',
    ]]);
    assert.equal(arAudit.filter(row => row.action === 'ar.installment_paid').length, 4);
    assert.equal(arAudit.filter(row => row.action === 'ar.late_fee_policy_updated').length, 2);
    assert.ok(arAudit.some(row => row.action === 'ar.payment_plan_created' && row.subject_id === plan.id));
    assert.ok(arAudit.some(row => row.action === 'ar.payment_plan_canceled' && row.subject_id === secondPlan.id));
    assert.ok(arAudit.some(row => row.action === 'ar.late_fee_assessed' && row.subject_id === interest.id && row.metadata.source === 'policy'));
    assert.ok(arAudit.some(row => row.action === 'ar.late_fee_waived' && row.subject_id === fee.id &&
      row.actor_name === waived.waived_by_name && row.reason === 'Courtesy adjustment'));
    assert.equal(arAudit.filter(row => row.action === 'ar.late_fee_paid' && row.subject_id === customFee.id &&
      row.metadata.amount_minor === '80').length, 1);

    const exportPath = 'reports/accounting/export?format=';
    const range = '&from=' + today + '&to=' + today;
    await request(exportPath + 'quickbooks', { cookie: vet, status: 403 });
    await request(exportPath + 'xero', { cookie: manager, status: 403 });
    await request(exportPath + 'invalid', { cookie: writer, status: 400 });
    await request(exportPath + 'xero&from=2026-04-02&to=2026-04-01', { cookie: writer, status: 400 });
    const qb = await request(exportPath + 'quickbooks' + range, { cookie: writer });
    assert.match(qb.response.headers.get('content-disposition'), /attachment; filename="accounting-quickbooks-/);
    assert.equal(qb.response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(qb.data, /^\*InvoiceNo,\*Customer,\*InvoiceDate,\*DueDate,Item\(Product\/Service\)/);
    assert.match(qb.data, /"'=Client, ""Quoted"""/);
    assert.match(qb.data, /"'@Diagnostic, exam","2","4\.5000","9\.00","1\.00","1\.00"/);
    assert.match(qb.data, /"-0\.90","-0\.10".*"Credit note"/);
    assert.match(qb.data, /"3\.00","0\.00","0\.00","cash","'\+cash-ref".*"Payment"/);
    const movementRows = qb.data.split('\r\n').filter(row => /"(Payment|Refund)"$/.test(row));
    assert.equal(movementRows.length, 2);
    assert.ok(movementRows.every(row => row.startsWith('"' + current.invoice_number + '",')));
    assert.match(movementRows.find(row => row.endsWith('"Refund"')), /"cash","refund-processor-ref","recorded"/);
    assert.match(qb.data, /"2\.00","0\.00","0\.00","check".*"Deposit"/);
    assert.match(qb.data, /"-0\.50","-0\.05".*"Refund"/);
    assert.equal(qb.data.trim().split('\r\n').length, 6);
    const xero = await request(exportPath + 'xero' + range, { cookie: writer });
    assert.match(xero.data, /^\*ContactName,\*InvoiceNumber,\*InvoiceDate,\*DueDate,\*Description,\*Quantity,\*UnitAmount,\*AccountCode,\*TaxType/);
    assert.match(xero.data, /"'@Diagnostic, exam","2","4\.5000",,,"1\.00"/);
    assert.match(xero.data, /"-0\.9000",,,"-0\.10".*"Credit note"/);
    assert.equal(xero.data.trim().split('\r\n').length, 3);
    const empty = await request(exportPath + 'xero&from=2000-01-01&to=2000-01-01', { cookie: writer });
    assert.equal(empty.data.trim().split('\r\n').length, 1);
    const posted = account.open_invoices.findLast(row => row.bucket === 0 && row.posted_on !== today).posted_on;
    const historical = await request(exportPath + 'xero&from=' + posted + '&to=' + posted, { cookie: writer });
    assert.match(historical.data, /"998","0\.01",,,"0\.02"/);
    assert.match(historical.data, /"1","0\.00",,,"0\.00"/);
    const bundled = await request(exportPath + 'quickbooks&from=' + posted + '&to=' + posted, { cookie: writer });
    assert.match(bundled.data, /"Bundled diagnostic","Bundled diagnostic","998"/);
    assert.doesNotMatch(bundled.data, /Parent wellness bundle/);
    for (const format of ['quickbooks', 'xero']) {
      const exportOn = async day => (await request(exportPath + format + '&from=' + day + '&to=' + day, { cookie: writer })).data;
      const original = await exportOn(voided.posted_on);
      assert.match(original, new RegExp('"' + voided.invoice_number + '","[^\\r\\n]*"posted","(?:USD",")?Invoice"'));
      assert.match(original, /"Credit note"/);
      assert.doesNotMatch(original, /"Void reversal"/);
      const reversals = await exportOn(voided.voided_on);
      assert.match(reversals, new RegExp('"VOID-' + voided.invoice_number + '".*"-4\\.5000".*"-1\\.00".*"voided"'));
      assert.match(reversals, /"VOID-CN-.*"0\.9000".*"0\.10".*"voided"/);
    }
    const { rows: exportEvents } = await db.query(`SELECT metadata FROM audit.event
      WHERE action='report.exported' AND metadata->>'kind'='accounting' ORDER BY occurred_at`);
    assert.deepEqual(exportEvents.slice(0, 2).map(row => row.metadata),
      ['quickbooks', 'xero'].map(format => ({ kind: 'accounting', format, from: today, to: today })));

    const { rows: payments } = await db.query(`INSERT INTO billing.payment
      (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,method,recorded_at,processor_ref)
      VALUES ($1,$2,$3,$4,$5,100,'cash',$6,NULL),($1,$2,$3,$4,$5,100,'cash',$6,'') RETURNING id`,
      [...target, current.posted_at]);
    const { rows: refunds } = await db.query(`INSERT INTO billing.refund
      (tenant_id,location_id,invoice_id,client_id,recorded_by,amount_minor,external_source_minor,tax_minor,method,reason,recorded_at,processor_ref)
      VALUES ($1,$2,$3,$4,$5,25,25,0,'cash','Cash refund',$6,NULL),($1,$2,$3,$4,$5,25,25,0,'cash','Cash refund',$6,'') RETURNING id`,
      [...target, current.posted_at]);
    const { data: qbWithDuplicates } = await request(exportPath + 'quickbooks' + range, { cookie: writer });
    const cashRows = qbWithDuplicates.split('\r\n').filter(row => /"cash","(?:PAY|REF)-/.test(row));
    assert.equal(cashRows.length, 4);
    for (const [kind, referencePrefix, transactions] of [['Payment', 'PAY-', payments], ['Refund', 'REF-', refunds]]) {
      for (const { id } of transactions) {
        assert.ok(cashRows.some(row => row.startsWith('"' + current.invoice_number + '",')
          && row.includes('"cash","' + referencePrefix + id + '","recorded"') && row.endsWith('"' + kind + '"')));
      }
    }

    assert.deepEqual(section(await report('?from=2000-01-01&to=2000-01-01'), 'Vaccine compliance'),
      [{ up_to_date: 0, overdue: 0, unknown: 0, rate: null }]);
    await db.query(`
      UPDATE registry.patient SET deceased=true,status='deceased',deceased_on=$1::date WHERE name='Clover'`, [today]);
    await db.query(`
      INSERT INTO clinical.vaccination (tenant_id,location_id,patient_id,vaccine_name,antigen,administered_on,due_on,administered_by)
      SELECT p.tenant_id,s.location_id,p.id,x.vaccine,x.antigen,$1::date-x.given,$1::date+x.due,s.id
      FROM registry.patient p JOIN identity.staff s ON s.tenant_id=p.tenant_id AND s.email='maya@willowcreek.vet'
      JOIN (VALUES ('Maple','Old dose','rabies',800,-400),('Fig','Rabies','Rabies',50,-1),
        ('Fig','Bordetella','',0,NULL),('Clover','Rabies','Rabies',60,-1)) x(patient,vaccine,antigen,given,due) ON p.name=x.patient`, [today]);
    const { rows: [bottle] } = await db.query(`
      INSERT INTO clinical.controlled_bottle (tenant_id,location_id,bottle_code,drug,strength,strength_unit,schedule,lot,unit,opening_quantity,
        received_on,supplier_name,supplier_address,supplier_registration,receipt_reference,registrant_name,registrant_address,registrant_number,
        recorded_by,recorded_by_name)
      SELECT tenant_id,location_id,'TEST-1','Controlled fixture',1,'mg/mL','III','LOT','mL',20,$1,'Supplier','Address',
        'Supplier ID','Receipt','Registrant','Address','Registration',id,name FROM identity.staff WHERE email='maya@willowcreek.vet'
      RETURNING *`, [today]);
    await db.query(`
      WITH rx AS (
        INSERT INTO clinical.prescription (tenant_id,location_id,patient_id,drug,ingredients,strength,strength_unit,dose,dose_unit,
          route,frequency,duration_days,quantity,quantity_unit,refills,prescriber_id,prescriber_name,safety)
        SELECT p.tenant_id,$2,p.id,'Controlled fixture','Fixture ingredient',1,'mg/mL',1,'mL','Fixture route',
          'Fixture frequency',1,1,'mL',0,$4,$5,'{}'
        FROM registry.patient p WHERE p.tenant_id=$1 AND p.name='Maple' RETURNING *
      )
      INSERT INTO clinical.controlled_entry (tenant_id,location_id,bottle_id,kind,amount,balance_before,balance_after,
        patient_id,prescription_id,client_address,reference,actor_id,actor_name,witness_id,witness_name,witnessed_at,created_at)
      SELECT $1,$2,$3,'dispense',1,20,19,rx.patient_id,rx.id,'Demo address','Fixture reference',$4,$5,s.id,s.name,now(),
        ($6::date+time '12:00') AT TIME ZONE l.time_zone
      FROM rx JOIN identity.staff s ON (s.tenant_id,s.location_id)=(rx.tenant_id,rx.location_id)
      JOIN identity.location l ON (l.tenant_id,l.id)=(s.tenant_id,s.location_id)
      WHERE s.email='jamie@willowcreek.vet'`,
    [bottle.tenant_id, bottle.location_id, bottle.id, bottle.recorded_by, bottle.recorded_by_name, voided.voided_on]);
    await db.query(`
      INSERT INTO clinical.controlled_entry (tenant_id,location_id,bottle_id,kind,amount,balance_before,balance_after,
        reference,actor_id,actor_name,witness_id,witness_name,witnessed_at,cancelled_at)
      SELECT $1,$2,$3,x.kind,x.amount,x.before,x.after,'Fixture reference',$4,$5,
        CASE WHEN x.witnessed THEN s.id END,CASE WHEN x.witnessed THEN s.name END,
        CASE WHEN x.witnessed THEN now() END,CASE WHEN x.cancelled THEN now() END
      FROM identity.staff s CROSS JOIN (VALUES ('waste',2.5,19,16.5,true,false),('count',16,16.5,16.5,true,false),
        ('waste',1,16.5,15.5,false,true),('waste',1,16.5,15.5,false,false)) x(kind,amount,before,after,witnessed,cancelled)
      WHERE s.email='jamie@willowcreek.vet'`, [bottle.tenant_id, bottle.location_id, bottle.id, bottle.recorded_by, bottle.recorded_by_name]);
    const compliance = await report();
    assert.deepEqual(section(compliance, 'Vaccine compliance'), [{ up_to_date: 1, overdue: 1, unknown: 1, rate: 50 }]);
    assert.deepEqual(section(compliance, 'Controlled-drug totals').map(row => row.value), [1, 1, 1, 1]);
    assert.deepEqual(section(compliance, 'Controlled-drug quantities'), [
      { kind: 'Dispensed', label: 'Controlled fixture', unit: 'mL', movements: 1, quantity: '1.000000' },
      { kind: 'Received', label: 'Controlled fixture', unit: 'mL', movements: 1, quantity: '20.000000' },
      { kind: 'Wasted', label: 'Controlled fixture', unit: 'mL', movements: 1, quantity: '2.500000' },
    ]);
    const recordedPeriod = await report('?from=' + voided.voided_on + '&to=' + voided.voided_on);
    assert.deepEqual(section(recordedPeriod, 'Controlled-drug quantities'), []);
    assert.deepEqual(section(await report('?from=2000-01-01&to=2000-01-01'), 'Controlled-drug totals').map(row => row.value), [0, 0, 0, 1]);
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)');
    await admin.end();
  }
});
