import { useEffect } from 'react';
import type { ScheduleView } from './schedule-calendar.js';

export type ParkedTask = {
  id: string; route: string; label: string; note?: string; parkedAt: string;
  schedule?: { day: string; view: ScheduleView };
};

export const parkedTasksKey = (userId: string) => 'ovc:parked-tasks:' + userId;
export const readParkedTasks = (userId: string) => readDraft<ParkedTask[]>(parkedTasksKey(userId), true) ?? [];
export const saveParkedTasks = (userId: string, tasks: ParkedTask[]) =>
  writeDraft(parkedTasksKey(userId), tasks.length ? tasks : undefined, true);

const invoiceDraftPrefix = (userId: string) => 'ovc:invoice:' + userId + ':';
const estimateDraftPrefix = (userId: string) => 'ovc:estimate:' + userId + ':';
export const invoiceDraftKey = (userId: string, appointmentId: string) => invoiceDraftPrefix(userId) + appointmentId;
export const estimateDraftKey = (userId: string, appointmentId: string) => estimateDraftPrefix(userId) + appointmentId;

const sessionDraftPrefixes = (userId: string) => ['ovc:soap:' + userId + ':', invoiceDraftPrefix(userId), estimateDraftPrefix(userId)];

export function readDraft<T>(key: string, durable = false): T | undefined {
  try {
    const value = (durable ? localStorage : sessionStorage).getItem(key);
    return value ? JSON.parse(value) as T : undefined;
  } catch {
    return undefined;
  }
}

export function writeDraft(key: string, value?: unknown, durable = false) {
  try {
    const storage = durable ? localStorage : sessionStorage;
    if (value === undefined) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function hasUserDrafts(userId: string) {
  return draftKeys('ovc:' + userId + ':clinical:', true).length > 0 ||
    sessionDraftPrefixes(userId).some(prefix => draftKeys(prefix).length > 0);
}

export function clearUserDrafts(userId: string) {
  for (const key of draftKeys('ovc:' + userId + ':clinical:', true)) writeDraft(key, undefined, true);
  for (const prefix of sessionDraftPrefixes(userId)) {
    for (const key of draftKeys(prefix)) writeDraft(key);
  }
}

export function draftKeys(prefix: string, durable = false) {
  try {
    const storage = durable ? localStorage : sessionStorage;
    return Object.keys(storage).filter(key => key.startsWith(prefix));
  } catch {
    return [];
  }
}

let navigationWarning = '';

export const canParkTask = () => !navigationWarning;

export function confirmNavigation() {
  return !navigationWarning || window.confirm(navigationWarning);
}

export function confirmSignOut(userId: string, hasQueuedCheckIns: boolean) {
  const hasDrafts = Boolean(navigationWarning) || hasUserDrafts(userId);
  const discarded = [
    hasDrafts && 'unsaved drafts', hasQueuedCheckIns && 'unsynced check-ins',
  ].filter(Boolean).join(' and ');
  return !discarded || window.confirm('Signing out will discard ' + discarded + ' for your account in this browser. Sign out anyway?');
}

export function useNavigationWarning(dirty: boolean, message: string) {
  useEffect(() => {
    if (!dirty) return;
    navigationWarning = message;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => { navigationWarning = ''; window.removeEventListener('beforeunload', warn); };
  }, [dirty, message]);
}
