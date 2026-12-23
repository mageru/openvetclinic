import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';

class MemoryStorage {
  #data = new Map();
  get length() { return this.#data.size; }
  key(index) { return [...this.#data.keys()][index] ?? null; }
  getItem(key) { return this.#data.get(key) ?? null; }
  setItem(key, value) { this.#data.set(key, value); }
  removeItem(key) { this.#data.delete(key); }
}

test('offline reads and check-ins persist within their staff scope and recover safely', async t => {
  const vite = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  });
  try {
    const { ApiError, ApiNetworkError } = await vite.ssrLoadModule('/web/api.ts');
    const {
      canResumeOffline, clearOfflineReads, displayedAppointment, flushOfflineCheckInQueue, listQueuedCheckIns, offlineSession,
      queueOfflineCheckIn, readOfflineSnapshot, rememberStaffSession, saveOfflineSnapshot, sendCheckIn, staffScope,
      signedOutLocally, signOutOffline, resumeStaffSession,
      completePendingStaffLogout, hasQueuedCheckIns, markPendingStaffLogout, pendingStaffLogout, pendingStaffLogoutKey,
    } = await vite.ssrLoadModule('/web/offline.ts');
    const user = { id: 'alex', tenant_id: 'tenant', location_id: 'clinic', permissions: ['clinical.read'] };
    const scope = staffScope(user);
    const otherScope = staffScope({ ...user, id: 'jamie' });
    const item = (id, version = 2) => ({ id, version, acknowledgeFuture: false });
    const queuedAt = '2026-01-01T12:00:00.000Z';
    const queuedItem = (id, version = 2) => ({ ...item(id, version), queuedAt });
    const queue = (storage, scope, request) => queueOfflineCheckIn(storage, scope, request, queuedAt);

    await t.test('sign-out asks about unsynced check-ins even without unsaved drafts', async () => {
      const { confirmSignOut } = await vite.ssrLoadModule('/web/drafts.ts');
      Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true });
      const prompts = [];
      globalThis.window = { confirm: message => { prompts.push(message); return false; } };
      try {
        queue(localStorage, otherScope, item('other'));
        assert.equal(confirmSignOut(user.id, hasQueuedCheckIns(scope)), true);
        assert.deepEqual(prompts, []);
        queue(localStorage, scope, item('one'));
        assert.equal(confirmSignOut(user.id, hasQueuedCheckIns(scope)), false);
        assert.match(prompts[0], /discard unsynced check-ins/);
        assert.equal(listQueuedCheckIns(localStorage, scope).length, 1);
      } finally {
        delete globalThis.localStorage;
        delete globalThis.window;
      }
    });

    await t.test('a valid session can read its snapshots, including an empty schedule; logout and expiry remove them', sub => {
      sub.mock.method(globalThis, 'fetch', () => { throw new Error('No network read expected'); });
      Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true });
      try {
        const session = { expires_at: new Date(Date.now() + 60_000).toISOString(), idle_timeout_seconds: 10 };
        assert.equal(offlineSession(), undefined);
        rememberStaffSession({ user, session });
        saveOfflineSnapshot(scope, 'appointments?date=2026-12-22', []);
        assert.deepEqual(readOfflineSnapshot(scope, 'appointments?date=2026-12-22'), []);
        assert.equal(readOfflineSnapshot(otherScope, 'appointments?date=2026-12-22'), undefined);
        assert.equal(readOfflineSnapshot(scope, 'board'), undefined);
        clearOfflineReads(scope);
        rememberStaffSession({ user, session });
        assert.equal(readOfflineSnapshot(scope, 'appointments?date=2026-12-22'), undefined);
        saveOfflineSnapshot(scope, 'board', [{ id: 'one' }]);
        assert.equal(offlineSession(Date.now() + 15_000), undefined);
        assert.equal(sessionStorage.length, 0);
      } finally { delete globalThis.sessionStorage; }
    });

    await t.test('parked tasks can resume offline only when their view has a snapshot', () => {
      Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true });
      try {
        const staff = { ...user, permissions: ['clinical.read', 'appointments.read'] };
        const session = { expires_at: new Date(Date.now() + 60_000).toISOString(), idle_timeout_seconds: 10 };
        rememberStaffSession({ user: staff, session });
        const schedule = { route: 'schedule', schedule: { day: '2026-12-22', view: 'list' } };
        const canResume = task => canResumeOffline(staff, task, '2026-12-23', 'week');
        assert.equal(canResume(schedule), false);
        saveOfflineSnapshot(scope, 'clinic', { today: '2026-12-22' });
        assert.equal(canResume(schedule), false);
        saveOfflineSnapshot(scope, 'appointments?date=2026-12-22', []);
        assert.equal(canResume(schedule), true);
        assert.equal(canResume({ route: 'schedule' }), false);
        assert.equal(canResume({ route: 'overview' }), true);
        assert.equal(canResume({ route: 'checkout/visit' }), false);
        assert.equal(canResume({ route: 'chart/patient/summary' }), false);
        saveOfflineSnapshot(scope, 'patients/patient/chart', {});
        assert.equal(canResume({ route: 'chart/patient/summary' }), true);
        assert.equal(canResume({ route: 'chart/patient/timeline' }), false);
      } finally { delete globalThis.sessionStorage; }
    });

