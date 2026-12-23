import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('SMS inbox, post-visit feedback, and consent-aware marketing', { timeout: 45000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_outreach_' + randomBytes(8).toString('hex');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let db;
  let server;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 67);
    const origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: port,
      APPOINTMENT_MESSAGE_ORIGIN: origin, APPOINTMENT_MESSAGE_KEY: randomBytes(32).toString('hex'),
      REMINDER_SMTP_URL: 'smtp://127.0.0.1:1025', REMINDER_EMAIL_FROM: 'outreach@example.test',
      TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: randomBytes(32).toString('hex'),
      TWILIO_FROM_NUMBER: '+13125550101' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const providerSid = 'SM' + 'e'.repeat(32);
    const twilioStub = `
      const fetchReal = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (typeof url !== 'string' || !url.startsWith('https://api.twilio.com/')) return fetchReal(url, options);
        if (options.body.get('Body').startsWith('Provider rejects')) return Promise.resolve(new Response(null, { status: 400 }));
        return Promise.resolve(Response.json({ sid: ${JSON.stringify(providerSid)} }));
      };
    `;
    server = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(twilioStub), 'dist/server/main.js'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    let cookie = '';
    async function call(path, status = 200, method = 'GET', body, session = cookie, headers = {}) {
      const response = await fetch(origin + '/api/v1/' + path, { method, headers: { cookie: session, 'content-type': 'application/json', ...headers },
        body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body) });
      const data = await response.json();
      assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs.slice(-4000) : ''));
      return path === 'auth/login' ? response.headers.get('set-cookie').split(';')[0] : data;
    }
    const login = name => call('auth/login', 200, 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
    cookie = await login('admin');
    const front = await login('avery');
    const clinic = await call('clinic');
    const { rows: [location] } = await db.query('SELECT tenant_id,id AS location_id FROM identity.location');
    const scope = [location.tenant_id, location.location_id];
    const addClient = values => call('clients', 201, 'POST', values);
    const addPet = (client, values) => call('clients/' + client.id + '/patients', 201, 'POST', values);
    const getClient = async id => (await call('clients?client=' + id))[0];
    const email = 'outreach-' + randomUUID() + '@example.test';
    const owner = await addClient({ name: 'Outreach Owner', email, phone: '+13125550187', reminder_email: true, reminder_sms: true,
      marketing_email: true, marketing_sms: true });
    const species = 'Integration Dog';
    const pet = await addPet(owner, { name: 'Maple', species });
    const secondPet = await addPet(owner, { name: 'Birch', species });
    const otherOwner = await addClient({ name: 'No Marketing Owner', email: 'no-' + email, phone: '+13125550188', reminder_email: true });
    const otherPet = await addPet(otherOwner, { name: 'Spruce', species });
    const bereaved = await addClient({ name: 'Bereaved Owner', email: 'bereaved-' + email, marketing_email: true });
    const deceased = await addPet(bereaved, { name: 'Juniper', species, deceased: true });
    const cat = await addPet(owner, { name: 'Rowan', species: 'Integration Cat' });
    async function addVisit(client, patient, days, status = 'checked_out') {
      const { rows: [appt] } = await db.query(`INSERT INTO scheduling.appointment
        (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,status,reason)
        VALUES ($1,$2,$3,$4,$5,'wellness',now()-make_interval(days=>$6),
          now()-make_interval(days=>$6)+interval '30 minutes',$7,'Outreach integration') RETURNING id`,
      [...scope, client.id, patient.id, clinic.doctors[0].id, days, status]);
      const { rows: [visit] } = await db.query(`INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
        VALUES ($1,$2,$3,$4,now()-make_interval(days=>$5)) RETURNING id`, [...scope, appt.id, patient.id, days]);
      return { appointment_id: appt.id, visit_id: visit.id };
    }
    const visit = await addVisit(owner, pet, 4);
    await addVisit(otherOwner, otherPet, 70);
    const deceasedVisit = await addVisit(bereaved, deceased, 50);
    const booked = await addVisit(owner, cat, -3, 'booked');
    for (const patient of [pet, secondPet]) {
      await db.query(`INSERT INTO scheduling.patient_recall (tenant_id,location_id,patient_id,title,due_on)
        VALUES ($1,$2,$3,'Wellness recall',current_date+1)`, [...scope, patient.id]);
    }
    const inboundPath = '/api/v1/appointment-messages/twilio/inbound';
    const msgSid = () => 'SM' + randomBytes(16).toString('hex');
    async function inbound(body, { from = owner.phone, sid = msgSid(), invalid = false, type } = {}) {
      const form = { AccountSid: env.TWILIO_ACCOUNT_SID, From: from, To: env.TWILIO_FROM_NUMBER, MessageSid: sid,
        Body: body, ...(type ? { OptOutType: type } : {}) };
      const payload = origin + inboundPath + Object.keys(form).sort().map(key => key + form[key]).join('');
      const signature = createHmac('sha1', env.TWILIO_AUTH_TOKEN).update(payload).digest('base64');
      const response = await fetch(origin + inboundPath, { method: 'POST', body: new URLSearchParams(form),
        headers: { 'X-Twilio-Signature': invalid ? 'invalid' : signature } });
      assert.equal(response.status, invalid ? 403 : 200, logs.slice(-2000));
      if (!invalid) assert.equal(await response.text(), '<Response/>');
    }

    await t.test('deduplicates signed inbound texts, manages threads and templates, and honors STOP then START', async () => {
      const root = 'sms-inbox/';
      const asFront = (path, status, method, body) => call(root + path, status, method, body, front);
      await call(root + 'threads', 401, 'GET', undefined, '');
      assert.deepEqual(await asFront('threads'), []);
      await inbound('Do not ingest', { invalid: true });
      assert.deepEqual(await asFront('threads'), []);
      const sid = msgSid();
      await inbound('Can I move my visit?', { sid });
      await inbound('Can I move my visit?', { sid });
      const [thread] = await asFront('threads?status=open&q=Outreach');
      assert.equal(thread.client_id, owner.id);
      assert.equal(thread.unread_count, 1);
      const path = 'threads/' + thread.id;
      const frontend = await readFile(new URL('../web/sms-inbox.tsx', import.meta.url), 'utf8');
      assert.equal([...frontend.matchAll(/window\.setInterval\(\(\) => \{ if \(!document\.hidden\) void load\(true\);/g)].length, 2);
      assert.match(frontend, /passive \? '\?markRead=false' : ''/);
      const tokenHash = createHash('sha256').update(front.split('=')[1]).digest('hex');
      const readActivity = async () => (await db.query('SELECT last_activity_at::text AS activity FROM identity.session WHERE token_hash=$1',
        [tokenHash])).rows[0].activity;
      const activity = await readActivity();
      const passiveHeaders = { 'X-OVC-Passive': '1' };
      await call(root + 'threads', 200, 'GET', undefined, front, passiveHeaders);
      const background = await call(root + path + '?markRead=false', 200, 'GET', undefined, front, passiveHeaders);
      assert.equal(background.thread.unread_count, 1);
      assert.equal(background.messages[0].provider_sid, sid);
      assert.equal(await readActivity(), activity);
      await asFront(path + '?markRead=maybe', 400);
      await asFront('threads/' + randomUUID() + '?markRead=false', 404);
      const details = await asFront(path);
      assert.equal(details.messages.length, 1);
      assert.equal(details.messages[0].provider_sid, sid);
      assert.equal(details.thread.unread_count, 0);
      const [staff] = await asFront('staff');
      await asFront(path, 409, 'PATCH', { patient_id: otherPet.id });
      await asFront(path, 200, 'PATCH', { assigned_staff_id: staff.id, patient_id: pet.id, status: 'closed' });
      assert.equal((await asFront('threads?status=closed&assigned_staff_id=' + staff.id))[0].id, thread.id);
      await asFront(path + '/messages', 409, 'POST', { body: 'Cannot reply when closed' });
      await inbound('One more question');
      assert.equal((await asFront(path)).thread.status, 'open');
      const template = await asFront('templates', 201, 'POST', { name: 'Scheduling', body: 'We can help.', category: 'Booking' });
      assert.equal((await asFront('templates'))[0].id, template.id);
      const edited = await asFront('templates/' + template.id, 200, 'PATCH', { ...template, body: 'We can move your visit.' });
      assert.equal(edited.body, 'We can move your visit.');
      const sent = await asFront(path + '/messages', 201, 'POST', { body: edited.body });
      assert.equal(sent.delivery_status, 'sent');
      assert.equal(sent.provider_sid, providerSid);
      assert.equal((await call('patients/' + pet.id + '/communications')).find(row => row.id === sent.id).body, edited.body);
      const failed = await asFront(path + '/messages', 201, 'POST', { body: 'Provider rejects this' });
      assert.equal(failed.delivery_status, 'failed');
      await asFront('templates/' + template.id, 200, 'DELETE');
      assert.deepEqual(await asFront('templates'), []);
      await inbound('Stop please', { type: 'STOP' });
      const stopped = await getClient(owner.id);
      assert.equal(stopped.reminder_sms, false);
      assert.equal(stopped.marketing_sms, false);
      assert.equal(stopped.reminder_email, true);
      assert.ok(stopped.marketing_sms_changed_at);
      assert.equal(stopped.marketing_consent_source, 'twilio');
      await asFront(path + '/messages', 409, 'POST', { body: 'Do not send' });
      await call('clients/' + owner.id, 409, 'PUT', { ...stopped, marketing_sms: true });
      await inbound('START');
      assert.equal((await getClient(owner.id)).marketing_sms, false);
      await asFront(path + '/messages', 409, 'POST', { body: 'START does not restore client consent' });
      const ready = await getClient(owner.id);
      await call('clients/' + owner.id, 200, 'PUT', { ...ready, reminder_sms: true });
      assert.equal((await asFront(path + '/messages', 201, 'POST', { body: 'Thanks for reaching out' })).delivery_status, 'sent');
      assert.ok((await asFront(path)).messages.some(message => message.body === 'Stop please'));
      await asFront(path, 200, 'PATCH', { client_id: null });
      assert.equal((await asFront(path)).thread.patient_id, null);
      assert.equal((await asFront('threads', 201, 'POST', { client_id: owner.id, patient_id: pet.id })).id, thread.id);
      for (const noPet of [{ patient_id: null }, {}]) {
        assert.equal((await asFront('threads', 201, 'POST', { client_id: owner.id, ...noPet })).patient_id, null);
        const clientOnly = await asFront(path + '/messages', 201, 'POST', { body: 'Client-only reply' });
        assert.ok(!(await call('patients/' + pet.id + '/communications')).some(row => row.id === clientOnly.id));
        await asFront('threads', 201, 'POST', { client_id: owner.id, patient_id: pet.id });
      }
      const restore = await getClient(owner.id);
      await call('clients/' + owner.id, 200, 'PUT', { ...restore, reminder_sms: false });
      await inbound('Unknown caller', { from: '+13125550189' });
      assert.equal((await asFront('threads?q=Unknown'))[0].client_id, null);
    });

    await t.test('sends post-visit survey links with consent and accepts only one valid submission', async () => {
      const root = 'surveys';
      const publicSubmit = (link, values, headers) => fetch(link, { method: 'POST', body: new URLSearchParams(values), headers });
      const blank = await call(root + '/summary');
      assert.deepEqual(blank, { sent_count: 0, response_count: 0, response_rate: 0, average_rating: null, average_nps: null,
        review_prompts_count: 0, rating_breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, recent_comments: [] });
      assert.deepEqual(await call(root), []);
      const cfg = await call(root + '/settings');
      const google_review_url = 'https://g.page/r/example/review';
      await call(root + '/settings', 400, 'PUT', { ...cfg, google_review_url: 'javascript:alert(1)' });
      await call(root + '/settings', 403, 'PUT', { ...cfg, google_review_url }, front);
      assert.equal((await call(root + '/settings', 200, 'PUT', { ...cfg, google_review_url })).google_review_url, google_review_url);
      await call(root, 409, 'POST', { appointment_id: booked.appointment_id });
      await call(root, 409, 'POST', { appointment_id: deceasedVisit.appointment_id });
      await call(root, 409, 'POST', { visit_id: visit.visit_id, channel: 'sms' });
      assert.ok((await call(root + '/encounters?q=Maple')).some(row => row.id === visit.appointment_id));
      const high = await call(root, 201, 'POST', { visit_id: visit.visit_id, channel: 'email' });
      assert.equal(high.delivery_error, undefined);
      assert.equal(new URL(high.link).origin, origin);
      assert.equal(high.visit_id, visit.visit_id);
      const page = await fetch(high.link);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      assert.match(await page.text(), /Tell us about your visit/);
      const tampered = high.link.replace(/\.([A-Za-z0-9_-])([^.]*)$/, (_, first, rest) => '.' + (first === 'A' ? 'B' : 'A') + rest);
      assert.equal((await fetch(tampered)).status, 404);
      assert.equal((await publicSubmit(high.link, { rating: '5' }, { 'sec-fetch-site': 'cross-site' })).status, 415);
      assert.equal((await publicSubmit(high.link, { rating: '6' })).status, 400);
      const responses = await Promise.all([1, 2].map(() => publicSubmit(high.link, { rating: '5', nps_score: '10', comment: 'Great care <3' })));
      assert.deepEqual(responses.map(item => item.status).sort(), [200, 404]);
      assert.match(await responses.find(item => item.status === 200).text(), /Leave a Google review/);
      assert.equal((await fetch(high.link)).status, 404);
      const low = await call(root, 201, 'POST', { appointment_id: visit.appointment_id });
      const lowPage = await publicSubmit(low.link, { rating: '2', nps_score: '', comment: 'Long wait' });
      assert.equal(lowPage.status, 200);
      assert.doesNotMatch(await lowPage.text(), /Leave a Google review/);
      const revoked = await call(root, 201, 'POST', { appointment_id: visit.appointment_id });
      await call(root + '/' + revoked.id + '/revoke', 201, 'POST');
      assert.equal((await fetch(revoked.link)).status, 404);
      const expired = await call(root, 201, 'POST', { appointment_id: visit.appointment_id });
      await db.query("UPDATE clinical.visit_surveys SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
      assert.equal((await fetch(expired.link)).status, 404);
      assert.equal((await call(root)).find(row => row.id === expired.id).status, 'expired');
      const summary = await call(root + '/summary');
      assert.equal(summary.sent_count, 4);
      assert.equal(summary.response_count, 2);
      assert.equal(summary.response_rate, 50);
      assert.equal(summary.average_rating, 3.5);
      assert.equal(summary.average_nps, 10);
      assert.equal(summary.review_prompts_count, 1);
      assert.deepEqual(summary.rating_breakdown, { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 });
      assert.deepEqual(summary.recent_comments.map(row => row.comment), ['Long wait', 'Great care <3']);
    });

    await t.test('segments and deduplicates audiences, rechecks consent, and keeps marketing unsubscribe separate', async () => {
      const preview = (channel, segment_filter) => call('marketing/preview', 201, 'POST', { channel, segment_filter });
      await call('marketing/campaigns', 403, 'GET', undefined, front);
      assert.deepEqual(await call('marketing/campaigns'), []);
      assert.equal(otherOwner.marketing_email, false);
      assert.equal(otherOwner.reminder_email, true);
      assert.ok(owner.marketing_email_changed_at);
      assert.equal((await preview('email', { species: 'No such species' })).audience_count, 0);
      await call('marketing/preview', 400, 'POST', { channel: 'email', segment_filter: { visited_within_days: -7 } });
      const all = await preview('email', { species });
      assert.equal(all.audience_count, 3);
      assert.equal(all.eligible_count, 1);
      assert.equal(all.deceased_count, 1);
      assert.equal(all.recipients.find(row => row.client_id === bereaved.id).suppression_reason, 'deceased_patient');
      const recalled = await preview('email', { species, has_open_recall: true });
      assert.deepEqual(recalled.recipients.map(row => row.client_id), [owner.id]);
      const recent = await preview('email', { species, visited_within_days: 10 });
      assert.deepEqual(recent.recipients.map(row => row.patient_id), [pet.id]);
      const stale = await preview('email', { species, has_open_recall: false, not_visited_in_days: 30 });
      assert.deepEqual(new Set(stale.recipients.map(row => row.client_id)), new Set([otherOwner.id, bereaved.id]));
      assert.equal((await preview('sms', { species, has_open_recall: true })).eligible_count, 0);
      const saved = await getClient(owner.id);
      const opted = await call('clients/' + owner.id, 200, 'PUT', { ...saved, marketing_sms: true });
      assert.equal(opted.marketing_sms, true);
      assert.equal(opted.reminder_sms, false);
      assert.equal((await preview('sms', { species, has_open_recall: true })).eligible_count, 1);
      await db.query('INSERT INTO scheduling.sms_opt_out (tenant_id,phone) VALUES ($1,$2)', [scope[0], owner.phone]);
      assert.equal((await preview('sms', { species, has_open_recall: true })).recipients[0].suppression_reason, 'sms_opted_out');
      await inbound('UNSTOP');
      const create = (channel, body, segment_filter = { species }) => call('marketing/campaigns', 201, 'POST', {
        name: 'Clinic outreach', channel, subject: 'Clinic reminders & news', body, segment_filter });
      const campaign = await create('email', 'Spring wellness appointments are available.');
      assert.equal(campaign.status, 'draft');
      await call('marketing/campaigns/' + randomUUID(), 404);
      const send = id => call('marketing/campaigns/' + id + '/send', 201, 'POST');
      const result = await send(campaign.id);
      assert.equal(result.sent_count, 1);
      assert.equal(result.suppressed_count, 2);
      assert.equal(result.failed_count, 0);
      await call('marketing/campaigns/' + campaign.id + '/send', 409, 'POST');
      const { recipients } = await call('marketing/campaigns/' + campaign.id);
      assert.equal(recipients.length, 3);
      assert.equal(recipients.find(row => row.client_id === owner.id).status, 'sent');
      assert.equal(recipients.find(row => row.client_id === otherOwner.id).suppression_reason, 'no_marketing_consent');
      assert.equal(recipients.find(row => row.client_id === bereaved.id).patient_id, deceased.id);
      const mailpit = 'http://127.0.0.1:8025/api/v1/';
      const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + email))).json();
      const mailId = messages.find(row => row.Subject === campaign.subject).ID;
      const mail = await (await fetch(mailpit + 'message/' + mailId)).json();
      const link = mail.Text.match(/Unsubscribe from marketing emails: (https?:\/\/\S+)/)[1];
      assert.equal((await fetch(link)).status, 200);
      assert.equal((await getClient(owner.id)).marketing_email, true);
      const unsubscribed = await fetch(link, { method: 'POST', body: new URLSearchParams() });
      assert.equal(unsubscribed.status, 200);
      assert.match(await unsubscribed.text(), /Appointment reminders have not changed/);
      assert.equal((await getClient(owner.id)).marketing_email, false);
      assert.equal((await getClient(owner.id)).reminder_email, true);
      assert.equal((await fetch(link)).status, 404);
      const smsDraft = await create('sms', 'A clinic announcement', { species, has_open_recall: true });
      await inbound('STOP');
      const afterStop = await send(smsDraft.id);
      assert.equal(afterStop.sent_count, 0);
      assert.equal(afterStop.suppressed_count, 1);
      await inbound('START');
      const canOptIn = await getClient(owner.id);
      await call('clients/' + owner.id, 200, 'PUT', { ...canOptIn, marketing_sms: true });
      const failed = await send((await create('sms', 'Provider rejects this campaign', { species, has_open_recall: true })).id);
      assert.equal(failed.failed_count, 1);
      assert.equal((await call('marketing/campaigns/' + failed.id)).recipients[0].status, 'failed');
      const moved = await getClient(owner.id);
      const changed = await call('clients/' + owner.id, 200, 'PUT', { name: moved.name, email: moved.email,
        phone: '+13125550191', version: moved.version });
      assert.equal(changed.marketing_sms, false);
      assert.equal(changed.reminder_email, true);
      assert.equal((await send((await create('email', 'No eligible recipients', { species: 'No such species' })).id)).audience_count, 0);
    });

    await t.test('relinks inbound threads when a phone is unowned or moves to a new client', async () => {
      const root = 'sms-inbox/threads';
      const [thread] = await call(root + '?q=Outreach');
      await inbound('The old owner no longer owns this phone');
      const path = root + '/' + thread.id;
      const orphaned = (await call(path)).thread;
      assert.equal(orphaned.client_id, null);
      assert.equal(orphaned.patient_id, null);
      const nextOwner = await addClient({ name: 'New phone owner', phone: owner.phone });
      const nextPet = await addPet(nextOwner, { name: 'New phone owner pet', species: 'Moved phone' });
      await inbound('Please link my new record');
      assert.equal((await call(path)).thread.client_id, nextOwner.id);
      await call(path, 200, 'PATCH', { patient_id: nextPet.id });
      await db.query("UPDATE registry.client SET phone='' WHERE (tenant_id,id)=($1,$2)", [scope[0], nextOwner.id]);
      await db.query('UPDATE registry.client SET phone=$3 WHERE (tenant_id,id)=($1,$2)', [scope[0], otherOwner.id, owner.phone]);
      await inbound('Phone moved again');
      const relinked = (await call(path)).thread;
      assert.equal(relinked.client_id, otherOwner.id);
      assert.equal(relinked.patient_id, null);
      await db.query("UPDATE registry.client SET phone='+13125550198',additional_phones=ARRAY[$3]::text[] WHERE (tenant_id,id)=($1,$2)",
        [scope[0], otherOwner.id, owner.phone]);
      await call(path, 200, 'PATCH', { client_id: otherOwner.id, patient_id: otherPet.id });
      await inbound('Still my secondary phone');
      assert.equal((await call(path)).thread.patient_id, otherPet.id);
      const secondary = await addClient({ name: 'New secondary phone owner', additional_phones: ['+13125550199'] });
      await inbound('Only a secondary phone', { from: '+13125550199' });
      assert.equal((await call(root + '?q=New secondary phone owner'))[0].client_id, secondary.id);
    });

    await t.test('rejects replies after a secondary number is removed from the linked client', async () => {
      const phone = '+13125550184';
      const client = await addClient({ name: 'Removed SMS contact', phone: '+13125550185',
        additional_phones: [phone], reminder_sms: true });
      await inbound('Text from a secondary number', { from: phone });
      const [thread] = await call('sms-inbox/threads?q=Removed SMS contact');
      const path = 'sms-inbox/threads/' + thread.id;
      assert.equal(thread.client_id, client.id);
      const reply = await call(path + '/messages', 201, 'POST', { body: 'Number still on profile' });
      assert.equal(reply.to_phone, phone);
      assert.equal(reply.delivery_status, 'sent');

      const current = await getClient(client.id);
      const updated = await call('clients/' + client.id, 200, 'PUT', { ...current, additional_phones: [] });
      assert.equal(updated.reminder_sms, true);
      assert.deepEqual(updated.additional_phones, []);
      const rejected = await call(path + '/messages', 409, 'POST', { body: 'Number no longer on profile' });
      assert.match(rejected.message, /not a valid phone on the linked client/);
      const detail = await call(path);
      assert.equal(detail.thread.client_id, client.id);
      assert.deepEqual(detail.messages.filter(message => message.direction === 'outbound').map(message => message.id), [reply.id]);
    });

    await t.test('commits earlier SMS deliveries while later recipients are waiting and prevents duplicate sends', async () => {
      const clients = [];
      for (const phone of ['+13125550192', '+13125550193']) {
        const client = await addClient({ name: 'Concurrent SMS client', phone, marketing_sms: true });
        await addPet(client, { name: 'Concurrent SMS pet', species: 'Concurrent SMS' });
        clients.push(client);
      }
      const [first, second] = clients.sort((a, b) => a.id.localeCompare(b.id));
      const campaign = await call('marketing/campaigns', 201, 'POST', { name: 'Concurrent SMS', channel: 'sms',
        body: 'Concurrent SMS delivery', segment_filter: { species: 'Concurrent SMS' } });
      const path = 'marketing/campaigns/' + campaign.id;
      const phoneLock = scope[0] + ':sms:' + second.phone;
      await db.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [phoneLock]);
      const sending = call(path + '/send', 201, 'POST');
      void sending.catch(() => {});
      try {
        let committed;
        for (let i = 0; !committed && i < 100; i++) {
          committed = (await db.query("SELECT client_id FROM clinical.marketing_campaign_recipients WHERE campaign_id=$1 AND status='sent'",
            [campaign.id])).rows[0];
          if (!committed) await delay(25);
        }
        assert.equal(committed?.client_id, first.id);
        assert.equal((await call(path)).campaign.status, 'sending');
        assert.equal((await call(path)).recipients.length, 1);
        assert.equal((await call('marketing/campaigns')).find(row => row.id === campaign.id).sent_count, 1);
        await call(path + '/send', 409, 'POST');
        await inbound('STOP', { from: first.phone });
        assert.equal((await getClient(first.id)).marketing_sms, false);
      } finally {
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [phoneLock]);
        await sending;
      }
      assert.equal((await sending).sent_count, 2);
    });

    await t.test('resumes an interrupted campaign without redelivering recorded recipients', async () => {
      const recorded = await addClient({ name: 'Already processed', phone: '+13125550195', marketing_sms: true });
      const pending = await addClient({ name: 'Not yet processed', phone: '+13125550196', marketing_sms: true });
      for (const client of [recorded, pending]) await addPet(client, { name: 'Resume pet', species: 'Resume SMS' });
      const campaign = await call('marketing/campaigns', 201, 'POST', { name: 'Resume SMS', channel: 'sms',
        body: 'Resume SMS delivery', segment_filter: { species: 'Resume SMS' } });
      await db.query("UPDATE clinical.marketing_campaigns SET status='sending' WHERE id=$1", [campaign.id]);
      const { rows: [logged] } = await db.query(`INSERT INTO clinical.marketing_campaign_recipients
        (tenant_id,location_id,campaign_id,audience_client_id,client_id,contact_value,status,sent_at)
        VALUES ($1,$2,$3,$4,$4,$5,'sent',clock_timestamp()) RETURNING id`, [...scope, campaign.id, recorded.id, recorded.phone]);
      const path = 'marketing/campaigns/' + campaign.id;
      assert.equal((await call(path)).recipients[0].id, logged.id);
      const resumed = await call(path + '/send', 201, 'POST');
      assert.equal(resumed.status, 'sent');
      assert.equal(resumed.audience_count, 2);
      assert.equal(resumed.sent_count, 2);
      const detail = await call(path);
      assert.deepEqual(new Set(detail.recipients.map(row => row.client_id)), new Set([recorded.id, pending.id]));
      assert.equal(detail.recipients.find(row => row.client_id === recorded.id).id, logged.id);
      await call(path + '/send', 409, 'POST');
    });

    await t.test('reassigns survey and SMS history and keeps a valid same-email unsubscribe after merging', async () => {
      const sharedEmail = 'merge-' + email;
      const phone = '+13125550194';
      const source = await addClient({ name: 'Merge source', email: sharedEmail, phone, marketing_email: true });
      const target = await addClient({ name: 'Merge target', email: sharedEmail, phone: '+13125550197',
        marketing_email: true, reminder_email: true, reminder_sms: true });
      const sourcePet = await addPet(source, { name: 'Merge source pet', species: 'Marketing merge' });
      await addPet(target, { name: 'Merge target pet', species: 'Marketing merge' });
      const encounter = await addVisit(source, sourcePet, 28);
      const survey = await call('surveys', 201, 'POST', { visit_id: encounter.visit_id, channel: 'link' });
      const thread = await call('sms-inbox/threads', 201, 'POST', { client_id: source.id, patient_id: sourcePet.id });
      const subject = 'Merge unsubscribe ' + randomUUID();
      const campaign = await call('marketing/campaigns', 201, 'POST', { name: 'Merge email', channel: 'email',
        body: 'Merge email delivery', subject, segment_filter: { species: 'Marketing merge' } });
      const path = 'marketing/campaigns/' + campaign.id;
      assert.equal((await call(path + '/send', 201, 'POST')).sent_count, 2);
      const sourceRecipient = (await call(path)).recipients.find(row => row.client_id === source.id);
      const mailpit = 'http://127.0.0.1:8025/api/v1/';
      const { messages } = await (await fetch(mailpit + 'search?query=' + encodeURIComponent('to:' + sharedEmail))).json();
      let link;
      for (const { ID } of messages.filter(row => row.Subject === subject)) {
        const mail = await (await fetch(mailpit + 'message/' + ID)).json();
        const url = mail.Text.match(/Unsubscribe from marketing emails: (https?:\/\/\S+)/)[1];
        if (url.includes(sourceRecipient.id)) link = url;
      }
      assert.ok(link);
      await call('clients/' + source.id + '/merge', 201, 'POST', { target_id: target.id, reason: 'Same contact verified' });
      assert.deepEqual((await call(path)).recipients.map(row => row.client_id), [target.id, target.id]);
      assert.equal((await call('sms-inbox/threads/' + thread.id)).thread.client_id, target.id);
      await inbound('I use my former primary phone', { from: phone });
      const threadPath = 'sms-inbox/threads/' + thread.id;
      assert.equal((await call(threadPath)).thread.client_id, target.id);
      const reply = await call(threadPath + '/messages', 201, 'POST', { body: 'Reply to secondary phone' });
      assert.equal(reply.to_phone, phone);
      assert.equal(reply.delivery_status, 'sent');
      await inbound('STOP', { from: phone });
      await call(threadPath + '/messages', 409, 'POST', { body: 'STOP applies to the secondary phone too' });
      assert.equal((await call('surveys')).find(row => row.id === survey.id).client_id, target.id);
      assert.equal((await fetch(survey.link)).status, 200);
      assert.equal((await fetch(link, { method: 'POST', body: new URLSearchParams() })).status, 200);
      assert.equal((await getClient(target.id)).marketing_email, false);
      assert.equal((await getClient(target.id)).reminder_email, true);
    });
  } finally {
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    if (db) await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await admin.end();
  }
});
