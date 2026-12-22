import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, errorText, formatDay } from './api.js';
import { confirmNavigation } from './drafts.js';
import type { Appointment, Clinic, Patient } from './api.js';
import { Registry } from './registry.js';
import { AppointmentTable, Board, Booking, Schedule } from './schedule.js';
import { Alert, Icon } from './ui.js';
import { VisitScreen } from './visit.js';
import './style.css';

const nav = [
  ['overview', 'Overview', 'home'],
  ['schedule', 'Schedule', 'calendar'],
  ['board', 'Status board', 'board'],
  ['clients', 'Clients & pets', 'users'],
] as const;
const route = () => (location.hash.slice(1) || 'overview').split('/', 2);

function App() {
  const [[page, id], setRoute] = useState(route);
  const [clinic, setClinic] = useState<Clinic>();
  const [day, setDay] = useState('');
  const [appointments, setAppointments] = useState<{ path: string; rows: Appointment[] }>();
  const [booking, setBooking] = useState<{ patient?: Patient }>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [clinicError, setClinicError] = useState('');
  const [connection, setConnection] = useState<'connecting' | 'live' | 'degraded' | 'reconnecting'>('connecting');
  const refresh = () => setRevision(v => v + 1);
  const activePage = page === 'visit' || page === 'checkout' ? 'board' : page;
  const scheduleDay = day || clinic?.today;
  const visibleDay = page === 'schedule' ? scheduleDay : clinic?.today;
  const appointmentPath = page === 'board' ? 'board' : visibleDay && ['overview', 'schedule'].includes(page)
    ? 'appointments?date=' + visibleDay : undefined;
  useEffect(() => {
    const hashChange = (event: HashChangeEvent) => {
      if (!confirmNavigation()) { history.replaceState(history.state, '', event.oldURL); return; }
      setRoute(route()); window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', hashChange);
    const events = new EventSource('/api/v1/board/events');
    events.addEventListener('board', event => {
      setConnection(event.data === 'degraded' ? 'degraded' : 'live');
      refresh();
    });
    events.onerror = () => setConnection('reconnecting');
    return () => { window.removeEventListener('hashchange', hashChange); events.close(); };
  }, []);
  useEffect(() => {
    let current = true;
    api<Clinic>('clinic').then(info => {
      if (current) { setClinic(info); setClinicError(''); }
    }).catch(e => { if (current) setClinicError(errorText(e)); });
    return () => { current = false; };
  }, [revision]);
  useEffect(() => {
    if (!appointmentPath) return;
    let current = true;
    api<Appointment[]>(appointmentPath).then(rows => {
      if (current) { setAppointments({ path: appointmentPath, rows }); setError(''); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [appointmentPath, revision]);
  const rows = appointments?.path === appointmentPath ? appointments?.rows ?? [] : [];
  return <div className="shell">
    <aside className="sidebar">
      <a className="brand" href="#overview"><img src="/clinic.svg" alt="" /><div><strong>OpenVetClinic</strong><small>PRACTICE WORKSPACE</small></div></a>
      <div className="clinic-name"><span className="clinic-mark">W</span><div><strong>{clinic?.name ?? 'Demo clinic'}</strong><small>{clinic?.location ?? 'Practice workspace'}</small></div></div>
      <nav aria-label="Main navigation"><div className="nav-caption">WORKSPACE</div>
        {nav.map(([target, label, icon]) => <a key={target} className={activePage === target ? 'selected' : ''}
          aria-current={activePage === target ? 'page' : undefined} href={'#' + target}><Icon name={icon} /> {label}</a>)}
      </nav>
      <div className="staff"><span className="staff-avatar">MC</span><div><strong>Dr. Maya Chen</strong><small>Demo workspace</small></div></div>
    </aside>
    <div className="workspace">
      <header className="topbar"><span><strong>Workspace</strong><span className="slash">/</span>
        {page === 'visit' ? 'Visit notes' : page === 'checkout' ? 'Checkout' : nav.find(([key]) => key === page)?.[1] ?? 'Page not found'}</span>
        <span className="demo"><i /> Demo clinic</span></header>
      <main>
        <Alert error={clinicError || error} />
        {connection === 'reconnecting' && page === 'schedule' &&
          <p className="reconnecting" role="status">Live connection interrupted. Reconnecting…</p>}
        {!clinic && !clinicError && <p role="status">Loading workspace…</p>}
        {clinic && <>
          {page === 'overview' && <Overview clinic={clinic} rows={rows} book={() => setBooking({})} onChange={refresh} />}
          {page === 'schedule' && <Schedule clinic={clinic} rows={rows} day={day || clinic.today} setDay={setDay} book={() => setBooking({})} onChange={refresh} />}
          {page === 'board' && <Board clinic={clinic} rows={rows} onChange={refresh} connection={connection}
            pending={appointments?.path !== appointmentPath && !error} showSnapshot={appointments?.path === appointmentPath} />}
          {page === 'clients' && <Registry book={patient => setBooking({ patient })} />}
          {(page === 'visit' || page === 'checkout') && id && <VisitScreen key={page + id} id={id} clinic={clinic} mode={page}
            revision={revision} onChange={refresh} />}
          {!nav.some(([key]) => key === page) && !((page === 'visit' || page === 'checkout') && id) &&
            <p>Page not found. <a href="#overview">Back to overview</a></p>}
          {booking && <Booking clinic={clinic} day={page === 'schedule' ? day || clinic.today : clinic.today} patient={booking.patient} onClose={() => setBooking(undefined)}
            onSaved={date => { setBooking(undefined); setDay(date); refresh(); location.hash = 'schedule'; }} />}
        </>}
      </main>
    </div>
  </div>;
}

function Overview({ clinic, rows, book, onChange }: { clinic: Clinic; rows: Appointment[]; book: () => void; onChange: () => void }) {
  const metrics = [
    ['Scheduled today', rows.filter(a => a.status !== 'cancelled' && a.status !== 'no_show').length, 'calendar', 'neutral', 'schedule'],
    ['Patients in clinic', rows.filter(a => ['checked_in', 'in_room', 'with_doctor'].includes(a.status)).length, 'paw', 'blue', 'board'],
    ['Ready for checkout', rows.filter(a => a.status === 'ready_for_checkout').length, 'receipt', 'violet', 'board'],
    ['Checked out today', rows.filter(a => a.status === 'checked_out').length, 'check', 'green', 'board'],
  ] as const;
  return <>
    <section className="welcome">
      <div className="welcome-content"><div className="eyebrow"><Icon name="calendar" size={16} /> {formatDay(clinic.today)}</div>
        <h1>Clinic overview</h1><p>Plan the day, track patients, and keep visits moving from arrival to checkout.</p>
        <div className="actions"><button className="btn hero-btn" onClick={book}><Icon name="plus" /> Book appointment</button>
          <a href="#board" className="btn hero-link">Open status board <Icon name="arrow" /></a></div>
      </div>
      <img className="hero-art" src="/workspace.svg" alt="" />
    </section>
    <section aria-label="Today's metrics" className="metrics">{metrics.map(([label, count, icon, tone, target]) =>
      <a className="panel metric" href={'#' + target} key={label}><div><span className={'metric-icon tone-' + tone}><Icon name={icon} /></span>
        <Icon name="arrow" size={16} /></div><strong>{count}</strong><span>{label}</span></a>)}</section>
    <section className="panel"><div className="panel-head"><div><h2>Today’s appointments</h2>
      <p>Schedule and visit progress at a glance.</p></div><a className="btn" href="#schedule">View schedule <Icon name="arrow" size={16} /></a></div>
      <AppointmentTable clinic={clinic} rows={rows} onChange={onChange} /></section>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