    await t.test('offline sign-out clears the session, snapshots and only the signed-out staff queue', async () => {
      for (const key of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(globalThis, key, { value: new MemoryStorage(), configurable: true });
      }
      try {
        const session = { expires_at: new Date(Date.now() + 60_000).toISOString(), idle_timeout_seconds: 10 };
        rememberStaffSession({ user, session });
        saveOfflineSnapshot(scope, 'board', []);
        queueOfflineCheckIn(localStorage, scope, item('one'));
        queueOfflineCheckIn(localStorage, otherScope, item('other'));
        let fail;
        const flushing = flushOfflineCheckInQueue(localStorage, scope, {
          send: () => new Promise((_, reject) => { fail = reject; }),
          active: () => true, confirmed: () => assert.fail('unexpected confirmation'),
        });
        signOutOffline(scope);
        fail(new ApiError('Appointment changed.', 409));
        await flushing;
        assert.equal(signedOutLocally(), true);
        assert.equal(offlineSession(), undefined);
        assert.equal(readOfflineSnapshot(scope, 'board'), undefined);
        assert.deepEqual(listQueuedCheckIns(localStorage, scope), []);
        assert.equal(listQueuedCheckIns(localStorage, otherScope).length, 1);
        resumeStaffSession();
        assert.equal(signedOutLocally(), false);
      } finally {
        delete globalThis.localStorage;
        delete globalThis.sessionStorage;
      }
    });

