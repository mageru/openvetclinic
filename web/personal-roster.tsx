import { useEffect, useState } from 'react';
import { api, errorText, type AuthUser, type MyRosterResponse, type OnCallAssignment, type ShiftKind } from './api.js';
import { Alert, Empty } from './ui.js';

export const KIND_LABELS: Record<ShiftKind, string> = {
  shift: 'Shift', break: 'Break', time_off: 'Time off', on_call: 'On call',
};

export function rosterDate(day: string) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(day + 'T00:00:00Z'));
}

export function useMyRoster(user: AuthUser, section: string) {
  const [data, setData] = useState<MyRosterResponse>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    function load() {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      api<MyRosterResponse>('my-roster', 'GET', undefined, { passive: true, expectedStaff: user.id, signal })
        .then(result => { if (active && !signal.aborted) { setData(result); setError(''); } })
        .catch(err => { if (active && !signal.aborted) setError(errorText(err)); });
    }
    load();
    const interval = window.setInterval(load, 60_000);
    window.addEventListener('focus', load);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', load);
    };
  }, [user.id, section, revision]);
  return { data, error, refresh: () => setRevision(v => v + 1) };
}

export function Acknowledgement({ assignment, user, busy, onAcknowledge }: {
  assignment: OnCallAssignment; user: AuthUser; busy: boolean; onAcknowledge: () => void;
}) {
  if (assignment.availability_warning) return <span className="review-flag">{assignment.availability_warning}</span>;
  if (assignment.acknowledged_at) return <span className="pill">Acknowledged</span>;
  return assignment.staff_id === user.id
    ? <button type="button" className="btn" disabled={busy} onClick={onAcknowledge}>Acknowledge</button>
    : <span className="muted">Awaiting acknowledgement</span>;
}

export function PersonalRoster({ user, roster }: { user: AuthUser; roster: ReturnType<typeof useMyRoster> }) {
  const { data, error, refresh } = roster;
  const [mutationError, setMutationError] = useState('');
  const [busy, setBusy] = useState(false);
  async function update(path: string) {
    setBusy(true); setMutationError('');
    try { await api(path, 'POST', undefined, { expectedStaff: user.id }); refresh(); }
    catch (err) { setMutationError(errorText(err)); }
    finally { setBusy(false); }
  }
  const dutyByShift = new Map(data?.assignments.map(item => [item.shift_id, item]));
  return <>
    <Alert error={mutationError || error} />
    {!data && !error && <p className="muted" role="status">Loading your roster…</p>}
    {data && <div className="personal-roster">
      <section className="panel">
        <div className="panel-head"><div><h2>My upcoming shifts</h2><p>{rosterDate(data.start)} – {rosterDate(data.end)} · Clinic local time</p></div></div>
        {data.shifts.length === 0 ? <Empty>No roster entries during this period.</Empty> : <div className="roster-card-list">
          {data.shifts.map(shift => {
            const duty = dutyByShift.get(shift.id);
            return <article className="roster-detail-card" key={shift.id}>
              <div>
                <h3>{rosterDate(shift.shift_date)}</h3>
                <p className="muted">{shift.start_time}–{shift.end_time}</p>
              </div>
              <span className={`roster-kind shift-${shift.kind}`}>{duty ? (duty.tier === 'primary' ? 'Primary on call' : 'Backup on call') : KIND_LABELS[shift.kind]}</span>
              {(duty?.escalation_notes || shift.notes) && <p>{duty?.escalation_notes || shift.notes}</p>}
              {duty && <div><Acknowledgement assignment={duty} user={user} busy={busy}
                onAcknowledge={() => void update(`on-call-rota/assignments/${duty.id}/acknowledge`)} /></div>}
            </article>;
          })}
        </div>}
      </section>
      <section className="panel">
        <div className="panel-head"><div><h2>Shift-change notifications</h2><p>{data.unread_count} unread</p></div>
          {data.unread_count > 0 && <button type="button" className="btn" disabled={busy}
            onClick={() => void update('my-roster/notifications/read-all')}>Mark all read</button>}
        </div>
        {data.notifications.length === 0 ? <Empty>No shift changes to show.</Empty> : <div className="roster-card-list">
          {data.notifications.map(item => <article className="roster-detail-card" key={item.id}>
            <div><h3>{item.title}</h3><p className="muted">{rosterDate(item.shift_date)}</p></div>
            {!item.read_at && <span className="roster-kind shift-shift">Unread</span>}
            <p>{item.body}</p>
            {!item.read_at && <div><button type="button" className="btn" disabled={busy}
              onClick={() => void update(`my-roster/notifications/${item.id}/read`)}>Mark read</button></div>}
          </article>)}
        </div>}
      </section>
    </div>}
  </>;
}
