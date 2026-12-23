import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { stop, waitFor, withBrowser } from './benchmark-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const rounds = 3;
const calendarHeading = '.provider-columns .provider-col';
const board = '[aria-label="Status board lanes"]';
const chart = '.chart-safety-grid';
const note = '.billing-stack:has(textarea)';
const nav = 'nav[aria-label="Main navigation"]';
const ready = (browser, selector) => browser.wait(selector, selector => !!document.querySelector(selector), selector);
const noSetup = async () => {};

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await promisify(server.close.bind(server))();
  return port;
}

async function withFixture(port, run) {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const name = 'ovc_benchmark_' + randomUUID().replaceAll('-', '');
  let server, created = false;
  try {
    await admin.query('CREATE DATABASE ' + name);
    created = true;
    url.pathname = '/' + name;
    const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: url.href, HOST: '127.0.0.1', PORT: String(port || await freePort()) };
    await promisify(execFile)(process.execPath, ['scripts/database.mjs', '--seed'], { cwd: root, env });
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    try { await db.query(await readFile(new URL('./benchmark-fixture.sql', import.meta.url), 'utf8')); }
    finally { await db.end(); }
    const origin = 'http://127.0.0.1:' + env.PORT;
    server = spawn(process.execPath, ['dist/server/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '', startupError;
    server.on('error', error => { startupError = error; });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    await waitFor(async () => {
      if (startupError) throw startupError;
      if (server.exitCode !== null || server.signalCode !== null) throw new Error('Benchmark API did not start:\n' + logs);
      return logs.includes('Nest application successfully started') &&
        await fetch(origin + '/api/v1/branding', { signal: AbortSignal.timeout(1000) }).then(res => res.ok).catch(() => false);
    }, 'benchmark API startup', 20_000);
    return await run(origin);
  } finally {
    try {
      await stop(server);
      if (created) await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally { await admin.end(); }
  }
}

async function prepare(origin) {
  const base = origin + '/api/v1/';
  const login = await fetch(base + 'auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@willowcreek.vet', password: 'demo1234' }),
  });
  assert.equal(login.status, 200, 'demo staff login');
  const { user: loginUser } = await login.json();
  const session = login.headers.get('set-cookie').split(';')[0];
  const separator = session.indexOf('=');
  const cookie = { name: session.slice(0, separator), value: session.slice(separator + 1) };
  const request = async (path, body) => {
    const res = await fetch(base + path, {
      headers: { cookie: session, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const value = await res.json();
    assert.ok(res.ok, path + ': ' + (value?.message ?? res.status));
    return value;
  };
  const clinic = await request('clinic');
  const date = offset => new Date(Date.parse(clinic.today) + offset * 86400_000).toISOString().slice(0, 10);
  const calendarDate = date(1), bookingDate = date(2);
  const [today, calendar, catalog] = await Promise.all([
    request('appointments?date=' + clinic.today), request('appointments?date=' + calendarDate), request('catalog'),
  ]);
  assert.equal(clinic.doctors.length, 15, 'fixture doctor count');
  assert.equal(calendar.length, 120, 'fixture calendar appointment count');
  assert.equal(new Set(calendar.map(row => row.provider_id)).size, 15);
  const maple = today.find(row => row.patient === 'Maple');
  const doctor = clinic.doctors.find(row => row.name === 'Dr. Maya Chen').id;
  const scenarios = today.filter(row => row.reason.startsWith('Benchmark workflow ')).sort((a, b) => a.reason.localeCompare(b.reason));
  const payments = scenarios.filter(row => row.status === 'ready_for_checkout');
  const arrivals = scenarios.filter(row => row.status === 'booked');
  assert.equal(payments.length, rounds);
  assert.equal(arrivals.length, rounds);
  const item = catalog.find(row => row.code === 'EXAM');
  for (const row of payments) {
    await request('appointments/' + row.id + '/charges', { item_id: item.id, level: 'standard', quantity: 1 });
  }
  const labs = 'patients/' + maple.patient_id + '/labs/orders';
  const order = await request(labs, {
    assigned_doctor_id: loginUser.id, destination_type: 'in_house', provider_name: 'In-House Analyzer',
    panel_code: 'CHEM10', panel_name: 'Chemistry 10',
  });
  await request(labs + '/' + order.id + '/results', {
    results: [{ analyte_code: 'GLU', analyte_name: 'Glucose', unit: 'mg/dL', ref_high: '120', value_numeric: '145' }],
  });
  return { cookie, request, maple, doctor, calendarDate, bookingDate, arrivals, payments };
}

export function summarize(samples) {
  assert.ok(samples.length && samples.every(value => Number.isFinite(value) && value >= 0), 'nonempty finite samples required');
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(0.50 * sorted.length) - 1],
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
    max: sorted.at(-1),
  };
}

