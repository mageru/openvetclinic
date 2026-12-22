import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, can, errorText, formatDay, formatTime } from './api.js';
import type { Appointment, AuthUser, Client, Clinic, Patient, Status } from './api.js';
import { ReminderHistory } from './reminders.js';
import { Alert, Badge, Dialog, Empty, Icon, PetIcon, formValues } from './ui.js';

const flow: Partial<Record<Status, [Status, string][]>> = {
  booked: [['checked_in', 'Check in'], ['confirmed', 'Confirm'], ['no_show', 'Mark no-show'], ['cancelled', 'Cancel booking']],
  confirmed: [['checked_in', 'Check in'], ['no_show', 'Mark no-show'], ['cancelled', 'Cancel booking']],
  checked_in: [['in_room', 'Move to room'], ['with_doctor', 'With doctor'], ['cancelled', 'Cancel booking']],
  in_room: [['with_doctor', 'With doctor'], ['ready_for_checkout', 'Ready for checkout']],
  with_doctor: [['ready_for_checkout', 'Ready for checkout']],
  ready_for_checkout: [['with_doctor', 'Return to doctor']],
};
const locationLabel: Partial<Record<Status, string>> = {
  checked_in: 'Lobby', in_room: 'Exam room', with_doctor: 'Exam room', ready_for_checkout: 'Front desk',
};
const boardLanes: { name: string; statuses: Status[]; color: string }[] = [
  { name: 'Expected', statuses: ['booked', 'confirmed'], color: 'neutral' },
  { name: 'Checked in', statuses: ['checked_in'], color: 'amber' },
  { name: 'In care', statuses: ['in_room', 'with_doctor'], color: 'blue' },
  { name: 'Ready to pay', statuses: ['ready_for_checkout'], color: 'violet' },
  { name: 'Checked out', statuses: ['checked_out'], color: 'green' },
];

export function AppointmentTable({ rows, clinic, user, onChange, onRescheduled }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
}) {
  const [reminder, setReminder] = useState<Appointment>();
  if (!rows.length) return <Empty>No appointments for this day.</Empty>;
  return <><div className="table-scroll"><table>
    <thead><tr><th>Time</th><th>Patient / client</th><th>Visit type / provider</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>{rows.map(a => <tr key={a.id}>
      <td className="time">{formatTime(a.starts_at, clinic)}</td>
      <td><div className="table-patient"><PetIcon species={a.species} /><div><strong>{a.patient}</strong><small>{a.client}</small>
        {a.alerts && <small className="patient-alert">Alert: {a.alerts}</small>}</div></div></td>
      <td><strong>{a.type}</strong><small>{a.provider}</small></td><td><Badge status={a.status} />
        {can(user, 'appointments.read') && <button className="btn compact link-btn" onClick={() => setReminder(a)}>
          Reminders<span className="sr-only"> for {a.patient}</span>
        </button>}</td>
      <td><AppointmentActions appointment={a} clinic={clinic} user={user} onChange={onChange} onRescheduled={onRescheduled} /></td>
    </tr>)}</tbody>
  </table></div>{reminder && <ReminderHistory id={reminder.id} patient={reminder.patient}
    timeZone={clinic.time_zone} onClose={() => setReminder(undefined)} />}</>;
}

export function Schedule({ rows, clinic, user, day, setDay, book, onChange }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; day: string; setDay: (date: string) => void; book: () => void; onChange: () => void;
}) {
  function shift(offset: number) {
    const date = new Date(day);
    date.setUTCDate(date.getUTCDate() + offset);
    setDay(date.toISOString().slice(0, 10));
  }
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Schedule</h1>
      <p>Book appointments and manage the day’s schedule.</p></div>
      {can(user, 'appointments.book') && <button className="btn primary" onClick={book}><Icon name="plus" /> Book appointment</button>}</header>
    <section className="panel">
      <div className="panel-head"><div><h2>{formatDay(day)}</h2><p>{rows.length} appointments · {clinic.location}</p></div>
        <div className="date-controls">
          <button className="btn icon-btn" aria-label="Previous day" onClick={() => shift(-1)}><Icon name="back" /></button>
          <input aria-label="Schedule date" type="date" value={day} onChange={e => { if (e.target.value) setDay(e.target.value); }} />
          <button className="btn icon-btn" aria-label="Next day" onClick={() => shift(1)}><Icon name="arrow" /></button>
          <button className="btn" onClick={() => setDay('')}>Today</button>
        </div>
      </div>
      <AppointmentTable rows={rows} clinic={clinic} user={user} onChange={onChange} onRescheduled={setDay} />
    </section>
  </>;
}

const boardConnection = { connecting: 'Connecting…', live: 'Live board', degraded: 'Delayed updates · reconnecting', reconnecting: 'Reconnecting…' };