    await t.test('pending staff logout is shared across tabs and clears only after the server session is gone', async sub => {
      Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true });
      let status = 503;
      const fetch = sub.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, '/api/v1/auth/logout');
        assert.equal(options.method, 'POST');
        return Response.json({}, { status });
      });
      try {
        assert.equal(pendingStaffLogout(), false);
        await completePendingStaffLogout();
        markPendingStaffLogout();
        assert.ok(localStorage.getItem(pendingStaffLogoutKey));
        await assert.rejects(completePendingStaffLogout(), { status: 503 });
        assert.equal(pendingStaffLogout(), true);
        status = 200;
        await Promise.all([completePendingStaffLogout(), completePendingStaffLogout()]);
        assert.equal(pendingStaffLogout(), false);
        assert.equal(fetch.mock.callCount(), 2);
        markPendingStaffLogout();
        status = 401;
        await completePendingStaffLogout();
        assert.equal(pendingStaffLogout(), false);
      } finally { delete globalThis.localStorage; }
    });

    await t.test('passive permission refresh purges charts without extending offline access or clearing the schedule', () => {
      Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true });
      try {
        const session = { expires_at: new Date(Date.now() + 60_000).toISOString(), idle_timeout_seconds: 10 };
        const path = 'patients/maple/chart';
        rememberStaffSession({ user, session });
        saveOfflineSnapshot(scope, path, { name: 'Maple' });
        saveOfflineSnapshot(scope, 'board', []);
        const { validUntil } = offlineSession();
        rememberStaffSession({ user: { ...user, permissions: [] }, session }, true);
        assert.deepEqual(offlineSession().user.permissions, []);
        assert.equal(offlineSession().validUntil, validUntil);
        assert.deepEqual(readOfflineSnapshot(scope, 'board'), []);
        assert.equal(readOfflineSnapshot(scope, path), undefined);
        saveOfflineSnapshot(scope, path, { name: 'Maple' });
        rememberStaffSession({ user, session }, true);
        assert.equal(readOfflineSnapshot(scope, path), undefined);
      } finally { delete globalThis.sessionStorage; }
    });

    await t.test('queue deduplicates without overwriting the acknowledged version, and only reads the signed-in staff scope', () => {
      const storage = new MemoryStorage();
      assert.deepEqual(listQueuedCheckIns(storage, scope), []);
      queue(storage, scope, item('one'));
      queueOfflineCheckIn(storage, scope, item('one', 8), '2026-01-01T13:00:00.000Z');
      queue(storage, otherScope, item('one', 9));
      assert.deepEqual(listQueuedCheckIns(storage, scope), [queuedItem('one')]);
      assert.deepEqual(listQueuedCheckIns(storage, otherScope), [queuedItem('one', 9)]);
      assert.deepEqual(displayedAppointment({ ...item('one'), status: 'booked', has_visit: false }, { phase: 'queued' }),
        { ...item('one'), status: 'checked_in', has_visit: false });
    });

    await t.test('flush leaves conflicts visible, continues with other appointments, and stops on network loss', async () => {
      const storage = new MemoryStorage();
      for (const id of ['stale', 'synced', 'disconnected', 'untouched']) queue(storage, scope, item(id));
      queue(storage, otherScope, item('other'));
      const completed = [];
      await assert.rejects(flushOfflineCheckInQueue(storage, scope, {
        active: () => true,
        confirmed: result => completed.push(result.id),
        send: async ({ id }) => {
          if (id === 'stale') throw new ApiError('Appointment changed.', 409);
          if (id === 'disconnected') throw new ApiNetworkError('offline');
          assert.equal(id, 'synced');
          return { id, status: 'checked_in', version: 3 };
        },
      }), ApiNetworkError);
      assert.deepEqual(completed, ['synced']);
      assert.deepEqual(listQueuedCheckIns(storage, scope), [
        { ...queuedItem('stale'), error: 'Appointment changed.' }, queuedItem('disconnected'), queuedItem('untouched'),
      ]);
      assert.deepEqual(listQueuedCheckIns(storage, otherScope), [queuedItem('other')]);
    });

    await t.test('replay sends the original arrival time even after a retry', async sub => {
      const storage = new MemoryStorage();
      queue(storage, scope, item('one'));
      const results = [];
      sub.mock.method(globalThis, 'fetch', async (_, { body }) => {
        assert.equal(JSON.parse(body).arrived_at, queuedAt);
        return Response.json({ id: 'one', status: 'checked_in', version: 3 });
      });
      await flushOfflineCheckInQueue(storage, scope, {
        active: () => true, send: request => sendCheckIn(user, request), confirmed: result => results.push(result),
      });
      assert.equal(results.length, 1);
      assert.deepEqual(listQueuedCheckIns(storage, scope), []);
    });

    await t.test('replay recognizes a previously created visit but does not silently discard a stale booking', async sub => {
      let hasVisit = true;
      const fetch = sub.mock.method(globalThis, 'fetch', async (path, options) => {
        assert.equal(options.headers['X-OVC-Expected-Staff'], user.id);
        if (path.endsWith('/status')) {
          assert.equal(JSON.parse(options.body).version, 2);
          return Response.json({ message: 'Appointment changed.' }, { status: 409 });
        }
        return Response.json({ id: 'one', status: hasVisit ? 'with_doctor' : 'confirmed', version: 3, has_visit: hasVisit });
      });
      assert.equal((await sendCheckIn(user, item('one'))).status, 'with_doctor');
      hasVisit = false;
      await assert.rejects(sendCheckIn(user, item('one')), { status: 409 });
      assert.equal(fetch.mock.callCount(), 4);
    });

    await t.test('cancelled and no-show appointments stay queued as conflicts even if a visit exists', async sub => {
      const storage = new MemoryStorage();
      queue(storage, scope, item('cancelled'));
      queue(storage, scope, item('no-show'));
      sub.mock.method(globalThis, 'fetch', async path => {
        if (path.endsWith('/status')) return Response.json({ message: 'Appointment changed.' }, { status: 409 });
        const id = path.split('/').at(-1);
        return Response.json({ id, status: id === 'cancelled' ? 'cancelled' : 'no_show', version: 3, has_visit: true });
      });
      await flushOfflineCheckInQueue(storage, scope, {
        send: request => sendCheckIn(user, request), active: () => true,
        confirmed: () => assert.fail('terminal appointment must not be confirmed'),
      });
      assert.deepEqual(listQueuedCheckIns(storage, scope), [
        { ...queuedItem('cancelled'), error: 'This appointment was cancelled. The queued check-in was not applied.' },
        { ...queuedItem('no-show'), error: 'This appointment was marked as a no-show. The queued check-in was not applied.' },
      ]);
    });
  } finally {
    await vite.close();
  }
});
