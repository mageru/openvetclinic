import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('compliance checklist, retention, legal holds, incident reviews and privacy rights', { timeout: 60000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_compliance_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server, db;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = Number(process.env.TEST_PORT ?? 3001) + 70;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1', PORTAL_DEV_LINKS: 'true' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs += chunk; });
    for (let i = 0; i < 200 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    function request(cookie, path, method, body) {
      return fetch(`http://127.0.0.1:${port}/api/v1/${path}`, { method, headers: { cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
    }
    async function call(cookie, path, expected = 200, method = 'GET', body) {
      const response = await request(cookie, path, method, body ?? (method === 'POST' ? {} : undefined));
      const data = await response.json();
      assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}${response.status >= 500 ? logs.slice(-3500) : ''}`);
      return data;
    }
    async function login(name) {
      const response = await request('', 'auth/login', 'POST', { email: name + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const [admin, manager, reception] = await Promise.all(['admin', 'manager', 'avery'].map(login));
    const { rows: [client] } = await db.query("SELECT * FROM registry.client WHERE name='Olivia Bennett'");
    const { rows: [visit] } = await db.query('SELECT * FROM clinical.visit WHERE patient_id=(SELECT id FROM registry.patient WHERE client_id=$1)', [client.id]);
    const { rows: [vet] } = await db.query("SELECT id,name FROM identity.staff WHERE email='maya@willowcreek.vet'");
    const location = visit.location_id;
    const otherLocation = randomUUID();
    await db.query(`INSERT INTO identity.location (tenant_id,id,name,time_zone,currency)
      VALUES ($1,$2,'Secondary clinic','UTC','USD')`, [client.tenant_id, otherLocation]);
    const overview = cookie => call(cookie, 'compliance/overview');
    const root = 'compliance/';
    const privacy = root + 'privacy-requests';

    await t.test('role permissions, location defaults, checklist and policy validation', async () => {
      await call('', root + 'overview', 401);
      await call(reception, root + 'overview', 403);
      await call(reception, root + 'retention-policy', 403, 'PATCH', { jurisdiction: 'US-IL' });
      const initial = await overview(manager);
      assert.deepEqual(initial.legal_holds, []);
      assert.deepEqual(initial.incidents, []);
      assert.deepEqual(initial.privacy_requests, []);
      assert.equal(initial.checklist_items.length, 6);
      assert.ok(initial.checklist_items.every(item => item.status === 'not_started'));
      assert.equal(initial.retention_policy.controlled_drug_retention_years, 2);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM compliance.checklist_item WHERE location_id=$1',
        [otherLocation])).rows[0].count, 6);
      await call(admin, root + 'retention-policy', 400, 'PATCH', { controlled_drug_retention_years: 1 });
      const policy = await call(admin, root + 'retention-policy', 200, 'PATCH', { jurisdiction: 'US-IL',
        medical_record_retention_years: 8, controlled_drug_retention_years: 3, billing_retention_years: 6 });
      assert.equal(policy.jurisdiction, 'US-IL');
      assert.equal(policy.controlled_drug_retention_years, 3);
      const item = await call(manager, root + 'checklist/' + initial.checklist_items[0].id, 200, 'PATCH',
        { status: 'complete', evidence: 'Reviewed the clinic policy', jurisdiction_note: 'Local checklist verified' });
      assert.equal(item.status, 'complete');
      assert.equal(item.evidence, 'Reviewed the clinic policy');
      assert.ok(item.reviewed_at && item.reviewed_by);
      const custom = await call(admin, root + 'checklist', 201, 'POST',
        { category: 'consent', title: 'Verify local consent language', description: 'Review current forms.' });
      assert.equal(custom.status, 'not_started');
      const other = (await db.query('SELECT id FROM compliance.checklist_item WHERE location_id=$1 LIMIT 1', [otherLocation])).rows[0];
      await call(admin, root + 'checklist/' + other.id, 404, 'PATCH', { status: 'complete' });
      assert.equal((await overview(admin)).checklist_items.length, 7);
    });

    await t.test('deletion selection and confirmation distinguish clients who share a name', async () => {
      const { rows: [first, second, noContact] } = await db.query(`INSERT INTO registry.client (tenant_id,name,email,phone)
        VALUES ($1,'Same Name','first@example.test','555-0111'),($1,'Same Name','second@example.test','555-0112'),
          ($1,'Same Name','','') RETURNING id`, [client.tenant_id]);
      const request = await call(manager, privacy, 201, 'POST',
        { client_id: second.id, request_type: 'deletion', regulation: 'gdpr' });
      const data = await overview(manager);
      const selected = data.privacy_requests.find(row => row.id === request.id);
      const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, ws: false } });
      try {
        const { ComplianceDialog } = await vite.ssrLoadModule('/web/compliance.tsx');
        const render = (modal, subjects = data.subjects) => renderToStaticMarkup(createElement(ComplianceDialog, {
          modal, subjects, busy: false, error: '', close() {}, save() {},
        }));
        const options = render({ kind: 'request' });
        assert.ok(options.includes(`Same Name · first@example.test · 555-0111 · ID ${first.id.slice(0, 8)}`));
        assert.ok(options.includes(`Same Name · second@example.test · 555-0112 · ID ${second.id.slice(0, 8)}`));
        assert.ok(options.includes(`Same Name · ID ${noContact.id.slice(0, 8)}`));
        const confirm = render({ kind: 'delete', request: selected });
        assert.ok(confirm.includes(`Same Name · second@example.test · 555-0112 · ID ${second.id.slice(0, 8)}`));
        assert.doesNotMatch(confirm, /first@example\.test/);
        assert.ok(render({ kind: 'delete', request: selected }, []).includes(`Same Name · ID ${second.id.slice(0, 8)}`));
      } finally { await vite.close(); }
    });

    await t.test('incident review records the reviewer, decision and remediation', async () => {
      await call(manager, root + 'incidents', 400, 'POST', { title: 'Incomplete report' });
      const incident = await call(manager, root + 'incidents', 201, 'POST',
        { title: 'Incorrect recipient', category: 'privacy', severity: 'high', summary: 'Message sent to an outdated address.' });
      assert.equal(incident.status, 'open');
      assert.equal(incident.reviewed_at, null);
      const reviewed = await call(admin, root + 'incidents/' + incident.id, 200, 'PATCH', {
        status: 'resolved', root_cause: 'Stale contact information', remediation: 'Verified recipient',
        regulatory_notification_required: true, regulatory_notified_at: '2024-07-01T10:00:00Z',
      });
      assert.equal(reviewed.status, 'resolved');
      assert.equal(reviewed.remediation, 'Verified recipient');
      assert.ok(reviewed.reviewed_by && reviewed.reviewed_at && reviewed.regulatory_notified_at);
    });

    const args = [client.tenant_id, location, visit.id, visit.patient_id, client.id, vet.id];
    await db.query(`INSERT INTO clinical.note (tenant_id,location_id,visit_id,author_id,subjective,signed_at,signer_name)
      VALUES ($1,$2,$3,$4,'Clinical follow-up',now(),'Attending veterinarian')`, [args[0], args[1], args[2], vet.id]);
    await db.query(`INSERT INTO registry.household_member (tenant_id,client_id,name,email,roles)
      VALUES ($1,$2,'Casey Bennett','casey@example.test',ARRAY['authorized_pickup'])`, [args[0], args[4]]);
    await db.query(`UPDATE registry.client SET additional_emails=ARRAY['olivia-alt@example.test'],addresses=ARRAY['Test address'],
      notes='Private note',alerts='Private alert',reminder_email=true,marketing_consent=true,marketing_sms=true WHERE id=$1`, [client.id]);
    const { rows: [invoice] } = await db.query(`INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
      VALUES ($1,$2,$3,'USD',2500) RETURNING id`, args.slice(0, 3));
    await db.query(`INSERT INTO billing.payment (tenant_id,location_id,invoice_id,amount_minor,method,client_id,payer_name)
      VALUES ($1,$2,$3,2500,'cash',$4,'Olivia Bennett')`, [args[0], args[1], invoice.id, client.id]);
    await db.query(`WITH rx AS (
      INSERT INTO clinical.prescription (tenant_id,location_id,patient_id,drug,ingredients,strength,strength_unit,dose,dose_unit,
        route,frequency,duration_days,quantity,quantity_unit,refills,prescriber_id,prescriber_name,safety)
      VALUES ($1,$2,$3,'Hydromorphone','hydromorphone',2,'mg/mL',1,'mL','IV','Once',1,1,'mL',0,$4,'Attending','{}') RETURNING id
    ), bottle AS (
      INSERT INTO clinical.controlled_bottle (tenant_id,location_id,bottle_code,drug,strength,strength_unit,schedule,lot,unit,
        opening_quantity,received_on,supplier_name,supplier_address,supplier_registration,receipt_reference,
        registrant_name,registrant_address,registrant_number,recorded_by,recorded_by_name)
      VALUES ($1,$2,'B-1','Hydromorphone',2,'mg/mL','II','Lot','mL',10,current_date,'Supplier','Address',
        'Registration','Receipt','Clinic','Address','Registration',$4,'Attending') RETURNING id
    ) INSERT INTO clinical.controlled_entry (tenant_id,location_id,bottle_id,kind,amount,balance_before,balance_after,
      patient_id,prescription_id,patient_name,client_name,client_address,reference,actor_id,actor_name)
    SELECT $1,$2,bottle.id,'dispense',1,10,9,$3,rx.id,'Maple','Olivia Bennett','Test address','RX-1',$4,'Attending'
    FROM rx,bottle`, [args[0], args[1], args[3], args[5]]);
    const portalRequest = await call('', 'portal/magic-link', 200, 'POST', { email: client.email });
    const token = portalRequest.dev_token;
    const portalLogin = await request('', 'portal/verify', 'POST', { token });
    assert.equal(portalLogin.status, 200);
    const portalCookie = portalLogin.headers.get('set-cookie').split(';')[0];
    const { rows: intakeForms } = await db.query(`INSERT INTO clinical.intake_form_requests
      (tenant_id,location_id,appointment_id,patient_id,client_id,form_type,title,status,expires_at,sent_channel,
        sent_to,created_by,submitted_at,submitted_by_name,responses,summary)
      SELECT a.tenant_id,a.location_id,a.id,a.patient_id,a.client_id,f.form_type,f.title,'submitted',now(),
        'email',c.email,a.provider_id,now(),c.name,f.responses,f.summary
      FROM scheduling.appointment a JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
      CROSS JOIN (VALUES
        ('new_client','Clinical intake','{"submitted_by_name":"Olivia Bennett","phone":"555-0199",
          "email":"intake@example.test","address":"Private address","emergency_contact":"Another Person",
          "visit_reason":"Limping since yesterday"}'::jsonb,
          E'Phone number: 555-0199\\nEmail address: intake@example.test\\nMailing address: Private address\\nEmergency contact and phone: Another Person\\nReason for this visit: Limping since yesterday'),
        ('new_client','Contact-only intake','{"phone":"555-0199","visit_reason":""}'::jsonb,'Phone number: 555-0199'),
        ('history_questionnaire','Medical history','{"concerns":"Reduced appetite","medications":"Prescribed antiemetic"}'::jsonb,
          E'Concerns: Reduced appetite\\nCurrent medications or supplements: Prescribed antiemetic')
      ) f(form_type,title,responses,summary) WHERE a.id=$1 RETURNING id,title`, [visit.appointment_id]);

    await t.test('subject export is audited, non-cacheable and excludes other clients and portal credentials', async () => {
      const { rows: [otherClient] } = await db.query("SELECT id FROM registry.client WHERE name='Marcus Lee'");
      const emptyExport = await call(manager, privacy, 201, 'POST', {
        client_id: otherClient.id, request_type: 'export', regulation: 'gdpr',
      });
      assert.deepEqual((await call(admin, privacy + '/' + emptyExport.id + '/export')).portal_messages, []);
      await call(admin, `clients/${otherClient.id}/portal-messages`, 201, 'POST', { body: 'Other household message' });
      const message = await call(admin, `clients/${client.id}/portal-messages`, 201, 'POST', {
        patient_id: visit.patient_id, body: 'Please bring the previous records.',
      });
      const { rows: [addendum] } = await db.query(`INSERT INTO clinical.note_addendum
        (tenant_id,location_id,visit_id,author_id,author_name,body)
        VALUES ($1,$2,$3,$4,'Attending veterinarian','Signed follow-up') RETURNING id`, [args[0], args[1], args[2], vet.id]);
      const { rows: [deposit] } = await db.query(`INSERT INTO billing.deposit
        (tenant_id,location_id,client_id,amount_minor,method,payer_name,recorded_by)
        VALUES ($1,$2,$3,1000,'cash','Olivia Bennett',$4) RETURNING id`, [args[0], args[1], client.id, vet.id]);
      await call(manager, privacy, 404, 'POST', { client_id: randomUUID(), request_type: 'export', regulation: 'gdpr' });
      const record = await call(manager, privacy, 201, 'POST', { client_id: client.id, request_type: 'export', regulation: 'gdpr' });
      const path = privacy + '/' + record.id + '/export';
      await call(reception, path, 403);
      await call(manager, privacy + '/' + record.id + '/execute-deletion', 409, 'POST');
      const response = await request(admin, path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const exported = await response.json();
      assert.equal(exported.client.email, client.email);
      assert.deepEqual(exported.contacts.addresses, ['Test address']);
      assert.deepEqual(exported.household_members.map(member => member.name), ['Casey Bennett']);
      assert.deepEqual(exported.patients.map(patient => patient.name), ['Maple']);
      assert.ok(exported.appointments.every(appointment => appointment.patient_id === visit.patient_id));
      assert.equal(exported.visits[0].note.subjective, 'Clinical follow-up');
      assert.deepEqual(exported.note_addenda.map(({ id, body }) => [id, body]), [[addendum.id, 'Signed follow-up']]);
      assert.deepEqual(exported.deposits.map(({ id, amount_minor }) => [id, amount_minor]), [[deposit.id, '1000']]);
      assert.equal(exported.prescriptions[0].drug, 'Hydromorphone');
      assert.equal(exported.invoices[0].id, invoice.id);
      assert.equal(exported.payments[0].payer_name, 'Olivia Bennett');
      assert.equal(exported.vaccines[0].patient_id, visit.patient_id);
      assert.deepEqual(exported.portal_messages.map(({ id, patient_id, sender_type, body }) => [id, patient_id, sender_type, body]),
        [[message.id, visit.patient_id, 'staff', message.body]]);
      for (const key of ['communications', 'consents']) assert.deepEqual(exported[key], []);
      assert.doesNotMatch(JSON.stringify(exported), /token_hash|Marcus Lee/);
      const completed = (await overview(admin)).privacy_requests.find(r => r.id === record.id);
      assert.equal(completed.status, 'fulfilled');
      assert.ok(completed.export_generated_at);
    });

    await t.test('all hold scopes block deletion, release enables anonymization while preserving records', async () => {
      const { rows: [portalMessage] } = await db.query(`INSERT INTO portal.message
        (tenant_id,location_id,client_id,patient_id,sender_type,sender_name,body)
        VALUES ($1,$2,$3,$4,'client',$5,'Please review these records.') RETURNING id`,
      [client.tenant_id, location, client.id, visit.patient_id, client.name]);
      const staffMessage = await call(admin, `clients/${client.id}/portal-messages`, 201, 'POST', { body: 'We will review them.' });
      const pet = await call(admin, `clients/${client.id}/patients`, 201, 'POST', {
        name: 'Pet without clinic visits', species: 'Dog',
      });
      const { rows: [portalAttachment] } = await db.query(`INSERT INTO clinical.attachment
        (tenant_id,location_id,patient_id,portal_client_id,category,title,file_name,mime_type,size_bytes,content_base64,uploaded_by_name,created_at)
        VALUES ($1,$2,$3,$4,'pdf','Old record','old.pdf','application/pdf',5,'JVBERi0=',$5,now()-interval '20 years')
        RETURNING id`, [client.tenant_id, location, pet.id, client.id, client.name]);
      const deletion = await call(manager, privacy, 201, 'POST', { client_id: client.id, request_type: 'deletion',
        regulation: 'ccpa', requester_name: 'Olivia Bennett', requester_email: client.email });
      const action = privacy + '/' + deletion.id + '/execute-deletion';
      await call(admin, privacy + '/' + deletion.id + '/export', 409);
      await call(reception, action, 403, 'POST');
      await call(admin, root + 'legal-holds', 400, 'POST', { scope_type: 'client', case_reference: 'Invalid', reason: 'No client' });
      const holds = [];
      for (const [ref, target] of [['CLIENT-1', { scope_type: 'client', client_id: client.id }],
        ['PATIENT-1', { scope_type: 'patient', patient_id: visit.patient_id }], ['CLINIC-1', { scope_type: 'clinic' }]]) {
        holds.push(await call(manager, root + 'legal-holds', 201, 'POST', { ...target, case_reference: ref, reason: 'Review pending' }));
      }
      const conflict = await call(admin, action, 409, 'POST');
      for (const hold of holds) assert.ok(conflict.message.includes(hold.case_reference));
      assert.equal((await overview(admin)).privacy_requests.find(r => r.id === deletion.id).status, 'in_review');
      assert.equal((await db.query('SELECT email FROM registry.client WHERE id=$1', [client.id])).rows[0].email, client.email);
      for (const hold of holds) {
        const released = await call(manager, root + 'legal-holds/' + hold.id + '/release', 200, 'POST', { release_reason: 'Matter closed' });
        assert.equal(released.status, 'released');
      }
      await call(manager, root + 'legal-holds/' + holds[0].id + '/release', 409, 'POST', { release_reason: 'Already released' });
      const waitForLock = async (query, count) => {
        for (let i = 0; i < 100; i++) {
          const { rowCount } = await adminDb.query(`SELECT 1 FROM pg_stat_activity
            WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE $2`, [dbName, query]);
          if (rowCount === count) return;
          await delay(25);
        }
        assert.fail(`Expected ${count} blocked queries matching ${query}`);
      };
      await db.query('BEGIN');
      const pending = [];
      try {
        await db.query('SELECT id FROM portal.message WHERE id=$1 FOR UPDATE', [portalMessage.id]);
        pending.push(request(admin, action, 'POST', {}));
        await waitForLock('%UPDATE portal.message SET sender_name=%', 1);
        pending.push(
          request(portalCookie, 'portal/messages', 'POST', { body: 'Concurrent portal message' }),
          request(portalCookie, `portal/patients/${pet.id}/attachments`, 'POST', {
            category: 'pdf', title: 'Concurrent portal upload', file_name: 'record.pdf',
            mime_type: 'application/pdf', content_base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
          }),
        );
        await waitForLock('%FROM portal.session s CROSS JOIN LATERAL%', 2);
      } finally {
        await db.query('ROLLBACK');
        await Promise.allSettled(pending);
      }
      const [deleted, messageAttempt, uploadAttempt] = await Promise.all(pending);
      assert.deepEqual([deleted.status, messageAttempt.status, uploadAttempt.status], [200, 401, 401]);
      const done = await deleted.json();
      assert.equal(done.status, 'partially_fulfilled');
      assert.deepEqual(done.retained_exceptions.map(({ category, count }) => [category, count]),
        [['billing_ledger', 3], ['controlled_drug_logs', 1], ['medical_records', 4]]);
      assert.ok(done.retained_exceptions.every(entry => new Date(entry.retain_until) > new Date()));
      assert.equal(done.requester_email, '');
      assert.equal(done.requester_name, '');
      const { rows: [redacted] } = await db.query('SELECT * FROM registry.client WHERE id=$1', [client.id]);
      assert.equal(redacted.name, 'Redacted Client');
      const messages = await call(admin, `clients/${client.id}/portal-messages`);
      assert.ok(!messages.some(row => row.body === 'Concurrent portal message'));
      assert.equal(messages.find(row => row.id === portalMessage.id).sender_name, 'Anonymized client');
      assert.equal(messages.find(row => row.id === staffMessage.id).sender_name, staffMessage.sender_name);
      const attachments = await call(admin, `patients/${pet.id}/attachments`);
      assert.ok(!attachments.some(row => row.title === 'Concurrent portal upload'));
      assert.equal(attachments.find(row => row.id === portalAttachment.id).uploaded_by_name, 'Anonymized client');
      for (const field of ['email', 'phone', 'notes', 'alerts']) assert.equal(redacted[field], '');
      for (const field of ['addresses', 'additional_phones', 'additional_emails']) assert.deepEqual(redacted[field], []);
      for (const field of ['marketing_consent', 'marketing_sms', 'reminder_email']) assert.equal(redacted[field], false);
      assert.equal((await db.query('SELECT id FROM registry.household_member WHERE client_id=$1', [client.id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM portal.magic_link WHERE client_id=$1', [client.id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM portal.session WHERE client_id=$1', [client.id])).rowCount, 0);
      const intakeAfter = (await db.query(`SELECT id,status,sent_to,submitted_by_name,responses,summary
        FROM clinical.intake_form_requests WHERE client_id=$1`, [client.id])).rows;
      const savedIntake = title => intakeAfter.find(row => row.id === intakeForms.find(r => r.title === title).id);
      const clinicalForm = savedIntake('Clinical intake');
      assert.equal(clinicalForm.status, 'submitted');
      for (const field of ['sent_to', 'submitted_by_name']) assert.equal(clinicalForm[field], null);
      assert.deepEqual(clinicalForm.responses, { visit_reason: 'Limping since yesterday' });
      assert.equal(clinicalForm.summary, 'Reason for this visit: Limping since yesterday');
      assert.deepEqual(savedIntake('Contact-only intake').responses, { visit_reason: '' });
      assert.equal(savedIntake('Contact-only intake').summary, null);
      assert.deepEqual(savedIntake('Medical history').responses, { concerns: 'Reduced appetite', medications: 'Prescribed antiemetic' });
      assert.equal(savedIntake('Medical history').summary, 'Concerns: Reduced appetite\nCurrent medications or supplements: Prescribed antiemetic');
      await call(portalCookie, 'portal/summary', 401);
      assert.equal((await db.query('SELECT subjective FROM clinical.note WHERE visit_id=$1', [visit.id])).rows[0].subjective, 'Clinical follow-up');
      assert.equal((await db.query('SELECT client_address FROM clinical.controlled_entry WHERE patient_id=$1',
        [visit.patient_id])).rows[0].client_address, 'Test address');
      assert.equal((await db.query('SELECT payer_name FROM billing.payment WHERE invoice_id=$1', [invoice.id])).rows[0].payer_name, 'Olivia Bennett');
      await call(admin, action, 409, 'POST');

      const { rows: events } = await db.query("SELECT action,outcome FROM audit.event WHERE action LIKE 'compliance.%'");
      const outcomes = Object.fromEntries(events.map(event => [event.action, event.outcome]));
      for (const action of ['retention_policy.updated', 'checklist.created', 'checklist.updated', 'legal_hold.placed',
        'legal_hold.released', 'incident.reported', 'incident.reviewed', 'privacy_export.generated', 'privacy_deletion.executed']) {
        assert.equal(outcomes['compliance.' + action], 'success', action);
      }
      assert.equal(outcomes['compliance.privacy_deletion.blocked'], 'denied');
    });

    await t.test('a subject without retained records is fully fulfilled', async () => {
      const { rows: [empty] } = await db.query("INSERT INTO registry.client (tenant_id,name) VALUES ($1,'No Records') RETURNING id",
        [client.tenant_id]);
      const record = await call(manager, privacy, 201, 'POST', { client_id: empty.id, request_type: 'deletion', regulation: 'other' });
      const result = await call(manager, privacy + '/' + record.id + '/execute-deletion', 200, 'POST');
      assert.equal(result.status, 'fulfilled');
      assert.deepEqual(result.retained_exceptions, []);
    });

    await t.test('recent chart entries, attachments and labs without visits are reported and preserved', async () => {
      for (const kind of ['chart', 'attachment', 'lab']) {
        const { rows: [owner] } = await db.query(`INSERT INTO registry.client (tenant_id,name)
          VALUES ($1,$2) RETURNING id`, [client.tenant_id, 'Standalone ' + kind]);
        const { rows: [pet] } = await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species)
          VALUES ($1,$2,'Standalone Patient','Dog') RETURNING id`, [client.tenant_id, owner.id]);
        const params = [client.tenant_id, location, pet.id, vet.id];
        if (kind === 'chart') await db.query(`INSERT INTO clinical.chart_entry
          (tenant_id,location_id,patient_id,kind,title,occurred_on,author_id)
          VALUES ($1,$2,$3,'allergy','Recent allergy',current_date,$4),
            ($1,$2,$3,'allergy','Expired entry',current_date-10000,$4)`, params);
        if (kind === 'attachment') await db.query(`INSERT INTO clinical.attachment
          (tenant_id,location_id,patient_id,category,title,file_name,mime_type,size_bytes,content_base64,uploaded_by,uploaded_by_name)
          VALUES ($1,$2,$3,'photo','Recent attachment','photo.png','image/png',1,'AA==',$4,'Attending')`, params);
        if (kind === 'lab') await db.query(`WITH lab AS (
          INSERT INTO clinical.lab_order (tenant_id,location_id,patient_id,ordered_by,assigned_doctor_id,
            destination_type,provider_name,panel_code,panel_name)
          VALUES ($1,$2,$3,$4,$4,'in_house','Clinic','CBC','Complete Blood Count') RETURNING id
        ) INSERT INTO clinical.lab_result (tenant_id,location_id,patient_id,order_id,analyte_code,analyte_name,value_text,flag,recorded_by)
          SELECT $1,$2,$3,id,'WBC','White blood cells','Normal','normal',$4 FROM lab`, params);
        const req = await call(manager, privacy, 201, 'POST', { client_id: owner.id, request_type: 'deletion', regulation: 'gdpr' });
        const result = await call(manager, privacy + '/' + req.id + '/execute-deletion', 200, 'POST');
        assert.equal(result.status, 'partially_fulfilled', kind);
        assert.deepEqual(result.retained_exceptions.map(({ category, count, immutable_count }) => [category, count, immutable_count]),
          [['medical_records', kind === 'lab' ? 2 : 1, 0]], kind);
        const table = { chart: 'chart_entry', attachment: 'attachment', lab: 'lab_result' }[kind];
        assert.ok((await db.query(`SELECT id FROM clinical.${table} WHERE patient_id=$1`, [pet.id])).rowCount, kind);
      }
    });

    await t.test('vaccinations entered after transfer distinguish same-day from backdated doses', async () => {
      const { rows: [former, current] } = await db.query(`INSERT INTO registry.client (tenant_id,name)
        VALUES ($1,'Former Owner'),($1,'Current Owner') RETURNING id`, [client.tenant_id]);
      const { rows: [pet] } = await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species)
        VALUES ($1,$2,'Transferred Pet','Dog') RETURNING id`, [client.tenant_id, former.id]);
      await call(manager, `clients/${former.id}/patients/${pet.id}/transfer`, 201, 'POST', {
        target_id: current.id, reason: 'New owner verified',
      });
      const { rows: vaccinations } = await db.query(`INSERT INTO clinical.vaccination
        (tenant_id,location_id,patient_id,vaccine_name,administered_on,administered_by,created_at)
        SELECT $1,$2,$3,dose.name,(a.occurred_at AT TIME ZONE l.time_zone)::date-dose.days_ago,$4,
          a.occurred_at+interval '1 microsecond'
        FROM registry.ownership_event e JOIN audit.event a ON a.id=e.audit_id
        JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,$2)
        CROSS JOIN (VALUES ('Backdated vaccine',2),('Same-day vaccine',0)) AS dose(name,days_ago)
        WHERE (e.tenant_id,e.patient_id)=($1,$3) RETURNING id,vaccine_name`, [client.tenant_id, location, pet.id, vet.id]);
      for (const [owner, vaccineName] of [[former, 'Backdated vaccine'], [current, 'Same-day vaccine']]) {
        const req = await call(manager, privacy, 201, 'POST', { client_id: owner.id, request_type: 'export', regulation: 'gdpr' });
        const data = await call(manager, privacy + '/' + req.id + '/export');
        assert.deepEqual(data.vaccines.map(row => row.id), [vaccinations.find(row => row.vaccine_name === vaccineName).id]);
        assert.deepEqual(data.note_addenda, []);
        assert.deepEqual(data.deposits, []);
        const deletion = await call(manager, privacy, 201, 'POST', { client_id: owner.id, request_type: 'deletion', regulation: 'gdpr' });
        const result = await call(manager, privacy + '/' + deletion.id + '/execute-deletion', 200, 'POST');
        assert.deepEqual(result.retained_exceptions.map(({ category, count }) => [category, count]), [['medical_records', 1]]);
      }
    });

    await t.test('a hold on a merged duplicate still protects the surviving client', async () => {
      const { rows: [source, target] } = await db.query(`INSERT INTO registry.client (tenant_id,name)
        VALUES ($1,'Duplicate Record'),($1,'Surviving Record') RETURNING id`, [client.tenant_id]);
      await call(manager, root + 'legal-holds', 201, 'POST', {
        scope_type: 'client', client_id: source.id, case_reference: 'MERGED-HOLD', reason: 'Protect the subject record',
      });
      const record = await call(manager, privacy, 201, 'POST', { client_id: source.id, request_type: 'deletion', regulation: 'other' });
      await call(manager, 'clients/' + source.id + '/merge', 201, 'POST', {
        target_id: target.id, reason: 'Confirmed duplicate',
      });
      assert.equal((await overview(manager)).privacy_requests.find(request => request.id === record.id).client_id, target.id);
      const blocked = await call(manager, privacy + '/' + record.id + '/execute-deletion', 409, 'POST');
      assert.match(blocked.message, /MERGED-HOLD/);
    });

    await t.test('pre-merge prescriptions and vaccinations follow a chain of duplicate client merges', async () => {
      const { rows: [first, second, survivor] } = await db.query(`INSERT INTO registry.client (tenant_id,name)
        VALUES ($1,'First Duplicate'),($1,'Second Duplicate'),($1,'Survivor') RETURNING id`, [client.tenant_id]);
      const { rows: [pet] } = await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species)
        VALUES ($1,$2,'Merged Patient','Dog') RETURNING id`, [client.tenant_id, first.id]);
      const { rows: [rx] } = await db.query(`INSERT INTO clinical.prescription
        (tenant_id,location_id,patient_id,drug,ingredients,strength,strength_unit,dose,dose_unit,route,frequency,
          duration_days,quantity,quantity_unit,refills,prescriber_id,prescriber_name,safety,created_at)
        VALUES ($1,$2,$3,'Test drug','Test ingredient',1,'mg',1,'mg','Oral','Once',1,1,'mg',0,$4,'Attending','{}',
          now()-interval '2 days') RETURNING id`, [client.tenant_id, location, pet.id, vet.id]);
      const { rows: [vaccination] } = await db.query(`INSERT INTO clinical.vaccination
        (tenant_id,location_id,patient_id,vaccine_name,administered_on,administered_by)
        VALUES ($1,$2,$3,'Pre-merge vaccine',current_date-2,$4) RETURNING id`, [client.tenant_id, location, pet.id, vet.id]);
      for (const [source, target] of [[first, second], [second, survivor]]) {
        await call(manager, 'clients/' + source.id + '/merge', 201, 'POST', { target_id: target.id, reason: 'Confirmed duplicate' });
      }
      const req = await call(manager, privacy, 201, 'POST', { client_id: survivor.id, request_type: 'export', regulation: 'gdpr' });
      const data = await call(manager, privacy + '/' + req.id + '/export');
      assert.deepEqual(data.prescriptions.map(row => row.id), [rx.id]);
      assert.deepEqual(data.vaccines.map(row => row.id), [vaccination.id]);
      const deletion = await call(manager, privacy, 201, 'POST', { client_id: survivor.id, request_type: 'deletion', regulation: 'gdpr' });
      const result = await call(manager, privacy + '/' + deletion.id + '/execute-deletion', 200, 'POST');
      assert.equal(result.status, 'partially_fulfilled');
      assert.deepEqual(result.retained_exceptions.map(({ category, count }) => [category, count]), [['medical_records', 2]]);
    });
  } finally {
    if (db) await db.end();
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await adminDb.end();
  }
});
