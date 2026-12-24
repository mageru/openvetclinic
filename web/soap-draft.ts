import { useCallback, useEffect, useRef, useState } from 'react';
import { defaultExam } from '../shared/clinical.js';
import { parseWeight, parseWeightInUnit, weightError } from '../shared/weight.js';
import { ApiError, api, errorText, type Note } from './api.js';
import { draftKeys, readDraft, useNavigationWarning, writeDraft } from './drafts.js';

type Attempt = { id: string; revision: string; note: Note; sign: boolean };
type Draft = { note: Note; revision: string; attempt?: Attempt };
const changed = 'The saved note changed. Your draft is still available below; copy any text you need before opening the saved note.';

export function useSoapDraft(path: string, prefix: string, legacyKey: string, authorId: string, canWrite: boolean, confirming: boolean, onSave: () => void) {
  const key = useRef('');
  const current = useRef<Draft | undefined>(undefined);
  const writing = useRef(false);
  const live = useRef(false);
  const onSaved = useRef(onSave);
  onSaved.current = onSave;
  const [note, setNote] = useState<Note>();
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [conflict, setConflict] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const [otherKeys, setOtherKeys] = useState<string[]>([]);
  const [chosenKey, chooseKey] = useState('');
  useNavigationWarning(dirty && storageError, 'Your SOAP edits could not be kept in this browser. Leave and lose them?');

  const persist = useCallback((value?: Draft) => {
    const stored = readDraft<Draft>(key.current, true);
    const replaced = stored && (stored.revision !== current.current?.revision || stored.attempt?.id !== current.current?.attempt?.id);
    if (replaced && value) key.current += ':' + crypto.randomUUID();
    const ok = replaced && !value || writeDraft(key.current, value, true);
    current.current = value;
    setDirty(Boolean(value));
    setStorageError(!ok);
    return ok;
  }, []);

  const load = useCallback((saved: Note) => {
    const keys = canWrite ? draftKeys(prefix, true) : [];
    key.current = chosenKey || keys.at(-1) || prefix + crypto.randomUUID();
    let local = readDraft<Draft>(key.current, true);
    if (!local && canWrite) {
      const old = readDraft<Note>(legacyKey);
      if (old) {
        local = { note: old, revision: crypto.randomUUID() };
        if (persist(local)) writeDraft(legacyKey);
      }
    }
    setOtherKeys(keys.filter(candidate => candidate !== key.current));
    current.current = local;
    if (local?.attempt && saved.draft_write_id === local.attempt.id) {
      local = local.revision === local.attempt.revision ? undefined : {
        note: { ...local.note, version: saved.version }, revision: local.revision,
      };
      persist(local);
    }
    current.current = local;
    setDirty(Boolean(local));
    setConflict(local && (saved.signed_at || local.note.version !== saved.version) ? changed : '');
    setNote(local?.note ?? saved);
    setLoaded(true);
  }, [canWrite, chosenKey, legacyKey, persist, prefix]);

  useEffect(() => {
    live.current = true;
    const retry = () => setTick(value => value + 1);
    window.addEventListener('online', retry);
    return () => { live.current = false; window.removeEventListener('online', retry); };
  }, []);

  function edit(next: Note) {
    if (!loaded || !canWrite) return;
    setMessage('');
    setError('');
    setNote(next);
    persist({ note: next, revision: crypto.randomUUID(), attempt: current.current?.attempt });
  }

  const save = useCallback(async (mode: 'auto' | 'manual' | 'sign'): Promise<number | null> => {
    if (!loaded || conflict || !canWrite || !note || note.signed_at || writing.current) return null;
    const sign = mode === 'sign';
    const local = current.current;
    if (mode === 'auto' && !local) return null;
    if (sign && local?.attempt && !local.attempt.sign) {
      setError('Wait for the current draft save to finish before signing.');
      return null;
    }
    const snapshot = local?.attempt?.note ?? local?.note ?? note;
    const { weight_input, ...record } = snapshot;
    const weight = record.weight_kg?.trim();
    const invalidInput = weight_input?.value.trim() && parseWeightInUnit(weight_input.value, weight_input.unit) === null;
    if (invalidInput || (weight && parseWeight(weight) === null)) {
      if (mode !== 'auto') setError(weight_input?.unit === 'lb'
        ? 'Enter a weight in lb with up to 3 decimal places that converts to 0.001–9999 kg.' : weightError);
      return null;
    }
    const revision = local?.revision ?? crypto.randomUUID();
    const attempt = local?.attempt ?? { id: crypto.randomUUID(), revision, note: snapshot, sign };
    if (local || sign) persist({ note: local?.note ?? note, revision, attempt });
    writing.current = true;
    setError('');
    setSaving(true);
    if (mode !== 'auto' || attempt.sign) setBusy(true);
    try {
      const updated = await api<Note>(path + '/note', 'PUT', {
        ...record, sign: attempt.sign, weight_kg: weight || null, exam: attempt.note.exam ?? defaultExam, draft_write_id: attempt.id,
        expected_author_id: authorId,
      }, { passive: mode === 'auto' && !attempt.sign, signal: AbortSignal.timeout(12000) });
      if (!live.current) return null;
      const latest = current.current;
      if (latest && latest.revision !== attempt.revision) {
        const next = { ...latest.note, version: updated.version };
        persist({ note: next, revision: latest.revision });
        setNote(next);
      } else {
        persist();
        setNote(updated.signed_at ? updated : {
          ...attempt.note, version: updated.version, updated_at: updated.updated_at, draft_write_id: updated.draft_write_id,
        });
      }
      setMessage(attempt.sign ? 'Note signed and locked.' : mode === 'manual' ? 'Draft saved.' : 'Draft autosaved.');
      onSaved.current();
      return updated.version;
    } catch (e) {
      if (!live.current) return null;
      if (e instanceof ApiError && e.status === 409) setConflict(changed);
      else if (e instanceof ApiError && e.status < 500) {
        if (current.current) persist({ ...current.current, attempt: undefined });
        setError(errorText(e));
      } else {
        setError('Unable to reach the server. The editor will retry when it reconnects.');
      }
      return null;
    } finally {
      writing.current = false;
      if (live.current) { setSaving(false); setBusy(false); }
    }
  }, [authorId, canWrite, conflict, loaded, note, path, persist]);

  useEffect(() => {
    if (!dirty || !loaded || saving || conflict || confirming || (error && !current.current?.attempt)) return;
    const timer = window.setTimeout(() => void save('auto'), error ? 4000 : 900);
    return () => window.clearTimeout(timer);
  }, [confirming, conflict, dirty, error, loaded, save, saving, tick]);

  function openSaved(saved: Note) {
    persist();
    setNote(saved);
    setConflict('');
    setError('');
  }

  return { note, dirty, loaded, storageError, saving, busy, signing: Boolean(current.current?.attempt?.sign),
    conflict, error, message, otherKeys, chooseKey, load, edit, save, openSaved };
}
