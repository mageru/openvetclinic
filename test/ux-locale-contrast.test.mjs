import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { createServer } from 'vite';
import { contrastRatio, THEME_PRESETS, validateBrandingContrast } from '../dist/shared/branding.js';
import { formatWeight, kgToLb, lbToKg, parseWeightInUnit } from '../dist/shared/weight.js';

const localized = { locale: 'en-GB', currency: 'GBP', time_zone: 'Europe/London',
  date_format: 'DMY', time_format: '24h', weight_unit: 'lb' };

test('contrast, locale and weight display helpers', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { formatDay, formatTime, money } = await vite.ssrLoadModule('/web/api.ts');
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1);
  for (const preset of Object.values(THEME_PRESETS)) assert.ok(validateBrandingContrast(preset).every(pair => pair.passes));
  assert.equal(lbToKg(1), 0.45359237);
  assert.equal(kgToLb(lbToKg(13)), 13);
  assert.equal(parseWeightInUnit('22,046', 'lb'), 10);
  assert.equal(parseWeightInUnit('5.125', 'kg'), 5.125);
  for (const raw of ['', 'invalid', '0', '99999', '1.0001']) assert.equal(parseWeightInUnit(raw, 'lb'), null);
  assert.equal(formatWeight(5, 'lb', 'de-DE'), '11,023 lb (5 kg)');
  assert.equal(formatWeight(5, 'kg'), '5 kg (11.023 lb)');
  assert.equal(formatDay('2026-07-23', localized), 'Thursday, 23/07/2026');
  assert.equal(formatDay('2026-07-23', { ...localized, date_format: 'YMD', time_zone: 'America/Chicago' }), 'Thursday, 2026/07/23');
  assert.equal(formatTime('2026-07-23T18:30:00Z', localized), '19:30');
  assert.equal(money(12345, localized.currency, localized.locale), '£123.45');
});

test('parked tasks are separated by account and support empty storage and write failures', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { readParkedTasks, saveParkedTasks } = await vite.ssrLoadModule('/web/drafts.ts');
  const entries = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const task = { id: 'first', route: 'checkout/visit', label: 'Checkout · Maple', parkedAt: '2026-07-23T18:30:00Z' };
  assert.deepEqual(readParkedTasks('first'), []);
  assert.equal(saveParkedTasks('first', [task]), true);
  assert.deepEqual(readParkedTasks('first'), [task]);
  assert.deepEqual(readParkedTasks('second'), []);
  assert.equal(saveParkedTasks('first', []), true);
  assert.deepEqual(readParkedTasks('first'), []);
  t.mock.method(globalThis.localStorage, 'setItem', () => { throw new Error('Storage quota exceeded'); });
  assert.equal(saveParkedTasks('first', [task]), false);
  assert.deepEqual(readParkedTasks('first'), []);
});

test('checkout tenders and estimate lines stay scoped to the account and appointment', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { clearUserDrafts, estimateDraftKey, hasUserDrafts, invoiceDraftKey, readDraft, writeDraft } = await vite.ssrLoadModule('/web/drafts.ts');
  const storage = {
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; },
    removeItem(key) { delete this[key]; },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  });
  const estimate = { version: 0, lines: [{ key: 1, item_id: 'item', low_quantity: 1, high_quantity: 2 }], level: 'standard', expiry: '2026-07-23' };
  const checkout = { lines: [], method: 'cash', payments: [{ id: 1, method: 'cash', amount: '7.25' }] };
  const estimateKey = estimateDraftKey('first', 'visit');
  const checkoutKey = invoiceDraftKey('first', 'visit');
  assert.equal(readDraft(estimateKey), undefined);
  assert.equal(hasUserDrafts('first'), false);
  assert.equal(writeDraft(estimateKey, estimate), true);
  assert.equal(writeDraft(checkoutKey, checkout), true);
  assert.deepEqual(readDraft(estimateKey), estimate);
  assert.deepEqual(readDraft(checkoutKey), checkout);
  assert.equal(readDraft(invoiceDraftKey('second', 'visit')), undefined);
  assert.equal(readDraft(estimateDraftKey('first', 'other')), undefined);
  assert.equal(hasUserDrafts('first'), true);
  assert.equal(hasUserDrafts('second'), false);
  clearUserDrafts('first');
  assert.equal(readDraft(estimateKey), undefined);
  assert.equal(readDraft(checkoutKey), undefined);
  t.mock.method(storage, 'setItem', () => { throw new Error('Storage quota exceeded'); });
  assert.equal(writeDraft(estimateKey, estimate), false);
});

