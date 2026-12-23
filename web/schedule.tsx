import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { api, ApiError, can, errorText, formatDay, formatTime, labels, seriesApi } from './api.js';
import type { Appointment, AuthUser, BookingInput, Client, Clinic, Patient, ProcedureInput, RosterResponse, SeriesFrequency, StaffShift, Status } from './api.js';
import { AttendanceWorkspace } from './attendance.js';
import { boardLanes, canDragStatus, dropTargetForLane, flow, invalidDropReason, laneForStatus, moveOptionLabel } from './board-dnd.js';
import { IntakeAction, OwnerUpdateAction } from './communications.js';
import { ReminderHistory } from './reminders.js';
import { EmergencyTriage, TriageBoardSummary, Waitlist } from './schedule-operations.js';
import { Alert, Badge, Dialog, Empty, Icon, PetIcon, RoleBadge, formValues } from './ui.js';

const locationLabel: Partial<Record<Status, string>> = {
  checked_in: 'Lobby', in_room: 'Exam room', with_doctor: 'Exam room', ready_for_checkout: 'Front desk',
};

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

function AppointmentDetails({ appointment: a, clinic }: { appointment: Appointment; clinic: Clinic }) {
  const window = [
    a.drop_off_at && 'Drop-off ' + formatTime(a.drop_off_at, clinic),
    a.pick_up_at && 'Pick-up ' + formatTime(a.pick_up_at, clinic),
  ].filter(Boolean).join(' · ');
  return <>
    {a.series_id && <span className="badge" title={a.occurrence_index ? 'Occurrence ' + a.occurrence_index : undefined}>Series</span>}
    {window && <small>{window}</small>}
    {a.fasting_hours != null && <small>Fasting: {a.fasting_hours} hours</small>}
    {a.pre_op_instructions && <small className="procedure-summary" title={a.pre_op_instructions}>Pre-op: {a.pre_op_instructions}</small>}
  </>;
}

function ProcedureFields({ appointment }: { appointment?: Appointment }) {
  return <fieldset className="workflow-fields">
    <legend>Procedure details</legend>
    <div className="form-grid">
      <label>Drop-off time<input type="time" name="drop_off_time" defaultValue={appointment?.local_drop_off_time ?? ''} /></label>
      <label>Pick-up time<input type="time" name="pick_up_time" defaultValue={appointment?.local_pick_up_time ?? ''} /></label>
      <label>Fasting hours<input type="number" name="fasting_hours" min={1} max={72} defaultValue={appointment?.fasting_hours ?? ''} /></label>
    </div>
    <label>Pre-op instructions<textarea name="pre_op_instructions" maxLength={2000} rows={3}
      defaultValue={appointment?.pre_op_instructions ?? ''} /></label>
  </fieldset>;
}

function procedurePayload(data: Record<string, string>): ProcedureInput {
  return {
    drop_off_time: data.drop_off_time || null, pick_up_time: data.pick_up_time || null,
    fasting_hours: data.fasting_hours ? Number(data.fasting_hours) : null, pre_op_instructions: data.pre_op_instructions,
  };
}

export function AppointmentTable({ rows, clinic, user, onChange, onRescheduled }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
}) {
  const [reminder, setReminder] = useState<Appointment>();
  if (!rows.length) return <Empty>No appointments for this day.</Empty>;
  return <><div className="table-scroll"><table>
    <thead><tr><th>Time</th><th>Patient / client</th><th>Visit type / staff</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>{rows.map(a => <tr key={a.id} className={a.needs_scheduling_review ? 'row-flagged' : ''}>
      <td className="time">{formatTime(a.starts_at, clinic)}</td>
      <td><div className="table-patient"><PetIcon species={a.species} /><div><strong>{a.patient}</strong><small>{a.client}</small>
        {a.alerts && <small className="patient-alert">Alert: {a.alerts}</small>}</div></div></td>
      <td>
        <strong className="type-title"><i className="type-dot" style={{ background: a.type_color || 'var(--green)' }} />{a.type}</strong>
        <small>{a.provider}{a.technician ? ` + ${a.technician} (Tech)` : ''}</small>
        {a.needs_scheduling_review && <small className="review-flag">Needs review: {a.scheduling_review_note || 'Staff shift changed'}</small>}
        <AppointmentDetails appointment={a} clinic={clinic} />
      </td>
      <td><Badge status={a.status} />
        {can(user, 'appointments.read') && <button className="btn compact link-btn" onClick={() => setReminder(a)}>
          Messages<span className="sr-only"> for {a.patient}</span>
        </button>}</td>
      <td><AppointmentActions appointment={a} clinic={clinic} user={user} onChange={onChange} onRescheduled={onRescheduled} /></td>
    </tr>)}</tbody>
  </table></div>{reminder && <ReminderHistory id={reminder.id} patient={reminder.patient}
    timeZone={clinic.time_zone} onClose={() => setReminder(undefined)} />}</>;
}

