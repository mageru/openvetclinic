import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('client profiles, audited merges, ownership transfers and bereavement', { timeout: 30000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_registry_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let db;
  let server;
  try {
    await admin.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 15);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1',
      REMINDER_SMTP_URL: '', REMINDER_EMAIL_FROM: '' };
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
    const [writer, kennel, technician] = await Promise.all(['admin', 'sam', 'jamie'].map(login));
    async function json(path, status = 200, method = 'GET', body, cookie = writer) {
      const response = await request(path, cookie, method, body);
      const data = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(data) + (response.status === 500 ? '\n' + logs : ''));
      return data;
    }
    const recipient = await json('clients', 201, 'POST', { name: 'Destination Household' });
    assert.deepEqual(recipient.household, []);
    assert.deepEqual(recipient.tags, []);
    assert.equal(recipient.marketing_consent, false);
    const source = await json('clients', 201, 'POST', {
      name: 'Source Household', phone: '+13125550101', email: 'owner@example.test', reminder_email: true,
      additional_phones: ['(312) 555-0404'], additional_emails: ['alternate@example.test'],
      addresses: ['531 Main St, Springfield IL'], preferred_contact: 'phone', marketing_consent: true,
      notes: 'Call first', alerts: 'Payment required at booking', referral_source: 'Clinic referral',
      referring_clinic: 'Westside Veterinary', referring_vet: 'Dr. Lane', tags: ['VIP', 'Collections', ' vip '],
      household: [{ name: 'Jordan Household', roles: ['primary', 'authorized_pickup'] },
        { name: 'Casey Household', email: 'family@example.test', roles: ['authorized_treatment'] }],
    });
    const sourcePath = 'clients/' + source.id;
    const destination = 'clients/' + recipient.id;
    const clinic = await json('clinic');
    const futureDay = new Date(Date.parse(clinic.today) + 14 * 86400000).toISOString().slice(0, 10);
    const booking = { date: futureDay, time: '10:00', provider_id: clinic.doctors[0].id, type_id: 'wellness',
      reason: 'Registry workflow', override_reason: 'Test scheduling outside published shifts' };
    const body = (target_id, reason = 'Verified the records with the owner') => ({ target_id, reason });

    await t.test('expanded contacts, household roles, referrals and flags round-trip and are searchable', async () => {
      assert.deepEqual(source.tags, ['vip', 'collections']);
      assert.equal(source.household.length, 2);
      assert.deepEqual(source.household.find(m => m.name.startsWith('Jordan')).roles, ['primary', 'authorized_pickup']);
      assert.equal(source.preferred_contact, 'phone');
      assert.equal(source.marketing_consent, true);
      assert.equal(source.referring_vet, 'Dr. Lane');
      for (const q of ['555-0404', 'alternate@', 'Jordan Household', 'Collections', 'family@']) {
        const [row] = await json('clients?q=' + encodeURIComponent(q) + '&tag=VIP');
        assert.equal(row.id, source.id);
        assert.deepEqual(row.addresses, source.addresses);
        assert.equal(row.notes, source.notes);
        assert.equal(row.alerts, source.alerts);
        assert.equal(row.referring_clinic, source.referring_clinic);
      }
      assert.deepEqual(await json('clients?tag=unknown'), []);
      await json('clients', 400, 'POST', { name: 'Bad client', additional_emails: ['not-email'] });
      await json('clients', 400, 'POST', { name: 'Bad household', household: [{ name: 'Nobody', roles: [] }] });
      await json(sourcePath, 403, 'PUT', source, kennel);
      const changed = await json(sourcePath, 200, 'PUT', { ...source, marketing_consent: false, household: source.household.slice(0, 1) });
      assert.equal(changed.marketing_consent, false);
      assert.equal(changed.household.length, 1);
      await json(sourcePath, 409, 'PUT', source);
      const retained = await json(sourcePath, 200, 'PUT', { name: changed.name, phone: changed.phone, email: changed.email, version: changed.version });
      assert.deepEqual(retained.additional_phones, source.additional_phones);
    });

    const pet = await json(sourcePath + '/patients', 201, 'POST', { name: 'Merge Patient', species: 'Dog', microchip: 'CL5-300' });
    const petPath = sourcePath + '/patients/' + pet.id;
    const portalMessage = await json(sourcePath + '/portal-messages', 201, 'POST', {
      patient_id: pet.id, body: 'Records reviewed before consolidation.',
    });
    const survivor = await json(sourcePath + '/patients', 201, 'POST', { name: 'Surviving Patient', species: 'Dog' });
    const conflicting = await json(sourcePath + '/patients', 201, 'POST', { name: 'Conflicting Patient', species: 'Dog', microchip: 'CL5-400' });
    const oldVisit = await json('appointments', 201, 'POST', { ...booking, patient_id: pet.id });
    await json('appointments/' + oldVisit.id + '/status', 200, 'POST',
      { status: 'checked_in', version: oldVisit.version, acknowledge_future: true });
    await db.query(`UPDATE scheduling.appointment SET starts_at=now()-interval '2 days', ends_at=now()-interval '2 days'+interval '30 minutes'
      WHERE id=$1`, [oldVisit.id]);
    const note = await json('patients/' + pet.id + '/chart/entries', 201, 'POST',
      { kind: 'alert', title: 'Clinical history', occurred_on: clinic.today, appointment_id: oldVisit.id });
    const recall = await json('patients/' + pet.id + '/recalls', 201, 'POST', { title: 'Preventive care', due_on: futureDay });
    const dogKennels = options => options.kennels.filter(kennel => ['any', 'dog'].includes(kennel.species_allowed));
    const inpatientKennels = dogKennels(await json('inpatient/admission-options'));
    const admissionInput = {
      patient_id: pet.id, appointment_id: oldVisit.id, kennel_id: inpatientKennels[0].id,
      attending_vet_id: clinic.doctors[0].id, ward: 'Observation', reason: 'Treatment history',
      expected_discharge_on: clinic.today,
    };
    const admission = await json('inpatient/admissions', 201, 'POST', admissionInput);
    const admissionPath = 'inpatient/admissions/' + admission.id;
    const flowPath = admissionPath + '/flowsheet?date=' + clinic.today;
    const treatment = await json(admissionPath + '/orders', 201, 'POST', {
      category: 'vitals', title: 'Monitor temperature', scheduled_hours: [23],
    });
    const lab = await json('patients/' + pet.id + '/labs/orders', 201, 'POST', {
      appointment_id: oldVisit.id, assigned_doctor_id: clinic.doctors[0].id, destination_type: 'in_house',
      provider_name: 'Clinic analyzer', panel_code: 'CBC', panel_name: 'Blood count',
    });
    const labResults = await json('patients/' + pet.id + '/labs/orders/' + lab.id + '/results', 201, 'POST', {
      results: [{ analyte_code: 'WBC', analyte_name: 'White blood cells', value_numeric: 8 }],
    });
    const attachment = await json('patients/' + pet.id + '/attachments', 201, 'POST', {
      lab_order_id: lab.id, category: 'lab_report', title: 'Blood count report', file_name: 'cbc.pdf',
      mime_type: 'application/pdf', content_base64: Buffer.from('%PDF-1.4\n').toString('base64'),
    });
    const survivorRoot = 'patients/' + survivor.id;
    async function assertClinicalLinks(admissionClient, currentClientName) {
      const flow = await json(flowPath);
      assert.equal(flow.admission.patient_id, survivor.id);
      assert.equal(flow.admission.appointment_id, oldVisit.id);
      assert.equal(flow.admission.client_id, admissionClient);
      assert.equal(flow.orders[0].id, treatment.id);
      const { orders } = await json(survivorRoot + '/labs');
      const [order] = orders;
      assert.equal(order.id, lab.id);
      assert.equal(order.appointment_id, oldVisit.id);
      assert.equal(order.visit_id, lab.visit_id);
      assert.equal(order.client_name, currentClientName);
      assert.deepEqual(order.results, labResults.results);
      const [file] = await json(survivorRoot + '/attachments?appointment_id=' + oldVisit.id);
      assert.deepEqual(file, { ...attachment, patient_id: survivor.id });
    }

    await t.test('patient merge keeps dependent records and chip and rejects incompatible merges', async () => {
      await json(petPath + '/merge', 403, 'POST', body(survivor.id), kennel);
      await json(petPath + '/merge', 400, 'POST', body(pet.id));
      await json(petPath + '/merge', 404, 'POST', body(randomUUID()));
      await json(petPath + '/merge', 409, 'POST', body(conflicting.id));
      await json(petPath + '/merge', 201, 'POST', body(survivor.id));
      assert.equal((await json(sourcePath + '/portal-messages')).find(row => row.id === portalMessage.id).patient_id, survivor.id);
      const chart = await json('patients/' + survivor.id + '/chart');
      assert.equal(chart.patient.microchip, pet.microchip);
      assert.equal(chart.visits[0].appointment_id, oldVisit.id);
      assert.equal(chart.entries[0].id, note.id);
      assert.equal(chart.recalls[0].id, recall.id);
      await assertClinicalLinks(source.id, source.name);
      await json('patients/' + pet.id + '/chart', 404);
      await json(petPath + '/merge', 404, 'POST', body(survivor.id));
    });

    const survivingPath = sourcePath + '/patients/' + survivor.id;
    const newPath = destination + '/patients/' + survivor.id;
    const future = await json('appointments', 201, 'POST', { ...booking, patient_id: survivor.id });
    const futurePath = 'appointments/' + future.id;
    const catalog = await json('catalog');
    const { id: itemId } = catalog.find(item => item.code === 'DENTAL-CLEAN');
    const { id: selectedId } = catalog.find(item => item.code === 'EXAM');
    const { id: unselectedId } = catalog.find(item => item.code === 'LAB-CBC');
    const estimateInput = { version: 0, expires_on: futureDay, level: 'standard',
      lines: [{ item_id: itemId, low_quantity: 1, high_quantity: 1, optional: false },
        ...[selectedId, unselectedId].map(item_id => ({ item_id, low_quantity: 1, high_quantity: 1, optional: true }))] };
    const approve = { version: 1, status: 'approved', signer: source.name, signature: source.name,
      selected_optional: [selectedId], authorized: true };
    await json(futurePath + '/estimates', 201, 'POST', estimateInput);
    const originalApproval = await json(futurePath + '/estimates/decision', 201, 'POST', approve);
    await t.test('ownership transfer preserves clinical history and moves open bookings, including overdue bookings', async () => {
      const overdue = await json('appointments', 201, 'POST', { ...booking, patient_id: survivor.id, time: '12:00' });
      const overduePath = 'appointments/' + overdue.id;
      await json(overduePath + '/estimates', 201, 'POST', estimateInput);
      await json(overduePath + '/estimates/decision', 201, 'POST', approve);
      const draftVisit = await json('appointments', 201, 'POST', { ...booking, patient_id: survivor.id, time: '14:00' });
      const draftPath = 'appointments/' + draftVisit.id + '/estimates';
      await json(draftPath, 201, 'POST', estimateInput);
      await db.query(`UPDATE scheduling.appointment SET starts_at=now()-interval '1 day', ends_at=now()-interval '23 hours'
        WHERE id=$1`, [overdue.id]);
      assert.deepEqual(await json(survivingPath + '/history'), { ownership: [], sympathy_cards: [] });
      await json(survivingPath + '/transfer', 403, 'POST', body(recipient.id), kennel);
      await json(survivingPath + '/transfer', 400, 'POST', body(source.id));
      await json(survivingPath + '/transfer', 404, 'POST', body(randomUUID()));
      const result = await json(survivingPath + '/transfer', 201, 'POST', body(recipient.id));
      assert.deepEqual(result, { id: survivor.id, client_id: recipient.id, status: 'transferred' });
      assert.equal((await json('appointments/' + oldVisit.id)).client_id, source.id);
      assert.equal((await json('appointments/' + future.id)).client_id, recipient.id);
      await assertClinicalLinks(source.id, recipient.name);
      const admissionOptions = await json('inpatient/admission-options');
      assert.ok(!admissionOptions.appointments.some(row => row.id === oldVisit.id));
      const { error: oldOwnerError, message: oldOwnerMessage } = await json('inpatient/admissions', 409, 'POST', {
        ...admissionInput, patient_id: survivor.id, kennel_id: inpatientKennels[1].id,
        deposit: { amount_minor: 1500, method: 'cash' },
      });
      assert.equal(oldOwnerError, 'Conflict');
      assert.match(oldOwnerMessage, /This appointment belongs to a former owner/);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM billing.deposit WHERE amount_minor=1500')).rows[0].count, 0);
      const moved = await json(overduePath);
      assert.equal(moved.client_id, recipient.id);
      const rescheduled = await json(overduePath, 200, 'PATCH', { ...booking, time: '12:00', version: moved.version });
      assert.equal((await json(overduePath)).client_id, recipient.id);
      const [historical] = await json(futurePath + '/estimates');
      assert.equal(historical.status, 'approved');
      assert.equal(historical.signer, source.name);
      assert.deepEqual(historical.selected_optional, [selectedId]);
      assert.deepEqual(historical, { ...originalApproval, superseded_by_transfer: true });
      assert.equal((await json(futurePath + '/charges')).approved, null);
      const [draft] = await json(draftPath);
      assert.equal(draft.status, 'draft');
      assert.equal(draft.superseded_by_transfer, true);
      const decisionError = await json(draftPath + '/decision', 409, 'POST', approve);
      assert.match(decisionError.message, /Create a new estimate for the current owner/);
      assert.equal((await json('patients/' + survivor.id + '/chart')).visits[0].appointment_id, oldVisit.id);
      await json(overduePath + '/status', 200, 'POST',
        { status: 'checked_in', version: rescheduled.version, acknowledge_future: true });
      const conversion = { version: 1, lines: [{ item_id: itemId, quantity: 1 }] };
      const conversionError = await json(overduePath + '/charges/convert', 409, 'POST', conversion);
      assert.match(conversionError.message, /Only the current approved estimate can be converted/);
      assert.deepEqual((await json('inpatient/admission-options/' + overdue.id)).estimates, []);
      const admissionError = await json('inpatient/admissions', 409, 'POST', {
        ...admissionInput, patient_id: survivor.id, appointment_id: overdue.id,
        kennel_id: inpatientKennels[1].id, estimate_version: 1,
      });
      assert.match(admissionError.message, /Select an estimate for the current owner/);
      const replacement = await json(futurePath + '/estimates', 201, 'POST', { ...estimateInput, version: 1 });
      assert.equal(replacement.status, 'draft');
      assert.equal(replacement.version, 2);
      assert.equal(replacement.superseded_by_transfer, false);
      await json(overduePath + '/estimates', 201, 'POST', { ...estimateInput, version: 1 });
      await json(overduePath + '/estimates/decision', 201, 'POST', {
        ...approve, version: 2, signer: recipient.name, signature: recipient.name,
      });
      await json(overduePath + '/charges/convert', 201, 'POST', { ...conversion, version: 2 });
      assert.equal((await json('appointments/' + future.id + '/reminders'))[0].status, 'suppressed');
      await json(survivingPath + '/history', 404);
      const { ownership } = await json(newPath + '/history');
      assert.equal(ownership[0].from_client_name, source.name);
      assert.equal(ownership[0].to_client_name, recipient.name);
    });

    await t.test('deceased workflow cancels upcoming bookings, suppresses jobs and records sympathy', async () => {
      const contact = await json(destination, 200, 'PUT', { ...recipient, email: 'destination@example.test', reminder_email: true });
      const pending = await json('appointments', 201, 'POST', { ...booking, patient_id: survivor.id, time: '11:00' });
      await db.query(`INSERT INTO scheduling.recall_delivery (tenant_id,location_id,recall_id,stage,channel,status)
        SELECT tenant_id,location_id,id,'first_notice','email','queued' FROM scheduling.patient_recall WHERE id=$1`, [recall.id]);
      await json(newPath + '/sympathy-cards', 409, 'POST', { method: 'logged', message: 'With sympathy' });
      const inactive = await json(newPath, 200, 'PUT', { ...survivor, microchip: pet.microchip, status: 'inactive' });
      assert.equal(inactive.status, 'inactive');
      await json(newPath, 400, 'PUT', { ...inactive, status: 'deceased', deceased_on: futureDay });
      const deceased = await json(newPath, 200, 'PUT',
        { ...inactive, status: 'deceased', deceased_on: clinic.today, deceased_cause: 'Natural causes' });
      assert.equal(deceased.deceased, true);
      assert.equal(deceased.deceased_on, clinic.today);
      assert.equal(deceased.deceased_cause, 'Natural causes');
      await db.query('UPDATE registry.patient SET deceased_on=NULL WHERE id=$1', [survivor.id]);
      const { deceased_on: omittedDate, ...legacy } = deceased;
      const edited = await json(newPath, 200, 'PUT', { ...legacy, name: 'Corrected name' });
      assert.equal(edited.deceased_on, null);
      assert.equal((await json(newPath, 200, 'PUT', { ...edited, deceased_on: null })).deceased_on, null);
      assert.equal((await json('appointments/' + oldVisit.id)).status, 'checked_in');
      for (const id of [pending.id, future.id]) {
        assert.equal((await json('appointments/' + id)).status, 'cancelled');
        assert.equal((await json('appointments/' + id + '/reminders'))[0].status, 'suppressed');
      }
      assert.equal((await db.query('SELECT status FROM scheduling.patient_recall WHERE id=$1', [recall.id])).rows[0].status, 'suppressed');
      assert.equal((await db.query('SELECT status FROM scheduling.recall_delivery WHERE recall_id=$1', [recall.id])).rows[0].status, 'suppressed');
      await json('appointments', 409, 'POST', { ...booking, patient_id: survivor.id, time: '11:00' });
      const card = { method: 'logged', message: 'Mailed a handwritten sympathy card' };
      await json(newPath + '/sympathy-cards', 403, 'POST', card, kennel);
      await json(newPath + '/sympathy-cards', 400, 'POST', { ...card, message: ' ' });
      await json(newPath + '/sympathy-cards', 503, 'POST', { ...card, method: 'email' });
      await json(newPath + '/sympathy-cards', 201, 'POST', card);
      assert.equal((await json(newPath + '/history')).sympathy_cards[0].message, card.message);
      assert.equal(contact.reminder_email, true);
    });

    await t.test('client merge moves patients, household, past appointments and ledger without inheriting consent', async () => {
      const rule = (await json('reminder-settings')).find(row => row.type_id === 'wellness');
      await json('reminder-settings/wellness', 200, 'PUT', { ...rule, confirmation_email: true });
      const upcoming = await json('appointments', 201, 'POST', { ...booking, patient_id: conflicting.id, time: '13:00' });
      const reminderPath = 'appointments/' + upcoming.id + '/reminders';
      assert.deepEqual((await json(reminderPath)).map(row => row.kind).sort(), ['confirmation', 'reminder']);
      const { id: depositId } = await json(sourcePath + '/deposits', 201, 'POST', { amount_minor: 1200, method: 'cash' });
      const { rows: [portalAttachment] } = await db.query(`INSERT INTO clinical.attachment
        (tenant_id,location_id,patient_id,portal_client_id,category,title,file_name,mime_type,size_bytes,content_base64,uploaded_by_name)
        SELECT tenant_id,location_id,$2,client_id,'pdf','Prior record','record.pdf','application/pdf',5,'JVBERi0=',$3
        FROM scheduling.appointment WHERE id=$1 RETURNING id`, [upcoming.id, conflicting.id, source.name]);
      await json(sourcePath + '/merge', 403, 'POST', body(recipient.id), kennel);
      await json(sourcePath + '/merge', 403, 'POST', body(recipient.id), technician);
      await json(sourcePath + '/merge', 400, 'POST', body(source.id));
      await json(sourcePath + '/merge', 201, 'POST', body(recipient.id));
      assert.ok((await json(destination + '/portal-messages')).some(row => row.id === portalMessage.id));
      assert.equal((await db.query('SELECT portal_client_id FROM clinical.attachment WHERE id=$1',
        [portalAttachment.id])).rows[0].portal_client_id, recipient.id);
      assert.deepEqual(await json('clients?q=Source%20Household'), []);
      const [merged] = await json('clients?tag=vip');
      assert.equal(merged.id, recipient.id);
      assert.equal(merged.household[0].name, 'Casey Household');
      assert.equal(merged.referring_clinic, source.referring_clinic);
      assert.ok(merged.additional_emails.includes(source.email));
      assert.equal(merged.marketing_consent, false);
      assert.ok(merged.patients.some(p => p.id === conflicting.id));
      assert.equal((await json('appointments/' + oldVisit.id)).client_id, recipient.id);
      await assertClinicalLinks(recipient.id, recipient.name);
      assert.equal((await json('appointments/' + upcoming.id)).client_id, recipient.id);
      const messageHistory = await json(reminderPath);
      for (const status of ['suppressed', 'queued']) {
        assert.deepEqual(messageHistory.filter(row => row.status === status).map(row => row.kind).sort(), ['confirmation', 'reminder']);
      }
      const account = await json(destination + '/account');
      assert.equal(account.ledger.find(item => item.kind === 'deposit').id, depositId);
      await assert.rejects(db.query('UPDATE billing.deposit SET amount_minor=100 WHERE id=$1', [depositId]), /Posted records cannot be changed/);
      const merges = (await db.query(`SELECT m.kind,m.source_id,m.target_id,m.source_snapshot,a.action,a.reason,a.actor_id
        FROM registry.record_merge m JOIN audit.event a ON a.id=m.audit_id ORDER BY m.kind`)).rows;
      assert.deepEqual(merges.map(m => [m.action, m.source_id, m.target_id]), [
        ['client.merged', source.id, recipient.id], ['patient.merged', pet.id, survivor.id],
      ]);
      assert.ok(merges.every(m => m.actor_id && m.reason && m.source_snapshot.id === m.source_id));
      const actions = (await db.query('SELECT action FROM audit.event WHERE subject_id=$1', [survivor.id])).rows.map(row => row.action);
      for (const action of ['patient.transferred', 'patient.status.inactive', 'patient.bereavement', 'patient.sympathy_card.logged']) {
        assert.ok(actions.includes(action), action);
      }
    });
    await t.test('patient merge rejects conflicting inpatient and boarding stays without changing either stay', async () => {
      const client = await json('clients', 201, 'POST', { name: 'Inpatient merge conflict' });
      const patientPath = 'clients/' + client.id + '/patients';
      const kennels = dogKennels(await json('inpatient/admission-options'));
      const stays = [];
      for (const [i, kennel] of kennels.slice(0, 2).entries()) {
        const patient = await json(patientPath, 201, 'POST', { name: 'Inpatient duplicate ' + i, species: 'Dog' });
        const appointment = await json('appointments', 201, 'POST', { ...booking, patient_id: patient.id, time: i ? '16:00' : '15:00' });
        await json('appointments/' + appointment.id + '/status', 200, 'POST',
          { status: 'checked_in', version: appointment.version, acknowledge_future: true });
        stays.push(await json('inpatient/admissions', 201, 'POST', {
          ...admissionInput, patient_id: patient.id, appointment_id: appointment.id, kennel_id: kennel.id,
        }));
      }
      const [first, second] = stays;
      const error = await json(patientPath + '/' + first.patient_id + '/merge', 409, 'POST', body(second.patient_id));
      assert.match(error.message, /Both patients have an active inpatient admission/);
      for (const stay of stays) {
        const { admission } = await json('inpatient/admissions/' + stay.id + '/flowsheet?date=' + clinic.today);
        assert.equal(admission.status, 'admitted');
        assert.equal(admission.patient_id, stay.patient_id);
      }
      await json('inpatient/admissions/' + second.id + '/discharge', 201, 'POST', {});
      const reservation = await json('boarding/reservations', 201, 'POST', {
        patient_id: second.patient_id, kennel_id: second.kennel_id,
        check_in_date: clinic.today, check_out_date: futureDay,
      });
      const boardingPath = 'boarding/reservations/' + reservation.id;
      const checkedIn = await json(boardingPath + '/status', 200, 'POST', {
        version: reservation.version, status: 'checked_in',
      });
      for (const [from, to] of [[first, second], [second, first]]) {
        const conflict = await json(patientPath + '/' + from.patient_id + '/merge', 409, 'POST', body(to.patient_id));
        assert.match(conflict.message, /One patient is hospitalized and the other is checked in to boarding/);
      }
      const { admission: unchanged } = await json('inpatient/admissions/' + first.id + '/flowsheet?date=' + clinic.today);
      assert.equal(unchanged.patient_id, first.patient_id);
      assert.equal(unchanged.status, 'admitted');
      const { rows: [boarded] } = await db.query('SELECT patient_id,status,version FROM boarding.reservation WHERE id=$1', [reservation.id]);
      assert.deepEqual(boarded, { patient_id: second.patient_id, status: 'checked_in', version: checkedIn.version });
    });
    await t.test('merge rejects field overflow without discarding data and succeeds after trimming', async () => {
      const profile = label => ({
        name: 'Limits ' + label, notes: label.repeat(3000), alerts: label.repeat(750),
        additional_phones: Array.from({ length: 20 }, (_, i) => label + '-phone-' + i),
        additional_emails: Array.from({ length: 20 }, (_, i) => label + i + '@example.test'),
        addresses: Array.from({ length: 20 }, (_, i) => label + ' Address ' + i),
        tags: Array.from({ length: 30 }, (_, i) => label + '-tag-' + i),
        household: Array.from({ length: 20 }, (_, i) => ({ name: label + ' Member ' + i, roles: ['authorized_pickup'] })),
      });
      const keep = await json('clients', 201, 'POST', profile('a'));
      let remove = await json('clients', 201, 'POST', profile('b'));
      const keepPath = 'clients/' + keep.id;
      const removePath = 'clients/' + remove.id;
      const limits = {
        additional_phones: [25, 'additional phones'], additional_emails: [25, 'additional emails'],
        addresses: [25, 'addresses'], tags: [40, 'tags'], notes: [4000, 'client notes'],
        alerts: [1000, 'client alerts'], household: [30, 'household members'],
      };
      for (const [field, [limit, label]] of Object.entries(limits)) {
        const error = await json(removePath + '/merge', 409, 'POST', body(keep.id));
        assert.match(error.message, new RegExp('Combined ' + label + ' exceed the limit of ' + limit));
        assert.deepEqual((await json('clients?q=Limits%20a'))[0], { ...keep, patients: [] });
        assert.deepEqual((await json('clients?q=Limits%20b'))[0], { ...remove, patients: [] });
        const separator = typeof remove[field] === 'string' ? 1 : 0;
        remove = await json(removePath, 200, 'PUT', {
          ...remove, [field]: remove[field].slice(0, limit - keep[field].length - separator),
        });
      }
      await json(removePath + '/merge', 201, 'POST', body(keep.id));
      const [merged] = await json('clients?q=Limits%20a');
      for (const field of Object.keys(limits)) {
        const expected = typeof keep[field] === 'string' ? keep[field] + '\n' + remove[field]
          : [...keep[field], ...remove[field]];
        assert.deepEqual(merged[field], expected, field);
      }
      await json(keepPath, 200, 'PUT', merged);
      const patientPath = keepPath + '/patients';
      const target = await json(patientPath, 201, 'POST', { name: 'Keep', species: 'Dog', alerts: 'A'.repeat(300) });
      const duplicate = await json(patientPath, 201, 'POST', { name: 'Merge', species: 'Dog', alerts: 'B'.repeat(300) });
      const duplicatePath = patientPath + '/' + duplicate.id;
      const error = await json(duplicatePath + '/merge', 409, 'POST', body(target.id));
      assert.match(error.message, /Combined patient alerts exceed the limit of 500/);
      assert.equal((await json('patients/' + target.id + '/chart')).patient.alerts, target.alerts);
      assert.equal((await json('patients/' + duplicate.id + '/chart')).patient.alerts, duplicate.alerts);
      const trimmed = await json(duplicatePath, 200, 'PUT', { ...duplicate, alerts: 'B'.repeat(199) });
      await json(duplicatePath + '/merge', 201, 'POST', body(target.id));
      const { patient: mergedPatient } = await json('patients/' + target.id + '/chart');
      assert.equal(mergedPatient.alerts, target.alerts + '\n' + trimmed.alerts);
      await json(patientPath + '/' + target.id, 200, 'PUT', mergedPatient);
    });
  } finally {
    if (server?.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await db?.end();
    await admin.query('DROP DATABASE IF EXISTS ' + dbName);
    await admin.end();
  }
});
