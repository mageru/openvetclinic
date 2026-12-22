import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('login, RBAC across all clinic roles, staff management, and custom branding', { timeout: 30000 }, async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_rbac_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? '3001') + 1);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });

    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 100 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    const call = async (cookie, path, expected = 200, method = 'GET', body) => {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(base + path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, expected, `${method} ${path} expected ${expected}, got ${response.status}: ${JSON.stringify(result)}`);
      return { result, response };
    };

    const login = async (email, password = 'demo1234', expected = 200) => {
      const { result, response } = await call('', 'auth/login', expected, 'POST', { email, password });
      const setCookie = response.headers.get('set-cookie') ?? '';
      return { cookie: setCookie.split(';')[0], setCookie, result };
    };

    // Unauthenticated access denied on protected routes, allowed on public branding
    await call('', 'auth/me', 401);
    await call('', 'clients', 401);
    await call('', 'board', 401);
    await call('', 'staff', 401);
    const { result: publicBranding } = await call('', 'branding', 200);
    assert.equal(publicBranding.clinic_name, 'Willow Creek Veterinary');
    assert.equal(publicBranding.theme_preset, 'forest');

    // Invalid login rejected
    await login('admin@willowcreek.vet', 'wrong-password', 401);

    // Login each of the 6 clinic roles
    const admin = await login('admin@willowcreek.vet');
    assert.match(admin.setCookie, /HttpOnly/i);
    assert.match(admin.setCookie, /SameSite=Lax/i);
    assert.equal(admin.result.user.role, 'admin');

    const manager = await login('manager@willowcreek.vet');
    const vet = await login('maya@willowcreek.vet');
    const tech = await login('jamie@willowcreek.vet');
    const receptionist = await login('avery@willowcreek.vet');
    const kennel = await login('sam@willowcreek.vet');

    const { result: { today, providers } } = await call(admin.cookie, 'clinic', 200);
    const { result: seeded } = await call(admin.cookie, 'appointments?date=' + today, 200);
    const checkedIn = seeded.find(a => a.status === 'checked_in');
    const readyForCheckout = seeded.find(a => a.status === 'ready_for_checkout');
    assert.ok(checkedIn && readyForCheckout);

    // Kennel: can read clients & board, cannot create clients, book, view clinical notes, view checkout, or access admin
    await call(kennel.cookie, 'clients', 200);
    const { result: kennelBoard } = await call(kennel.cookie, 'board', 200);
    const { result: kennelSchedule } = await call(kennel.cookie, 'appointments?date=' + today, 200);
    const { result: kennelAppointment } = await call(kennel.cookie, 'appointments/' + checkedIn.id, 200);
    for (const record of [kennelBoard.find(a => a.id === checkedIn.id), kennelSchedule.find(a => a.id === checkedIn.id), kennelAppointment]) {
      assert.ok(record);
      assert.equal(Object.hasOwn(record, 'tax_exempt'), false);
    }
    const { result: estimateReaderAppointment } = await call(tech.cookie, 'appointments/' + checkedIn.id, 200);
    assert.equal(estimateReaderAppointment.tax_exempt, false);
    await call(kennel.cookie, 'clients', 403, 'POST', { name: 'Denied Client' });
    await call(kennel.cookie, 'appointments/' + checkedIn.id + '/visit', 403);
    await call(kennel.cookie, 'patients/' + checkedIn.patient_id + '/identity', 200);
    await call(kennel.cookie, 'patients/' + checkedIn.patient_id + '/chart', 403);
    await call(kennel.cookie, 'patients/' + checkedIn.patient_id + '/chart/timeline', 403);
    await call(kennel.cookie, 'appointments/' + readyForCheckout.id + '/checkout', 403);
    await call(kennel.cookie, 'staff', 403);
    await call(kennel.cookie, 'catalog', 403);
    await call(kennel.cookie, 'branding', 403, 'PUT', { ...publicBranding, clinic_name: 'Nope' });
    await call(kennel.cookie, 'reminder-settings', 403);

    // Receptionist: can create clients & view checkout, cannot view/edit clinical SOAP notes or manage staff/branding
    const { result: newClient } = await call(receptionist.cookie, 'clients', 201, 'POST', { name: 'Front Desk Client' });
    const { result: newPet } = await call(receptionist.cookie, `clients/${newClient.id}/patients`, 201, 'POST', { name: 'Otis', species: 'Dog' });
    await call(receptionist.cookie, `clients/${newClient.id}/patients/${newPet.id}`, 200, 'PUT', {
      ...newPet, insurer: 'Example Insurer', insurance_policy: 'POL-123',
    });
    const { result: [frontDeskClient] } = await call(receptionist.cookie, 'clients?q=Otis');
    const { result: [kennelClient] } = await call(kennel.cookie, 'clients?q=Otis');
    assert.equal(frontDeskClient.patients[0].insurance_policy, 'POL-123');
    assert.equal(kennelClient.patients[0].name, 'Otis');
    assert.ok(!Object.hasOwn(kennelClient.patients[0], 'insurer'));
    assert.ok(!Object.hasOwn(kennelClient.patients[0], 'insurance_policy'));
    await call(receptionist.cookie, 'appointments/' + checkedIn.id + '/visit', 403);
    const chartPath = 'patients/' + checkedIn.patient_id + '/chart';
    const clinicalEntry = { title: 'Test entry', occurred_on: today };
    await call(receptionist.cookie, chartPath + '/entries', 403, 'POST', { ...clinicalEntry, kind: 'alert' });
    await call(tech.cookie, chartPath + '/entries', 403, 'POST', { ...clinicalEntry, kind: 'prescription' });
    await call(tech.cookie, chartPath + '/entries', 403, 'POST', { ...clinicalEntry, kind: 'diagnosis', venom_code: '1001' });
    await call(tech.cookie, chartPath + '/entries', 201, 'POST', { ...clinicalEntry, kind: 'allergy' });
    await call(tech.cookie, chartPath + '/timeline?kind=invoice', 200);
    await call(receptionist.cookie, 'appointments/' + readyForCheckout.id + '/checkout', 200);
    await call(receptionist.cookie, 'staff', 403);
    await call(receptionist.cookie, 'catalog', 403, 'POST', {});
    await call(receptionist.cookie, 'billing/reconciliation?date=' + today, 403);
    const { result: catalog } = await call(receptionist.cookie, 'catalog', 200);
    assert.ok(catalog.length);
    const apptPath = 'appointments/' + readyForCheckout.id;
    await call(receptionist.cookie, apptPath + '/charges', 403, 'POST', {
      item_id: catalog[0].id, quantity: 1, level: 'standard', override: { unit_price_minor: 100, reason: 'Test' },
    });
    await call(receptionist.cookie, apptPath + '/checkout', 403, 'POST', {
      version: readyForCheckout.version, method: 'cash', acknowledge_unsigned: true,
      lines: [{ description: 'Exam', quantity: 1, unit_price_minor: 5000, override_reason: 'Test' }],
    });
    await call(tech.cookie, apptPath + '/estimates', 200);
    await call(tech.cookie, apptPath + '/estimates/decision', 403, 'POST', {});
    await call(receptionist.cookie, 'branding', 403, 'PUT', { ...publicBranding, clinic_name: 'Nope' });
    await call(receptionist.cookie, 'reminder-settings/wellness', 403, 'PUT', {
      email: true, sms: true, lead_minutes: 60, template: 'Reminder',
    });

    // Technician: can draft SOAP note, CANNOT sign SOAP note, CANNOT book or access checkout
    await call(tech.cookie, 'appointments', 403, 'POST', {
      patient_id: newPet.id, provider_id: providers[0].id, type_id: 'wellness', date: today, time: '16:00', reason: 'Check',
    });
    const { result: techDraft } = await call(tech.cookie, 'appointments/' + checkedIn.id + '/visit/note', 200, 'PUT', {
      version: 0, subjective: 'Triage complete', objective: 'Alert', assessment: '', plan: '', weight_kg: '12.4', sign: false,
    });
    await call(tech.cookie, 'appointments/' + checkedIn.id + '/visit/note', 403, 'PUT', {
      version: techDraft.version, subjective: 'Triage complete', objective: 'Alert', assessment: 'OK', plan: 'Home', weight_kg: '12.4', sign: true,
    });
    await call(tech.cookie, 'appointments/' + readyForCheckout.id + '/checkout', 403);

    // Veterinarian: can sign SOAP note & read checkout, CANNOT record payment or manage staff/branding
    const { result: vetSigned } = await call(vet.cookie, 'appointments/' + checkedIn.id + '/visit/note', 200, 'PUT', {
      version: techDraft.version, subjective: 'Triage complete', objective: 'Alert', assessment: 'Healthy', plan: 'Annual vaccine', weight_kg: '12.4', sign: true,
    });
    assert.ok(vetSigned.signed_at);
    await call(vet.cookie, 'appointments/' + readyForCheckout.id + '/checkout', 200);
    await call(vet.cookie, 'appointments/' + readyForCheckout.id + '/checkout', 403, 'POST', {
      version: readyForCheckout.version, method: 'cash', acknowledge_unsigned: true,
      lines: [{ description: 'Exam', quantity: 1, unit_price_minor: 5000 }],
    });
    await call(vet.cookie, 'staff', 403);

    // Practice Manager: can read clinical notes, manage non-admin staff, update branding; CANNOT edit clinical notes or create/edit Admin
    await call(manager.cookie, 'appointments/' + checkedIn.id + '/visit', 200);
    await call(manager.cookie, 'appointments/' + checkedIn.id + '/visit/note', 403, 'PUT', {
      version: 0, subjective: 'No', objective: '', assessment: '', plan: '', weight_kg: null, sign: false,
    });
    await call(manager.cookie, 'staff', 200);
    await call(manager.cookie, 'staff', 403, 'POST', {
      name: 'Unauthorized Admin', email: 'badadmin@willowcreek.vet', role: 'admin', password: 'password123',
    });
    await call(manager.cookie, 'staff/' + admin.result.user.id, 403, 'PUT', {
      name: 'Alex Rivera', email: 'admin@willowcreek.vet', role: 'manager', active: true,
    });

    // Admin: can create staff, deactivate staff (revoking active session), and cannot remove the last active Admin
    const { result: createdStaff } = await call(admin.cookie, 'staff', 201, 'POST', {
      name: 'Casey Tech', email: 'casey@willowcreek.vet', role: 'technician', password: 'password123',
    });
    const casey = await login('casey@willowcreek.vet', 'password123');
    await call(casey.cookie, 'auth/me', 200);
    await call(admin.cookie, 'staff/' + createdStaff.id, 200, 'PUT', {
      name: 'Casey Tech', email: 'casey@willowcreek.vet', role: 'technician', active: false,
    });
    await call(casey.cookie, 'auth/me', 401);
    await login('casey@willowcreek.vet', 'password123', 401);

    // Last active admin protection
    await call(admin.cookie, 'staff/' + admin.result.user.id, 409, 'PUT', {
      name: 'Alex Rivera', email: 'admin@willowcreek.vet', role: 'manager', active: true,
    });

    // Admin can update branding + custom logo; invalid logo/colors rejected
    await call(admin.cookie, 'branding', 400, 'PUT', {
      ...publicBranding,
      logo_data_url: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
    });
    await call(admin.cookie, 'branding', 400, 'PUT', {
      ...publicBranding,
      primary_color: 'not-a-color',
    });
    const { result: updatedBranding } = await call(admin.cookie, 'branding', 200, 'PUT', {
      clinic_name: 'Cedar Grove Animal Hospital',
      location_name: 'Westside Clinic',
      tagline: 'CARE WORKSPACE',
      logo_data_url: TINY_PNG_DATA_URL,
      theme_preset: 'ocean',
      primary_color: '#1e6b7b',
      sidebar_color: '#123440',
      accent_color: '#bce3e6',
    });
    assert.equal(updatedBranding.clinic_name, 'Cedar Grove Animal Hospital');
    assert.equal(updatedBranding.logo_data_url, TINY_PNG_DATA_URL);
    assert.equal(updatedBranding.theme_preset, 'ocean');
    const { result: publicAfter } = await call('', 'branding', 200);
    assert.equal(publicAfter.clinic_name, 'Cedar Grove Animal Hospital');
    assert.equal(publicAfter.logo_data_url, TINY_PNG_DATA_URL);

    // Logout revokes session
    await call(kennel.cookie, 'auth/logout', 200, 'POST', {});
    await call(kennel.cookie, 'auth/me', 401);

    // Password change revokes other sessions & accepts new password
    const secondVet = await login('maya@willowcreek.vet');
    await call(vet.cookie, 'auth/password', 200, 'POST', {
      current_password: 'demo1234', new_password: 'newpassword99',
    });
    await call(vet.cookie, 'auth/me', 200);
    await call(secondVet.cookie, 'auth/me', 401);
    await login('maya@willowcreek.vet', 'demo1234', 401);
    await login('maya@willowcreek.vet', 'newpassword99', 200);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    try { await adminDb.query('DROP DATABASE IF EXISTS ' + dbName); }
    finally { await adminDb.end(); }
  }
});