const scheduleSections = [
  ['appointments', 'Appointments'], ['waitlist', 'Waitlist'], ['triage', 'Emergency triage'], ['attendance', 'Attendance & No-shows'],
] as const;

export function Schedule({ rows, clinic, user, day, setDay, book, onChange, section }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; day: string; setDay: (date: string) => void; book: () => void; onChange: () => void;
  section?: string;
}) {
  const activeSection = scheduleSections.find(([key]) => key === section)?.[0] ?? 'appointments';
  const [view, setView] = useState<'list' | 'columns'>('list');
  const [roleFilter, setRoleFilter] = useState<'all' | 'veterinarian' | 'technician'>('all');
  const [dayShifts, setDayShifts] = useState<StaffShift[]>([]);

  useEffect(() => {
    if (activeSection !== 'appointments' || !can(user, 'schedules.read')) return;
    let active = true;
    api<RosterResponse>(`staff-shifts?start=${day}&end=${day}`).then(res => {
      if (active) setDayShifts(res.shifts);
    }).catch(() => {});
    return () => { active = false; };
  }, [activeSection, day, rows.length, user]);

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

    <nav className="chart-sections" aria-label="Schedule sections">{scheduleSections.map(([key, label]) =>
      <a key={key} className="btn" href={key === 'appointments' ? '#schedule' : '#schedule/' + key}
        aria-current={activeSection === key ? 'page' : undefined}>{label}</a>)}</nav>
    {activeSection === 'waitlist' && <Waitlist clinic={clinic} user={user} onChange={onChange} />}
    {activeSection === 'triage' && <EmergencyTriage clinic={clinic} user={user} />}
    {activeSection === 'attendance' && <AttendanceWorkspace clinic={clinic} user={user} />}
    {activeSection === 'appointments' && <>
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
                      <AppointmentDetails appointment={a} clinic={clinic} />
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
    </>}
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
      <div className="inpatient-actions"><span className={'live ' + (connection === 'live' ? '' : 'live-degraded')} role="status"><i /> {boardConnection[connection]}</span>
        <a className="btn" href="#wall">Wall TV view</a></div></header>
    <TriageBoardSummary />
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
            <small>{a.provider}{a.technician ? ` · Tech: ${a.technician}` : ''}</small>
            <p className="board-status"><Badge status={a.status} /></p>
            <AppointmentDetails appointment={a} clinic={clinic} />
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
  const [cancelSeries, setCancelSeries] = useState(false);
  const [seriesNotice, setSeriesNotice] = useState('');
  const [early, setEarly] = useState(false);
  const [reschedule, setReschedule] = useState<Appointment>();
  const [needsOverride, setNeedsOverride] = useState(false);
  const canBook = can(user, 'appointments.book');
  const canStatus = can(user, 'appointments.status');
  const canVisit = can(user, 'clinical.read');
  const canVisitTasks = !canVisit && can(user, 'clinical.tasks');
  const canBilling = can(user, 'billing.read') || can(user, 'billing.write');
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
      await api('appointments/' + a.id, 'PATCH', {
        date: data.date,
        time: data.time,
        provider_id: data.provider_id || reschedule.provider_id,
        technician_id: data.technician_id || null,
        override_reason: data.override_reason || undefined,
        version: reschedule.version,
        ...(reschedule.is_procedure ? procedurePayload(data) : {}),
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

  async function cancelRemaining(event: FormEvent<HTMLFormElement>) {
    const { reason } = formValues(event);
    if (!a.series_id) return;
    setBusy(true); setError('');
    try {
      const result = await seriesApi.cancel(a.series_id, reason);
      setCancelSeries(false);
      setSeriesNotice(result.cancelled_count ? 'Remaining series appointments cancelled.' : 'No remaining appointments to cancel.');
      onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  function closeDialog(close: () => void) {
    if (!busy) { close(); setError(''); setNeedsOverride(false); }
  }
  const eligibleProviders = reschedule?.provider_role === 'technician' ? clinic.technicians : clinic.doctors;
  const canCancelSeries = canStatus && !!a.series_id && (a.status === 'booked' || a.status === 'confirmed');
  const canSendIntake = !primaryAction && canBook && !['cancelled', 'no_show'].includes(a.status);
  const canSendUpdate = primaryAction && canStatus;

  const hasAnyAction = (a.has_visit && (canVisit || canVisitTasks)) || canEstimate
    || ((a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling)
    || (!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed'))
    || (!primaryAction && canBook && a.needs_scheduling_review)
    || canCancelSeries || canSendIntake || canSendUpdate
    || available.length > 0;
  return <>
    <div className="actions appointment-actions">
      {a.has_visit && canVisit && <a className="btn compact" href={'#visit/' + a.id}>Visit notes<span className="sr-only"> for {a.patient}</span></a>}
      {a.has_visit && canVisitTasks && <a className="btn compact" href={'#tasks/' + a.id}>Staff tasks<span className="sr-only"> for {a.patient}</span></a>}
      {canEstimate && <a className="btn compact" href={'#estimate/' + a.id}>Estimate<span className="sr-only"> for {a.patient}</span></a>}
      {canSendIntake && <IntakeAction appointmentId={a.id} patient={a.patient} clinic={clinic} />}
      {canSendUpdate && <OwnerUpdateAction path={'appointments/' + a.id} patient={a.patient} clinic={clinic} disabled={isDisabled} />}
      {(a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling &&
        <a className="btn compact soft" href={'#checkout/' + a.id}>{a.status === 'checked_out' ? 'Receipt' : 'Checkout'}<span className="sr-only"> for {a.patient}</span></a>}
      {!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed') &&
        <button className="btn compact" onClick={() => { setError(''); setNeedsOverride(false); setReschedule(a); }}>Reschedule<span className="sr-only"> {a.patient}</span></button>}
      {!primaryAction && canBook && a.needs_scheduling_review &&
        <button className="btn compact soft" disabled={busy} onClick={() => void resolveReview()}>Dismiss review</button>}
      {canCancelSeries && <button className="btn compact" disabled={isDisabled} onClick={() => {
        setError(''); setSeriesNotice(''); setCancelSeries(true);
      }}>Cancel remaining series<span className="sr-only"> for {a.patient}</span></button>}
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
    {!cancel && !early && !reschedule && !cancelSeries && <Alert error={error} />}
    {seriesNotice && <small role="status">{seriesNotice}</small>}
    {cancelSeries && <Dialog title="Cancel remaining series?" hint="Only future booked or confirmed visits in this series will be cancelled."
      onClose={() => closeDialog(() => setCancelSeries(false))}>
      <form onSubmit={cancelRemaining}>
        <label>Cancellation reason (optional)<textarea name="reason" maxLength={500} rows={2} /></label>
        <Alert error={error} /><div className="dialog-actions">
          <button className="btn" type="button" disabled={busy} onClick={() => closeDialog(() => setCancelSeries(false))}>Keep series</button>
          <button className="btn primary" disabled={busy}>Cancel remaining series</button>
        </div>
      </form>
    </Dialog>}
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
              <option value={reschedule.provider_id}>{a.provider} (inactive)</option>
            )}
            {eligibleProviders.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {reschedule.provider_role === 'veterinarian' && (
          <label>Assisting technician{reschedule.requires_technician ? ' (required)' : ' (optional)'}
            <select name="technician_id" required={reschedule.requires_technician} defaultValue={reschedule.technician_id ?? ''}>
              <option value="">{reschedule.requires_technician ? 'Select a technician' : 'None'}</option>
              {reschedule.technician_id && !clinic.technicians.some(t => t.id === reschedule.technician_id) && (
                <option value={reschedule.technician_id}>{a.technician} (inactive)</option>
              )}
              {clinic.technicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        )}
      </div>
      {reschedule.is_procedure && <ProcedureFields appointment={reschedule} />}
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
  const [recurring, setRecurring] = useState(false);
  const [frequency, setFrequency] = useState<SeriesFrequency>('weekly');
  const [occurrences, setOccurrences] = useState('4');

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
      const booking: BookingInput = {
        patient_id: patientId,
        provider_id: providerId,
        technician_id: !isTechLead && technicianId ? technicianId : null,
        type_id: typeId,
        date: data.date,
        time: data.time,
        reason: data.reason,
        override_reason: data.override_reason || undefined,
        ...(selectedType?.is_procedure ? procedurePayload(data) : {}),
      };
      if (recurring) await seriesApi.create({ ...booking, frequency, occurrences: Number(occurrences) });
      else await api('appointments', 'POST', booking);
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
      <fieldset className="workflow-fields">
        <legend>Repeat visits</legend>
        <label className="workflow-checkbox"><input type="checkbox" checked={recurring} onChange={e => setRecurring(e.target.checked)} /> Recurring series</label>
        {recurring && <div className="form-grid">
          <label>Frequency<select value={frequency} onChange={e => setFrequency(e.target.value as SeriesFrequency)}>
            <option value="daily">Daily</option><option value="weekly">Weekly</option>
            <option value="biweekly">Every two weeks</option><option value="monthly">Monthly</option>
          </select></label>
          <label>Occurrences<input type="number" value={occurrences} onChange={e => setOccurrences(e.target.value)} min={2} max={52} required /></label>
        </div>}
      </fieldset>
      {selectedType?.is_procedure && <ProcedureFields key={selectedType.id} />}
      <label>Reason for visit<textarea name="reason" rows={3} required maxLength={500} /></label>
      {needsOverride && (
        <label>Shift override reason (audited)
          <input name="override_reason" maxLength={300} placeholder="Explain why booking outside scheduled shift" />
        </label>
      )}
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn primary" disabled={busy || !patientId}>{busy ? 'Booking…' : recurring ? 'Book series' : 'Book appointment'}</button></div>
    </form>
  </Dialog>;
}
