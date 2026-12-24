import { useContext, useEffect, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { isReversibleAppointmentMove } from '../shared/appointment-undo.js';
import { api, ApiError, can, errorText, formatDateTime, formatDay, formatRelativeTime, formatTime, labels, money, seriesApi } from './api.js';
import type { Appointment, AppointmentResourceInput, AppointmentTypeOption, AuthUser, BoardArea, BookingInput, Client, Clinic, ClinicSettingsResponse, OnSiteBoard, Patient, ProcedureInput, RescheduleInput, RosterResponse, SeriesFrequency, StaffShift, Status } from './api.js';
import { AttendanceWorkspace } from './attendance.js';
import { boardLanes, canDragStatus, dropTargetForLane, flow, invalidDropReason, laneForStatus, moveOptionLabel } from './board-dnd.js';
import { useBookingPreflight } from './booking-preflight.js';
import { categoryName } from './clinic-settings.js';
import { IntakeAction, OwnerUpdateAction } from './communications.js';
import { OfflineWorkspace } from './offline.js';
import { ReminderHistory } from './reminders.js';
import { EmergencyTriage, TriageBoardSummary, Waitlist } from './schedule-operations.js';
import { clinicDay, equipmentUsage, shiftDate, weekDates, type ScheduleView } from './schedule-calendar.js';
import { Alert, Badge, Dialog, Empty, Icon, LoadingSkeleton, PetIcon, RoleBadge, formValues } from './ui.js';
import { useOfferUndo } from './undo.js';

function offerMoveUndo(offer: ReturnType<typeof useOfferUndo>, appointment: Appointment, status: Status,
  result: { version: number } | string, refresh: () => void) {
  if (typeof result === 'string' || !isReversibleAppointmentMove(status)) return;
  offer({ label: `Moved ${appointment.patient} to ${labels[status]}.`, run: async () => {
    try { await api('appointments/' + appointment.id + '/status/undo', 'POST', { version: result.version }); }
    finally { refresh(); }
  } });
}

function eligibleOptions<T extends { id: string }>(options: T[], ids?: string[], restricted = Boolean(ids?.length)) {
  return restricted ? options.filter(option => ids?.includes(option.id)) : options;
}

const locationLabel: Partial<Record<Status, string>> = {
  checked_in: 'Lobby', in_room: 'Exam room', with_doctor: 'Exam room', ready_for_checkout: 'Front desk',
};

function shiftSummaryFor(shifts: StaffShift[], staffId: string, clinic: Clinic): string {
  const items = shifts.filter(s => s.staff_id === staffId);
  if (!items.length) return 'No shift set';
  const timeOff = items.filter(s => s.kind === 'time_off');
  const working = items.filter(s => s.kind === 'shift' || s.kind === 'on_call');
  const breaks = items.filter(s => s.kind === 'break');
  const parts: string[] = [];
  const range = (shift: StaffShift) => `${formatTime(shift.start_time, clinic)}–${formatTime(shift.end_time, clinic)}`;
  if (working.length) parts.push(working.map(range).join(', '));
  if (breaks.length) parts.push('Break ' + breaks.map(range).join(', '));
  if (timeOff.length) parts.push('Off ' + timeOff.map(range).join(', '));
  return parts.join(' · ');
}

function AppointmentDetails({ appointment: a, clinic }: { appointment: Appointment; clinic: Clinic }) {
  const offline = useContext(OfflineWorkspace)?.offline;
  const window = [
    a.drop_off_at && 'Drop-off ' + formatTime(a.drop_off_at, clinic),
    a.pick_up_at && 'Pick-up ' + formatTime(a.pick_up_at, clinic),
  ].filter(Boolean).join(' · ');
  return <>
    {(a.patients?.length ?? 0) > 1 && <small><span className="badge">Multi-pet</span> {a.patients?.map(pet => pet.name).join(', ')}</small>}
    {(a.is_telemedicine || a.video_link) && <span className="badge">Video visit</span>}
    {a.video_link && !offline && <a href={a.video_link} target="_blank" rel="noreferrer">Join video visit</a>}
    {a.booked_online && <span className="badge">Booked online</span>}
    {a.deposit_required_cents > 0 && <small>Deposit required: {money(a.deposit_required_cents, clinic.currency)}</small>}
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

function resourcePayload(form: FormData): AppointmentResourceInput {
  const duration = form.get('duration_minutes');
  return {
    duration_minutes: duration ? Number(duration) : undefined,
    ...(form.has('room_id') ? { room_id: String(form.get('room_id')) || null, equipment_ids: form.getAll('equipment_ids').map(String) } : {}),
  };
}

function visitPayload(form: FormData): Pick<BookingInput, 'additional_patient_ids' | 'video_link'> {
  return {
    ...(form.has('visit_pets_loaded') ? { additional_patient_ids: form.getAll('additional_patient_ids').map(String) } : {}),
    ...(form.has('video_link') ? { video_link: String(form.get('video_link')) } : {}),
  };
}

type BookingConflict = { message: string; overridable: boolean };

function useStaffBookingPreflight(enabled: boolean, patientId: string, settings?: ClinicSettingsResponse, appointment?: Appointment) {
  const form = useRef<HTMLFormElement>(null);
  const [revision, setRevision] = useState(0);
  const [request, setRequest] = useState<string>();
  const [writeConflict, setWriteConflict] = useState<{ request: string | undefined }>();
  const [draft, setDraft] = useState<{ signature: string; value: string }>();
  useEffect(() => {
    if (!enabled || !patientId || !form.current) { setRequest(undefined); return; }
    const data = new FormData(form.current);
    const date = data.get('date'), time = data.get('time'), provider_id = data.get('provider_id');
    const type_id = data.get('type_id');
    const technician_id = data.get('technician_id') || null;
    const resources = resourcePayload(data);
    if (!date || !time || !provider_id || (!appointment && !type_id) ||
        (!technician_id && form.current.querySelector('[name="technician_id"]:required')) ||
        (resources.duration_minutes !== undefined && (resources.duration_minutes < 5 || resources.duration_minutes > 480 ||
          !Number.isInteger(resources.duration_minutes)))) {
      setRequest(undefined); return;
    }
    setRequest(JSON.stringify({
      date, time, provider_id, technician_id, ...resources,
      additional_patient_ids: visitPayload(data).additional_patient_ids,
      ...(appointment ? { exclude_appointment_id: appointment.id, version: appointment.version } : { patient_id: patientId, type_id }),
    }));
  }, [enabled, patientId, settings, appointment, revision]);
  const check = useBookingPreflight<{ conflicts: BookingConflict[] }>('appointments/check-conflicts', enabled ? request : undefined);
  const conflicts = check.data?.conflicts ?? [];
  const signature = !enabled || check.pending ? undefined
    : conflicts.length > 0 && conflicts.every(conflict => conflict.overridable)
      ? JSON.stringify(['preflight', ...conflicts.map(conflict => conflict.message).sort()])
      : writeConflict && writeConflict.request === request ? JSON.stringify(['write', request]) : undefined;
  useEffect(() => {
    if (!check.pending) setDraft(current => current?.signature === signature ? current : undefined);
  }, [check.pending, signature]);
  useEffect(() => {
    setWriteConflict(current => enabled && current?.request === request ? current : undefined);
  }, [enabled, request]);
  return { form, changed: () => setRevision(value => value + 1), conflicts, error: check.error, pending: check.pending,
    canOverride: signature !== undefined,
    overrideReason: draft?.signature === signature ? draft?.value ?? '' : '',
    setOverrideReason: (value: string) => { if (signature !== undefined) setDraft({ signature, value }); },
    requireOverride: () => setWriteConflict({ request }),
  };
}

function BookingWarnings({ conflicts, error, pending }: { conflicts: BookingConflict[]; error?: string; pending: boolean }) {
  return <>
    {pending && <p role="status">Checking scheduling conflicts…</p>}
    {error && <Alert error={'Could not check scheduling conflicts before saving: ' + error} />}
    {!!conflicts.length && <div className="error" role="alert"><strong>Scheduling conflict</strong>
      <ul>{conflicts.map(conflict => <li key={conflict.message}>{conflict.message}</li>)}</ul></div>}
  </>;
}

function VisitPets({ clientId, patientId, appointment }: { clientId: string; patientId: string; appointment?: Appointment }) {
  const [pets, setPets] = useState<Patient[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<Client[]>('clients?client=' + encodeURIComponent(clientId), 'GET', undefined, { signal: controller.signal })
      .then(clients => setPets(clients[0]?.patients ?? []))
      .catch(error => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, [clientId]);
  const booked = new Set(appointment?.patients?.slice(1).map(pet => pet.id));
  const options = pets?.filter(pet => pet.id !== patientId && (!pet.deceased || booked.has(pet.id))) ?? [];
  return <fieldset className="workflow-fields"><legend>Additional pets</legend>
    {pets && <input type="hidden" name="visit_pets_loaded" value="yes" />}
    {options.map(pet => <label key={pet.id} className="workflow-checkbox">
      <input type="checkbox" value={pet.id} name="additional_patient_ids" defaultChecked={booked.has(pet.id)} />
      {pet.name} · {pet.species}{pet.deceased ? ' (deceased; remove to reschedule)' : ''}
    </label>)}
    {error ? <Alert error={error} /> : !pets ? <p className="muted">Loading pets…</p>
      : !options.length && <p className="muted">No other pets for this client.</p>}
  </fieldset>;
}

function VideoLinkField({ link }: { link?: string | null }) {
  return <label>Video link (optional)<input name="video_link" type="url" maxLength={2048}
    defaultValue={link ?? ''} placeholder="https://…" />
    <small>Leave blank to make a video link for this visit.</small>
  </label>;
}

function AppointmentResourceFields({ type, settings, settingsError, appointment }: {
  type?: AppointmentTypeOption; settings?: ClinicSettingsResponse; settingsError?: string; appointment?: Appointment;
}) {
  const category = type?.required_room_category;
  const requiredEquipment = new Set(type?.required_equipment_ids);
  const scheduledEquipment = new Set(appointment?.equipment?.map(item => item.id));
  const rooms = settings?.resources.filter(room => room.kind === 'room' && room.active && (!category || room.category === category)) ?? [];
  const equipment = settings?.resources.filter(item =>
    item.kind === 'equipment' && (item.active || requiredEquipment.has(item.id) || scheduledEquipment.has(item.id))) ?? [];
  const duration = appointment ? Math.round((Date.parse(appointment.ends_at) - Date.parse(appointment.starts_at)) / 60000)
    : type?.duration_minutes;
  return <fieldset className="workflow-fields">
    <legend>Room, equipment &amp; duration</legend>
    <div className="form-grid">
      {settings && <label>Room{category ? ` (${categoryName(category)} required)` : ''}
        <select name="room_id" defaultValue={appointment?.room_id ?? ''}>
          <option value="">{category ? 'Auto-assign available room' : 'No room'}</option>
          {appointment?.room_id && !rooms.some(item => item.id === appointment.room_id) &&
            <option value={appointment.room_id}>{appointment.room_name ?? 'Current room'} (not eligible)</option>}
          {rooms.map(room => <option key={room.id} value={room.id}>{room.name} · {categoryName(room.category)}</option>)}
        </select>
      </label>}
      <label>Duration (minutes)<input type="number" name="duration_minutes" min={5} max={480} defaultValue={duration}
        required={Boolean(appointment || type)} /></label>
    </div>
    {settings ? <div>
      <strong>Equipment</strong>
      {equipment.length ? <div className="clinic-checks">{equipment.map(item => {
        const required = requiredEquipment.has(item.id);
        return <label className="workflow-checkbox" key={item.id + String(required)}>
          <input type="checkbox" name="equipment_ids" value={item.id} disabled={required}
            defaultChecked={required || scheduledEquipment.has(item.id)} />
          {item.name}{required ? ' (required)' : ''}{!item.active ? ' (inactive)' : ''}
        </label>;
      })}</div> : <p className="muted">No equipment available.</p>}
    </div> : <p className="muted">{settingsError ? 'Room and equipment choices could not be loaded.' : 'Loading room and equipment choices…'}</p>}
  </fieldset>;
}

function OverrideReason({ canOverrideClinicHours, value, onChange }: {
  canOverrideClinicHours: boolean; value: string; onChange: (value: string) => void;
}) {
  return <label>Scheduling override reason (audited)
    <input name="override_reason" maxLength={300} placeholder="Explain why this time is needed" value={value}
      onChange={event => onChange(event.target.value)} />
    {!canOverrideClinicHours && <small>Overrides for clinic hours or closures require schedule management permission.</small>}
  </label>;
}

function ResourceBadges({ appointment, roomOnly = false }: { appointment: Appointment; roomOnly?: boolean }) {
  return <div className="appointment-resources">
    {appointment.room_name && <span className="badge" title={appointment.room_category ?? undefined}>{appointment.room_name}</span>}
    {!roomOnly && appointment.equipment?.map(item => <span className="badge" key={item.id} title={item.category}>{item.name}</span>)}
  </div>;
}

export function AppointmentTable({ rows, clinic, user, onChange, onRescheduled, settings, settingsError }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
  settings?: ClinicSettingsResponse; settingsError?: string;
}) {
  const offline = useContext(OfflineWorkspace)?.offline;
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
        <ResourceBadges appointment={a} />
        {a.needs_scheduling_review && <small className="review-flag">Needs review: {a.scheduling_review_note || 'Availability changed'}</small>}
        <AppointmentDetails appointment={a} clinic={clinic} />
      </td>
      <td><AppointmentStatus appointment={a} />
        {!offline && can(user, 'appointments.read') && <button className="btn compact link-btn" onClick={() => setReminder(a)}>
          Messages<span className="sr-only"> for {a.patient}</span>
        </button>}</td>
      <td><AppointmentActions appointment={a} clinic={clinic} user={user} onChange={onChange} onRescheduled={onRescheduled}
        settings={settings} settingsError={settingsError} /></td>
    </tr>)}</tbody>
  </table></div>{!offline && reminder && <ReminderHistory id={reminder.id} patient={reminder.patient}
    clinic={clinic} onClose={() => setReminder(undefined)} />}</>;
}

