import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { api, ApiError, can, errorText, formatDay, formatTime, labels } from './api.js';
import type { Appointment, AuthUser, Client, Clinic, Patient, Status } from './api.js';
import { boardLanes, canDragStatus, dropTargetForLane, flow, invalidDropReason, laneForStatus, moveOptionLabel } from './board-dnd.js';
import { ReminderHistory } from './reminders.js';
import { Alert, Badge, Dialog, Empty, Icon, PetIcon, formValues } from './ui.js';

const locationLabel: Partial<Record<Status, string>> = {
  checked_in: 'Lobby', in_room: 'Exam room', with_doctor: 'Exam room', ready_for_checkout: 'Front desk',
};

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

interface DragState {
  appointment: Appointment;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  active: boolean;
  fromHandle: boolean;
  hoverLaneId: string | null;
}

export function Board({ rows, clinic, user, onChange, connection = 'live', pending = false, showSnapshot = true }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void;
  connection?: keyof typeof boardConnection; pending?: boolean; showSnapshot?: boolean;
}) {
  const today = formatDay(clinic.today);
  const canStatus = can(user, 'appointments.status');
  const [moveError, setMoveError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [movingIds, setMovingIds] = useState<string[]>([]);
  const [earlyCheckIn, setEarlyCheckIn] = useState<Appointment>();
  const [earlyError, setEarlyError] = useState('');
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const laneEls = useRef<Record<string, HTMLElement | null>>({});
  const moveCardRef = useRef<(appointment: Appointment, status: Status, acknowledgeFuture?: boolean) => Promise<void>>(async () => {});

  async function moveCard(appointment: Appointment, status: Status, acknowledgeFuture = false) {
    if (status === 'checked_in' && appointment.local_date > clinic.today && !acknowledgeFuture) {
      setEarlyError('');
      setEarlyCheckIn(appointment);
      return;
    }
    setMoveError('');
    setMovingIds(ids => ids.includes(appointment.id) ? ids : [...ids, appointment.id]);
    try {
      await api('appointments/' + appointment.id + '/status', 'POST', {
        status, version: appointment.version, acknowledge_future: acknowledgeFuture,
      });
      setEarlyCheckIn(undefined);
      setEarlyError('');
      const toLane = laneForStatus(status);
      setAnnouncement(`Moved ${appointment.patient} to ${toLane ? `${toLane.name} (${labels[status]})` : labels[status]}.`);
      onChange();
    } catch (e) {
      if (acknowledgeFuture) {
        setEarlyError(errorText(e));
        if (e instanceof ApiError && e.status === 409) onChange();
      } else {
        setMoveError(appointment.patient + ': ' + errorText(e));
        onChange();
      }
    } finally {
      setMovingIds(ids => ids.filter(id => id !== appointment.id));
    }
  }
  moveCardRef.current = moveCard;

  const isTrackingDrag = drag !== null;
  useEffect(() => {
    if (!isTrackingDrag) return;
    function findLaneAt(clientX: number, clientY: number): string | null {
      const scroller = lanesRef.current;
      const boardRect = scroller?.getBoundingClientRect();
      if (boardRect && (clientX < boardRect.left || clientX > boardRect.right || clientY < boardRect.top || clientY > boardRect.bottom)) {
        return null;
      }
      for (const lane of boardLanes) {
        const el = laneEls.current[lane.id];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const left = boardRect ? Math.max(rect.left, boardRect.left) : rect.left;
        const right = boardRect ? Math.min(rect.right, boardRect.right) : rect.right;
        const top = boardRect ? Math.max(rect.top, boardRect.top) : rect.top;
        const bottom = boardRect ? Math.min(rect.bottom, boardRect.bottom) : rect.bottom;
        if (left < right && top < bottom && clientX >= left && clientX <= right && clientY >= top && clientY <= bottom) {
          return lane.id;
        }
      }
      return null;
    }
    let rafId = 0;
    function stopAutoScroll() {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }
    function tickAutoScroll() {
      rafId = 0;
      const current = dragRef.current;
      const scroller = lanesRef.current;
      if (!current?.active || !scroller) return;
      const rect = scroller.getBoundingClientRect();
      if (current.y < rect.top || current.y > rect.bottom) return;
      let delta = 0;
      if (current.x >= rect.left && current.x < rect.left + 56) delta = -10;
      else if (current.x <= rect.right && current.x > rect.right - 56) delta = 10;
      if (delta === 0) return;
      const prev = scroller.scrollLeft;
      scroller.scrollLeft += delta;
      if (scroller.scrollLeft !== prev) {
        const hoverLaneId = findLaneAt(current.x, current.y);
        if (hoverLaneId !== current.hoverLaneId) {
          const updated: DragState = { ...current, hoverLaneId };
          dragRef.current = updated;
          setDrag(updated);
        }
        rafId = window.requestAnimationFrame(tickAutoScroll);
      }
    }
    function onPointerMove(e: PointerEvent) {
      const current = dragRef.current;
      if (!current || e.pointerId !== current.pointerId) return;
      const dist = Math.hypot(e.clientX - current.startX, e.clientY - current.startY);
      const threshold = current.fromHandle ? 4 : 6;
      if (!current.active && dist < threshold) return;
      if (!current.active) window.getSelection()?.removeAllRanges();
      if (e.cancelable) e.preventDefault();
      const next: DragState = {
        ...current, active: true, x: e.clientX, y: e.clientY, hoverLaneId: findLaneAt(e.clientX, e.clientY),
      };
      dragRef.current = next;
      setDrag(next);
      if (!rafId) rafId = window.requestAnimationFrame(tickAutoScroll);
    }
    function onPointerUp(e: PointerEvent) {
      const current = dragRef.current;
      if (!current || e.pointerId !== current.pointerId) return;
      stopAutoScroll();
      dragRef.current = null;
      setDrag(null);
      if (!current.active) return;
      const targetLaneId = findLaneAt(e.clientX, e.clientY);
      const targetLane = boardLanes.find(l => l.id === targetLaneId);
      if (!targetLane) return;
      const target = dropTargetForLane(current.appointment.status, targetLane);
      if (target) {
        void moveCardRef.current(current.appointment, target.status);
      } else {
        const reason = invalidDropReason(current.appointment.status, targetLane);
        if (reason) setMoveError(`${current.appointment.patient}: ${reason}`);
      }
    }
    function onPointerCancel(e: PointerEvent) {
      if (dragRef.current?.pointerId === e.pointerId) {
        stopAutoScroll();
        dragRef.current = null;
        setDrag(null);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && dragRef.current) {
        stopAutoScroll();
        dragRef.current = null;
        setDrag(null);
      }
    }
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      stopAutoScroll();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isTrackingDrag]);

  function startPointerDrag(e: ReactPointerEvent, appointment: Appointment, fromHandle: boolean) {
    if (!canDragStatus(appointment.status, canStatus) || movingIds.includes(appointment.id)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!fromHandle) {
      if (e.pointerType === 'touch') return;
      if ((e.target as HTMLElement).closest('button, a, select, input, textarea, label')) return;
    } else {
      e.stopPropagation();
      if (e.pointerType !== 'touch') e.preventDefault();
    }
    const cardEl = (e.currentTarget as HTMLElement).closest('article') ?? (e.currentTarget as HTMLElement);
    const rect = cardEl.getBoundingClientRect();
    const next: DragState = {
      appointment, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
      x: e.clientX, y: e.clientY, offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top,
      width: rect.width, active: false, fromHandle, hoverLaneId: null,
    };
    dragRef.current = next;
    setDrag(next);
  }

  const activeDrag = drag?.active ? drag : null;
  const hoverTarget = activeDrag && activeDrag.hoverLaneId
    ? (() => {
        const lane = boardLanes.find(l => l.id === activeDrag.hoverLaneId);
        return lane ? dropTargetForLane(activeDrag.appointment.status, lane) : null;
      })()
    : null;

  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Status board</h1>
      <p>{canStatus
        ? 'Track arrivals, visits and checkout across the clinic today. Drag cards between allowed lanes or use Move on any card.'
        : 'Track arrivals, visits and checkout across the clinic today.'}</p></div>
      <span className={'live ' + (connection === 'live' ? '' : 'live-degraded')} role="status"><i /> {boardConnection[connection]}</span></header>
    <p className="sr-only" aria-live="polite">{announcement}</p>
    <Alert error={moveError} />
    {pending && <p role="status">Loading status board…</p>}
    {showSnapshot && <><p className="board-scroll-hint">Scroll horizontally to see all five lanes <Icon name="arrow" size={16} /></p>
    <div ref={lanesRef} className={'lanes' + (activeDrag ? ' lanes-dragging' : '')} tabIndex={0} aria-label="Status board lanes" role="region">{boardLanes.map(lane => {
      const entries = rows.filter(a => lane.statuses.includes(a.status));
      const dropTarget = activeDrag ? dropTargetForLane(activeDrag.appointment.status, lane) : null;
      const isOrigin = activeDrag ? lane.statuses.includes(activeDrag.appointment.status) : false;
      const isOver = Boolean(activeDrag && activeDrag.hoverLaneId === lane.id && dropTarget);
      const laneClass = 'lane'
        + (dropTarget ? ' lane-drop-valid' : '')
        + (isOver ? ' lane-drop-over' : '')
        + (activeDrag && !dropTarget && !isOrigin ? ' lane-drop-invalid' : '');
      return <section className={laneClass} key={lane.id} data-lane={lane.id} aria-label={lane.name}
        ref={el => { laneEls.current[lane.id] = el; }}>
        <h2><i className={'dot-' + lane.color} />{lane.name}<span>{entries.length}</span></h2>
        {dropTarget && <p className="lane-drop-banner">Drop to {dropTarget.label.toLowerCase()}</p>}
        {activeDrag && !dropTarget && lane.id === 'checked_out' && activeDrag.appointment.status === 'ready_for_checkout' &&
          <p className="lane-drop-hint">Complete via Checkout</p>}
        {entries.map(a => {
          const appointmentDay = formatDay(a.starts_at, clinic.time_zone);
          const draggable = canDragStatus(a.status, canStatus);
          const isBeingDragged = activeDrag?.appointment.id === a.id;
          const moving = movingIds.includes(a.id);
          const cardClass = 'panel board-card'
            + (draggable ? ' board-card-draggable' : '')
            + (isBeingDragged ? ' board-card-dragging' : '')
            + (moving ? ' board-card-moving' : '');
          return <article className={cardClass} key={a.id} data-appointment-id={a.id} data-draggable={draggable ? 'true' : undefined}
            onPointerDown={draggable ? e => startPointerDrag(e, a, false) : undefined}>
            <div className="board-card-head">
              <div className="table-patient"><PetIcon species={a.species} /><div><h3 title={a.patient}>{a.patient}</h3><small>{a.client}</small></div></div>
              {draggable && <span className="drag-handle" aria-hidden="true" title="Drag to move between lanes"
                onPointerDown={e => startPointerDrag(e, a, true)}><Icon name="grip" size={16} /></span>}
            </div>
            {a.alerts && <p className="patient-alert">Alert: {a.alerts}</p>}
            {appointmentDay !== today && <p><strong>{appointmentDay}</strong></p>}
            <p>{a.type} · {formatTime(a.starts_at, clinic)}</p>
            <small>{a.provider}</small>
            <p className="board-status"><Badge status={a.status} /></p>
            {locationLabel[a.status] && <small>{locationLabel[a.status]} · Since {formatTime(a.status_at, clinic)}</small>}
            {moving && <small role="status">Moving…</small>}
            <AppointmentActions appointment={a} clinic={clinic} user={user} disabled={moving}
              onChange={() => { setMoveError(''); onChange(); }}
              onMoved={(moved, status) => {
                const toLane = laneForStatus(status);
                setAnnouncement(`Moved ${moved.patient} to ${toLane ? `${toLane.name} (${labels[status]})` : labels[status]}.`);
              }}
              onConflict={message => { setMoveError(message); onChange(); }} primaryAction />
          </article>;
        })}
        {!entries.length && <p className="lane-empty">No patients</p>}
      </section>;
    })}</div></>}
    {activeDrag && <div className="panel board-card board-drag-ghost" aria-hidden="true"
      style={{ width: activeDrag.width, transform: `translate3d(${activeDrag.x - activeDrag.offsetX}px, ${activeDrag.y - activeDrag.offsetY}px, 0) rotate(1deg)` }}>
      <div className="table-patient"><PetIcon species={activeDrag.appointment.species} />
        <div><h3>{activeDrag.appointment.patient}</h3><small>{activeDrag.appointment.client}</small></div></div>
      <p className="board-status"><Badge status={activeDrag.appointment.status} /></p>
      {hoverTarget && <span className="board-drag-ghost-target">{hoverTarget.label}</span>}
    </div>}
    {earlyCheckIn && <Dialog title={'Check in ' + earlyCheckIn.patient + ' early?'}
      hint={'This appointment is scheduled for ' + formatDay(earlyCheckIn.local_date) + '. Confirm only if the patient is here now.'}
      onClose={() => { if (!movingIds.includes(earlyCheckIn.id)) { setEarlyCheckIn(undefined); setEarlyError(''); } }}>
      <Alert error={earlyError} />
      <div className="dialog-actions">
        <button className="btn" disabled={movingIds.includes(earlyCheckIn.id)} onClick={() => { setEarlyCheckIn(undefined); setEarlyError(''); }}>Keep scheduled</button>
        <button className="btn primary" disabled={movingIds.includes(earlyCheckIn.id)} onClick={() => void moveCard(earlyCheckIn, 'checked_in', true)}>Confirm early check-in</button>
      </div>
    </Dialog>}
  </>;
}

function AppointmentActions({ appointment: a, clinic, user, onChange, onRescheduled, onConflict, onMoved, disabled = false, primaryAction = false }: {
  appointment: Appointment; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
  onConflict?: (message: string) => void; onMoved?: (appointment: Appointment, status: Status) => void; disabled?: boolean; primaryAction?: boolean;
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
  const canEstimate = can(user, 'estimate.read') && !['cancelled', 'no_show'].includes(a.status);
  const available = canStatus ? (flow[a.status] ?? []) : [];
  const isDisabled = busy || disabled;
  async function update(status: Status, reason?: string, acknowledgeFuture = false) {
    if (status === 'cancelled' && reason === undefined) { setCancel(true); return; }
    if (status === 'checked_in' && a.local_date > clinic.today && !acknowledgeFuture) { setEarly(true); return; }
    setBusy(true); setError('');
    try {
      await api('appointments/' + a.id + '/status', 'POST', {
        status, reason, version: a.version, acknowledge_future: acknowledgeFuture,
      });
      setCancel(false); setEarly(false); onMoved?.(a, status); onChange();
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
  const hasAnyAction = (a.has_visit && canVisit) || canEstimate
    || ((a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling)
    || (!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed'))
    || available.length > 0;
  return <>
    <div className="actions appointment-actions">
      {a.has_visit && canVisit && <a className="btn compact" href={'#visit/' + a.id}>Visit notes<span className="sr-only"> for {a.patient}</span></a>}
      {canEstimate && <a className="btn compact" href={'#estimate/' + a.id}>Estimate<span className="sr-only"> for {a.patient}</span></a>}
      {(a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling &&
        <a className="btn compact soft" href={'#checkout/' + a.id}>{a.status === 'checked_out' ? 'Receipt' : 'Checkout'}<span className="sr-only"> for {a.patient}</span></a>}
      {!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed') &&
        <button className="btn compact" onClick={() => { setError(''); setReschedule(a); }}>Reschedule<span className="sr-only"> {a.patient}</span></button>}
      {available.length > 0 && (primaryAction
        ? <>
          <button className="btn compact soft" disabled={isDisabled} onClick={() => update(available[0][0])}>{available[0][1]}</button>
          <select aria-label={'Move ' + a.patient} className="compact action-select board-move-select" disabled={isDisabled} value=""
            onChange={e => { if (e.target.value) void update(e.target.value as Status); }}>
            <option value="">Move…</option>
            {available.map(([status, label]) => <option key={status} value={status}>{moveOptionLabel(a.status, status, label)}</option>)}
          </select>
        </>
        : <select aria-label={'Change status for ' + a.patient} className="compact action-select" disabled={isDisabled} value=""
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
