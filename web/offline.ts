import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, ApiNetworkError, can, errorText } from './api.js';
import type { Appointment, AuthUser, Clinic, SessionInfo } from './api.js';
import type { ParkedTask } from './drafts.js';
import { appointmentQuery, type ScheduleView } from './schedule-calendar.js';

type OfflineSession = { user: AuthUser; validUntil: number };
export type StaffSession = { user: AuthUser; session: SessionInfo };
type CheckInResult = Pick<Appointment, 'id' | 'status' | 'version'>;
type CheckInRequest = { id: string; version: number; acknowledgeFuture: boolean; queuedAt?: string };
type QueuedCheckIn = CheckInRequest & { error?: string };
type CheckInState =
  | { phase: 'sending' | 'queued' }
  | { phase: 'confirmed'; result: CheckInResult };

export const staffScope = (user: AuthUser) => [user.tenant_id, user.location_id, user.id].join(':');
const sessionKey = 'ovc:offline:session';
const localSignOutKey = 'ovc:offline:signed-out';
const snapshotPrefix = (scope: string) => 'ovc:offline:read:' + scope + ':';
const queuePrefix = (scope: string) => 'ovc:offline:check-in:' + scope + ':';
export const offlineLogoutKey = (scope: string) => 'ovc:offline:logout:' + scope;
export const offlineAccountKey = 'ovc:offline:account';
export const pendingStaffLogoutKey = 'ovc:offline:pending-logout';
let pendingLogoutInMemory: string | undefined;
let pendingLogoutRequest: Promise<void> | undefined;

function read<T>(storage: Storage, key: string): T | undefined {
  try { return JSON.parse(storage.getItem(key) ?? 'null') ?? undefined; } catch { return undefined; }
}

export function offlineSession(now = Date.now()): OfflineSession | undefined {
  try {
    const cached = read<OfflineSession>(sessionStorage, sessionKey);
    if (cached?.validUntil && cached.validUntil > now) return cached;
    if (cached) clearOfflineReads(staffScope(cached.user));
  } catch { /* Browser storage may be unavailable. */ }
}

export function rememberStaffSession({ user, session }: StaffSession, passive = false) {
  try {
    const current = read<OfflineSession>(sessionStorage, sessionKey);
    const scope = staffScope(user);
    if (user.mfa_required && !user.mfa_enabled) { clearOfflineReads(scope); return; }
    const sameAccount = current && staffScope(current.user) === scope;
    if (current && !sameAccount) clearOfflineReads(staffScope(current.user));
    if (!user.permissions.includes('clinical.read')) {
      const prefix = snapshotPrefix(scope);
      for (const key of storageKeys(sessionStorage, prefix)) {
        if (isPatientChart(key.slice(prefix.length))) sessionStorage.removeItem(key);
      }
    }
    if (passive && !sameAccount) return;
    const idleExpiry = passive && current ? current.validUntil : Date.now() + session.idle_timeout_seconds * 1000;
    const validUntil = Math.min(Date.parse(session.expires_at), idleExpiry);
    sessionStorage.setItem(sessionKey, JSON.stringify({ user, validUntil }));
  } catch { /* The live workspace works without browser storage. */ }
}

export function clearOfflineReads(scope?: string) {
  try {
    const current = read<OfflineSession>(sessionStorage, sessionKey);
    const owner = scope ?? (current && staffScope(current.user));
    if (!scope || (current && staffScope(current.user) === scope)) sessionStorage.removeItem(sessionKey);
    if (owner) {
      for (const key of storageKeys(sessionStorage, snapshotPrefix(owner))) sessionStorage.removeItem(key);
    }
  } catch { /* Browser storage may be unavailable. */ }
}

export function signedOutLocally() {
  try { return sessionStorage.getItem(localSignOutKey) !== null; }
  catch { return false; }
}

export function resumeStaffSession() {
  try { sessionStorage.removeItem(localSignOutKey); }
  catch { /* Browser storage may be unavailable. */ }
}

function readPendingStaffLogout() {
  try { return localStorage.getItem(pendingStaffLogoutKey) ?? pendingLogoutInMemory; }
  catch { return pendingLogoutInMemory; }
}

export function pendingStaffLogout() {
  return Boolean(readPendingStaffLogout());
}

export function markPendingStaffLogout() {
  const marker = crypto.getRandomValues(new Uint32Array(4)).join('-');
  try { localStorage.setItem(pendingStaffLogoutKey, marker); }
  catch { pendingLogoutInMemory = marker; }
}

export function completePendingStaffLogout(): Promise<void> {
  if (pendingLogoutRequest) return pendingLogoutRequest;
  const complete = async () => {
    const marker = readPendingStaffLogout();
    if (!marker) return;
    try { await api('auth/logout', 'POST', {}, { signal: AbortSignal.timeout(10_000) }); }
    catch (error) { if (!(error instanceof ApiError && error.status === 401)) throw error; }
    if (readPendingStaffLogout() !== marker) return;
    try { localStorage.removeItem(pendingStaffLogoutKey); }
    catch { /* Storage may have been unavailable when marking the logout. */ }
    pendingLogoutInMemory = undefined;
  };
  const run = async () => {
    if (navigator.locks) await navigator.locks.request(pendingStaffLogoutKey, complete);
    else await complete();
  };
  pendingLogoutRequest = run().finally(() => { pendingLogoutRequest = undefined; });
  return pendingLogoutRequest;
}

