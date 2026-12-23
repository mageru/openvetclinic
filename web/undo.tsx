import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { errorText } from './api.js';
import { matchesLetter } from './shortcuts.js';
import { Alert } from './ui.js';

type UndoAction = { label: string; run: () => void | Promise<void> };
const UndoContext = createContext<(action: UndoAction) => () => void>(() => () => {});
export const useOfferUndo = () => useContext(UndoContext);

export function UndoWorkspace({ children }: { children: ReactNode }) {
  const [action, setAction] = useState<UndoAction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const running = useRef(false);
  function offer(next: UndoAction) {
    setError(''); setNotice('');
    setAction(next);
    return () => setAction(current => current === next ? undefined : current);
  }
  async function undo() {
    if (!action || running.current) return;
    running.current = true;
    setBusy(true);
    setAction(undefined);
    try { await action.run(); setNotice('Action undone.'); }
    catch (err) { setError('Could not undo: ' + errorText(err)); }
    finally { running.current = false; setBusy(false); }
  }
  useEffect(() => {
    if (!action) return;
    const timer = window.setTimeout(() => setAction(undefined), 10_000);
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey ||
          !event.altKey || !matchesLetter(event, 'z') || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      void undo();
    };
    window.addEventListener('keydown', shortcut);
    return () => { window.clearTimeout(timer); window.removeEventListener('keydown', shortcut); };
  }, [action]);
  useEffect(() => {
    if (!notice && !error) return;
    const timer = window.setTimeout(() => { setNotice(''); setError(''); }, 10_000);
    return () => window.clearTimeout(timer);
  }, [notice, error]);
  return <UndoContext.Provider value={offer}>{children}
    {(action || busy || error || notice) && <aside className="undo-toast panel" aria-label="Undo action">
      <span role="status">{busy ? 'Undoing action…' : action?.label ?? notice}</span>
      {action && <button type="button" className="btn compact" disabled={busy} aria-keyshortcuts="Alt+Z"
        title="Undo (Alt+Z)" onClick={() => void undo()}>Undo</button>}
      <Alert error={error} />
    </aside>}
  </UndoContext.Provider>;
}
