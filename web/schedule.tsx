import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, can, errorText, formatDay, formatTime } from './api.js';
import type { Appointment, AuthUser, Client, Clinic, Patient, RosterResponse, StaffShift, Status } from './api.js';
import { Alert, Badge, Dialog, Empty, Icon, PetIcon, RoleBadge, formValues } from './ui.js';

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

function shiftSummaryFor(shifts: StaffShift[], staffId: string): string {
  const items = shifts.filter(s => s.staff_id === staffId);
  if (!items.length) return 'No shift set';
  const timeOff = items.filter(s => s.kind === 'time_off');
  const working = items.filter(s => s.kind === 'shift' || s.kind === 'on_call');
  const breaks = items.filter(s => s.kind === 'break');
  const parts: string[] = [];
  if (working.length) parts.push(working.map(s => `${s.start_time}–${s.end_time}`).join(', '));
  if (breaks.length) parts.push('Break ' + breaks.map(s => `${s.start_time}–${s.end_time}`).join(', '));
  if (timeOff.length) parts.push('Off ' + timeOff.map(s => `${s.start_time}–${s.end_time}`).join(', '));
  return parts.join(' · ');
}

export function AppointmentTable({ rows, clinic, user, onChange, onRescheduled }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
}) {
  if (!rows.length) return <Empty>No appointments for this day.</Empty>;
  return <div className="table-scroll"><table>
    <thead><tr><th>Time</th><th>Patient / client</th><th>Visit type / staff</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>{rows.map(a => <tr key={a.id} className={a.needs_scheduling_review ? 'row-flagged' : ''}>
      <td className="time">{formatTime(a.starts_at, clinic)}</td>
      <td><div className="table-patient"><PetIcon species={a.species} /><div><strong>{a.patient}</strong><small>{a.client}</small>
        {a.alerts && <small className="patient-alert">Alert: {a.alerts}</small>}</div></div></td>
      <td>
        <strong className="type-title"><i className="type-dot" style={{ background: a.type_color || 'var(--green)' }} />{a.type}</strong>
        <small>{a.provider}{a.technician ? ` + ${a.technician} (Tech)` : ''}</small>
        {a.needs_scheduling_review && <small className="review-flag">Needs review: {a.scheduling_review_note || 'Staff shift changed'}</small>}
      </td>
      <td><Badge status={a.status} /></td>
      <td><AppointmentActions appointment={a} clinic={clinic} user={user} onChange={onChange} onRescheduled={onRescheduled} /></td>
    </tr>)}</tbody>
  </table></div>;
}

