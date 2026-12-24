import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, can, errorText, formatDate, formatDateTime, formatTime, type AuthUser, type Clinic, type RosterResponse, type ShiftSwapRequest,
  type StaffShift, type TimeOffRequest, type Timesheet } from './api.js';
import { Alert, Dialog, Empty, Icon, RoleBadge, formValues } from './ui.js';

export function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

type RequestKind = 'time-off-requests' | 'shift-swaps';
type Request = TimeOffRequest | ShiftSwapRequest;
type Flagged = { id: string; patient: string; local_time: string };
const statusStyle = { pending: 'booked', approved: 'confirmed', denied: 'cancelled', cancelled: 'cancelled' };
const requestTitle = { 'time-off-requests': 'Time-off requests', 'shift-swaps': 'Shift swap requests' };

export function RequestWorkspace({ kind, clinic, user }: { kind: RequestKind; clinic: Clinic; user: AuthUser }) {
  const [requests, setRequests] = useState<Request[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [resolving, setResolving] = useState<{ request: Request; decision: 'approved' | 'denied' | 'cancelled' }>();
  const canManage = can(user, 'schedules.manage');

  useEffect(() => {
    let current = true;
    api<{ requests: Request[] }>(kind).then(result => {
      if (current) setRequests(result.requests);
    }).catch(err => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [kind, revision]);

  async function create(body: Record<string, string>) {
    setBusy(true); setError(''); setNotice('');
    try {
      await api(kind, 'POST', body);
      setRevision(v => v + 1);
      setNotice('Request submitted for manager review.');
      return true;
    } catch (err) { setError(errorText(err)); return false; }
    finally { setBusy(false); }
  }

  async function resolve(event: FormEvent<HTMLFormElement>) {
    const fields = formValues(event);
    if (!resolving) return;
    setBusy(true); setError(''); setNotice('');
    const { request, decision } = resolving;
    try {
      const result = await api<{ flagged_appointments?: Flagged[] }>(
        kind + '/' + request.id + (decision === 'cancelled' ? '/cancel' : '/decide'), 'POST', { decision, review_note: fields.review_note },
      );
      setResolving(undefined);
      setRevision(v => v + 1);
      const flagged = [...new Map(result.flagged_appointments?.map(a => [a.id, a])).values()];
      setNotice(`Request ${decision}.` + (flagged.length ? ' Flagged for scheduling review: '
        + flagged.map(a => `${a.patient} (${formatTime(a.local_time)})`).join(', ') + '.' : ''));
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  function choose(request: Request, decision: 'approved' | 'denied' | 'cancelled') {
    setError('');
    setResolving({ request, decision });
  }

  return <div className="workflow-stack">
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>{kind === 'time-off-requests' ? 'Request time off' : 'Request a shift swap'}</h2>
          <p>{kind === 'time-off-requests'
            ? 'Approved time off appears in the weekly roster and updates availability.'
            : 'Ask a colleague to cover a shift, or propose exchanging two shifts. A manager must approve the change.'}</p>
        </div>
      </div>
      <RequestForm kind={kind} clinic={clinic} user={user} canManage={canManage} busy={busy} onSubmit={create} />
    </section>
    {!resolving && <Alert error={error} />}
    {notice && <p className="success" role="status">{notice}</p>}
    <section className="panel">
      <div className="panel-head">
        <div><h2>{requestTitle[kind]}</h2><p>{canManage ? 'Review pending requests and past decisions.' : 'Track your requests and manager decisions.'}</p></div>
      </div>
      {!requests && !error && <div className="workflow-body muted" role="status">Loading requests…</div>}
      {requests?.length === 0 && <Empty>No requests yet.</Empty>}
      {!!requests?.length && <div className="table-scroll"><table>
        <thead><tr><th>Staff</th><th>{kind === 'shift-swaps' ? 'Proposed shifts' : 'Dates & hours'}</th><th>Reason</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{requests.map(request => {
          const timeOff = 'staff_id' in request;
          const ownerId = timeOff ? request.staff_id : request.requester_id;
          const name = timeOff ? request.staff_name : request.requester_name;
          return <tr key={request.id}>
            <td><strong>{name}</strong>{!timeOff && <small>With {request.target_staff_name}</small>}</td>
            <td>{timeOff ? <>
              {formatDate(request.start_date)}{request.end_date !== request.start_date && ' to ' + formatDate(request.end_date)}
              <small>{formatTime(request.start_time)}–{formatTime(request.end_time)}</small>
            </> : <>
              {request.requester_shift_start ? formatDateTime(request.requester_shift_start) : 'Original shift unavailable'}
              <small>{request.target_shift_start ? formatDateTime(request.target_shift_start)
                : request.target_shift_required ? 'Target shift unavailable' : 'Coverage only'}</small>
            </>}</td>
            <td>{request.reason || '—'}</td>
            <td><span className={'badge badge-' + statusStyle[request.status]}><i />{request.status}</span>
              {request.review_note && <small>{request.review_note}</small>}
            </td>
            <td>{request.status === 'pending' && <div className="actions">
              {canManage && <>
                <button className="btn primary compact" disabled={busy} onClick={() => choose(request, 'approved')}>Approve<span className="sr-only"> request from {name}</span></button>
                <button className="btn compact" disabled={busy} onClick={() => choose(request, 'denied')}>Deny<span className="sr-only"> request from {name}</span></button>
              </>}
              {(canManage || user.id === ownerId) && <button className="btn compact" disabled={busy} onClick={() => choose(request, 'cancelled')}>Cancel<span className="sr-only"> request from {name}</span></button>}
            </div>}</td>
          </tr>;
        })}</tbody>
      </table></div>}
    </section>
    {resolving && <Dialog title={resolving.decision === 'approved' ? 'Approve request' : resolving.decision === 'denied' ? 'Deny request' : 'Cancel request'}
      onClose={() => { if (!busy) { setResolving(undefined); setError(''); } }}>
      <form onSubmit={resolve}>
        {resolving.decision === 'cancelled' ? <p>Cancel this pending request?</p>
          : <label>Review note (optional)<textarea name="review_note" maxLength={500} disabled={busy} /></label>}
        <Alert error={error} />
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => { setResolving(undefined); setError(''); }}>Back</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Confirm'}</button>
        </div>
      </form>
    </Dialog>}
  </div>;
}

function RequestForm({ kind, clinic, user, canManage, busy, onSubmit }: {
  kind: RequestKind; clinic: Clinic; user: AuthUser; canManage: boolean; busy: boolean;
  onSubmit: (fields: Record<string, string>) => Promise<boolean>;
}) {
  const [rangeStart, setRangeStart] = useState(clinic.today);
  const [staffShifts, setStaffShifts] = useState<{ date: string; data: RosterResponse }>();
  const [error, setError] = useState('');
  const [target, setTarget] = useState('');
  const isSwap = kind === 'shift-swaps';
  const needsRoster = isSwap || canManage;

  useEffect(() => {
    if (!needsRoster) return;
    let current = true;
    setError('');
    const end = isSwap ? addDays(rangeStart, 30) : rangeStart;
    api<RosterResponse>(`staff-shifts?start=${rangeStart}&end=${end}&all_staff=true`).then(data => {
      if (current) setStaffShifts({ date: rangeStart, data });
    }).catch(err => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [isSwap, needsRoster, rangeStart]);

  const roster = staffShifts?.date === rangeStart ? staffShifts.data : undefined;
  const working = roster?.shifts.filter(shift => shift.kind === 'shift' || shift.kind === 'on_call') ?? [];
  const ownsShift = working.some(shift => shift.staff_id === user.id);

  async function submit(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const values = formValues(event);
    if (!values.target_shift_id) delete values.target_shift_id;
    if (await onSubmit(values)) {
      form.reset();
      setTarget('');
    }
  }

  const shiftOption = (shift: StaffShift) => <option key={shift.id} value={shift.id}>
    {formatDate(shift.shift_date)} · {formatTime(shift.start_time)}–{formatTime(shift.end_time)}
  </option>;

  return <form className="workforce-filters workflow-body" onSubmit={submit}>
    {isSwap ? <>
      <label>Find shifts from<input type="date" value={rangeStart} disabled={busy}
        onChange={e => { if (e.target.value) setRangeStart(e.target.value); }} /></label>
      <label>Your shift<select key={rangeStart} name="requester_shift_id" required defaultValue="" disabled={busy || !ownsShift}>
        <option value="">{roster ? (ownsShift ? 'Choose your shift' : 'No working shifts in the next 31 days') : 'Loading shifts…'}</option>
        {working.filter(shift => shift.staff_id === user.id).map(shiftOption)}
      </select></label>
      <label>Colleague<select name="target_staff_id" value={target} required disabled={busy || !roster}
        onChange={e => setTarget(e.target.value)}>
        <option value="">Choose a colleague</option>
        {roster?.staff.filter(s => s.id !== user.id).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>
      <label>Their shift (optional)<select name="target_shift_id" key={target + rangeStart} disabled={busy || !target || !roster}>
        <option value="">Coverage only</option>
        {working.filter(shift => shift.staff_id === target).map(shiftOption)}
      </select></label>
    </> : <>
      {canManage && <label>Staff member<select name="staff_id" defaultValue={user.id} disabled={busy || !roster} required>
        <option value={user.id}>{user.name} (you)</option>
        {roster?.staff.filter(s => s.id !== user.id).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select></label>}
      <label>Start date<input type="date" name="start_date" required defaultValue={clinic.today} disabled={busy} /></label>
      <label>End date<input type="date" name="end_date" required defaultValue={clinic.today} disabled={busy} /></label>
      <label>Start time<input type="time" name="start_time" required defaultValue="08:00" disabled={busy} /></label>
      <label>End time<input type="time" name="end_time" required defaultValue="18:00" disabled={busy} /></label>
    </>}
    <label>Reason (optional)<input name="reason" maxLength={500} disabled={busy} /></label>
    <button className="btn primary" disabled={busy || (isSwap && !ownsShift) || (needsRoster && !roster)}>Submit request</button>
    <Alert error={error} />
  </form>;
}

export function TimeClockWorkspace({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [data, setData] = useState<Timesheet>();
  const [revision, setRevision] = useState(0);
  const [allStaff, setAllStaff] = useState(false);
  const [start, setStart] = useState(addDays(clinic.today, -6));
  const [end, setEnd] = useState(clinic.today);
  const [clockError, setClockError] = useState('');
  const [sheetError, setSheetError] = useState('');
  const [exportError, setExportError] = useState('');
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [notes, setNotes] = useState('');
  const manages = can(user, 'schedules.manage') || can(user, 'staff.manage');
  const canViewAll = manages || can(user, 'reports.financial');
  const canExport = manages || (can(user, 'reports.financial') && can(user, 'reports.export'));
  const validRange = !!(start && end && start <= end);

  useEffect(() => {
    if (!validRange) return;
    let current = true;
    setSheetError('');
    api<Timesheet>(`time-clock?start=${start}&end=${end}&all=${canViewAll && allStaff}`).then(next => {
      if (current) setData(next);
    }).catch(err => { if (current) setSheetError(errorText(err)); });
    return () => { current = false; };
  }, [start, end, allStaff, canViewAll, validRange, revision]);

  async function clock(action: 'clock-in' | 'clock-out' | 'break-start' | 'break-end') {
    setBusy(true); setClockError('');
    try {
      const entry = await api<Timesheet['active']>('time-clock/' + action, 'POST', action === 'clock-in' ? { notes } : undefined);
      setData(previous => previous && { ...previous, active: action === 'clock-out' ? null : entry });
      if (action === 'clock-in') setNotes('');
      setRevision(v => v + 1);
    } catch (err) { setClockError(errorText(err)); }
    finally { setBusy(false); }
  }

  async function download() {
    setExporting(true); setExportError('');
    try {
      const response = await fetch(`/api/v1/time-clock/export?start=${start}&end=${end}`);
      if (!response.ok) throw new Error((await response.json()).message ?? 'Could not export payroll.');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `payroll-${start}-to-${end}.csv`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setExportError(errorText(err)); }
    finally { setExporting(false); }
  }

  const active = data?.active;

  return <div className="workflow-stack">
    <section className="panel">
      <div className="panel-head">
        <div><h2>Time clock</h2>
          <p role="status">{!data ? 'Loading clock status…' : !active ? 'You are clocked out.' : active.break_start_at
            ? 'On break since ' + formatTime(active.break_start_at, clinic) : 'Clocked in since ' + formatTime(active.clock_in_at, clinic)}</p>
        </div>
      </div>
      <div className="workflow-body">
        <Alert error={clockError} />
        <div className="workforce-filters">
          {data && !active && <>
            <label>Shift notes (optional)<input value={notes} onChange={e => setNotes(e.target.value)} maxLength={500} disabled={busy} /></label>
            <button className="btn primary" disabled={busy} onClick={() => void clock('clock-in')}>Clock in</button>
          </>}
          {active && <>
            {active.break_start_at
              ? <button className="btn primary" disabled={busy} onClick={() => void clock('break-end')}>End break</button>
              : <button className="btn" disabled={busy} onClick={() => void clock('break-start')}>Start break</button>}
            <button className="btn" disabled={busy} onClick={() => void clock('clock-out')}>Clock out</button>
          </>}
        </div>
      </div>
    </section>
    <section className="panel">
      <div className="panel-head">
        <div><h2>Timesheet</h2><p>Work dates and time display use clinic time ({clinic.time_zone}).</p></div>
        {canExport && <button className="btn" disabled={!validRange || exporting} onClick={() => void download()}>
          <Icon name="receipt" size={16} /> {exporting ? 'Downloading…' : 'Download payroll CSV'}
        </button>}
      </div>
      <div className="workflow-body">
        <div className="workforce-filters">
          <label>From<input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
          <label>To<input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
          {canViewAll && <label>Staff<select value={allStaff ? 'all' : 'own'} onChange={e => setAllStaff(e.target.value === 'all')}>
            <option value="own">My time entries</option><option value="all">All staff</option>
          </select></label>}
        </div>
        <Alert error={validRange ? sheetError || exportError : 'Enter a valid date range.'} />
      </div>
      {validRange && !!data?.entries.length && <div className="table-scroll"><table>
        <thead><tr><th>Staff</th><th>Work date</th><th>Clock in</th><th>Clock out</th><th>Break</th><th>Net hours</th><th>Notes</th></tr></thead>
        <tbody>{data.entries.map(entry => <tr key={entry.id}>
          <td><strong>{entry.staff_name}</strong><div><RoleBadge role={entry.staff_role} /></div></td>
          <td>{formatDate(entry.work_date)}</td>
          <td>{formatTime(entry.clock_in_at, clinic)}</td>
          <td>{entry.clock_out_at ? formatTime(entry.clock_out_at, clinic) : 'In progress'}</td>
          <td>{entry.break_minutes} min</td>
          <td>{entry.net_hours.toFixed(2)}</td>
          <td>{entry.notes || '—'}</td>
        </tr>)}</tbody>
      </table></div>}
      {validRange && data?.entries.length === 0 && <Empty>No time entries in this date range.</Empty>}
    </section>
  </div>;
}