async function measurePerformance(browser, fixture, iterations) {
  const results = [];
  const schedule = '[aria-label="Schedule date"]';
  for (const [name, budget, before, measure] of [
    ['Global search (HTTP and JSON)', 300, noSetup, async i => {
      const term = ['Maple', 'Bennett', '985141000000001'][i % 3];
      const result = await fixture.request('search?' + new URLSearchParams({ q: term }));
      assert.ok(result.pets.some(row => row.id === fixture.maple.patient_id));
    }],
    ['Page load (cold workspace to rendered overview)', 1500, noSetup, async () => {
      await browser.navigate();
      await browser.wait('overview and bootstrap data', () => {
        const assets = performance.getEntriesByType('resource');
        const bootstrap = ['branding', 'auth/me', 'clinic', 'clinic-settings', 'appointments', 'reports/daily'];
        return bootstrap.every(path => assets.some(entry => new URL(entry.name).pathname === '/api/v1/' + path &&
          entry.responseEnd > 0 && entry.responseStatus === 200)) &&
          !!document.querySelector('.welcome h1') && !!document.querySelector('main tbody tr') &&
          !!document.querySelector('.dashboard-metrics strong:not(.dashboard-unavailable)');
      });
    }],
    ['Calendar (15 providers / 120 appointments to rendered grid)', 1000, async () => {
      await browser.navigate('#schedule');
      await ready(browser, schedule);
      await browser.click('button.pill', 'Doctors (DVM)');
      await browser.click('button.pill', 'Day (Providers)');
      await ready(browser, calendarHeading);
    }, async () => {
      await browser.input(schedule, fixture.calendarDate);
      await browser.wait('15 provider columns and 120 cards', selector => document.querySelectorAll(selector).length === 15 &&
        document.querySelectorAll(selector + ' article').length === 120, calendarHeading);
    }],
  ]) {
    const samples = [];
    for (let i = 0; i <= iterations; i++) {
      await before();
      const start = performance.now();
      try { await measure(i); }
      catch (error) { throw new Error(name + ': ' + error.message, { cause: error }); }
      if (i) samples.push(performance.now() - start);
    }
    const stats = summarize(samples);
    results.push({ name, samples: samples.length, ...stats, budget, pass: stats.p95 < budget });
  }
  return results;
}

