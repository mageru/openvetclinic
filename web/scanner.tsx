import { useEffect, useRef, useState } from 'react';
import { createWedgeScanner, type ScanResult } from '../shared/hardware.js';
import { api, can, errorText, formatDateTime, type AuthUser, type Clinic } from './api.js';
import { isTypingTarget } from './shortcuts.js';
import { Alert, Dialog } from './ui.js';

export function ScanLookup({ user, clinic, offline, navigate, search, onCheckIn }: {
  user: AuthUser; clinic?: Clinic; offline: boolean; navigate: (target: string) => boolean;
  search: (code: string) => void; onCheckIn: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [result, setResult] = useState<ScanResult>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [checkingIn, setCheckingIn] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => () => pending.current?.abort(), []);

  function clearLookup() {
    pending.current?.abort();
    setResult(undefined);
    setError('');
    setMessage('');
    setBusy(false);
  }

  function close(restoreFocus = true) {
    clearLookup();
    setOpen(false);
    setCode('');
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus());
  }

  useEffect(() => {
    if (offline) return;
    const scan = createWedgeScanner(value => {
      setCode(value);
      setOpen(true);
      void lookup(value, user.id);
    });
    const onKey = (event: KeyboardEvent) => {
      if (scan(event, event.defaultPrevented || isTypingTarget(event.target) || Boolean(document.querySelector('dialog[open]')))) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [offline, user.id]);

  async function lookup(value: string, staffId: string) {
    clearLookup();
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      const response = await api<ScanResult>('search/scan?' + new URLSearchParams({ code: value }), 'GET', undefined,
        { signal: request.signal, expectedStaff: staffId });
      if (!request.signal.aborted) setResult(response);
    } catch (e) {
      if (!request.signal.aborted) setError(errorText(e));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function checkIn(patient: ScanResult['patients'][number]) {
    const appointment = patient.check_in_appointment;
    if (!appointment || checkingIn || result?.code !== code.trim()) return;
    setCheckingIn(true);
    setError('');
    try {
      await api('appointments/' + appointment.id + '/status', 'POST', { status: 'checked_in', version: appointment.version },
        { expectedStaff: user.id });
      setMessage(appointment.is_shared_booking ? 'Checked in shared visit under ' + appointment.primary_patient_name + '.'
        : patient.name + ' checked in.');
      setResult(previous => previous && { ...previous, patients: previous.patients.map(match =>
        match.check_in_appointment?.id === appointment.id ? { ...match, check_in_appointment: null } : match) });
      onCheckIn();
    } catch (e) { setError(errorText(e)); }
    finally { setCheckingIn(false); }
  }

  function go(target: string) {
    if (navigate(target)) close(false);
  }

  return <>
    <button className="btn compact" type="button" aria-haspopup="dialog" ref={trigger} disabled={offline}
      onClick={() => setOpen(true)}>Scan</button>
    {!offline && open && <Dialog title="Scan lookup" hint="Scan or enter a microchip, rabies tag, product barcode, SKU or lot number."
      onClose={() => { if (!checkingIn) close(); }}>
      <form className="workflow-stack" onSubmit={event => {
        event.preventDefault();
        if (code.trim() && !checkingIn) void lookup(code.trim(), user.id);
      }}>
        <label>Scan code<input type="text" autoFocus maxLength={100} value={code} disabled={checkingIn}
          onChange={event => { clearLookup(); setCode(event.target.value); }} /></label>
        <div><button className="btn primary" disabled={!code.trim() || busy || checkingIn}>Look up</button></div>
      </form>
      {busy && <p role="status">Looking up code…</p>}
      <Alert error={error} />
      {message && <p role="status">{message}</p>}
      {result?.patients.map(patient => {
        const appointment = patient.check_in_appointment;
        const sharedLabel = appointment?.is_shared_booking
          ? 'Check in shared visit (' + appointment.primary_patient_name + ')' : undefined;
        return <section key={patient.id}>
        <h3>{patient.name}</h3>
        <p>{patient.species} · {patient.client_name}<br />
          {patient.microchip && <>Microchip: {patient.microchip}<br /></>}
          {patient.rabies_tag && <>Rabies tag: {patient.rabies_tag}</>}</p>
        {appointment && <p>Today{clinic && ' · ' + formatDateTime(appointment.starts_at, clinic)} · {appointment.reason}</p>}
        <div className="actions">
          {appointment && can(user, 'appointments.status') && <button className="btn primary" type="button"
            aria-label={sharedLabel ?? 'Check in now: ' + patient.name} disabled={checkingIn}
            onClick={() => void checkIn(patient)}>{checkingIn ? 'Checking in…' : sharedLabel ?? 'Check in now'}</button>}
          {can(user, 'clinical.read') && <button className="btn" type="button"
            onClick={() => go('chart/' + patient.id)} disabled={checkingIn}>Open chart</button>}
          <button className="btn" type="button" onClick={() => go('clients/' + patient.client_id)} disabled={checkingIn}>Open client</button>
        </div>
      </section>;
      })}
      {result?.inventory_items.map(item => <section key={item.id}>
        <h3>{item.name}</h3>
        <p>SKU: {item.code} · {item.track_stock ? 'On hand: ' + item.on_hand : 'Stock not tracked'}</p>
        {item.lot && <p>Lot: {item.lot.lot_number} · On hand: {item.lot.on_hand}
          {item.lot.expires_on && ' · Expires ' + item.lot.expires_on}</p>}
        {can(user, 'catalog.manage') && <button className="btn" type="button" onClick={() => go('inventory')}
          disabled={checkingIn}>Open inventory</button>}
      </section>)}
      {result && !result.patients.length && !result.inventory_items.length && <section>
        <p role="status">No match found for “{result.code}”.</p>
        <button type="button" className="btn" onClick={() => { close(false); search(result.code); }}>Search workspace</button>
      </section>}
    </Dialog>}
  </>;
}