export function Schedule({ rows, clinic, user, day, setDay, book, onChange }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; day: string; setDay: (date: string) => void; book: () => void; onChange: () => void;
}) {
  const [view, setView] = useState<'list' | 'columns'>('list');
  const [roleFilter, setRoleFilter] = useState<'all' | 'veterinarian' | 'technician'>('all');
  const [dayShifts, setDayShifts] = useState<StaffShift[]>([]);

  useEffect(() => {
    if (!can(user, 'schedules.read')) return;
    let active = true;
    api<RosterResponse>(`staff-shifts?start=${day}&end=${day}`).then(res => {
      if (active) setDayShifts(res.shifts);
    }).catch(() => {});
    return () => { active = false; };
  }, [day, rows.length, user]);

  function shift(offset: number) {
    const date = new Date(day);
    date.setUTCDate(date.getUTCDate() + offset);
    setDay(date.toISOString().slice(0, 10));
  }

  const filtered = rows.filter(a => {
    if (roleFilter === 'veterinarian') return a.provider_role === 'veterinarian';
    if (roleFilter === 'technician') return a.provider_role === 'technician' || Boolean(a.technician_id);
    return true;
  });

  const flaggedCount = rows.filter(a => a.needs_scheduling_review).length;
  const columnStaff = [
    ...(roleFilter !== 'technician' ? clinic.doctors : []),
    ...(roleFilter !== 'veterinarian' ? clinic.technicians : []),
  ];

  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Schedule</h1>
      <p>Book doctor and technician appointments, check shift availability, and manage the day’s schedule.</p></div>
      <div className="actions">
        {can(user, 'schedules.read') && <a className="btn" href="#roster"><Icon name="clock" size={16} /> Staff roster</a>}
        {can(user, 'appointments.book') && <button className="btn primary" onClick={book}><Icon name="plus" /> Book appointment</button>}
      </div></header>

    {flaggedCount > 0 && (
      <p className="reconnecting" role="status">
        {flaggedCount} appointment{flaggedCount === 1 ? '' : 's'} on this day need scheduling review due to a staff shift or leave change.
      </p>
    )}

    <section className="panel">
      <div className="panel-head roster-head"><div><h2>{formatDay(day)}</h2><p>{filtered.length} appointments · {clinic.location}</p></div>
        <div className="date-controls">
          <button className="btn icon-btn" aria-label="Previous day" onClick={() => shift(-1)}><Icon name="back" /></button>
          <input aria-label="Schedule date" type="date" value={day} onChange={e => { if (e.target.value) setDay(e.target.value); }} />
          <button className="btn icon-btn" aria-label="Next day" onClick={() => shift(1)}><Icon name="arrow" /></button>
          <button className="btn" onClick={() => setDay('')}>Today</button>
        </div>
      </div>

      <div className="schedule-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter appointments by staff role">
          {([['all', 'All visits'], ['veterinarian', 'Doctors (DVM)'], ['technician', 'Technicians']] as const).map(([key, label]) => (
            <button key={key} type="button" className={'pill' + (roleFilter === key ? ' active' : '')}
              onClick={() => setRoleFilter(key)}>{label}</button>
          ))}
        </div>
        <div className="filter-pills" role="group" aria-label="Schedule layout">
          <button type="button" className={'pill' + (view === 'list' ? ' active' : '')} onClick={() => setView('list')}>List view</button>
          <button type="button" className={'pill' + (view === 'columns' ? ' active' : '')} onClick={() => setView('columns')}>Provider columns</button>
        </div>
      </div>

      {view === 'list' ? (
        <AppointmentTable rows={filtered} clinic={clinic} user={user} onChange={onChange} onRescheduled={setDay} />
      ) : (
        <div className="provider-columns">
          {columnStaff.map(member => {
            const memberAppts = filtered.filter(a => a.provider_id === member.id || a.technician_id === member.id);
            return (
              <section key={member.id} className="provider-col">
                <div className="provider-col-head">
                  <div>
                    <h3>{member.name}</h3>
                    <small>{shiftSummaryFor(dayShifts, member.id)}</small>
                  </div>
                  <RoleBadge role={member.role} />
                </div>
                {!memberAppts.length ? (
                  <p className="lane-empty">No bookings</p>
                ) : (
                  memberAppts.map(a => (
                    <article key={a.id} className={'panel board-card' + (a.needs_scheduling_review ? ' card-flagged' : '')}
                      style={{ borderLeft: `4px solid ${a.type_color || 'var(--green)'}` }}>
                      <div className="table-patient">
                        <PetIcon species={a.species} />
                        <div>
                          <h3 title={a.patient}>{a.patient}</h3>
                          <small>{a.client}</small>
                        </div>
                      </div>
                      <p><strong>{formatTime(a.starts_at, clinic)}</strong> · {a.type}</p>
                      {a.technician_id === member.id && <small>Assisting {a.provider}</small>}
                      {a.provider_id === member.id && a.technician && <small>Tech: {a.technician}</small>}
                      {a.needs_scheduling_review && <p className="review-flag">Needs review: {a.scheduling_review_note}</p>}
                      <p className="board-status"><Badge status={a.status} /></p>
                      <AppointmentActions appointment={a} clinic={clinic} user={user} onChange={onChange} onRescheduled={setDay} />
                    </article>
                  ))
                )}
              </section>
            );
          })}
        </div>
      )}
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
            <small>{a.provider}{a.technician ? ` · Tech: ${a.technician}` : ''}</small>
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
  const [reschedule, setReschedule] = useState<Pick<Appointment, 'version' | 'local_date' | 'local_time' | 'provider_id' | 'provider_role' | 'technician_id' | 'requires_technician'>>();
  const [needsOverride, setNeedsOverride] = useState(false);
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
      await api('appointments/' + a.id, 'PATCH', {
        date: data.date,
        time: data.time,
        provider_id: data.provider_id || reschedule.provider_id,
        technician_id: data.technician_id || null,
        override_reason: data.override_reason || undefined,
        version: reschedule.version,
      });
      setReschedule(undefined); setNeedsOverride(false); onRescheduled?.(data.date); onChange();
    } catch (e) {
      const msg = errorText(e);
      if (msg.includes('override reason')) setNeedsOverride(true);
      setError(msg);
    } finally { setBusy(false); }
  }

  async function resolveReview() {
    setBusy(true); setError('');
    try {
      await api('appointments/' + a.id + '/resolve-review', 'POST', { version: a.version });
      onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  function closeDialog(close: () => void) {
    if (!busy) { close(); setError(''); setNeedsOverride(false); }
  }

  const eligibleProviders = reschedule?.provider_role === 'technician' ? clinic.technicians : clinic.doctors;

  const hasAnyAction = (a.has_visit && canVisit)
    || ((a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling)
    || (!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed'))
    || (!primaryAction && canBook && a.needs_scheduling_review)
    || available.length > 0;
  return <>
    <div className="actions appointment-actions">
      {a.has_visit && canVisit && <a className="btn compact" href={'#visit/' + a.id}>Visit notes<span className="sr-only"> for {a.patient}</span></a>}
      {(a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling &&
        <a className="btn compact soft" href={'#checkout/' + a.id}>{a.status === 'checked_out' ? 'Receipt' : 'Checkout'}<span className="sr-only"> for {a.patient}</span></a>}
      {!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed') &&
        <button className="btn compact" onClick={() => { setError(''); setNeedsOverride(false); setReschedule(a); }}>Reschedule<span className="sr-only"> {a.patient}</span></button>}
      {!primaryAction && canBook && a.needs_scheduling_review &&
        <button className="btn compact soft" disabled={busy} onClick={() => void resolveReview()}>Dismiss review</button>}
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
        <label>{reschedule.provider_role === 'technician' ? 'Technician' : 'Provider'}
          <select name="provider_id" required defaultValue={reschedule.provider_id}>
            {!eligibleProviders.some(p => p.id === reschedule.provider_id) && (
              <option value={reschedule.provider_id}>{reschedule.provider} (inactive)</option>
            )}
            {eligibleProviders.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {reschedule.provider_role === 'veterinarian' && (
          <label>Assisting technician{reschedule.requires_technician ? ' (required)' : ' (optional)'}
            <select name="technician_id" required={reschedule.requires_technician} defaultValue={reschedule.technician_id ?? ''}>
              <option value="">{reschedule.requires_technician ? 'Select a technician' : 'None'}</option>
              {reschedule.technician_id && !clinic.technicians.some(t => t.id === reschedule.technician_id) && (
                <option value={reschedule.technician_id}>{reschedule.technician} (inactive)</option>
              )}
              {clinic.technicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        )}
      </div>
      {needsOverride && (
        <label>Shift override reason (audited)
          <input name="override_reason" maxLength={300} placeholder="Explain why booking outside scheduled shift" />
        </label>
      )}
      <Alert error={error} />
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
  const [typeId, setTypeId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [technicianId, setTechnicianId] = useState('');
  const [selectedDate, setSelectedDate] = useState(day);
  const [dayShifts, setDayShifts] = useState<StaffShift[]>([]);
  const [needsOverride, setNeedsOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState(patient?.name ?? '');

  const selectedType = clinic.types.find(t => t.id === typeId);
  const isTechLead = selectedType?.provider_role === 'technician';
  const primaryOptions = isTechLead ? clinic.technicians : clinic.doctors;

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(search)).then(items => { if (current) setClients(items); })
        .catch(e => { if (current) setError(errorText(e)); });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [search]);

  useEffect(() => {
    if (!selectedDate) return;
    let active = true;
    api<RosterResponse>(`staff-shifts?start=${selectedDate}&end=${selectedDate}`).then(res => {
      if (active) setDayShifts(res.shifts);
    }).catch(() => {});
    return () => { active = false; };
  }, [selectedDate]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    const data = formValues(e);
    setBusy(true); setError('');
    try {
      await api('appointments', 'POST', {
        patient_id: patientId,
        provider_id: providerId,
        technician_id: !isTechLead && technicianId ? technicianId : null,
        type_id: typeId,
        date: data.date,
        time: data.time,
        reason: data.reason,
        override_reason: data.override_reason || undefined,
      });
      onSaved(data.date);
    } catch (e) {
      const msg = errorText(e);
      if (msg.includes('override reason')) setNeedsOverride(true);
      setError(msg);
    } finally { setBusy(false); }
  }

  return <Dialog title="Book appointment" hint={patient ? 'Patient: ' + patient.name : 'Choose a patient, visit type, staff, and time.'}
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
        <label>Visit type<select name="type_id" required value={typeId} onChange={e => {
          setTypeId(e.target.value);
          setProviderId('');
          setTechnicianId('');
        }}><option value="">Select a type</option>
          {clinic.types.map(t => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.duration_minutes}m · {t.provider_role === 'technician' ? 'Tech' : t.requires_technician ? 'DVM + Tech' : 'DVM'})
            </option>
          ))}</select></label>
        <label>{isTechLead ? 'Technician' : 'Doctor (DVM)'}
          <select name="provider_id" required value={providerId} onChange={e => setProviderId(e.target.value)}>
            <option value="">Select {isTechLead ? 'a technician' : 'a doctor'}</option>
            {primaryOptions.map(p => (
              <option key={p.id} value={p.id}>{p.name} ({shiftSummaryFor(dayShifts, p.id)})</option>
            ))}
          </select>
        </label>
        {!isTechLead && (
          <label>Assisting technician{selectedType?.requires_technician ? ' (required)' : ' (optional)'}
            <select name="technician_id" required={Boolean(selectedType?.requires_technician)} value={technicianId} onChange={e => setTechnicianId(e.target.value)}>
              <option value="">{selectedType?.requires_technician ? 'Select a technician' : 'None'}</option>
              {clinic.technicians.map(t => (
                <option key={t.id} value={t.id}>{t.name} ({shiftSummaryFor(dayShifts, t.id)})</option>
              ))}
            </select>
          </label>
        )}
        <label>Date<input name="date" type="date" value={selectedDate} onChange={e => setSelectedDate(e.target.value)} required /></label>
        <label>Start time ({clinic.time_zone.split('/').at(-1)?.replaceAll('_', ' ')})<input name="time" type="time" required /></label>
      </div>
      <label>Reason for visit<textarea name="reason" rows={3} required maxLength={500} /></label>
      {needsOverride && (
        <label>Shift override reason (audited)
          <input name="override_reason" maxLength={300} placeholder="Explain why booking outside scheduled shift" />
        </label>
      )}
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn primary" disabled={busy || !patientId}>{busy ? 'Booking…' : 'Book appointment'}</button></div>
    </form>
  </Dialog>;
}