export function signOutOffline(scope?: string) {
  clearOfflineReads(scope);
  try { sessionStorage.setItem(localSignOutKey, '1'); }
  catch { /* Browser storage may be unavailable. */ }
  if (!scope) return;
  try {
    for (const key of storageKeys(localStorage, queuePrefix(scope))) localStorage.removeItem(key);
    localStorage.setItem(offlineLogoutKey(scope), String(Date.now()));
  } catch { /* Browser storage may be unavailable. */ }
}

function storageKeys(storage: Storage, prefix: string) {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter(key => key.startsWith(prefix));
}

const isPatientChart = (path: string) => /^patients\/[^/]+\/chart$/.test(path);

export function readOfflineSnapshot<T>(scope: string, path: string): T | undefined {
  try {
    if (!canUseCache(scope, path)) return;
    return read<{ value: T }>(sessionStorage, snapshotPrefix(scope) + path)?.value;
  } catch { return undefined; }
}

export function canResumeOffline(user: AuthUser, task: ParkedTask, scheduleDay: string, scheduleView: ScheduleView) {
  const scope = staffScope(user);
  const clinic = readOfflineSnapshot<Clinic>(scope, 'clinic');
  if (!clinic) return false;
  const [page, id, detail] = task.route.split('/', 3);
  if (page === 'chart') {
    return !!id && (!detail || detail === 'summary') && readOfflineSnapshot(scope, 'patients/' + id + '/chart') !== undefined;
  }
  if (!can(user, 'appointments.read')) return false;
  if (page === 'board') return readOfflineSnapshot(scope, 'board') !== undefined;
  if (page !== 'schedule' && page !== 'overview') return false;
  const path = page === 'schedule'
    ? appointmentQuery(task.schedule?.day ?? (scheduleDay || clinic.today), task.schedule?.view ?? scheduleView)
    : appointmentQuery(clinic.today, 'list');
  return readOfflineSnapshot(scope, path) !== undefined;
}

function canUseCache(scope: string, path: string) {
  const current = offlineSession();
  return current && staffScope(current.user) === scope && (!isPatientChart(path) || current.user.permissions.includes('clinical.read'));
}

export function saveOfflineSnapshot<T>(scope: string, path: string, value: T) {
  try {
    if (!canUseCache(scope, path)) return;
    const prefix = snapshotPrefix(scope);
    const key = prefix + path;
    const old = storageKeys(sessionStorage, prefix).filter(item => item !== key && item !== prefix + 'clinic')
      .map(item => ({ item, at: read<{ at: number }>(sessionStorage, item)?.at ?? 0 })).sort((a, b) => a.at - b.at);
    for (const { item } of old.slice(0, Math.max(0, old.length - 39))) sessionStorage.removeItem(item);
    sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), value }));
  } catch { /* A full or disabled cache does not prevent live reads. */ }
}