export function Board({ rows, clinic, user, onChange, connection = 'live', pending = false, showSnapshot = true }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void;
  connection?: keyof typeof boardConnection; pending?: boolean; showSnapshot?: boolean;
}) {
  const today = formatDay(clinic.today);
  const [moveError, setMoveError] = useState('');
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Status board</h1>
      <p>Track arrivals, visits and checkout across the clinic today.</p></div>
      <span className={'live ' + (connection === 'live' ? '' : 'live-degraded')} role="status"><i /> {boardConnection[connection]}</span></header>
    <Alert error={moveError} />
    {pending && <p role="status">Loading status board…</p>}
    {showSnapshot && <><p className="board-scroll-hint">Scroll horizontally to see all five lanes <Icon name="arrow" size={16} /></p>
    <div className="lanes" tabIndex={0} aria-label="Status board lanes" role="region">{boardLanes.map(lane => {
      const entries = rows.filter(a => lane.statuses.includes(a.status));
      return <section className="lane" key={lane.name} aria-label={lane.name}>
        <h2><i className={'dot-' + lane.color} />{lane.name}<span>{entries.length}</span></h2>
        {entries.map(a => {
          const appointmentDay = formatDay(a.starts_at, clinic.time_zone);
          return <article className="panel board-card" key={a.id}>
            <div className="table-patient"><PetIcon species={a.species} /><div><h3 title={a.patient}>{a.patient}</h3><small>{a.client}</small></div></div>
            {a.alerts && <p className="patient-alert">Alert: {a.alerts}</p>}
            {appointmentDay !== today && <p><strong>{appointmentDay}</strong></p>}
            <p>{a.type} · {formatTime(a.starts_at, clinic)}</p>
            <small>{a.provider}</small>
            <p className="board-status"><Badge status={a.status} /></p>
            {locationLabel[a.status] && <small>{locationLabel[a.status]} · Since {formatTime(a.status_at, clinic)}</small>}
            <AppointmentActions appointment={a} clinic={clinic} user={user} onChange={() => { setMoveError(''); onChange(); }}
              onConflict={message => { setMoveError(message); onChange(); }} primaryAction />
          </article>;
        })}
        {!entries.length && <p className="lane-empty">No patients</p>}
      </section>;
    })}</div></>}
  </>;
}