test('an estimate revision link takes precedence over a local draft until editing is requested', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { estimateDraftState } = await vite.ssrLoadModule('/web/billing.tsx');
  assert.equal(estimateDraftState(2, 2, 1, false), 'linked');
  assert.equal(estimateDraftState(2, 2, 1, true), 'edit');
  assert.equal(estimateDraftState(2, 2, undefined, false), 'edit');
  assert.equal(estimateDraftState(undefined, 2, 1, false), 'none');
  assert.equal(estimateDraftState(0, 0, undefined, false), 'edit');
  assert.equal(estimateDraftState(1, 2, undefined, false), 'outdated');
  assert.equal(estimateDraftState(1, 2, 1, true), 'outdated');
  assert.equal(estimateDraftState(undefined, 2, undefined, false), 'none');
});

test('park and undo shortcut letters match macOS Option keys and ordinary keyboard input', async t => {
  const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false } });
  t.after(() => vite.close());
  const { matchesLetter } = await vite.ssrLoadModule('/web/shortcuts.ts');
  assert.equal(matchesLetter({ key: 'π', code: 'KeyP' }, 'p'), true);
  assert.equal(matchesLetter({ key: 'Ω', code: 'KeyZ' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'P', code: '' }, 'p'), true);
  assert.equal(matchesLetter({ key: 'z', code: '' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'y', code: 'KeyZ' }, 'z'), false);
  assert.equal(matchesLetter({ key: 'z', code: 'KeyY' }, 'z'), true);
  assert.equal(matchesLetter({ key: 'π', code: 'KeyP' }, 'z'), false);
  assert.equal(matchesLetter({ key: '', code: '' }, 'p'), false);
});

