import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { attendanceApi, can, errorText, money } from './api.js';
import type { AttendanceEvent, AttendancePolicy, AttendanceSummary, AuthUser, Clinic } from './api.js';
import { Alert, Empty, formValues } from './ui.js';

function AttendanceEvents({ rows, clinic, user, onWaived, showClient = true }: {
  rows: AttendanceEvent[]; clinic: Clinic; user?: AuthUser; onWaived: () => void; showClient?: boolean;
}) {
  const [waiving, setWaiving] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const canWaive = can(user, 'appointments.status') && can(user, 'billing.override');
  const date = new Intl.DateTimeFormat('en-US', { timeZone: clinic.time_zone, dateStyle: 'medium', timeStyle: 'short' });
  async function waive(event: FormEvent<HTMLFormElement>, id: string) {
    const { reason } = formValues(event);
    setError(''); setBusy(true); setNotice('');
    try {
      await attendanceApi.waive(id, reason);
      setWaiving(undefined); setNotice('Fee waived.'); onWaived();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  if (!rows.length) return <Empty>No no-show or late-cancel events.</Empty>;
  return <>
    {notice && <p className="workflow-notice" role="status">{notice}</p>}
    <div className="table-scroll"><table>
      <thead><tr><th>{showClient ? 'Client / patient' : 'Patient'}</th><th>Event</th><th>Hours before start</th><th>Fee</th><th>Fee status</th>
        {canWaive && <th>Actions</th>}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td>{showClient && <strong>{row.client}</strong>}{showClient ? <small>{row.patient}</small> : <strong>{row.patient}</strong>}</td>
        <td><strong>{row.kind === 'no_show' ? 'No-show' : 'Late cancellation'}</strong><small>{date.format(new Date(row.occurred_at))}</small></td>
        <td>{row.hours_before_start.toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
        <td>{money(row.fee_cents, clinic.currency)}</td>
        <td><span className={'badge badge-' + (row.fee_status === 'assessed' ? 'checked_in' : row.fee_status === 'waived' ? 'confirmed' : 'booked')}>
          {{ none: 'No fee', assessed: 'Assessed', waived: 'Waived', invoiced: 'Invoiced' }[row.fee_status]}</span>
          {row.waive_reason && <small>{row.waive_reason}</small>}</td>
        {canWaive && <td>{row.fee_status === 'assessed' ? waiving === row.id
          ? <form className="workflow-inline-form" onSubmit={event => void waive(event, row.id)}>
              <label>Waiver reason<input name="reason" maxLength={500} required autoFocus /></label>
              <Alert error={error} /><div className="actions">
                <button className="btn compact" type="button" disabled={busy} onClick={() => setWaiving(undefined)}>Cancel</button>
                <button className="btn compact primary" disabled={busy}>Confirm waiver</button>
              </div>
            </form>
          : <button className="btn compact" disabled={busy} onClick={() => { setError(''); setWaiving(row.id); }}>Waive fee</button>
          : '—'}</td>}
      </tr>)}</tbody>
    </table></div>
  </>;
}

export function ClientAttendance({ clientId, clinic, user }: { clientId: string; clinic: Clinic; user?: AuthUser }) {
  const [summary, setSummary] = useState<AttendanceSummary>();
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    attendanceApi.client(clientId).then(data => { if (active) { setSummary(data); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [clientId, revision]);
  return <section>
    <h3>Attendance &amp; No-shows</h3>
    <Alert error={error} />
    {!summary && !error && <p role="status">Loading attendance history…</p>}
    {summary && <>
      <p><strong>{summary.no_show_count}</strong> no-show{summary.no_show_count === 1 ? '' : 's'} ·{' '}
        <strong>{summary.late_cancel_count}</strong> late cancellation{summary.late_cancel_count === 1 ? '' : 's'} ·{' '}
        <strong>{money(summary.total_assessed_fee_cents, clinic.currency)}</strong> assessed</p>
      <AttendanceEvents rows={summary.events.slice(0, 10)} clinic={clinic} user={user} showClient={false} onWaived={() => refresh(v => v + 1)} />
    </>}
  </section>;
}

export function AttendanceWorkspace({ clinic, user }: { clinic: Clinic; user?: AuthUser }) {
  const [policy, setPolicy] = useState<AttendancePolicy>();
  const [events, setEvents] = useState<AttendanceEvent[]>();
  const [policyError, setPolicyError] = useState('');
  const [eventsError, setEventsError] = useState('');
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    attendanceApi.policy().then(data => { if (active) setPolicy(data); })
      .catch(e => { if (active) setPolicyError(errorText(e)); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    attendanceApi.events().then(data => { if (active) { setEvents(data); setEventsError(''); } })
      .catch(e => { if (active) setEventsError(errorText(e)); });
    return () => { active = false; };
  }, [revision]);
  return <div className="workflow-stack">
    <section className="panel">
      <div className="panel-head"><div><h2>Attendance policy</h2><p>Track cancellations made inside the late window and optionally assess a fee.</p></div></div>
      <div className="workflow-body">
        <Alert error={policyError} />
        {!policy && !policyError && <p role="status">Loading attendance policy…</p>}
        {policy && (can(user, 'reminders.manage') ? <PolicyForm policy={policy} clinic={clinic} onSaved={setPolicy} />
          : <p>{policy.late_cancel_window_hours ? `Late-cancel window: ${policy.late_cancel_window_hours} hours` : 'Late-cancel window disabled'} · No-show fee: {money(policy.no_show_fee_cents, clinic.currency)}
              {' · '}Late-cancel fee: {money(policy.late_cancel_fee_cents, clinic.currency)}</p>)}
      </div>
    </section>
    <section className="panel">
      <div className="panel-head"><div><h2>Recent attendance events</h2><p>Review no-shows, late cancellations, and fee status.</p></div>
        <button className="btn" onClick={() => refresh(v => v + 1)}>Refresh events</button>
      </div>
      <Alert error={eventsError} />
      {!events && !eventsError && <p className="workflow-notice" role="status">Loading attendance events…</p>}
      {events && <AttendanceEvents rows={events} clinic={clinic} user={user} onWaived={() => refresh(v => v + 1)} />}
    </section>
  </div>;
}

function PolicyForm({ policy, clinic, onSaved }: { policy: AttendancePolicy; clinic: Clinic; onSaved: (policy: AttendancePolicy) => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await attendanceApi.savePolicy({
        late_cancel_window_hours: Number(data.late_cancel_window_hours),
        no_show_fee_cents: Math.round(Number(data.no_show_fee) * 100),
        late_cancel_fee_cents: Math.round(Number(data.late_cancel_fee) * 100),
      });
      onSaved(result); setNotice('Attendance policy saved.');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <form onSubmit={submit} className="workflow-stack">
    <div className="form-grid">
      <label>Late-cancel window (hours)<input type="number" name="late_cancel_window_hours" min={0} max={168}
        defaultValue={policy.late_cancel_window_hours} required /></label>
      <label>No-show fee ({clinic.currency})<input type="number" name="no_show_fee" min={0} max={21474836.47} step="0.01"
        defaultValue={(policy.no_show_fee_cents / 100).toFixed(2)} /></label>
      <label>Late-cancel fee ({clinic.currency})<input type="number" name="late_cancel_fee" min={0} max={21474836.47} step="0.01"
        defaultValue={(policy.late_cancel_fee_cents / 100).toFixed(2)} /></label>
    </div>
    <small className="muted">Use 0 hours to disable late-cancel tracking. Leave a fee blank or set it to 0 to track without a fee.</small>
    <Alert error={error} />{notice && <p role="status">{notice}</p>}
    <div className="actions"><button className="btn primary" disabled={busy}>Save attendance policy</button></div>
  </form>;
}