function AppointmentActions({ appointment: a, clinic, user, onChange, onRescheduled, onConflict, primaryAction = false }: {
  appointment: Appointment; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
  onConflict?: (message: string) => void; primaryAction?: boolean;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [early, setEarly] = useState(false);
  const [reschedule, setReschedule] = useState<Pick<Appointment, 'version' | 'local_date' | 'local_time'>>();
  const canBook = can(user, 'appointments.book');
  const canStatus = can(user, 'appointments.status');
  const canVisit = can(user, 'clinical.read');
  const canBilling = can(user, 'billing.read');
  const available = canStatus ? (flow[a.status] ?? []) : [];
  async function update(status: Status, reason?: string, acknowledgeFuture = false) {
    if (status === 'cancelled' && reason === undefined) { setCancel(true); return; }
    if (status === 'checked_in' && a.local_date > clinic.today && !acknowledgeFuture) { setEarly(true); return; }
    setBusy(true); setError('');
    try {
      await api('appointments/' + a.id + '/status', 'POST', {
        status, reason, version: a.version, acknowledge_future: acknowledgeFuture,
      });
      setCancel(false); setEarly(false); onChange();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && onConflict && !cancel && !early) {
        onConflict(a.patient + ': ' + errorText(e));
      } else setError(errorText(e));
    } finally { setBusy(false); }
  }
  async function move(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    if (!reschedule) return;
    setBusy(true); setError('');
    try {
      await api('appointments/' + a.id, 'PATCH', { ...data, version: reschedule.version });
      setReschedule(undefined); onRescheduled?.(data.date); onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function closeDialog(close: () => void) {
    if (!busy) { close(); setError(''); }
  }
  const hasAnyAction = (a.has_visit && canVisit)
    || ((a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling)
    || (!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed'))
    || available.length > 0;
  return <>
    <div className="actions appointment-actions">
      {a.has_visit && canVisit && <a className="btn compact" href={'#visit/' + a.id}>Visit notes<span className="sr-only"> for {a.patient}</span></a>}
      {(a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling &&
        <a className="btn compact soft" href={'#checkout/' + a.id}>{a.status === 'checked_out' ? 'Receipt' : 'Checkout'}<span className="sr-only"> for {a.patient}</span></a>}
      {!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed') &&
        <button className="btn compact" onClick={() => { setError(''); setReschedule(a); }}>Reschedule<span className="sr-only"> {a.patient}</span></button>}
      {available.length > 0 && (primaryAction
        ? <button className="btn compact soft" disabled={busy} onClick={() => update(available[0][0])}>{available[0][1]}</button>
        : <select aria-label={'Change status for ' + a.patient} className="compact action-select" disabled={busy} value=""
          onChange={e => { if (e.target.value) void update(e.target.value as Status); }}>
          <option value="">Change status</option>{available.map(([status, label]) => <option key={status} value={status}>{label}</option>)}</select>)}
      {!hasAnyAction && <small>—</small>}
    </div>
    {!cancel && !early && !reschedule && <Alert error={error} />}
    {early && <Dialog title={'Check in ' + a.patient + ' early?'}
      hint={'This appointment is scheduled for ' + formatDay(a.local_date) + '. Confirm only if the patient is here now.'}
      onClose={() => closeDialog(() => setEarly(false))}>
      <Alert error={error} /><div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => closeDialog(() => setEarly(false))}>Keep scheduled</button>
        <button className="btn primary" disabled={busy} onClick={() => update('checked_in', undefined, true)}>Confirm early check-in</button></div>
    </Dialog>}
    {reschedule && <Dialog title={'Reschedule ' + a.patient} hint={a.type + ' · ' + a.provider}
      onClose={() => closeDialog(() => setReschedule(undefined))}>
      <form onSubmit={move}><div className="form-grid">
        <label>Date<input name="date" type="date" defaultValue={reschedule.local_date} required /></label>
        <label>Start time<input name="time" type="time" defaultValue={reschedule.local_time} required /></label>
      </div><Alert error={error} />
      <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={() => closeDialog(() => setReschedule(undefined))}>Cancel</button>
        <button className="btn primary" disabled={busy}>Save new time</button></div></form>
    </Dialog>}
    {cancel && <Dialog title={'Cancel ' + a.patient + '’s appointment?'} onClose={() => { if (!busy) setCancel(false); }}>
      <form onSubmit={e => { const values = formValues(e); void update('cancelled', values.reason); }}>
        <label>Cancellation reason<textarea name="reason" rows={3} required maxLength={500} /></label>
        <Alert error={error} />
        <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={() => setCancel(false)}>Keep appointment</button>
          <button className="btn primary" disabled={busy}>Cancel appointment</button></div>
      </form></Dialog>}
  </>;
}

export function Booking({ clinic, day, patient, onClose, onSaved }: {
  clinic: Clinic; day: string; patient?: Patient; onClose: () => void; onSaved: (date: string) => void;
}) {
  const [clients, setClients] = useState<Client[]>([]);
  const [clientId, setClientId] = useState(patient?.client_id ?? '');
  const [patientId, setPatientId] = useState(patient?.id ?? '');
  const [type, setType] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState(patient?.name ?? '');
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(search)).then(items => { if (current) setClients(items); })
        .catch(e => { if (current) setError(errorText(e)); });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [search]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    const data = formValues(e);
    setBusy(true); setError('');
    try { await api('appointments', 'POST', { ...data, patient_id: patientId }); onSaved(data.date); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Book appointment" hint={patient ? 'Patient: ' + patient.name : 'Choose a patient, provider and time.'}
    onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      {!patient && <>
        <label>Find a client or pet<input value={search} onChange={e => { setSearch(e.target.value); setClientId(''); setPatientId(''); }} placeholder="Name, phone or microchip" /></label>
        <div className="form-grid"><label>Client<select required value={clientId}
          onChange={e => { setClientId(e.target.value); setPatientId(''); }}>
          <option value="">Select a client</option>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Patient<select required value={patientId} onChange={e => setPatientId(e.target.value)}>
          <option value="">Select a patient</option>{clients.find(c => c.id === clientId)?.patients.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label></div>
      </>}
      <div className="form-grid">
        <label>Provider<select name="provider_id" required defaultValue=""><option value="">Select a provider</option>
          {clinic.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Visit type<select name="type_id" required value={type} onChange={e => setType(e.target.value)}><option value="">Select a type</option>
          {clinic.types.map(t => <option key={t.id} value={t.id}>{t.name} ({t.duration_minutes} min)</option>)}</select></label>
        <label>Date<input name="date" type="date" defaultValue={day} required /></label>
        <label>Start time ({clinic.time_zone.split('/').at(-1)?.replaceAll('_', ' ')})<input name="time" type="time" required /></label>
      </div>
      <label>Reason for visit<textarea name="reason" rows={3} required maxLength={500} /></label>
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn primary" disabled={busy || !patientId}>{busy ? 'Booking…' : 'Book appointment'}</button></div>
    </form>
  </Dialog>;
}
