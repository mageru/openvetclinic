import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('Stripe Checkout in disabled, BYO-key and mock modes', { timeout: 60000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_stripe_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  const hookKey = 'whsec_integration_test';
  const key = 'sk_test_local_fixture';
  const origin = 'https://clinic.example.test';
  const calls = [];
  let providerSeq = 0;
  const remote = new Map();
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
    calls.push({ path: req.url, fields, auth: req.headers.authorization, method: req.method });
    let body;
    const ref = req.url.split('/')[4];
    if (req.url === '/v1/customers') body = { id: 'cus_live' + (++providerSeq) };
    else if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
      const id = 'cs_test_live' + (++providerSeq);
      body = { id, url: 'https://checkout.stripe.com/c/pay/' + id, status: 'open' };
      remote.set(id, body);
    } else if (req.url === '/v1/setup_intents/seti_live?expand[]=payment_method') {
      body = { status: 'succeeded', payment_method: { id: 'pm_local', customer: 'cus_live1',
        card: { brand: 'visa', last4: '4242', exp_month: 7, exp_year: 2040 } } };
    } else if (req.url === '/v1/payment_methods/pm_local/detach') body = { id: 'pm_local', customer: null };
    else if (remote.has(ref) && req.url.endsWith('/expire')) body = Object.assign(remote.get(ref), { status: 'expired' });
    else if (remote.has(ref)) body = remote.get(ref);
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  await admin.connect();
  let db;
  let app;
  let logs;
  const stop = async () => {
    if (app && app.exitCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
  };
  const port = String(Number(process.env.TEST_PORT ?? 3001) + 87);
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1', NODE_ENV: 'test',
      PORTAL_DEV_LINKS: 'true', REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '',
      STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_MOCK_MODE: '', STRIPE_CHECKOUT_ORIGIN: origin,
      STRIPE_API_BASE: 'http://127.0.0.1:' + provider.address().port };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const { rows: invoices } = await db.query(`INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
      SELECT v.tenant_id,v.location_id,v.id,'USD',2500 FROM clinical.visit v RETURNING id`);
    const { rows: householdInvoices } = await db.query(`SELECT i.id,c.email FROM billing.invoice_account i
      JOIN registry.client c ON (c.tenant_id,c.id)=(i.tenant_id,i.client_id) WHERE i.id=ANY($1)
      ORDER BY CASE c.email WHEN 'olivia@example.test' THEN 0 WHEN 'sofia@example.test' THEN 1 ELSE 2 END, i.invoice_number`,
    [invoices.map(row => row.id)]);
    const [portalInvoice, textInvoice, spareInvoice] = householdInvoices;
    assert.ok(portalInvoice && textInvoice && spareInvoice);

    async function start(settings) {
      await stop();
      app = spawn(process.execPath, ['dist/server/main.js'], { env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
      logs = '';
      for (const pipe of [app.stdout, app.stderr]) pipe.on('data', chunk => { logs += chunk; });
      for (let i = 0; i < 200 && app.exitCode === null && !logs.includes('Nest application successfully started'); i++) await delay(50);
      assert.match(logs, /Nest application successfully started/);
    }
    function request(path, { method = 'GET', cookie, body, headers } = {}) {
      return fetch('http://127.0.0.1:' + port + '/api/v1/' + path, { method,
        headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}), ...headers },
        body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body ?? {}) });
    }
    async function json(path, status, options) {
      const response = await request(path, options);
      const data = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(data)}${response.status === 500 ? '\n' + logs : ''}`);
      return data;
    }
    async function signIn(email) {
      const { dev_token } = await json('portal/magic-link', 200, { method: 'POST', body: { email } });
      const response = await request('portal/verify', { method: 'POST', body: { token: dev_token } });
      assert.equal(response.status, 200, await response.clone().text());
      return response.headers.get('set-cookie').split(';')[0];
    }
    const staff = async name => {
      const response = await request('auth/login', { method: 'POST', body: { email: name + '@willowcreek.vet', password: 'demo1234' } });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    };
    function post(path, status, cookie, body) { return json(path, status, { method: 'POST', cookie, body }); }
    function webhook(event, status = 200, timestamp = Math.floor(Date.now() / 1000), secret = hookKey) {
      const body = JSON.stringify(event, null, 2) + '\n';
      const signature = createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
      return json('webhooks/stripe', status, { method: 'POST', body,
        headers: { 'stripe-signature': `t=${timestamp},v1=${signature}`, 'sec-fetch-site': 'cross-site' } });
    }
    const event = (name, type, object) => ({ id: 'evt_' + name, type: 'checkout.session.' + type, data: { object } });
    const portalPath = 'portal/invoices/' + portalInvoice.id + '/checkout';
    const links = invoice => 'payments/invoices/' + invoice.id + '/text-to-pay';
    const pay = link => 'pay/' + link.url.split('/').at(-1);
    const stripeSession = checkout => checkout.checkout_url.split('/').at(-1);
    const settings = cookie => json('portal/payment-methods', 200, { cookie });
    let portalCookie;
    let otherCookie;
    let staffCookie;

    await t.test('no key safely disables checkout and link creation', async () => {
      await start({});
      portalCookie = await signIn(portalInvoice.email);
      otherCookie = await signIn(portalInvoice.email === 'olivia@example.test' ? 'sofia@example.test' : 'olivia@example.test');
      staffCookie = await staff('admin');
      assert.deepEqual(await settings(portalCookie), { online_payments: { configured: false, mode: 'disabled' }, saved_payment_methods: [] });
      await post(portalPath, 503, portalCookie);
      await post('portal/payment-methods/setup', 503, portalCookie);
      await post(links(portalInvoice), 503, staffCookie);
      await webhook(event('disabled', 'expired', { id: 'cs_unknown' }), 503);
      assert.equal(calls.length, 0);
    });

    await t.test('portal checkout verifies raw signatures and reconciles a charge once', async () => {
      await start({ STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: hookKey });
      assert.deepEqual((await settings(portalCookie)).online_payments, { configured: true, mode: 'live' });
      await post(portalPath, 401);
      await post(portalPath, 404, otherCookie);
      const checkout = await post(portalPath, 201, portalCookie, { amount_minor: 1, currency: 'eur' });
      assert.deepEqual(await post(portalPath, 201, portalCookie), checkout);
      assert.equal(calls.length, 2);
      const { fields, auth } = calls.at(-1);
      assert.equal(auth, 'Bearer ' + key);
      assert.equal(fields['line_items[0][price_data][unit_amount]'], '2500');
      assert.equal(fields['line_items[0][price_data][currency]'], 'usd');
      assert.equal(fields.success_url, origin + '/#portal/payment-returned');
      const completion = { id: stripeSession(checkout), mode: 'payment', customer: fields.customer,
        amount_total: 2500, currency: 'usd', payment_status: 'paid', payment_intent: 'pi_live_portal' };
      const paid = event('paid', 'completed', completion);
      await webhook(paid, 400, undefined, 'invalid');
      await webhook(paid, 400, Math.floor(Date.now() / 1000) - 301);
      await webhook(event('mismatch', 'completed', { ...completion, amount_total: 24 }), 409);
      const auditBefore = await db.query("SELECT id FROM audit.event WHERE action='payment.recorded'");
      await webhook(paid);
      await webhook(paid);
      await webhook(event('another', 'completed', completion));
      const { rows } = await db.query(`SELECT amount_minor,method,processor_ref,recorded_by FROM billing.payment WHERE invoice_id=$1`, [portalInvoice.id]);
      assert.deepEqual(rows, [{ amount_minor: '2500', method: 'card_not_present', processor_ref: 'pi_live_portal', recorded_by: null }]);
      assert.equal((await db.query("SELECT id FROM audit.event WHERE action='payment.recorded'")).rowCount, auditBefore.rowCount + 1);
      assert.equal((await db.query("SELECT 1 FROM billing.stripe_webhook_event WHERE event_id='evt_paid'")).rowCount, 1);
      assert.equal((await json('portal/summary', 200, { cookie: portalCookie })).invoices.find(row => row.id === portalInvoice.id).status, 'paid');
      await post(portalPath, 409, portalCookie);
    });

    await t.test('setup token saves only card descriptors and only the household can remove it', async () => {
      const setup = await post('portal/payment-methods/setup', 201, portalCookie);
      assert.equal(calls.at(-1).fields.mode, 'setup');
      assert.equal(calls.at(-1).fields.success_url, origin + '/#portal/setup-returned');
      await webhook(event('setup', 'completed', { id: stripeSession(setup), mode: 'setup',
        amount_total: null, customer: calls.at(-1).fields.customer, setup_intent: 'seti_live' }));
      const { saved_payment_methods: [card] } = await settings(portalCookie);
      assert.deepEqual(card, { id: card.id, brand: 'visa', last4: '4242', exp_month: 7, exp_year: 2040, is_default: true });
      assert.deepEqual((await settings(otherCookie)).saved_payment_methods, []);
      await json('portal/payment-methods/' + card.id, 404, { method: 'DELETE', cookie: otherCookie });
      await json('portal/payment-methods/' + card.id, 200, { method: 'DELETE', cookie: portalCookie });
      assert.equal(calls.at(-1).path, '/v1/payment_methods/pm_local/detach');
      assert.deepEqual((await settings(portalCookie)).saved_payment_methods, []);
    });

    await t.test('shareable links hide household data and support revocation, payment and expiry', async () => {
      await post(links(textInvoice), 401);
      await post(links(textInvoice), 403, await staff('jamie'));
      assert.deepEqual((await json(links(textInvoice), 200, { cookie: staffCookie })).links, []);
      const revoked = await post(links(textInvoice), 201, staffCookie);
      assert.match(revoked.url, /^https:\/\/clinic\.example\.test\/#pay\/[A-Za-z0-9_-]{43}$/);
      const list = await json(links(textInvoice), 200, { cookie: staffCookie });
      assert.equal(list.links[0].id, revoked.id);
      assert.ok(!('url' in list.links[0]) && !('token_hash' in list.links[0]));
      const stored = (await db.query('SELECT token_hash FROM billing.payment_link WHERE id=$1', [revoked.id])).rows[0].token_hash;
      assert.notEqual(stored, revoked.url.split('/').at(-1));
      assert.match(stored, /^[a-f0-9]{64}$/);
      const open = await post(pay(revoked) + '/checkout', 201);
      assert.ok(!('customer' in calls.at(-1).fields));
      assert.ok(!('saved_payment_method_options[allow_redisplay_filters][0]' in calls.at(-1).fields));
      await post('payments/text-to-pay/' + revoked.id + '/revoke', 200, staffCookie);
      assert.equal(remote.get(stripeSession(open)).status, 'expired');
      await json(pay(revoked), 410);
      await post(pay(revoked) + '/checkout', 410);
      await json('pay/not-a-link', 404);

      const expired = await post(links(textInvoice), 201, staffCookie);
      await db.query("UPDATE billing.payment_link SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired.id]);
      await json(pay(expired), 410);
      const link = await post(links(textInvoice), 201, staffCookie);
      const view = await json(pay(link), 200);
      assert.deepEqual(Object.keys(view).sort(), ['amount_minor', 'branding', 'currency', 'expires_at', 'invoice_number', 'online_payments', 'status']);
      assert.equal(view.status, 'open');
      const first = await post(pay(link) + '/checkout', 201);
      await webhook(event('expired', 'expired', { id: stripeSession(first) }));
      const second = await post(pay(link) + '/checkout', 201);
      assert.notEqual(first.checkout_url, second.checkout_url);
      await webhook(event('text_paid', 'completed', { id: stripeSession(second), mode: 'payment', customer: null,
        amount_total: 2500, currency: 'usd', payment_status: 'paid', payment_intent: 'pi_live_text' }));
      assert.equal((await json(pay(link), 200)).status, 'paid');
      await post('payments/text-to-pay/' + link.id + '/revoke', 409, staffCookie);
    });

    await t.test('explicit mock mode exercises local checkout without Stripe or card input', async () => {
      const callCount = calls.length;
      await start({ STRIPE_MOCK_MODE: 'true' });
      const link = await post(links(spareInvoice), 201, staffCookie);
      const checkout = await post(pay(link) + '/checkout', 201);
      const id = checkout.checkout_url.split('/').at(-1).slice('mock-'.length);
      assert.match(checkout.checkout_url, /^\/#pay\/[A-Za-z0-9_-]{43}\/mock-[0-9a-f-]{36}$/);
      assert.equal((await db.query('SELECT checkout_url FROM billing.stripe_checkout_session WHERE id=$1', [id])).rows[0].checkout_url, '');
      await post('portal/stripe/mock/' + id + '/complete', 404, portalCookie);
      await post(pay(link) + '/mock/' + id + '/complete', 200);
      assert.equal((await json(pay(link), 200)).status, 'paid');
      assert.equal(calls.length, callCount);
    });
  } finally {
    await stop();
    provider.close();
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName);
    await admin.end();
  }
});