test('clinic branding, location preferences and reversible board moves via HTTP', { timeout: 50000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const dbName = 'ovc_ux_locale_' + randomBytes(8).toString('hex');
  const adminDb = new pg.Client({ connectionString: url.href });
  await adminDb.connect();
  let server;
  try {
    await adminDb.query('CREATE DATABASE ' + dbName);
    url.pathname = '/' + dbName;
    const port = String(Number(process.env.TEST_PORT ?? 3001) + 94);
    const env = { ...process.env, DATABASE_URL: url.href, PORT: port, HOST: '127.0.0.1' };
    execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    server.stdout.on('data', chunk => { logs += chunk; });
    server.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; !logs.includes('Nest application successfully started') && i < 200 && server.exitCode === null; i++) await delay(50);
    assert.match(logs, /Nest application successfully started/);

    const base = 'http://127.0.0.1:' + port + '/api/v1/';
    async function call(path, status = 200, method = 'GET', body, cookie) {
      const response = await fetch(base + path, { method,
        headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
      return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    const login = email => call('auth/login', 200, 'POST', { email, password: 'demo1234' });
    const { cookie: admin } = await login('admin@willowcreek.vet');
    const { cookie: frontDesk } = await login('avery@willowcreek.vet');
    await t.test('rejects low contrast and accepts each preset and a valid custom theme', async () => {
      const { result: branding } = await call('branding');
      const { result: failure } = await call('branding', 400, 'PUT',
        { ...branding, theme_preset: 'custom', primary_color: '#ffffff', accent_color: branding.sidebar_color }, admin);
      assert.match(failure.message, /Sidebar accent.*1\.000:1.*White button text.*1\.000:1.*4\.5:1/);
      assert.deepEqual((await call('branding')).result, branding);
      for (const [id, { label, ...palette }] of Object.entries(THEME_PRESETS)) {
        assert.equal((await call('branding', 200, 'PUT', { ...branding, ...palette, theme_preset: id }, admin)).result.theme_preset, id);
      }
      assert.equal((await call('branding', 200, 'PUT', { ...branding, theme_preset: 'custom', primary_color: '#273568' }, admin)).result.theme_preset, 'custom');
    });
    await t.test('guards, validates, saves, audits and exposes location preferences', async () => {
      const endpoint = 'clinic/localization';
      const original = (await call(endpoint, 200, 'GET', undefined, admin)).result;
      assert.equal(original.weight_unit, 'kg');
      assert.equal(original.locale, 'en-US');
      await call(endpoint, 401);
      await call(endpoint, 403, 'GET', undefined, frontDesk);
      await call(endpoint, 403, 'PUT', localized, frontDesk);
      for (const bad of [{ locale: 'not_a_locale' }, { currency: 'JPY' }, { time_zone: 'Moon/Base' }, { weight_unit: 'st' },
        { date_format: 'YM' }, { time_format: 'hourly' }]) {
        await call(endpoint, 400, 'PUT', { ...localized, ...bad }, admin);
      }
      const { result: rejected } = await call(endpoint, 400, 'PUT', localized, admin);
      assert.match(rejected.message, /Clinic currency cannot be changed once billing records exist/);
      assert.deepEqual((await call(endpoint, 200, 'GET', undefined, admin)).result, original);
      const updated = { ...localized, currency: original.currency };
      try {
        assert.deepEqual((await call(endpoint, 200, 'PUT', updated, admin)).result, updated);
        assert.deepEqual((await call(endpoint, 200, 'GET', undefined, admin)).result, updated);
        const { result: clinic } = await call('clinic', 200, 'GET', undefined, frontDesk);
        for (const [key, value] of Object.entries(updated)) assert.equal(clinic[key], value);
        const db = new pg.Client({ connectionString: url.href });
        await db.connect();
        try {
          const { rows: [event] } = await db.query("SELECT metadata FROM audit.event WHERE action='clinic.localization_updated'");
          assert.deepEqual(event.metadata, updated);
        } finally { await db.end(); }
      } finally { await call(endpoint, 200, 'PUT', original, admin); }
    });
    await t.test('reverts only a current move by its actor and preserves the clinical visit', async () => {
      const { result: { today } } = await call('clinic', 200, 'GET', undefined, admin);
      const { result: appointments } = await call('appointments?date=' + today, 200, 'GET', undefined, admin);
      const original = appointments.find(row => row.status === 'checked_in');
      assert.ok(original?.has_visit);
      const status = `appointments/${original.id}/status`;
      const undo = status + '/undo';
      await call(undo, 400, 'POST', {}, admin);
      await call(undo, 409, 'POST', { version: original.version }, admin);
      const { result: moved } = await call(status, 200, 'POST', { version: original.version, status: 'in_room' }, admin);
      await call(undo, 409, 'POST', { version: moved.version }, frontDesk);
      await call(undo, 409, 'POST', { version: original.version }, admin);
      const { result: restored } = await call(undo, 200, 'POST', { version: moved.version }, admin);
      assert.equal(restored.status, 'checked_in');
      assert.equal(restored.version, moved.version + 1);
      const { result: loaded } = await call(`appointments/${original.id}`, 200, 'GET', undefined, admin);
      assert.equal(loaded.has_visit, true);
      assert.equal(loaded.status, original.status);
      await call(undo, 409, 'POST', { version: restored.version }, admin);
    });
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
