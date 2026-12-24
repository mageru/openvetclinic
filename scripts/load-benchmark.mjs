import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import pg from 'pg';
import { stop, waitFor } from './benchmark-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const roles = { veterinarian: 15, technician: 10, receptionist: 20, manager: 5 };
const userCount = Object.values(roles).reduce((sum, count) => sum + count, 0);

export function percentiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = q => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? NaN;
  return { p50: at(0.50), p95: at(0.95), p99: at(0.99) };
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await promisify(server.close.bind(server))();
  return port;
}

async function withClinic(appDir, run) {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const name = 'ovc_load_' + randomUUID().replaceAll('-', '');
  let server, db, created = false;
  try {
    await admin.query('CREATE DATABASE ' + name);
    created = true;
    url.pathname = '/' + name;
    const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: String(await freePort()) };
    await promisify(execFile)(process.execPath, ['scripts/database.mjs', '--seed'], { cwd: appDir, env });
    db = new pg.Client({ connectionString: url.href });
    await db.connect();
    console.error('Loading synthetic clinic history...');
    for (const file of ['benchmark-fixture.sql', 'load-fixture.sql']) {
      await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    await db.query('VACUUM ANALYZE');
    const origin = 'http://127.0.0.1:' + env.PORT;
    server = spawn(process.execPath, ['dist/server/main.js'], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    await waitFor(async () => {
      if (server.exitCode !== null) throw new Error('API did not start:\n' + logs);
      return await fetch(origin + '/api/v1/branding').then(res => res.ok).catch(() => false);
    }, 'API startup', 20_000);
    return await run(origin, db, () => logs);
  } finally {
    try {
      await stop(server);
      await db?.end();
      if (created) await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally { await admin.end(); }
  }
}

// Sessions are inserted directly so that password hashing does not dominate the run.
async function signIn(db) {
  const { rows: staff } = await db.query(`SELECT tenant_id, location_id, id, role FROM (
    SELECT *, row_number() OVER (PARTITION BY role ORDER BY email) AS n FROM identity.staff
    WHERE active AND email LIKE ANY (ARRAY['load-%', 'benchmark-doctor-%', '%@willowcreek.vet'])) s
    WHERE n <= COALESCE(($1::jsonb->>role)::int, 0) ORDER BY role, n`, [roles]);
  assert.equal(staff.length, userCount, 'load-test staff accounts');
  for (const user of staff) {
    const token = randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO identity.session (token_hash, tenant_id, location_id, staff_id, expires_at)
      VALUES ($1,$2,$3,$4,now() + interval '1 day')`,
    [createHash('sha256').update(token).digest('hex'), user.tenant_id, user.location_id, user.id]);
    user.cookie = 'ovc_session=' + token;
  }
  return staff;
}

async function clinicData(db) {
  const rows = async sql => (await db.query(sql)).rows;
  const [{ today }] = await rows("SELECT (now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location");
  const patients = await rows(`SELECT p.id, p.client_id, p.name, c.name AS client, c.phone FROM registry.patient p
    JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
    WHERE p.name NOT LIKE 'Benchmark%' ORDER BY md5(p.id::text) LIMIT 2000`);
  const visits = await rows(`SELECT v.appointment_id FROM clinical.visit v JOIN scheduling.appointment a
    ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    WHERE a.status='checked_out' ORDER BY md5(v.id::text) LIMIT 2000`);
  const arrivals = await rows(`SELECT a.id, a.version FROM scheduling.appointment a, identity.location l
    WHERE a.status='booked' AND (a.starts_at AT TIME ZONE l.time_zone)::date=(now() AT TIME ZONE l.time_zone)::date
    ORDER BY a.starts_at, a.id`);
  const open = await rows(`SELECT a.id, a.provider_id FROM clinical.visit v JOIN scheduling.appointment a
    ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    WHERE a.status='with_doctor' ORDER BY a.id`);
  const doctors = await rows("SELECT id FROM identity.staff WHERE active AND role='veterinarian' ORDER BY id");
  return { today, patients, visits, arrivals, open, doctors };
}

function generator(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function workload(origin, data) {
  const day = offset => new Date(Date.parse(data.today) + offset * 86400_000).toISOString().slice(0, 10);
  const stats = { samples: new Map(), errors: new Map(), recording: false };
  let arrival = 0, booking = 0;

  const fail = key => stats.errors.set(key, (stats.errors.get(key) ?? 0) + 1);

  async function call(user, label, path, { method = 'GET', body, passive } = {}) {
    const start = performance.now();
    let status, value;
    try {
      const res = await fetch(origin + '/api/v1/' + path, {
        method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
        headers: { cookie: user.cookie, ...(body && { 'content-type': 'application/json' }),
          ...(passive && { 'x-ovc-passive': '1' }) },
      });
      status = res.status;
      value = await res.json();
    } catch (error) { status = error.name; }
    if (stats.recording) {
      if (!stats.samples.has(label)) stats.samples.set(label, []);
      stats.samples.get(label).push(performance.now() - start);
    }
    if (typeof status !== 'number' || status >= 300) {
      fail(label + ' -> ' + status + ' ' + (value?.message ?? ''));
      return undefined;
    }
    return value;
  }

  const pick = (random, list) => list[Math.floor(random() * list.length)];
  const actions = {
    today: (u) => call(u, 'Day calendar (15 doctors)', 'appointments?date=' + data.today, { passive: true }),
    calendar: (u, r) => call(u, 'Day calendar (15 doctors)', 'appointments?date=' + day(Math.floor(r() * 44) - 14)),
    week: (u, r) => {
      const from = Math.floor(r() * 4) * 7 - 14;
      return call(u, 'Week calendar', 'appointments?from=' + day(from) + '&to=' + day(from + 6));
    },
    search: (u, r) => {
      const patient = pick(r, data.patients);
      const term = pick(r, [patient.name, patient.client, patient.phone.slice(-7), patient.name.split(' ')[0]]);
      return call(u, 'Global search', 'search?q=' + encodeURIComponent(term));
    },
    clientSearch: (u, r) => call(u, 'Client list search', 'clients?q=' + encodeURIComponent(pick(r, data.patients).client)),
    client: (u, r) => call(u, 'Client record', 'clients?client=' + pick(r, data.patients).client_id),
    account: (u, r) => call(u, 'Client account', 'clients/' + pick(r, data.patients).client_id + '/account'),
    board: (u) => call(u, 'On-site board', 'board/on-site', { passive: true }),
    status: (u) => call(u, 'Status board', 'board', { passive: true }),
    bootstrap: async (u) => {
      await call(u, 'Session (auth/me)', 'auth/me', { passive: true });
      await call(u, 'Clinic bootstrap', 'clinic', { passive: true });
    },
    daily: (u) => call(u, 'Daily dashboard report', 'reports/daily', { passive: true }),
    chart: (u, r) => call(u, 'Patient chart', 'patients/' + pick(r, data.patients).id + '/chart'),
    identity: (u, r) => call(u, 'Patient banner', 'patients/' + pick(r, data.patients).id + '/identity'),
    visit: (u, r) => call(u, 'Open SOAP note', 'appointments/' + pick(r, data.visits).appointment_id + '/visit'),
    labs: (u) => call(u, 'Lab queue', 'labs/queue'),
    note: async (u, r) => {
      const own = data.open.filter(row => row.provider_id === u.id);
      if (!own.length) return;
      const id = pick(r, own).id;
      const current = await call(u, 'Open SOAP note', 'appointments/' + id + '/visit');
      if (!current) return;
      await call(u, 'Save SOAP note (write)', 'appointments/' + id + '/visit/note', { method: 'PUT', body: {
        version: current.note?.version ?? 0, subjective: 'Load test history', objective: 'Normal exam',
        assessment: 'Healthy', plan: 'Recheck in one year', weight_kg: 12.5, sign: false, expected_author_id: u.id,
      } });
    },
    checkIn: async (u) => {
      const next = data.arrivals[arrival++];
      if (!next) return;
      await call(u, 'Check in (write)', 'appointments/' + next.id + '/status', { method: 'POST',
        body: { version: next.version, status: 'checked_in', acknowledge_future: false } });
    },
    book: async (u) => {
      const slot = booking++;
      const patient = data.patients[slot % data.patients.length];
      const hour = 9 + Math.floor(slot / data.doctors.length) % 8;
      await call(u, 'Book appointment (write)', 'appointments', { method: 'POST', body: {
        patient_id: patient.id, provider_id: data.doctors[slot % data.doctors.length].id, type_id: 'wellness',
        date: day(60 + Math.floor(slot / (data.doctors.length * 8))), time: String(hour).padStart(2, '0') + ':00',
        reason: 'Load test booking', override_reason: 'Load test',
      } });
    },
  };

  const mix = {
    receptionist: { today: 18, calendar: 10, search: 22, clientSearch: 8, client: 8, account: 4, status: 8, bootstrap: 8, daily: 4, checkIn: 6, book: 4 },
    veterinarian: { today: 16, calendar: 6, search: 10, chart: 24, identity: 12, visit: 14, note: 10, labs: 4, board: 4 },
    technician: { board: 18, status: 14, today: 16, search: 12, chart: 18, identity: 10, visit: 8, bootstrap: 4 },
    manager: { daily: 16, week: 20, calendar: 16, search: 20, client: 10, account: 10, bootstrap: 8 },
  };

  async function virtualUser(user, index, deadline, think) {
    const random = generator(index + 1);
    const entries = Object.entries(mix[user.role]);
    const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
    await delay(random() * think);
    while (performance.now() < deadline) {
      let choice = random() * total;
      const [name] = entries.find(([, weight]) => (choice -= weight) < 0) ?? entries[0];
      await actions[name](user, random);
      if (think) await delay(think * (0.5 + random()));
    }
  }

  // Every signed-in workspace holds the live board stream; calendar and board screens refetch on each event.
  async function subscribe(user, index, signal) {
    try {
      const res = await fetch(origin + '/api/v1/board/events', {
        headers: { cookie: user.cookie, accept: 'text/event-stream' }, signal,
      });
      assert.equal(res.status, 200, 'board event stream');
      let fetching = false, events = 0;
      for await (const chunk of res.body) {
        if (!Buffer.from(chunk).includes('event: board') || !events++ || fetching || index % 5) continue;
        fetching = true;
        void actions.today(user).finally(() => { fetching = false; });
      }
      if (!signal.aborted) fail('Board event stream -> closed early');
    } catch (error) {
      if (!signal.aborted) fail('Board event stream -> ' + error.message);
    }
  }

  return { stats, virtualUser, subscribe };
}

export async function runLoadBenchmark({ appDir = root, duration = 60, warmup = 10, think = 1000 } = {}) {
  return withClinic(appDir, async (origin, db, serverLog) => {
    const users = await signIn(db);
    const data = await clinicData(db);
    const { stats, virtualUser, subscribe } = workload(origin, data);
    const streams = new AbortController();
    const subscriptions = users.map((user, index) => subscribe(user, index, streams.signal));
    const deadline = performance.now() + (warmup + duration) * 1000;
    console.error(`Running ${users.length} users for ${warmup}s warm-up and ${duration}s measurement (think ${think}ms)...`);
    const running = users.map((user, index) => virtualUser(user, index, deadline, think));
    await delay(warmup * 1000);
    stats.recording = true;
    const started = performance.now();
    await delay(deadline - performance.now());
    stats.recording = false;
    const seconds = (performance.now() - started) / 1000;
    await Promise.all(running);
    streams.abort();
    await Promise.all(subscriptions);
    if (stats.errors.size) console.error('API log tail:\n' + serverLog());
    const { rows: [size] } = await db.query(`SELECT (SELECT count(*) FROM scheduling.appointment) AS appointments,
      (SELECT count(*) FROM registry.client) AS clients, (SELECT count(*) FROM registry.patient) AS patients,
      (SELECT count(*) FROM audit.event) AS audit_events, current_setting('server_version') AS postgres`);
    const all = [...stats.samples.values()].flat();
    const actions = [...stats.samples].sort(([a], [b]) => a.localeCompare(b)).concat([['All requests', all]])
      .map(([name, samples]) => ({ name, requests: samples.length, rps: samples.length / seconds, ...percentiles(samples) }));
    return { users: users.length, seconds, think, size, actions, errors: Object.fromEntries(stats.errors) };
  });
}

export function markdown({ users, seconds, think, size, actions, errors }) {
  return [
    `${users} concurrent users (15 doctors), ${seconds.toFixed(0)}s measured, mean think time ${think}ms. ` +
      `PostgreSQL ${size.postgres}, Node ${process.versions.node}, ${cpus().length} CPUs. Data: ${size.appointments} appointments, ` +
      `${size.clients} clients, ${size.patients} patients, ${size.audit_events} audit events.`,
    '',
    '| Action | Requests | Req/s | p50 ms | p95 ms | p99 ms |',
    '|---|---:|---:|---:|---:|---:|',
    ...actions.map(row => `| ${row.name} | ${row.requests} | ${row.rps.toFixed(1)} | ${row.p50.toFixed(0)} | ${row.p95.toFixed(0)} | ${row.p99.toFixed(0)} |`),
    '',
    'Errors: ' + (Object.keys(errors).length ? JSON.stringify(errors) : 'none'),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    'app-dir': { type: 'string' }, duration: { type: 'string' }, warmup: { type: 'string' }, think: { type: 'string' },
  } });
  const number = value => {
    if (value === undefined) return undefined;
    assert.ok(Number.isFinite(Number(value)) && Number(value) >= 0, 'Options must be non-negative numbers.');
    return Number(value);
  };
  const result = await runLoadBenchmark({
    appDir: values['app-dir'] && resolve(values['app-dir']),
    duration: number(values.duration), warmup: number(values.warmup), think: number(values.think),
  });
  console.log(markdown(result));
  if (Object.keys(result.errors).length) process.exitCode = 1;
}