const scheduleSections = [
  ['appointments', 'Appointments'], ['waitlist', 'Waitlist'], ['triage', 'Emergency triage'], ['attendance', 'Attendance & No-shows'],
] as const;

const scheduleViews = [
  ['list', 'Day (List)'], ['providers', 'Day (Providers)'], ['rooms', 'Day (Rooms)'], ['week', 'Week'],
] as const;

function ClinicDayBanner({ settings, day, clinic }: { settings?: ClinicSettingsResponse; day: string; clinic: Clinic }) {
  const { hours, closures } = clinicDay(settings, day, clinic);
  if (!hours?.is_closed && !closures.length) return null;
  return <aside className="panel workflow-banner clinic-day-banner" aria-label="Clinic hours and closures">
    <div><strong>{hours?.is_closed || closures.some(row => row.all_day) ? 'Clinic closed' : 'Partial-day clinic closure'}</strong>
      {hours?.is_closed && <p>Closed regular hours on {formatDay(day, clinic)}.</p>}
      {closures.map(row => <p key={row.id}>{row.all_day ? 'All day' : `${formatTime(row.start_time ?? '', clinic)}–${formatTime(row.end_time ?? '', clinic)}`} · {row.reason}</p>)}
    </div>
  </aside>;
}

export function Schedule({ rows, clinic, user, day, setDay, book, onChange, section, view, setView, settings, settingsError, pending, unavailable = false }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; day: string; setDay: (date: string) => void; book: () => void; onChange: () => void;
  section?: string; view: ScheduleView; setView: (view: ScheduleView) => void; settings?: ClinicSettingsResponse;
  settingsError: string; pending: boolean; unavailable?: boolean;
}) {
  const offline = useContext(OfflineWorkspace)?.offline;
  const activeSection = offline ? 'appointments' : scheduleSections.find(([key]) => key === section)?.[0] ?? 'appointments';
  const [roleFilter, setRoleFilter] = useState<'all' | 'veterinarian' | 'technician'>('all');
  const [dayShifts, setDayShifts] = useState<StaffShift[]>([]);

  useEffect(() => {
    if (offline || activeSection !== 'appointments' || !can(user, 'schedules.read')) return;
    let active = true;
    api<RosterResponse>(`staff-shifts?start=${day}&end=${day}`).then(res => {
      if (active) setDayShifts(res.shifts);
    }).catch(() => {});
    return () => { active = false; };
  }, [activeSection, day, rows.length, user, offline]);

  const filtered = rows.filter(a => {
    if (roleFilter === 'veterinarian') return a.provider_role === 'veterinarian';
    if (roleFilter === 'technician') return a.provider_role === 'technician' || Boolean(a.technician_id);
    return true;
  });

  const flaggedCount = rows.filter(a => a.needs_scheduling_review).length;
  const isWeek = view === 'week';
  const week = weekDates(day);
  const step = isWeek ? 7 : 1;
  const actions = { clinic, user, onChange, onRescheduled: setDay, settings, settingsError };
  const jumpToDay = (date: string) => { setDay(date); setView('list'); };
  const columnStaff = [
    ...(roleFilter !== 'technician' ? clinic.doctors : []),
    ...(roleFilter !== 'veterinarian' ? clinic.technicians : []),
  ];

  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Schedule</h1>
      <p>Book doctor and technician appointments, check shift availability, and manage the day’s schedule.</p></div>
      <div className="actions">
        {!offline && can(user, 'schedules.read') && <a className="btn" href="#roster"><Icon name="clock" size={16} /> Staff roster</a>}
        {!offline && can(user, 'appointments.book') && <button className="btn primary" title="Book appointment (Alt+B)"
          aria-keyshortcuts="Alt+B" onClick={book}><Icon name="plus" /> Book appointment</button>}
      </div></header>

    {!offline && <nav className="chart-sections" aria-label="Schedule sections">{scheduleSections.map(([key, label]) =>
      <a key={key} className="btn" href={key === 'appointments' ? '#schedule' : '#schedule/' + key}
        aria-current={activeSection === key ? 'page' : undefined}>{label}</a>)}</nav>}
    {activeSection === 'waitlist' && <Waitlist clinic={clinic} user={user} onChange={onChange} />}
    {activeSection === 'triage' && <EmergencyTriage clinic={clinic} user={user} />}
    {activeSection === 'attendance' && <AttendanceWorkspace clinic={clinic} user={user} />}
    {activeSection === 'appointments' && <>
    {!offline && <Alert error={settingsError && 'Could not load clinic settings: ' + settingsError} />}
    <ClinicDayBanner settings={settings} day={day} clinic={clinic} />
    {flaggedCount > 0 && (
      <p className="reconnecting" role="status">
        {flaggedCount} appointment{flaggedCount === 1 ? '' : 's'} {flaggedCount === 1 ? 'needs' : 'need'} scheduling review {isWeek ? 'this week' : 'on this day'}.
      </p>
    )}

    <section className="panel">
      <div className="panel-head roster-head"><div><h2>{isWeek ? 'Week of ' + formatDay(week[0]) : formatDay(day)}</h2>
        <p>{pending ? 'Loading appointments…' : unavailable ? 'Not available offline' : `${filtered.length} appointments · ${clinic.location}`}</p></div>
        <div className="date-controls">
          <button className="btn icon-btn" aria-label={isWeek ? 'Previous week' : 'Previous day'} onClick={() => setDay(shiftDate(day, -step))}><Icon name="back" /></button>
          <input aria-label="Schedule date" type="date" value={day} onChange={e => { if (e.target.value) setDay(e.target.value); }} />
          <button className="btn icon-btn" aria-label={isWeek ? 'Next week' : 'Next day'} onClick={() => setDay(shiftDate(day, step))}><Icon name="arrow" /></button>
          <button className="btn" onClick={() => setDay('')}>Today</button>
        </div>
      </div>

      <div className="schedule-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter appointments by staff role">
          {([['all', 'All visits'], ['veterinarian', 'Doctors (DVM)'], ['technician', 'Technicians']] as const).map(([key, label]) => (
            <button key={key} type="button" className={'pill' + (roleFilter === key ? ' active' : '')}
              aria-pressed={roleFilter === key} onClick={() => setRoleFilter(key)}>{label}</button>
          ))}
        </div>
        <div className="filter-pills" role="group" aria-label="Schedule layout">
          {scheduleViews.map(([key, label]) => <button key={key} type="button" className={'pill' + (view === key ? ' active' : '')}
            aria-pressed={view === key} onClick={() => setView(key)}>{label}</button>)}
        </div>
      </div>

      {pending ? <LoadingSkeleton label="Loading calendar…" /> : unavailable ? null : view === 'list' ? (
        <AppointmentTable rows={filtered} {...actions} />
      ) : view === 'rooms' ? (
        <RoomCalendar rows={filtered} dayRows={rows} {...actions} />
      ) : view === 'week' ? (
        <WeekCalendar rows={filtered} week={week} day={day} jumpToDay={jumpToDay} {...actions} />
      ) : (
        <div className="provider-columns">
          {columnStaff.map(member => {
            const memberAppts = filtered.filter(a => a.provider_id === member.id || a.technician_id === member.id);
            return (
              <section key={member.id} className="provider-col">
                <div className="provider-col-head">
                  <div>
                    <h3>{member.name}</h3>
                    {!offline && <small>{shiftSummaryFor(dayShifts, member.id, clinic)}</small>}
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
                      <ResourceBadges appointment={a} roomOnly />
                      {a.needs_scheduling_review && <p className="review-flag">Needs review: {a.scheduling_review_note}</p>}
                      <p className="board-status"><AppointmentStatus appointment={a} /></p>
                      <AppointmentDetails appointment={a} clinic={clinic} />
                      <AppointmentActions appointment={a} {...actions} />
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

type CalendarActions = {
  clinic: Clinic; user?: AuthUser; settings?: ClinicSettingsResponse; settingsError?: string;
  onChange: () => void; onRescheduled: (date: string) => void;
};

function RoomCalendar({ rows, dayRows, ...actions }: CalendarActions & { rows: Appointment[]; dayRows: Appointment[] }) {
  const rooms = new Map<string | null, { name: string; description: string }>(
    actions.settings?.resources.filter(resource => resource.kind === 'room' && resource.active)
      .map(room => [room.id, { name: room.name, description: categoryName(room.category) }]),
  );
  for (const row of rows) {
    if (!rooms.has(row.room_id)) rooms.set(row.room_id, {
      name: row.room_name ?? 'Unassigned room',
      description: row.room_id ? categoryName(row.room_category ?? 'room') : 'No room selected',
    });
  }
  const usage = equipmentUsage(dayRows);
  return <>
    <div className="equipment-summary workflow-body"><h3>Equipment usage</h3>
      {usage.length ? <div className="appointment-resources">{usage.map(([id, item]) =>
        <span key={id} className="badge">{item.name} · {item.count} visit{item.count === 1 ? '' : 's'}</span>)}</div>
        : <p className="muted">No equipment assigned for this day.</p>}
    </div>
    {rooms.size ? <div className="provider-columns">
      {[...rooms].map(([id, room]) => {
        const bookings = rows.filter(row => row.room_id === id);
        return <section className="provider-col" key={id ?? 'unassigned'}>
          <div className="provider-col-head"><div><h3>{room.name}</h3><small>{room.description}</small></div></div>
          {bookings.length ? bookings.map(appointment => <CalendarCard key={appointment.id} appointment={appointment} {...actions} />)
            : <p className="lane-empty">No bookings</p>}
        </section>;
      })}
    </div> : <Empty>No rooms or appointments to show.</Empty>}
  </>;
}

function WeekCalendar({ rows, week, day, jumpToDay, ...actions }: CalendarActions & {
  rows: Appointment[]; week: string[]; day: string; jumpToDay: (date: string) => void;
}) {
  return <div className="week-scroll" role="region" aria-label="Week calendar" tabIndex={0}>
    <div className="week-calendar">
      {week.map(date => {
        const availability = clinicDay(actions.settings, date, actions.clinic);
        const bookings = rows.filter(row => row.local_date === date).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
        return <section key={date} className={'provider-col week-day' + (date === day ? ' selected-day' : '')}>
          <div className="week-day-head">
            <button type="button" className="btn compact week-day-link" onClick={() => jumpToDay(date)}
              aria-label={'Open day schedule for ' + formatDay(date, actions.clinic)}>{formatDay(date, actions.clinic, 'short')}</button>
            <span className="badge">{availability.label}</span>
            {availability.closures.filter(row => !row.all_day).map(row =>
              <small key={row.id} className="review-flag" title={row.reason}>Closure {formatTime(row.start_time ?? '', actions.clinic)}–{formatTime(row.end_time ?? '', actions.clinic)}</small>)}
          </div>
          {bookings.length ? bookings.map(appointment => <CalendarCard key={appointment.id} appointment={appointment} week {...actions} />)
            : <p className="lane-empty">No bookings</p>}
        </section>;
      })}
    </div>
  </div>;
}

function CalendarCard({ appointment, week = false, ...actions }: CalendarActions & { appointment: Appointment; week?: boolean }) {
  const { clinic } = actions;
  const details = <>
    <small>{appointment.client} · {appointment.provider}</small>
    <AppointmentStatus appointment={appointment} />
    <ResourceBadges appointment={appointment} />
    {appointment.needs_scheduling_review && <small className="review-flag">Needs review: {appointment.scheduling_review_note}</small>}
    <AppointmentDetails appointment={appointment} clinic={clinic} />
    <AppointmentActions appointment={appointment} {...actions} />
  </>;
  const style = { borderLeft: `4px solid ${appointment.type_color || 'var(--green)'}` };
  const className = 'panel board-card calendar-card' + (appointment.needs_scheduling_review ? ' card-flagged' : '');
  if (week) return <details className={className} style={style}>
    <summary><strong>{appointment.patient}</strong><small>{formatTime(appointment.starts_at, clinic)} · {appointment.type}</small></summary>
    <div className="calendar-card-detail">{details}</div>
  </details>;
  return <article className={className} style={style}>
    <h3>{appointment.patient}</h3><p>{formatTime(appointment.starts_at, clinic)} · {appointment.type}</p>{details}
  </article>;
}

const boardConnection = { connecting: 'Connecting…', live: 'Live board', degraded: 'Delayed updates · reconnecting', reconnecting: 'Reconnecting…' };

const physicalAreas: Record<'all' | BoardArea, string> = {
  all: 'All', lobby: 'Lobby / Front desk', exam: 'Exam rooms', treatment: 'Treatment / Surgery', boarding: 'Boarding / Inpatient',
};

function OnSitePatients({ clinic, revision, canMove, onChange }: { clinic: Clinic; revision: number; canMove: boolean; onChange: () => void }) {
  const [data, setData] = useState<OnSiteBoard>();
  const [area, setArea] = useState<keyof typeof physicalAreas>('all');
  const [loadError, setLoadError] = useState('');
  const [moveError, setMoveError] = useState('');
  const [busy, setBusy] = useState<string>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    api<OnSiteBoard>('board/on-site', 'GET', undefined, { passive: true, signal: abort.signal }).then(snapshot => {
      if (!abort.signal.aborted) { setData(snapshot); setLoadError(''); }
    }).catch(e => { if (!abort.signal.aborted) setLoadError(errorText(e)); });
    return () => abort.abort();
  }, [revision]);

  async function move(appointmentId: string, physical_location: string | null) {
    setBusy(appointmentId); setMoveError('');
    try {
      await api('appointments/' + appointmentId + '/location', 'PATCH', { physical_location });
      onChange();
    } catch (e) { setMoveError(errorText(e)); } finally { setBusy(undefined); }
  }

  const visible = data?.patients.filter(row => area === 'all' || row.area === area);
  return <section className="panel detail-panel" aria-label="Patients on site">
    <div className="panel-head"><div><h2>Patients on site</h2><p>Physical locations across visits, boarding and inpatient care.</p></div></div>
    <div className="inpatient-actions" role="group" aria-label="Filter by physical location">
      {(Object.keys(physicalAreas) as (keyof typeof physicalAreas)[]).map(key =>
        <button className={'pill' + (area === key ? ' active' : '')} type="button" key={key} aria-pressed={area === key}
          onClick={() => setArea(key)}>{physicalAreas[key]}</button>)}
    </div>
    <Alert error={moveError || loadError} />
    {!data && !loadError && <p className="muted" role="status">Loading on-site patients…</p>}
    {visible?.length === 0 && <Empty>No patients in this area.</Empty>}
    {!!visible?.length && <div className="table-scroll"><table>
      <thead><tr><th>Patient</th><th>Physical location</th><th>Status</th><th>DVM / assigned staff</th><th>Time in status</th></tr></thead>
      <tbody>{visible.map(row => {
        return <tr key={row.patient_id}>
          <td>{row.patient}</td>
          <td>{row.physical_location}
            {canMove && row.kind === 'appointment' && row.appointment_id && <select className="compact"
              aria-label={'Change physical location for ' + row.patient} value="" disabled={!!busy} onChange={event => {
                const value = event.currentTarget.value;
                void move(row.appointment_id!, value === 'default' ? null : value.slice(1));
              }}>
              <option value="" disabled>Move location…</option><option value="default">Use status default</option>
              {data?.locations.map(location => <option key={location.name} value={'@' + location.name}>{location.name}</option>)}
            </select>}
          </td>
          <td>{row.kind === 'inpatient' ? 'Admitted' : row.kind === 'boarding' ? 'Boarding · Checked in' : labels[row.status as Status]}</td>
          <td>{[row.provider, row.technician].filter(Boolean).join(' · ') || 'Unassigned'}</td>
          <td><time dateTime={row.status_at} title={formatDateTime(row.status_at, clinic)}>{formatRelativeTime(row.status_at, now, clinic)}</time></td>
        </tr>;
      })}</tbody>
    </table></div>}
  </section>;
}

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

export function Board({ rows, clinic, user, onChange, connection = 'live', pending = false, showSnapshot = true, revision }: {
  rows: Appointment[]; clinic: Clinic; user?: AuthUser; onChange: () => void;
  connection?: keyof typeof boardConnection; pending?: boolean; showSnapshot?: boolean; revision: number;
}) {
  const workspace = useContext(OfflineWorkspace);
  const offline = workspace?.offline;
  const today = formatDay(clinic.today, clinic);
  const canStatus = !offline && can(user, 'appointments.status');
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
  const offerUndo = useOfferUndo();

  async function moveCard(appointment: Appointment, status: Status, acknowledgeFuture = false) {
    if (!canStatus || workspace?.state(appointment)?.phase === 'sending') return;
    if (status === 'checked_in' && appointment.local_date > clinic.today && !acknowledgeFuture) {
      setEarlyError('');
      setEarlyCheckIn(appointment);
      return;
    }
    setMoveError('');
    setMovingIds(ids => ids.includes(appointment.id) ? ids : [...ids, appointment.id]);
    try {
      const result = status === 'checked_in' && workspace
        ? await workspace.checkIn({ id: appointment.id, version: appointment.version, acknowledgeFuture })
        : await api<{ version: number }>('appointments/' + appointment.id + '/status', 'POST', {
          status, version: appointment.version, acknowledge_future: acknowledgeFuture,
        });
      setEarlyCheckIn(undefined);
      setEarlyError('');
      const toLane = laneForStatus(status);
      setAnnouncement(result === 'queued' ? appointment.patient + ': Check-in queued offline.'
        : `Moved ${appointment.patient} to ${toLane ? `${toLane.name} (${labels[status]})` : labels[status]}.`);
      if (result !== 'queued') onChange();
      offerMoveUndo(offerUndo, appointment, status, result, onChange);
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
      {!offline && <div className="inpatient-actions"><span className={'live ' + (connection === 'live' ? '' : 'live-degraded')} role="status"><i /> {boardConnection[connection]}</span>
        <a className="btn" href="#wall">Wall TV view</a></div>}</header>
    {!offline && <TriageBoardSummary />}
    {!offline && <OnSitePatients clinic={clinic} revision={revision} canMove={canStatus} onChange={onChange} />}
    <p className="sr-only" aria-live="polite">{announcement}</p>
    <Alert error={moveError} />
    {pending && <LoadingSkeleton label="Loading status board…" />}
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
          const appointmentDay = formatDay(a.starts_at, clinic);
          const change = workspace?.state(a);
          const draggable = (!change || change.phase === 'confirmed') && canDragStatus(a.status, canStatus);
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
            <p className="board-status"><AppointmentStatus appointment={a} /></p>
            <AppointmentDetails appointment={a} clinic={clinic} />
            {change?.phase !== 'queued' && (a.physical_location ?? locationLabel[a.status]) &&
              <small>{a.physical_location ?? locationLabel[a.status]} · <time dateTime={a.status_at} title={formatDateTime(a.status_at, clinic)}>{formatRelativeTime(a.status_at, undefined, clinic)}</time></small>}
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
    {!offline && activeDrag && <div className="panel board-card board-drag-ghost" aria-hidden="true"
      style={{ width: activeDrag.width, transform: `translate3d(${activeDrag.x - activeDrag.offsetX}px, ${activeDrag.y - activeDrag.offsetY}px, 0) rotate(1deg)` }}>
      <div className="table-patient"><PetIcon species={activeDrag.appointment.species} />
        <div><h3>{activeDrag.appointment.patient}</h3><small>{activeDrag.appointment.client}</small></div></div>
      <p className="board-status"><Badge status={activeDrag.appointment.status} /></p>
      {hoverTarget && <span className="board-drag-ghost-target">{hoverTarget.label}</span>}
    </div>}
    {!offline && earlyCheckIn && <Dialog title={'Check in ' + earlyCheckIn.patient + ' early?'}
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

function AppointmentStatus({ appointment }: { appointment: Appointment }) {
  const phase = useContext(OfflineWorkspace)?.state(appointment)?.phase;
  if (phase === 'queued' || phase === 'sending') {
    return <span className="badge badge-checked_in" role="status"><i />{phase === 'queued' ? 'Queued offline' : 'Checking in…'}</span>;
  }
  return <Badge status={appointment.status} />;
}

function AppointmentActions({ appointment: a, clinic, user, onChange, onRescheduled, onConflict, onMoved, settings, settingsError, disabled = false, primaryAction = false }: {
  appointment: Appointment; clinic: Clinic; user?: AuthUser; onChange: () => void; onRescheduled?: (date: string) => void;
  onConflict?: (message: string) => void; onMoved?: (appointment: Appointment, status: Status) => void; disabled?: boolean; primaryAction?: boolean;
  settings?: ClinicSettingsResponse; settingsError?: string;
}) {
  const workspace = useContext(OfflineWorkspace);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [cancelSeries, setCancelSeries] = useState(false);
  const [seriesNotice, setSeriesNotice] = useState('');
  const [early, setEarly] = useState(false);
  const [reschedule, setReschedule] = useState<Appointment>();
  const preflight = useStaffBookingPreflight(Boolean(reschedule) && !disabled, reschedule?.patient_id ?? '', settings, reschedule);
  const offerUndo = useOfferUndo();
  const canBook = can(user, 'appointments.book');
  const canOverrideClinicHours = can(user, 'schedules.manage');
  const canStatus = can(user, 'appointments.status');
  const canVisit = can(user, 'clinical.read');
  const canVisitTasks = !canVisit && can(user, 'clinical.tasks');
  const canBilling = can(user, 'billing.read') || can(user, 'billing.write');
  const canEstimate = can(user, 'estimate.read') && !['cancelled', 'no_show'].includes(a.status);
  const available = canStatus ? (flow[a.status] ?? []) : [];
  const isDisabled = busy || disabled;
  async function update(status: Status, reason?: string, acknowledgeFuture = false) {
    if (workspace?.offline && status !== 'checked_in') return;
    if (status === 'cancelled' && reason === undefined) { setCancel(true); return; }
    if (status === 'checked_in' && a.local_date > clinic.today && !acknowledgeFuture) { setEarly(true); return; }
    setBusy(true); setError('');
    try {
      const result = status === 'checked_in' && workspace
        ? await workspace.checkIn({ id: a.id, version: a.version, acknowledgeFuture })
        : await api<{ version: number }>('appointments/' + a.id + '/status', 'POST', {
          status, reason, version: a.version, acknowledge_future: acknowledgeFuture,
        });
      setCancel(false); setEarly(false);
      if (result !== 'queued') { onMoved?.(a, status); onChange(); }
      offerMoveUndo(offerUndo, a, status, result, onChange);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && onConflict && !cancel && !early) {
        onConflict(a.patient + ': ' + errorText(e));
      } else setError(errorText(e));
    } finally { setBusy(false); }
  }

  async function move(event: FormEvent<HTMLFormElement>) {
    const form = new FormData(event.currentTarget);
    const resources = resourcePayload(form);
    const data = formValues(event);
    if (!reschedule || preflight.pending) return;
    setBusy(true); setError('');
    try {
      const input: RescheduleInput = {
        date: data.date,
        time: data.time,
        provider_id: data.provider_id || reschedule.provider_id,
        technician_id: data.technician_id || null,
        override_reason: preflight.overrideReason || undefined,
        version: reschedule.version,
        ...(isRescheduleProcedure ? procedurePayload(data) : {}),
        ...resources,
        ...visitPayload(form),
      };
      const updated = await api<{ version: number }>('appointments/' + a.id, 'PATCH', input);
      const original: RescheduleInput = {
        date: reschedule.local_date, time: reschedule.local_time, version: updated.version,
        provider_id: reschedule.provider_id, technician_id: reschedule.technician_id,
        room_id: reschedule.room_id, equipment_ids: reschedule.equipment?.map(item => item.id),
        override_reason: reschedule.shift_override_reason || undefined,
        duration_minutes: (Date.parse(reschedule.ends_at) - Date.parse(reschedule.starts_at)) / 60000,
        additional_patient_ids: reschedule.patients?.filter(patient => patient.id !== reschedule.patient_id).map(patient => patient.id),
        ...(reschedule.is_telemedicine ? { video_link: reschedule.video_link } : {}),
        ...(reschedule.is_procedure ? { drop_off_time: reschedule.local_drop_off_time, pick_up_time: reschedule.local_pick_up_time,
          pre_op_instructions: reschedule.pre_op_instructions, fasting_hours: reschedule.fasting_hours } : {}),
      };
      offerUndo({ label: `Rescheduled ${reschedule.patient}.`, run: async () => {
        try { await api('appointments/' + a.id, 'PATCH', original); onRescheduled?.(original.date); }
        finally { onChange(); }
      } });
      setReschedule(undefined); onRescheduled?.(data.date); onChange();
    } catch (e) {
      const msg = errorText(e);
      if (e instanceof ApiError && e.status === 409 && msg.includes('override reason')) preflight.requireOverride();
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
    if (!busy) { close(); setError(''); }
  }
  const phase = workspace?.state(a)?.phase;
  const chartLink = user && canVisit && a.patient_id
    && <a className="btn compact" href={'#chart/' + a.patient_id}>Patient summary<span className="sr-only"> for {a.patient}</span></a>;
  const earlyDialog = early && <Dialog title={'Check in ' + a.patient + ' early?'}
    hint={'This appointment is scheduled for ' + formatDay(a.local_date) + '. Confirm only if the patient is here now.'}
    onClose={() => closeDialog(() => setEarly(false))}>
    <Alert error={error} /><div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => closeDialog(() => setEarly(false))}>Keep scheduled</button>
      <button className="btn primary" disabled={busy} onClick={() => update('checked_in', undefined, true)}>Confirm early check-in</button></div>
  </Dialog>;
  if (workspace?.offline || phase === 'queued') return <>
    <div className="actions appointment-actions">{chartLink}
      {!phase && available.some(([status]) => status === 'checked_in') &&
        <button className="btn compact soft" disabled={isDisabled} onClick={() => void update('checked_in')}>Check in</button>}
    </div>
    {!early && <Alert error={error} />}
    {earlyDialog}
  </>;
  const rescheduleType = reschedule ? settings?.appointment_types.find(type => type.id === reschedule.type_id) ??
    clinic.types.find(type => type.id === reschedule.type_id) : undefined;
  const rescheduleRole = rescheduleType?.provider_role ?? reschedule?.provider_role;
  const rescheduleRequiresTech = rescheduleType?.requires_technician ?? reschedule?.requires_technician;
  const isRescheduleProcedure = rescheduleType?.is_procedure ?? reschedule?.is_procedure;
  const eligibleProviders = eligibleOptions(rescheduleRole === 'technician' ? clinic.technicians : clinic.doctors,
    rescheduleType?.eligible_primary_provider_ids, Boolean(rescheduleType?.eligible_provider_ids.length));
  const eligibleTechnicians = eligibleOptions(clinic.technicians, rescheduleType?.eligible_technician_ids);
  const canCancelSeries = canStatus && !!a.series_id && (a.status === 'booked' || a.status === 'confirmed');
  const canSendIntake = !primaryAction && canBook && !['cancelled', 'no_show'].includes(a.status);
  const canSendUpdate = primaryAction && canStatus;

  const hasAnyAction = chartLink || (a.has_visit && (canVisit || canVisitTasks)) || canEstimate
    || ((a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling)
    || (!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed'))
    || (!primaryAction && canBook && a.needs_scheduling_review)
    || canCancelSeries || canSendIntake || canSendUpdate
    || available.length > 0;
  return <>
    <div className="actions appointment-actions">
      {a.has_visit && canVisit && <a className="btn compact" href={'#visit/' + a.id}>Visit notes<span className="sr-only"> for {a.patient}</span></a>}
      {chartLink}
      {a.has_visit && canVisitTasks && <a className="btn compact" href={'#tasks/' + a.id}>Staff tasks<span className="sr-only"> for {a.patient}</span></a>}
      {canEstimate && <a className="btn compact" href={'#estimate/' + a.id}>Estimate<span className="sr-only"> for {a.patient}</span></a>}
      {canSendIntake && <IntakeAction appointmentId={a.id} patient={a.patient} clinic={clinic} />}
      {canSendUpdate && <OwnerUpdateAction path={'appointments/' + a.id} patient={a.patient} clinic={clinic} disabled={isDisabled} />}
      {(a.status === 'ready_for_checkout' || a.status === 'checked_out') && canBilling &&
        <a className="btn compact soft" href={'#checkout/' + a.id}>{a.status === 'checked_out' ? 'Receipt' : 'Checkout'}<span className="sr-only"> for {a.patient}</span></a>}
      {!primaryAction && canBook && (a.status === 'booked' || a.status === 'confirmed') &&
        <button className="btn compact" onClick={() => { setError(''); setReschedule(a); }}>Reschedule<span className="sr-only"> {a.patient}</span></button>}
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
    {earlyDialog}
    {reschedule && <Dialog title={'Reschedule ' + a.patient} hint={a.type + ' · ' + a.provider}
      onClose={() => closeDialog(() => setReschedule(undefined))}>
      <form ref={preflight.form} onChange={preflight.changed} onSubmit={move}><div className="form-grid">
        <label>Date<input name="date" type="date" defaultValue={reschedule.local_date} required /></label>
        <label>Start time<input name="time" type="time" defaultValue={reschedule.local_time} required /></label>
        <label>{rescheduleRole === 'technician' ? 'Technician' : 'Provider'}
          <select name="provider_id" required defaultValue={reschedule.provider_id}>
            {!eligibleProviders.some(p => p.id === reschedule.provider_id) && (
              <option value={reschedule.provider_id}>{a.provider} (currently assigned)</option>
            )}
            {eligibleProviders.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {(rescheduleRole === 'veterinarian' || rescheduleRequiresTech || reschedule.technician_id) && (
          <label>Assisting technician{rescheduleRequiresTech ? ' (required)' : ' (optional)'}
            <select name="technician_id" required={rescheduleRequiresTech} defaultValue={reschedule.technician_id ?? ''}>
              <option value="">{rescheduleRequiresTech ? 'Select a technician' : 'None'}</option>
              {reschedule.technician_id && !eligibleTechnicians.some(t => t.id === reschedule.technician_id) && (
                <option value={reschedule.technician_id}>{a.technician} (currently assigned)</option>
              )}
              {eligibleTechnicians.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
        )}
      </div>
      <VisitPets clientId={reschedule.client_id} patientId={reschedule.patient_id} appointment={reschedule} />
      {reschedule.is_telemedicine && <VideoLinkField link={reschedule.video_link} />}
      <AppointmentResourceFields type={rescheduleType} settings={settings} settingsError={settingsError} appointment={reschedule} />
      {isRescheduleProcedure && <ProcedureFields appointment={reschedule} />}
      <BookingWarnings {...preflight} />
      {preflight.canOverride && <OverrideReason canOverrideClinicHours={canOverrideClinicHours}
        value={preflight.overrideReason} onChange={preflight.setOverrideReason} />}
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={() => closeDialog(() => setReschedule(undefined))}>Cancel</button>
        <button className="btn primary" disabled={busy || preflight.pending}>Save changes</button></div></form>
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

export function Booking({ clinic, day, patient, user, settings, settingsError, offline, onClose, onSaved }: {
  clinic: Clinic; day: string; patient?: Patient; user: AuthUser; settings?: ClinicSettingsResponse; settingsError?: string;
  offline: boolean; onClose: () => void; onSaved: (date: string) => void;
}) {
  const [clients, setClients] = useState<Client[]>([]);
  const [clientId, setClientId] = useState(patient?.client_id ?? '');
  const [patientId, setPatientId] = useState(patient?.id ?? '');
  const [typeId, setTypeId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [technicianId, setTechnicianId] = useState('');
  const [selectedDate, setSelectedDate] = useState(day);
  const [dayShifts, setDayShifts] = useState<StaffShift[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState(patient?.name ?? '');
  const [recurring, setRecurring] = useState(false);
  const [frequency, setFrequency] = useState<SeriesFrequency>('weekly');
  const [occurrences, setOccurrences] = useState('4');
  const preflight = useStaffBookingPreflight(!offline, patientId, settings);

  const types = settings?.appointment_types.filter(t => t.active) ?? clinic.types;
  const selectedType = types.find(t => t.id === typeId);
  const isTechLead = selectedType?.provider_role === 'technician';
  const primaryOptions = eligibleOptions(isTechLead ? clinic.technicians : clinic.doctors, selectedType?.eligible_primary_provider_ids,
    Boolean(selectedType?.eligible_provider_ids.length));
  const technicianOptions = eligibleOptions(clinic.technicians, selectedType?.eligible_technician_ids);
  const canOverrideClinicHours = can(user, 'schedules.manage');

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
    e.preventDefault();
    if (offline || preflight.pending) return;
    const form = new FormData(e.currentTarget);
    const resources = resourcePayload(form);
    const data = formValues(e);
    setBusy(true); setError('');
    try {
      const booking: BookingInput = {
        patient_id: patientId,
        provider_id: providerId,
        technician_id: technicianId || null,
        type_id: typeId,
        date: data.date,
        time: data.time,
        reason: data.reason,
        override_reason: preflight.overrideReason || undefined,
        ...(selectedType?.is_procedure ? procedurePayload(data) : {}),
        ...resources,
        ...visitPayload(form),
      };
      if (recurring) await seriesApi.create({ ...booking, frequency, occurrences: Number(occurrences) });
      else await api('appointments', 'POST', booking);
      onSaved(data.date);
    } catch (e) {
      const msg = errorText(e);
      if (e instanceof ApiError && e.status === 409 && msg.includes('override reason')) preflight.requireOverride();
      setError(msg);
    } finally { setBusy(false); }
  }

  return <Dialog title="Book appointment" hint={patient ? 'Patient: ' + patient.name : 'Choose a patient, visit type, staff, and time.'}
    onClose={() => { if (!busy) onClose(); }}>
    <form ref={preflight.form} onChange={preflight.changed} onSubmit={submit}>
      {!patient && <>
        <label>Find a client or pet<input value={search} onChange={e => { setSearch(e.target.value); setClientId(''); setPatientId(''); }} placeholder="Name, phone or microchip" /></label>
        <div className="form-grid"><label>Client<select required value={clientId}
          onChange={e => { setClientId(e.target.value); setPatientId(''); }}>
          <option value="">Select a client</option>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Patient<select required value={patientId} onChange={e => setPatientId(e.target.value)}>
          <option value="">Select a patient</option>{clients.find(c => c.id === clientId)?.patients.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label></div>
      </>}
      {clientId && patientId && <VisitPets key={`pets-${clientId}-${patientId}`} clientId={clientId} patientId={patientId} />}
      <div className="form-grid">
        <label>Visit type<select name="type_id" required value={typeId} onChange={e => {
          setTypeId(e.target.value);
          setProviderId('');
          setTechnicianId('');
        }}><option value="">Select a type</option>
          {types.map(t => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.duration_minutes}m · {t.provider_role === 'technician' ? 'Tech' : t.requires_technician ? 'DVM + Tech' : 'DVM'})
            </option>
          ))}</select></label>
        <label>{isTechLead ? 'Technician' : 'Doctor (DVM)'}
          <select name="provider_id" required value={providerId} onChange={e => {
            setProviderId(e.target.value);
            if (technicianId === e.target.value) setTechnicianId('');
          }}>
            <option value="">Select {isTechLead ? 'a technician' : 'a doctor'}</option>
            {primaryOptions.map(p => (
              <option key={p.id} value={p.id}>{p.name} ({shiftSummaryFor(dayShifts, p.id, clinic)})</option>
            ))}
          </select>
        </label>
        {(!isTechLead || selectedType?.requires_technician) && (
          <label>Assisting technician{selectedType?.requires_technician ? ' (required)' : ' (optional)'}
            <select name="technician_id" required={Boolean(selectedType?.requires_technician)} value={technicianId} onChange={e => setTechnicianId(e.target.value)}>
              <option value="">{selectedType?.requires_technician ? 'Select a technician' : 'None'}</option>
              {technicianOptions.filter(t => t.id !== providerId).map(t => (
                <option key={t.id} value={t.id}>{t.name} ({shiftSummaryFor(dayShifts, t.id, clinic)})</option>
              ))}
            </select>
          </label>
        )}
        <label>Date<input name="date" type="date" value={selectedDate} onChange={e => setSelectedDate(e.target.value)} required /></label>
        <label>Start time ({clinic.time_zone.split('/').at(-1)?.replaceAll('_', ' ')})<input name="time" type="time" required /></label>
      </div>
      <ClinicDayBanner settings={settings} day={selectedDate} clinic={clinic} />
      <AppointmentResourceFields key={`resources-${typeId}`} type={selectedType} settings={settings} settingsError={settingsError} />
      {selectedType?.is_telemedicine && <VideoLinkField key={`video-${typeId}`} />}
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
      {selectedType?.is_procedure && <ProcedureFields key={`procedure-${selectedType.id}`} />}
      <label>Reason for visit<textarea name="reason" rows={3} required maxLength={500} /></label>
      <BookingWarnings {...preflight} />
      {preflight.canOverride && <OverrideReason canOverrideClinicHours={canOverrideClinicHours}
        value={preflight.overrideReason} onChange={preflight.setOverrideReason} />}
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn primary" disabled={offline || busy || !patientId || preflight.pending}>{busy ? 'Booking…' : recurring ? 'Book series' : 'Book appointment'}</button></div>
      {offline && <p role="status">Reconnect to book this appointment.</p>}
    </form>
  </Dialog>;
}
