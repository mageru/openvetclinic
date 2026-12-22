import { useEffect } from 'react';

export function readDraft<T>(key: string): T | undefined {
  try {
    const value = sessionStorage.getItem(key);
    return value ? JSON.parse(value) as T : undefined;
  } catch {
    return undefined;
  }
}

export function writeDraft(key: string, value?: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function hasUserDrafts(userId: string) {
  try {
    const prefixes = ['ovc:soap:' + userId + ':', 'ovc:invoice:' + userId + ':'];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key && prefixes.some(prefix => key.startsWith(prefix))) return true;
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

export function clearUserDrafts(userId: string) {
  try {
    const prefixes = ['ovc:soap:' + userId + ':', 'ovc:invoice:' + userId + ':'];
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && prefixes.some(prefix => key.startsWith(prefix))) {
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    // ignore storage errors
  }
}

let navigationWarning = '';

export function confirmNavigation() {
  return !navigationWarning || window.confirm(navigationWarning);
}

export function confirmSignOut(userId: string) {
  if (!navigationWarning && !hasUserDrafts(userId)) return true;
  return window.confirm('Signing out will discard unsaved drafts in this tab. Sign out anyway?');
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