export function registerServiceWorker() {
  if ('serviceWorker' in navigator && document.querySelector('script[type="module"][src^="/assets/"]')) {
    void navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

export function listQueuedCheckIns(storage: Storage, scope: string): QueuedCheckIn[] {
  return storageKeys(storage, queuePrefix(scope))
    .flatMap(key => read<QueuedCheckIn>(storage, key) ?? []);
}

export function queueOfflineCheckIn(storage: Storage, scope: string, request: CheckInRequest, queuedAt = new Date().toISOString()) {
  const key = queuePrefix(scope) + request.id;
  if (!storage.getItem(key)) storage.setItem(key, JSON.stringify({ ...request, queuedAt }));
}

export async function flushOfflineCheckInQueue(storage: Storage, scope: string, options: {
  send(request: CheckInRequest): Promise<CheckInResult>;
  confirmed(result: CheckInResult): void;
  active(): boolean;
}) {
  for (const item of listQueuedCheckIns(storage, scope)) {
    if (!options.active()) return;
    const key = queuePrefix(scope) + item.id;
    if (item.error || !storage.getItem(key)) continue;
    try {
      const result = await options.send(item);
      storage.removeItem(key);
      options.confirmed(result);
    } catch (e) {
      if (e instanceof ApiError && [400, 403, 404, 409, 422].includes(e.status)) {
        if (options.active() && storage.getItem(key)) storage.setItem(key, JSON.stringify({ ...item, error: errorText(e) }));
      } else throw e;
    }
  }
}

export async function sendCheckIn(user: AuthUser, request: CheckInRequest): Promise<CheckInResult> {
  const path = 'appointments/' + request.id;
  try {
    return await api<CheckInResult>(path + '/status', 'POST', {
      status: 'checked_in', version: request.version, acknowledge_future: request.acknowledgeFuture, arrived_at: request.queuedAt,
    }, { expectedStaff: user.id });
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      const appointment = await api<Appointment>(path, 'GET', undefined, { passive: true, expectedStaff: user.id });
      if (appointment.status === 'cancelled' || appointment.status === 'no_show') {
        const disposition = appointment.status === 'cancelled' ? 'cancelled' : 'marked as a no-show';
        throw new ApiError('This appointment was ' + disposition + '. The queued check-in was not applied.', 409);
      }
      if (appointment.has_visit) return appointment;
    }
    throw e;
  }
}

const queueRead = (scope?: string): QueuedCheckIn[] => {
  try { return scope ? listQueuedCheckIns(localStorage, scope) : []; } catch { return []; }
};

export const hasQueuedCheckIns = (scope?: string) => queueRead(scope).length > 0;

export function useOfflineWorkspace(user: AuthUser | null | undefined, offline: boolean, refresh: () => void) {
  const scope = user && staffScope(user);
  const owner = useRef(scope);
  owner.current = scope;
  const [queue, setQueue] = useState<{ scope: string; items: QueuedCheckIn[] }>();
  const queued = queue && queue.scope === scope ? queue.items : [];
  const [changes, setChanges] = useState<Record<string, CheckInState>>({});
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState('');
  const flushing = useRef(false);
  const submitting = useRef(new Set<string>());
  const reload = useCallback(() => {
    setQueue(scope ? { scope, items: queueRead(scope) } : undefined);
  }, [scope]);

  useEffect(() => {
    reload(); setChanges({}); setSyncError('');
    const changed = (event: StorageEvent) => {
      if (scope && (!event.key || event.key.startsWith(queuePrefix(scope)))) reload();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [scope, reload]);

  function confirmed(result: CheckInResult) {
    if (owner.current === scope) {
      setChanges(current => ({ ...current, [result.id]: { phase: 'confirmed', result } }));
    }
  }

  async function sync() {
    if (!user || !scope || offline || flushing.current || !queueRead(scope).some(item => !item.error)) return;
    flushing.current = true;
    setSyncing(true); setSyncError('');
    const run = async () => {
      if (owner.current !== scope) return;
      const { user: authenticated } = await api<StaffSession>('auth/me', 'GET', undefined, { passive: true });
      if (staffScope(authenticated) !== scope) return;
      await flushOfflineCheckInQueue(localStorage, scope, {
        send: request => sendCheckIn(authenticated, request), confirmed,
        active: () => owner.current === scope,
      });
    };
    try {
      if (navigator.locks) await navigator.locks.request(queuePrefix(scope), run);
      else await run();
    } catch (e) {
      if (owner.current === scope && !(e instanceof ApiNetworkError)) setSyncError(errorText(e));
    } finally {
      flushing.current = false;
      setSyncing(false);
      if (owner.current === scope) { reload(); refresh(); }
    }
  }

  const syncRef = useRef(sync);
  syncRef.current = sync;
  useEffect(() => {
    if (scope && !offline) void syncRef.current();
  }, [scope, offline]);

  async function checkIn(request: CheckInRequest) {
    if (!user || !scope) throw new Error('Sign in to check in a patient.');
    if (submitting.current.has(request.id) || queued.some(item => item.id === request.id)) return 'queued';
    const requestedAt = new Date().toISOString();
    submitting.current.add(request.id);
    setChanges(current => ({ ...current, [request.id]: { phase: 'sending' } }));
    try {
      if (!offline) {
        try { confirmed(await sendCheckIn(user, request)); return 'confirmed'; }
        catch (e) { if (!(e instanceof ApiNetworkError)) throw e; }
      }
      if (owner.current !== scope || signedOutLocally()) throw new Error('Sign in to check in a patient.');
      try { queueOfflineCheckIn(localStorage, scope, request, requestedAt); }
      catch { throw new Error('Check-in could not be saved on this device. Try again once connected.'); }
      if (owner.current === scope) reload();
      return 'queued';
    } finally {
      submitting.current.delete(request.id);
      if (owner.current === scope) setChanges(current => {
        if (current[request.id]?.phase !== 'sending') return current;
        const next = { ...current }; delete next[request.id]; return next;
      });
    }
  }

  function discard(id: string) {
    if (!scope) return;
    try { localStorage.removeItem(queuePrefix(scope) + id); reload(); }
    catch { setSyncError('Could not remove the queued check-in from this device.'); }
  }

  const state = (appointment: Appointment): CheckInState | undefined => {
    if (queued.some(item => item.id === appointment.id && !item.error)) return { phase: 'queued' };
    const change = changes[appointment.id];
    return change?.phase === 'confirmed' && change.result.version <= appointment.version ? undefined : change;
  };
  return { offline, queued, syncing, syncError, sync, state, checkIn, discard };
}

export const OfflineWorkspace = createContext<ReturnType<typeof useOfflineWorkspace> | null>(null);

export function displayedAppointment(appointment: Appointment, state?: CheckInState): Appointment {
  if (!state) return appointment;
  if (state.phase === 'confirmed') return {
    ...appointment, status: state.result.status, version: state.result.version, has_visit: true,
  };
  if (state.phase !== 'queued' || (appointment.status !== 'booked' && appointment.status !== 'confirmed')) return appointment;
  return { ...appointment, status: 'checked_in' };
}
