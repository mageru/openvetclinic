import type { Permission } from './api.js';

export const navigationShortcuts: readonly { key: string; target: string; label: string; permission?: Permission }[] = [
  { key: 'o', target: 'overview', label: 'Overview' },
  { key: 's', target: 'schedule', label: 'Schedule', permission: 'appointments.read' },
  { key: 'b', target: 'board', label: 'Status board', permission: 'appointments.read' },
  { key: 'c', target: 'clients', label: 'Clients & pets', permission: 'clients.read' },
];

export const workflowShortcuts = [
  { label: 'Search the workspace', keys: 'Ctrl+K / Cmd+K' },
  { label: 'Find a patient chart', keys: 'G then P' },
  { label: 'Book an appointment', keys: 'Alt+B' },
  { label: 'Open the patient timeline (in a chart)', keys: 'Alt+T' },
  { label: 'Open weight history (in a chart)', keys: 'Alt+W' },
  { label: 'Save a SOAP draft (in visit notes)', keys: 'Alt+S' },
  { label: 'Park current task', keys: 'Alt+P' },
  { label: 'Undo last reversible action', keys: 'Alt+Z' },
  { label: 'Show keyboard shortcuts', keys: '?' },
  { label: 'Close dialog', keys: 'Esc' },
] as const;

export function navigationShortcut(target: string) {
  const shortcut = navigationShortcuts.find(entry => entry.target === target);
  return shortcut && { title: `${shortcut.label} (G then ${shortcut.key.toUpperCase()})`,
    'aria-keyshortcuts': `G ${shortcut.key.toUpperCase()}` };
}

export function isTypingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable ||
    Boolean(target.closest('input, textarea, select, [role="textbox"]')));
}

export function matchesLetter(event: Pick<KeyboardEvent, 'key' | 'code'>, letter: string) {
  return event.key.toLowerCase() === letter || (!/^[a-z]$/i.test(event.key) && event.code === 'Key' + letter.toUpperCase());
}

export function localShortcut(key: string, label: string) {
  return { title: `${label} (Alt+${key.toUpperCase()})`, 'aria-keyshortcuts': 'Alt+' + key.toUpperCase(), 'data-workflow-key': key };
}
