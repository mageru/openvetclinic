import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('grooming, kennel matching, and managed patient species', { timeout: 60000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_grooming_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server, db;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = Number(process.env.TEST_PORT ?? 3001) + 59;
    const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    await db.query(`INSERT INTO identity.staff (tenant_id,location_id,name,role,email,password_hash)
      SELECT tenant_id,location_id,'Test Accountant','accounting','accountant@willowcreek.vet',password_hash
      FROM identity.staff WHERE email='admin@willowcreek.vet'`);
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { logs += data; });
    for (let i = 0; i < 200 && !logs.includes('Nest application successfully started') && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);
    async function request(cookie, path, method, body) {
      return fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
        method, headers: { cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    }
    async function call(cookie, path, expected = 200, method = 'GET', body) {
      const response = await request(cookie, path, method, body);
      const result = await response.json();
      assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}${response.status >= 500 ? logs.slice(-3500) : ''}`);
      return result;
    }
    async function login(account) {
      const response = await request('', 'auth/login', 'POST', { email: account + '@willowcreek.vet', password: 'demo1234' });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const [admin, manager, receptionist, kennel, vet, accountant] = await Promise.all(
      ['admin','manager','avery','sam','maya','accountant'].map(login));
    const pets = (await call(receptionist, 'clients')).flatMap(c => c.patients);
    const dog = pets.find(p => p.name === 'Maple');
    const cat = pets.find(p => p.name === 'Fig');
    const rabbit = pets.find(p => p.name === 'Clover');

    await t.test('species and breeds support exotics, filtering, archives, validation and RBAC', async () => {
      const initial = await call(receptionist, 'species');
      assert.ok(initial.find(s => s.name === 'Bird' && s.category === 'avian').breeds.some(b => b.name === 'Cockatiel'));
      assert.ok(initial.some(s => s.name === 'Ferret' && s.category === 'small_mammal'));
      await call('', 'species', 401);
      await call(kennel, 'species/manage', 403);
      await call(receptionist, 'species', 403, 'POST', { name: 'Gecko', category: 'reptile' });
      await call(manager, 'species', 400, 'POST', { name: 'Gecko', category: 'unknown' });
      await call(admin, 'species', 409, 'POST', { name: 'dog', category: 'companion' });
      const gecko = await call(manager, 'species', 201, 'POST', { name: 'Gecko', category: 'reptile', sort_order: 1 });
      const parent = 'species/' + gecko.id;
      assert.deepEqual((await call(kennel, 'species')).find(s => s.id === gecko.id).breeds, []);
      await call(admin, 'species/' + randomUUID() + '/breeds', 404, 'POST', { name: 'Missing' });
      const breed = await call(admin, parent + '/breeds', 201, 'POST', { name: 'Crested' });
      const breedPath = parent + '/breeds/' + breed.id;
      await call(admin, parent + '/breeds', 409, 'POST', { name: 'crested' });
      await call(manager, breedPath, 200, 'PATCH', { name: 'Crested Gecko', sort_order: 5 });
      assert.equal((await call(receptionist, 'species'))[0].breeds[0].name, 'Crested Gecko');
      const custom = await call(receptionist, `clients/${dog.client_id}/patients`, 201, 'POST',
        { name: 'Pepper', species: 'Gecko', breed: 'Unlisted breed' });
      assert.ok(custom.id);
      await call(admin, breedPath, 200, 'PATCH', { active: false });
      assert.deepEqual((await call(receptionist, 'species'))[0].breeds, []);
      await call(admin, parent, 200, 'PATCH', { active: false });
      assert.ok(!(await call(receptionist, 'species')).some(s => s.id === gecko.id));
      const saved = (await call(manager, 'species/manage')).find(s => s.id === gecko.id);
      assert.equal(saved.active, false);
      assert.equal(saved.breeds[0].active, false);
      await call(manager, parent, 200, 'PATCH', { active: true });
      assert.equal((await call(receptionist, 'clients?client=' + dog.client_id))[0].patients.find(p => p.id === custom.id).breed, 'Unlisted breed');
    });

    await t.test('services, independent bookings, overlaps and audited pickup workflow', async () => {
      const root = 'grooming/appointments';
      const date = '2099-01-15';
      assert.deepEqual(await call(vet, root + '?date=' + date), []);
      await call(accountant, 'grooming/services', 403);
      const input = { name: 'Dog trim', default_duration_min: 60, price_minor: 6500, species_allowed: 'Dog' };
      await call(kennel, 'grooming/services', 403, 'POST', input);
      const service = await call(manager, 'grooming/services', 201, 'POST', input);
      await call(admin, 'grooming/services', 409, 'POST', { ...input, name: 'DOG TRIM' });
      await call(manager, 'grooming/services/' + service.id, 200, 'PATCH', { notes: 'Allow breaks' });
      const [groomer, specialist] = await call(kennel, 'grooming/groomers');
      const booking = { patient_id: dog.id, service_id: service.id, groomer_staff_id: groomer.id, date, time: '09:00',
        coat_notes: 'Double coat', style_instructions: 'Trim paws', special_handling: 'Allow breaks' };
      await call(vet, root, 403, 'POST', booking);
      await call(receptionist, root, 400, 'POST', { ...booking, patient_id: cat.id });
      const first = await call(receptionist, root, 201, 'POST', booking);
      assert.equal(first.client_id, dog.client_id);
      assert.equal(new Date(first.ends_at) - new Date(first.starts_at), 3600000);
      assert.equal(first.pickup_ready_at, null);
      await call(receptionist, root, 409, 'POST', { ...booking, groomer_staff_id: specialist.id });
      const otherDog = pets.find(p => p.name === 'Juniper');
      await call(receptionist, root, 409, 'POST', { ...booking, patient_id: otherDog.id });
      const adjacent = await call(receptionist, root, 201, 'POST', { ...booking, patient_id: otherDog.id, time: '10:00' });
      const next = await call(kennel, root + '/' + first.id, 200, 'PATCH',
        { ...booking, time: '08:45', duration_min: 75, version: first.version });
      const board = await call(vet, root + '?date=' + date);
      assert.equal(board[0].local_time, '08:45');
      assert.equal(board[0].style_instructions, 'Trim paws');
      const transition = root + '/' + first.id + '/status';
      await call(kennel, transition, 409, 'POST', { version: first.version, status: 'checked_in' });
      await call(kennel, transition, 409, 'POST', { version: next.version, status: 'ready_for_pickup' });
      let current = next;
      for (const status of ['checked_in', 'bathing', 'drying', 'styling', 'ready_for_pickup', 'picked_up']) {
        current = await call(kennel, transition, 200, 'POST', { version: current.version, status });
        assert.equal(current.status, status);
        if (status === 'ready_for_pickup') assert.ok(current.pickup_ready_at && !current.picked_up_at);
      }
      assert.ok(current.picked_up_at);
      await call(kennel, transition, 409, 'POST', { version: current.version, status: 'cancelled', cancel_reason: 'Too late' });
      const cancel = root + '/' + adjacent.id + '/status';
      await call(kennel, cancel, 400, 'POST', { version: adjacent.version, status: 'cancelled' });
      await call(kennel, cancel, 200, 'POST', { version: adjacent.version, status: 'cancelled', cancel_reason: 'Owner called' });
      await call(receptionist, root, 201, 'POST', booking);
      await call(manager, 'grooming/services/' + service.id, 200, 'PATCH', { active: false });
      await call(kennel, root, 400, 'POST', { ...booking, time: '11:00' });
      const { rows } = await db.query("SELECT action FROM audit.event WHERE subject_id=$1 AND action LIKE 'grooming.%'", [first.id]);
      assert.equal(rows.length, 8);
    });

    await t.test('ownership transfer and bereavement preserve past scheduled grooming history', async () => {
      const input = { name: 'History test pet', species: 'Dog' };
      const pet = await call(receptionist, 'clients/' + dog.client_id + '/patients', 201, 'POST', input);
      const [groomer] = await call(kennel, 'grooming/groomers');
      const service = (await call(kennel, 'grooming/services')).find(s => s.name === 'Bath & brush');
      const booking = { patient_id: pet.id, groomer_staff_id: groomer.id, service_id: service.id, time: '15:00' };
      const past = await call(kennel, 'grooming/appointments', 201, 'POST', { ...booking, date: '2000-01-15' });
      const future = await call(kennel, 'grooming/appointments', 201, 'POST', { ...booking, date: '2099-01-15' });
      await call(receptionist, 'clients/' + dog.client_id + '/patients/' + pet.id + '/transfer', 201, 'POST',
        { target_id: cat.client_id, reason: 'New owner' });
      await call(receptionist, 'clients/' + cat.client_id + '/patients/' + pet.id, 200, 'PUT', { ...input, status: 'deceased' });
      const { rows } = await db.query('SELECT id,client_id,status,version FROM grooming.appointment WHERE patient_id=$1', [pet.id]);
      assert.deepEqual(rows.find(r => r.id === past.id),
        { id: past.id, client_id: dog.client_id, status: 'scheduled', version: past.version });
      assert.deepEqual(rows.find(r => r.id === future.id),
        { id: future.id, client_id: cat.client_id, status: 'cancelled', version: future.version + 2 });
    });

    await t.test('size ranks use the latest weight and respect species and kennel availability', async () => {
      await db.query(`INSERT INTO clinical.note (tenant_id,location_id,visit_id,author_id,weight_kg,weight_recorded_at)
        SELECT tenant_id,location_id,id,'00000000-0000-4000-8000-000000000003',18,now()
        FROM clinical.visit WHERE patient_id=$1`, [dog.id]);
      const dates = { check_in_date: '2099-02-01', check_out_date: '2099-02-03' };
      const match = (pet, extra) => 'boarding/kennels/match?' + new URLSearchParams({ patient_id: pet.id, ...dates, ...extra });
      await call(accountant, match(dog), 403);
      await call(kennel, match(dog, { check_out_date: dates.check_in_date }), 400);
      await call(kennel, match({ id: randomUUID() }), 404);
      const weighted = await call(kennel, match(dog));
      assert.equal(weighted.weight_kg, 18);
      assert.equal(weighted.size_tier, 'medium');
      assert.equal(weighted.kennels[0].size, 'medium');
      assert.ok(weighted.kennels.some(k => k.code === 'K-2'));
      assert.ok(!weighted.kennels.some(k => ['K-1', 'CAT-1'].includes(k.code)));
      assert.ok(weighted.kennels.some(k => k.code === 'ICU-1'));
      const feline = await call(kennel, match(cat));
      assert.equal(feline.size_tier, 'cat_condo');
      assert.equal(feline.kennels[0].code, 'CAT-1');
      const exotic = await call(kennel, match(rabbit));
      assert.equal(exotic.weight_kg, null);
      assert.equal(exotic.size_tier, null);
      assert.ok(exotic.kennels.every(k => ['any', 'exotic'].includes(k.species_allowed)));
      const all = await call(kennel, 'boarding/kennels');
      const id = code => all.find(k => k.code === code).id;
      const reservation = { patient_id: dog.id, ...dates, kennel_id: id('K-1') };
      assert.match((await call(kennel, 'boarding/reservations', 400, 'POST', reservation)).message, /too small/);
      const stay = await call(kennel, 'boarding/reservations', 201, 'POST', { ...reservation, kennel_id: id('K-2') });
      await call(kennel, 'boarding/reservations/' + stay.id, 400, 'PATCH', { ...reservation, version: stay.version });
      assert.deepEqual((await call(kennel, match(dog))).kennels, []);
      assert.ok((await call(kennel, match(dog, { reservation_id: stay.id }))).kennels.some(k => k.code === 'K-2'));
      await call(kennel, 'boarding/blocks', 201, 'POST', {
        kennel_id: id('R-1'), starts_on: dates.check_in_date, ends_on: dates.check_out_date, block_type: 'maintenance',
      });
      const unweighed = await call(kennel, match(pets.find(p => p.name === 'Biscuit')));
      assert.equal(unweighed.size_tier, null);
      assert.equal(unweighed.weight_kg, null);
      assert.ok(!unweighed.kennels.some(k => ['K-2', 'R-1'].includes(k.code)));
      assert.ok(unweighed.kennels.some(k => k.code === 'R-2'));
      const icuStay = await call(kennel, 'boarding/reservations', 201, 'POST',
        { patient_id: rabbit.id, ...dates, kennel_id: id('ICU-1') });
      assert.ok((await call(kennel, match(rabbit, { reservation_id: icuStay.id }))).kennels.some(k => k.code === 'ICU-1'));
      const { rows: [clinic] } = await db.query(`SELECT (now() AT TIME ZONE time_zone)::date::text AS today,
        ((now() AT TIME ZONE time_zone)::date+1)::text AS tomorrow FROM identity.location`);
      const today = await call(kennel, match(rabbit, { check_in_date: clinic.today, check_out_date: clinic.tomorrow }));
      assert.ok(!today.kennels.some(k => k.code === 'ICU-1'));
    });
  } finally {
    if (db) await db.end();
    if (server?.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await adminDb.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)');
    await adminDb.end();
  }
});
