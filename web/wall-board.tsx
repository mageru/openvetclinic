import { useEffect, useState } from 'react';
import { api, errorText } from './api.js';
import type { Appointment, WardPatient } from './api.js';

const lanes = ['Waiting', 'In Exam', 'Treatment', 'Ready for Checkout'] as const;
const lanePageSize = 3;
const wardPageSize = 4;
const laneIndex: Partial<Record<Appointment['status'], number>> = { checked_in: 0, in_room: 1, with_doctor: 1, ready_for_checkout: 3 };

export function WallBoard({ name, timeZone, revision, connection }: {
  name: string; timeZone: string; revision: number; connection: string;
}) {
  const [time, setTime] = useState(() => new Date());
  const [poll, setPoll] = useState(0);
  const [rotation, setRotation] = useState(0);
  const [snapshot, setSnapshot] = useState<{ visits: Appointment[]; ward: WardPatient[] }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const clock = window.setInterval(() => setTime(new Date()), 1000);
    const refresh = window.setInterval(() => setPoll(value => value + 1), 15000);
    const rotate = window.setInterval(() => setRotation(value => value + 1), 8000);
    return () => { window.clearInterval(clock); window.clearInterval(refresh); window.clearInterval(rotate); };
  }, []);
  useEffect(() => {
    const request = new AbortController();
    const get = <T,>(path: string) => api<T>(path, 'GET', undefined, { passive: true, signal: request.signal });
    Promise.all([get<Appointment[]>('board'), get<WardPatient[]>('inpatient/wall')]).then(([visits, ward]) => {
      if (!request.signal.aborted) { setSnapshot({ visits, ward }); setError(''); }
    }).catch(e => { if (!request.signal.aborted) setError(errorText(e)); });
    return () => request.abort();
  }, [poll, revision]);

  const ward = snapshot?.ward ?? [];
  const admitted = new Set(ward.map(row => row.patient_id));
  const columns: ({ id: string; name: string; detail: string })[][] = lanes.map(() => []);
  for (const a of snapshot?.visits ?? []) {
    const index = laneIndex[a.status];
    if (index !== undefined && !admitted.has(a.patient_id)) columns[index].push({ id: a.id, name: a.patient, detail: a.provider });
  }
  columns[2] = ward.map(a => ({ id: a.id, name: a.patient, detail: a.ward + ' · ' + a.kennel_code }));
  const pages = Math.max(1, Math.ceil(ward.length / wardPageSize), ...columns.map(rows => Math.ceil(rows.length / lanePageSize)));
  const page = rotation % pages;
  const displayTime = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const displayDate = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'short', day: 'numeric' });
  return <main className="wall-board">
    <header className="wall-head"><div><div className="wall-kicker">{name} · CLINIC OPERATIONS</div><h1>Clinic status board</h1></div>
      <div className="wall-clock"><time dateTime={time.toISOString()}>{displayTime.format(time)}</time><span>{displayDate.format(time)}</span></div>
    </header>
    {error && <p className="wall-error" role="status">{snapshot ? 'Showing the last update. ' : ''}{error}</p>}
    {!snapshot && !error && <p className="wall-error" role="status">Loading clinic status…</p>}
    <div className="wall-lanes">{lanes.map((label, index) => {
      const column = columns[index];
      const start = (page % Math.max(1, Math.ceil(column.length / lanePageSize))) * lanePageSize;
      return <section className={'wall-lane wall-lane-' + index} key={label}>
        <h2>{label} <span>{column.length}</span></h2>
        {column.slice(start, start + lanePageSize).map(row => <article className="wall-visit" key={row.id}>
          <h3>{row.name}</h3><p>{row.detail}</p></article>)}
        {snapshot && !column.length && <p className="wall-empty">No patients</p>}
      </section>;
    })}</div>
    <section className="wall-ward"><h2>Inpatient Ward <span>{ward.length} admitted</span></h2>
      <div className="wall-ward-grid">{ward.slice(page % Math.max(1, Math.ceil(ward.length / wardPageSize)) * wardPageSize,
        (page % Math.max(1, Math.ceil(ward.length / wardPageSize)) + 1) * wardPageSize).map(row =>
        <article className={'wall-visit wall-ward-card' + (row.overdue_count ? ' wall-urgent' : '')} key={row.id}>
          <h3>{row.patient}</h3><p className="wall-cage">{row.ward} · {row.kennel_code}</p>
          <p>{row.attending_vet}{row.assigned_tech ? ' · ' + row.assigned_tech : ''}</p>
          {row.overdue_count > 0 && <strong className="wall-alert">{row.overdue_count} overdue</strong>}
        </article>)}</div>
      {snapshot && !ward.length && <p className="wall-empty">No patients currently admitted</p>}
    </section>
    <footer className="wall-footer"><span className="wall-feed"><i className={connection === 'live' && !error ? 'wall-live' : ''} />
      {connection === 'live' && !error ? 'Live updates' : 'Refreshes every 15s'}
      {pages > 1 && ' · Page ' + (page + 1) + ' of ' + pages}</span>
      <a href="#board">Exit wall view</a></footer>
  </main>;
}