async function measureWorkflows(b, f) {
  const card = id => 'article[data-appointment-id="' + id + '"]';
  const fromBoard = ['#board', board];
  const fromChart = ['#chart/' + f.maple.patient_id, chart];
  const fromOverview = ['', '.welcome h1'];
  const fromCheckout = i => ['#checkout/' + f.payments[i].id, 'label.method select'];
  const openPalette = () => b.click('.palette-trigger');
  const chartTabs = '[aria-label="Chart sections"] button';
  const results = [];
  for (const { name, source, run } of [
    { name: 'Check in patient', source: () => fromBoard, run: async i => {
      const selector = card(f.arrivals[i].id);
      await b.click(selector + ' button', 'Check in');
      await b.wait('committed check-in shown in the correct lane', selector => {
        const appointment = document.querySelector('[data-lane="checked_in"] ' + selector);
        return appointment && !appointment.querySelector('.board-status [role="status"]');
      }, selector);
    } },
    { name: 'Open patient chart', source: () => fromBoard, run: async () => {
      await b.click(card(f.maple.id) + ' .board-patient-link');
      await ready(b, '.history-sheet .history-entry');
    } },
    { name: 'Search for a patient', source: () => fromOverview, run: async () => {
      await openPalette();
      await b.input('input[role="combobox"]', 'Maple');
      await b.wait('patient result', () => [...document.querySelectorAll('[role="option"] strong')]
        .some(el => el.textContent === 'Maple'));
    } },
    { name: 'Book appointment', source: () => fromOverview, run: async i => {
      await b.click('.welcome button', 'Book appointment');
      await b.input('dialog input[placeholder="Name, phone or microchip"]', 'Olivia Bennett');
      await b.input('dialog form > .form-grid:first-of-type > label:nth-child(1) select', f.maple.client_id);
      await b.input('dialog form > .form-grid:first-of-type > label:nth-child(2) select', f.maple.patient_id);
      await b.input('dialog select[name="type_id"]', 'wellness');
      await b.input('dialog select[name="provider_id"]', f.doctor);
      await b.input('dialog input[name="date"]', f.bookingDate);
      await b.input('dialog input[name="time"]', ['15:30', '16:15', '17:00'][i]);
      const reason = 'Benchmark booking ' + i;
      await b.input('dialog textarea[name="reason"]', reason);
      await b.click('dialog button.primary', 'Book appointment');
      await b.wait('appointment saved and displayed', date => !document.querySelector('dialog[open]') &&
        document.querySelector('main tbody')?.textContent.includes('Maple') &&
        document.querySelector('[aria-label="Schedule date"]')?.value === date, f.bookingDate);
      assert.ok((await f.request('appointments?date=' + f.bookingDate)).some(row => row.reason === reason));
    } },
    { name: 'Open SOAP note', source: () => fromBoard, run: async () => {
      await b.click(card(f.maple.id) + ' a[href^="#visit/"]');
      await ready(b, note);
    } },
    { name: 'Add a clinical lab order', source: () => fromChart, run: async i => {
      const text = 'Benchmark order ' + i;
      await b.click(chartTabs, 'Labs');
      await b.click('button', 'New lab order');
      await b.input('dialog select[name="assigned_doctor_id"]', f.doctor);
      await b.input('dialog textarea[name="notes"]', text);
      await b.click('dialog button.primary', 'Create order');
      await b.wait('created lab order', text => !!document.querySelector('.chart-items')?.textContent.includes(text), text);
    } },
    { name: 'Open visit invoice', source: () => fromBoard, run: async i => {
      await b.click(card(f.payments[i].id) + ' a[href^="#checkout/"]');
      await b.wait('invoice line items', () => !!document.querySelector('.invoice-total strong'));
    } },
    { name: 'Record payment', source: fromCheckout, run: async () => {
      await b.click('button.primary', 'Record payment');
      await b.click('dialog button.primary', 'Record payment anyway');
      await b.wait('paid receipt', () => [...document.querySelectorAll('.note-state')].some(el => el.textContent === 'Paid') &&
        !!document.querySelector('.receipt-brand h2'));
    } },
    { name: 'View returned lab results', source: () => fromOverview, run: async () => {
      await b.click(nav + ' a[href="#labs"]');
      await b.wait('returned glucose result', () => !!document.querySelector('.lab-results')?.textContent.includes('Glucose'));
    } },
    { name: 'View wall board', source: () => fromOverview, run: async () => {
      await b.click(nav + ' a[href="#board"]');
      await b.click('a[href="#wall"]');
      await ready(b, '.wall-lanes article');
    } },
  ]) {
    const samples = [], clickCounts = [];
    for (let i = 0; i < rounds; i++) {
      const [route, selector] = source(i);
      await b.navigate(route);
      await ready(b, selector);
      const start = performance.now(), count = b.count();
      try { await run(i); }
      catch (error) {
        const alerts = await b.evaluate(() => [...document.querySelectorAll('[role="alert"]')].map(el => el.textContent));
        throw new Error(name + ': ' + error.message + (alerts.length ? ' (' + alerts.join('; ') + ')' : ''), { cause: error });
      }
      samples.push(performance.now() - start);
      clickCounts.push(b.count() - count);
    }
    const clicks = Math.max(...clickCounts), budget = 3;
    const [route] = source(0);
    const startPage = route.slice(1).split('/')[0] || 'overview';
    results.push({ name, startPage, samples: rounds, clicks, clickCounts, budget, ...summarize(samples), pass: clicks <= budget });
  }
  return results;
}

export function runBenchmarks({ port = 0, iterations = 20 } = {}) {
  assert.ok(Number.isInteger(iterations) && iterations >= 5, 'benchmark requires at least 5 performance samples');
  assert.ok(Number.isInteger(port) && port >= 0 && port <= 65535, 'TEST_PORT must be between 0 and 65535');
  return withFixture(port, async origin => {
    const fixture = await prepare(origin);
    return withBrowser(origin, async browser => {
      assert.ok((await browser.cookie(fixture.cookie)).success, 'browser staff session');
      return { performance: await measurePerformance(browser, fixture, iterations), workflows: await measureWorkflows(browser, fixture) };
    });
  });
}

export function markdown({ performance: perf, workflows }) {
  const ms = n => n.toFixed(1);
  const status = row => row.pass ? 'PASS' : 'FAIL';
  return [
    '### NF-2 performance (milliseconds, nearest-rank percentiles)',
    '| Scenario | Samples | p50 | p95 | Max | p95 budget | Result |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...perf.map(row => `| ${row.name} | ${row.samples} | ${ms(row.p50)} | ${ms(row.p95)} | ${ms(row.max)} | < ${row.budget} | ${status(row)} |`),
    '',
    '### UX-10 workflow clicks and scripted time on task (milliseconds)',
    '| Workflow | Start page | Runs | Max clicks | Click budget | p50 time | p95 time | Max time | Result |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...workflows.map(row => `| ${row.name} | ${row.startPage} | ${row.samples} | ${row.clicks} | ≤ ${row.budget} | ${ms(row.p50)} | ${ms(row.p95)} | ${ms(row.max)} | ${status(row)} |`),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runBenchmarks({ port: Number(process.env.TEST_PORT ?? 0) });
    console.log(markdown(result));
    if ([...result.performance, ...result.workflows].some(row => !row.pass)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
