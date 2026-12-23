import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, can, errorText } from './api.js';
import type { AuthUser, Clinic, RosterResponse, ShiftKind, StaffShift } from './api.js';
import { Alert, Dialog, Empty, Icon, RoleBadge, formValues } from './ui.js';
import { CredentialAlerts } from './staff-credentials.js';
import { addDays, RequestWorkspace, TimeClockWorkspace } from './workforce.js';
import { KIND_LABELS, PersonalRoster, useMyRoster } from './personal-roster.js';
import { CoverageRules, ShiftRotations } from './roster-rotations.js';
import { OnCallRota } from './on-call-rota.js';

function shortDay(isoDate: string): { weekday: string; label: string } {
  const d = new Date(isoDate + 'T00:00:00Z');
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(d);
  const label = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d);
  return { weekday, label };
}

export function RosterScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  return <RosterWorkspace key={user.id} clinic={clinic} user={user} />;
}

function RosterWorkspace({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const schedules = can(user, 'schedules.read');
  const canManage = can(user, 'schedules.manage');
  const [tab, setTab] = useState<'mine' | 'weekly' | 'rotations' | 'on-call' | 'time-off-requests' | 'shift-swaps' | 'clock'>(
    schedules ? 'weekly' : 'mine',
  );
  const section = schedules || tab === 'clock' ? tab : 'mine';
  const roster = useMyRoster(user, section);
  const unread = roster.data?.unread_count ?? 0;
  return <>
    <header className="page-head">
      <div>
        <div className="eyebrow">STAFF SCHEDULING</div>
        <h1>Staff roster</h1>
        <p>{schedules ? 'Plan coverage, manage schedule requests, and track hours worked.' : 'View your shifts, check schedule changes, and track hours worked.'}</p>
      </div>
    </header>
    <nav className="filter-pills workforce-nav" aria-label="Staff roster sections">
      {([['mine', 'My roster'], ['weekly', 'Weekly roster'], ['rotations', 'Rotations'], ['on-call', 'On-call rota'],
        ['time-off-requests', 'Time off'], ['shift-swaps', 'Shift swaps'], ['clock', 'Time clock']] as const)
        .filter(([key]) => schedules || key === 'mine' || key === 'clock')
        .map(([key, label]) => <button key={key} type="button" className={'pill' + (section === key ? ' active' : '')}
          aria-current={section === key ? 'true' : undefined} onClick={() => setTab(key)}>{label}
          {key === 'mine' && unread > 0 && <span className="roster-unread" aria-label={`${unread} unread notifications`}>{unread}</span>}
        </button>)}
    </nav>
    {(section === 'weekly' || (!schedules && section === 'clock')) && <CredentialAlerts />}
    {section === 'mine' && <PersonalRoster user={user} roster={roster} />}
    {section === 'weekly' && <WeeklyRoster clinic={clinic} user={user} />}
    {section === 'rotations' && <ShiftRotations today={clinic.today} canManage={canManage} />}
    {section === 'on-call' && <OnCallRota today={clinic.today} user={user} canManage={canManage} />}
    {(section === 'time-off-requests' || section === 'shift-swaps') &&
      <RequestWorkspace key={section} kind={section} clinic={clinic} user={user} />}
    {section === 'clock' && <TimeClockWorkspace clinic={clinic} user={user} />}
  </>;
}

function WeeklyRoster({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [weekStart, setWeekStart] = useState(clinic.today);
  const [roleFilter, setRoleFilter] = useState<'all' | 'veterinarian' | 'technician' | 'kennel'>('all');
  const [data, setData] = useState<RosterResponse>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<{ shift?: StaffShift; staffId?: string; date?: string }>();
  const [showTemplate, setShowTemplate] = useState(false);
  const [showRules, setShowRules] = useState(false);

  const canManage = can(user, 'schedules.manage');
  const weekEnd = addDays(weekStart, 6);

  useEffect(() => {
    let active = true;
    const query = `staff-shifts?start=${weekStart}&end=${weekEnd}&all_staff=true` + (roleFilter === 'all' ? '' : `&role=${roleFilter}`);
    api<RosterResponse>(query).then(res => {
      if (active) { setData(res); setError(''); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [weekStart, weekEnd, roleFilter, revision]);

  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));

  function handleFlagged(flagged?: { patient: string; local_time: string; note: string }[]) {
    if (flagged?.length) {
      setNotice(
        `${flagged.length} booked appointment${flagged.length === 1 ? '' : 's'} flagged for scheduling review: `
        + flagged.map(f => `${f.patient} (${f.local_time})`).join(', ')
        + '. Open the Schedule tab to resolve.',
      );
    }
  }

  return <>
    <Alert error={error} />
    {notice && <p className="reconnecting" role="status">{notice}</p>}

    <section className="panel">
      <div className="panel-head">
        <div><h2>Weekly roster</h2><p>View scheduled shifts, breaks, and approved time off.</p></div>
        {canManage && <div className="actions">
          <button type="button" className="btn" onClick={() => setShowRules(true)}>Coverage rules</button>
          <button type="button" className="btn" onClick={() => setShowTemplate(true)}>
            <Icon name="calendar" size={16} /> Apply weekday template
          </button>
          <button type="button" className="btn primary" onClick={() => setEditing({ date: weekStart })}>
            <Icon name="plus" size={16} /> Add shift or block
          </button>
        </div>}
      </div>
      <div className="panel-head roster-head">
        <div className="filter-pills" role="group" aria-label="Filter by staff role">
          {([
            ['all', 'All staff'],
            ['veterinarian', 'Doctors (DVM)'],
            ['technician', 'Technicians'],
            ['kennel', 'Kennel / Boarding'],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" className={'pill' + (roleFilter === key ? ' active' : '')}
              onClick={() => setRoleFilter(key)}>{label}</button>
          ))}
        </div>
        <div className="date-controls">
          <button type="button" className="btn icon-btn" aria-label="Previous week" onClick={() => setWeekStart(addDays(weekStart, -7))}>
            <Icon name="back" />
          </button>
          <input aria-label="Week start date" type="date" value={weekStart} onChange={e => { if (e.target.value) setWeekStart(e.target.value); }} />
          <button type="button" className="btn icon-btn" aria-label="Next week" onClick={() => setWeekStart(addDays(weekStart, 7))}>
            <Icon name="arrow" />
          </button>
          <button type="button" className="btn" onClick={() => setWeekStart(clinic.today)}>This week</button>
        </div>
      </div>

      {!data && !error && <p className="muted" style={{ padding: '18px 20px' }}>Loading staff roster…</p>}
      {data && !data.staff.length && <Empty>No active staff match this filter.</Empty>}
      {data && data.staff.length > 0 && (
        <div className="table-scroll">
          <table className="roster-table">
            <thead>
              <tr>
                <th className="roster-staff-col">Staff member</th>
                {days.map(day => {
                  const cov = data.coverage.find(c => c.date === day);
                  const { weekday, label } = shortDay(day);
                  return <th key={day} className={day === clinic.today ? 'roster-today-col' : ''}>
                    <div className="roster-day-head">
                      <strong>{weekday}</strong>
                      <span>{label}</span>
                    </div>
                    {cov && (
                      <div className="roster-coverage">
                        <span>{cov.doctors} DVM · {cov.technicians} Tech</span>
                        {cov.warnings.length > 0 && (
                          <details className="coverage-alerts">
                            <summary className="coverage-warn">Low coverage</summary>
                            <ul>{cov.rule_alerts.length
                              ? cov.rule_alerts.map(alert => <li key={alert.rule_id + alert.message}>{alert.rule_name}: {alert.message}</li>)
                              : cov.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
                          </details>
                        )}
                      </div>
                    )}
                  </th>;
                })}
              </tr>
            </thead>
            <tbody>
              {data.staff.map(member => (
                <tr key={member.id}>
                  <td className="roster-staff-col">
                    <strong>{member.name}</strong>
                    <div style={{ marginTop: 4 }}><RoleBadge role={member.role} /></div>
                  </td>
                  {days.map(day => {
                    const cellShifts = data.shifts.filter(s => s.staff_id === member.id && s.shift_date === day);
                    return <td key={day} className={'roster-cell' + (day === clinic.today ? ' roster-today-col' : '')}>
                      <div className="shift-stack">
                        {cellShifts.map(sh => (
                          <button
                            key={sh.id}
                            type="button"
                            className={`shift-chip shift-${sh.kind}`}
                            disabled={!canManage}
                            onClick={() => canManage && setEditing({ shift: sh })}
                            title={sh.notes || KIND_LABELS[sh.kind]}
                          >
                            <strong>{sh.start_time}–{sh.end_time}</strong>
                            <span>{KIND_LABELS[sh.kind]}</span>
                          </button>
                        ))}
                        {canManage && (
                          <button
                            type="button"
                            className="shift-add-btn"
                            aria-label={`Add shift for ${member.name} on ${day}`}
                            onClick={() => setEditing({ staffId: member.id, date: day })}
                          >+ Add</button>
                        )}
                      </div>
                    </td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>

    {showRules && canManage && <CoverageRules onClose={() => setShowRules(false)} onChange={() => setRevision(v => v + 1)} />}

    {editing && data && (
      <ShiftDialog
        staff={data.staff}
        shift={editing.shift}
        defaultStaffId={editing.staffId}
        defaultDate={editing.date ?? weekStart}
        onClose={() => setEditing(undefined)}
        onSaved={flagged => {
          setEditing(undefined);
          handleFlagged(flagged);
          setRevision(v => v + 1);
        }}
      />
    )}

    {showTemplate && data && (
      <TemplateDialog
        staff={data.staff}
        weekStart={weekStart}
        onClose={() => setShowTemplate(false)}
        onSaved={(created, skipped) => {
          setShowTemplate(false);
          setNotice(`Applied template: ${created} shift${created === 1 ? '' : 's'} added` + (skipped ? `, ${skipped} skipped due to existing entries.` : '.'));
          setRevision(v => v + 1);
        }}
      />
    )}
  </>;
}

function ShiftDialog({ staff, shift, defaultStaffId, defaultDate, onClose, onSaved }: {
  staff: { id: string; name: string; role: string }[];
  shift?: StaffShift;
  defaultStaffId?: string;
  defaultDate: string;
  onClose: () => void;
  onSaved: (flagged?: { patient: string; local_time: string; note: string }[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    const values = formValues(e);
    setBusy(true); setError('');
    try {
      if (shift) {
        const res = await api<{ flagged_appointments?: { patient: string; local_time: string; note: string }[] }>(
          'staff-shifts/' + shift.id,
          'PATCH',
          {
            shift_date: values.shift_date,
            start_time: values.start_time,
            end_time: values.end_time,
            kind: values.kind,
            notes: values.notes,
          },
        );
        onSaved(res.flagged_appointments);
      } else {
        const res = await api<{ flagged_appointments?: { patient: string; local_time: string; note: string }[] }>(
          'staff-shifts',
          'POST',
          {
            staff_id: values.staff_id,
            shift_date: values.shift_date,
            start_time: values.start_time,
            end_time: values.end_time,
            kind: values.kind,
            notes: values.notes,
          },
        );
        onSaved(res.flagged_appointments);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!shift) return;
    setBusy(true); setError('');
    try {
      const res = await api<{ flagged_appointments?: { patient: string; local_time: string; note: string }[] }>(
        'staff-shifts/' + shift.id,
        'DELETE',
      );
      onSaved(res.flagged_appointments);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={shift ? 'Edit shift or block' : 'Add shift or block'}
      hint="Changes that conflict with existing appointments flag them for staff review."
      onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        {!shift && (
          <label>Staff member
            <select name="staff_id" required defaultValue={defaultStaffId ?? ''}>
              <option value="">Select staff member</option>
              {staff.map(s => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
            </select>
          </label>
        )}
        <div className="form-grid">
          <label>Date<input name="shift_date" type="date" required defaultValue={shift?.shift_date ?? defaultDate} /></label>
          <label>Type
            <select name="kind" required defaultValue={shift?.kind ?? 'shift'}>
              <option value="shift">Regular shift</option>
              <option value="break">Break</option>
              <option value="time_off">Time off / Leave</option>
              <option value="on_call">On call</option>
            </select>
          </label>
          <label>Start time<input name="start_time" type="time" required defaultValue={shift?.start_time ?? '08:00'} /></label>
          <label>End time<input name="end_time" type="time" required defaultValue={shift?.end_time ?? '17:00'} /></label>
        </div>
        <label>Notes<textarea name="notes" rows={2} maxLength={300} defaultValue={shift?.notes ?? ''} placeholder="Optional notes (e.g. Surgery AM, lunch break)" /></label>
        <Alert error={error} />
        <div className="dialog-actions">
          {shift && <button type="button" className="btn" disabled={busy} onClick={() => void remove()}>Delete</button>}
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Dialog>
  );
}

function TemplateDialog({ staff, weekStart, onClose, onSaved }: {
  staff: { id: string; name: string; role: string }[];
  weekStart: string;
  onClose: () => void;
  onSaved: (created: number, skipped: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [days, setDays] = useState<number[]>([0, 1, 2, 3, 4]);

  function toggleDay(offset: number) {
    setDays(prev => prev.includes(offset) ? prev.filter(d => d !== offset) : [...prev, offset].sort((a, b) => a - b));
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    const values = formValues(e);
    if (!days.length) { setError('Select at least one day.'); return; }
    setBusy(true); setError('');
    try {
      const res = await api<{ created: number; skipped: number }>('staff-shifts/apply-template', 'POST', {
        staff_id: values.staff_id,
        week_start: weekStart,
        days,
        start_time: values.start_time,
        end_time: values.end_time,
        notes: values.notes,
      });
      onSaved(res.created, res.skipped);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Apply shift template" hint={`Populate recurring shifts for the week starting ${weekStart}.`} onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <label>Staff member
          <select name="staff_id" required defaultValue="">
            <option value="">Select staff member</option>
            {staff.map(s => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
          </select>
        </label>
        <div className="form-grid">
          <label>Start time<input name="start_time" type="time" required defaultValue="08:00" /></label>
          <label>End time<input name="end_time" type="time" required defaultValue="17:00" /></label>
        </div>
        <div style={{ marginBottom: 11 }}>
          <span style={{ display: 'block', fontSize: 13, fontWeight: 660, color: 'var(--muted)', marginBottom: 6 }}>Days in this week</span>
          <div className="filter-pills">
            {Array.from({ length: 7 }, (_, i) => {
              const iso = addDays(weekStart, i);
              const { weekday, label } = shortDay(iso);
              return (
                <button key={i} type="button" className={'pill' + (days.includes(i) ? ' active' : '')} onClick={() => toggleDay(i)}>
                  {weekday} {label}
                </button>
              );
            })}
          </div>
        </div>
        <label>Notes<input name="notes" maxLength={300} placeholder="Optional shift note" /></label>
        <Alert error={error} />
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Applying…' : 'Apply template'}</button>
        </div>
      </form>
    </Dialog>
  );
}
