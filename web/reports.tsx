import { useEffect, useState } from 'react';
import type { AlertCode, AlertStatus, AlertTier } from '../shared/clinical-alerts.js';
import { canViewReport, reportKinds, reportTitles } from '../shared/reporting.js';
import type { Report, ReportColumn, ReportKind, ReportSchedule, ReportValue } from '../shared/reporting.js';
import { api, can, errorText, formatDay, formatTime, money } from './api.js';
import type { AuthUser, Clinic } from './api.js';
import { Alert, alertTierLabels, Dialog, Empty, formValues, Icon } from './ui.js';

const tabLabels: Record<ReportKind, string> = { daily: 'Daily overview', financial: 'Financial', operational: 'Operations', clinical: 'Clinical & compliance' };
const descriptions: Record<ReportKind, string> = {
  daily: 'Today’s activity and live patient counts at this clinic.',
  financial: 'Review sales, payments and outstanding balances.',
  operational: 'Understand appointment activity, provider capacity and client visits.',
  clinical: 'Review vaccine compliance, controlled-drug activity, reminder engagement and overdue signatures.',
};
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

export function ReportNavigation({ active, user }: { active: ReportKind | 'ar'; user: AuthUser }) {
  return <nav className="actions report-nav" aria-label="Report types">
    {reportKinds.filter(item => canViewReport(user.permissions, item)).map(item =>
      <a className={'btn' + (active === item ? ' soft' : '')} href={'#reports/' + item}
        key={item} aria-current={active === item ? 'page' : undefined}>{tabLabels[item]}</a>)}
    {(can(user, 'billing.read') || can(user, 'reports.financial')) &&
      <a className={'btn' + (active === 'ar' ? ' soft' : '')} href="#reports/ar"
        aria-current={active === 'ar' ? 'page' : undefined}>Accounts Receivable</a>}
    {can(user, 'reports.financial') && <a className="btn" href="#reports/inventory">Stock report</a>}
  </nav>;
}

function display(value: ReportValue, column: ReportColumn, currency: string) {
  if (value === null) return '—';
  if (column.format === 'money') return money(value, currency);
  if (column.format === 'date') return formatDay(String(value));
  if (column.format === 'percent') return decimal.format(Number(value)) + '%';
  if (typeof value === 'number') return decimal.format(value);
  return value;
}

const dashboardCards = [
  ['Appointments', 'Appointments today', 'calendar', 'neutral', '#schedule'],
  ['No-shows', 'No-shows today', 'calendar', 'violet', '#schedule'],
  ['Patients on site', 'Patients on site', 'paw', 'blue', '#board'],
  ['Ready for checkout', 'Ready for checkout', 'receipt', 'violet', '#board'],
  ['Checked out', 'Checked out today', 'check', 'green', '#board'],
  ['Overdue tasks', 'Overdue tasks', 'clock', 'neutral', '#tasks'],
] as const;

export function DashboardMetrics({ user, revision, today }: { user: AuthUser; revision: number; today: string }) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const schedule = can(user, 'appointments.read');
  const tasks = can(user, 'clinical.tasks');
  const allowed = canViewReport(user.permissions, 'daily') && (schedule || tasks);
  useEffect(() => {
    if (!allowed) return;
    let active = true;
    api<Report>('reports/daily', 'GET', undefined, { passive: true })
      .then(result => { if (active) { setReport(result); setError(''); } })
      .catch(err => { if (active) { setReport(undefined); setError(errorText(err)); } });
    return () => { active = false; };
  }, [allowed, schedule, tasks, revision, today]);
  if (!allowed) return null;
  const metrics = new Map(report?.sections.flatMap(section => section.rows.map(row =>
    [row.metric, display(row.value, section.columns[1], report.currency)] as const)));
  return <>
    <Alert error={error} />
    <section aria-label="Today's metrics" className="metrics dashboard-metrics">
      {dashboardCards.filter(([name]) => name === 'Overdue tasks' ? tasks : schedule)
        .map(([name, label, icon, tone, href]) =>
          <a className="panel metric" href={href} key={name}>
            <div><span className={'metric-icon tone-' + tone}><Icon name={icon} /></span><Icon name="arrow" size={16} /></div>
            <strong className={!metrics.has(name) ? 'dashboard-unavailable' : undefined}>
              {metrics.get(name) ?? (error ? 'Unavailable' : 'Loading…')}</strong><span>{label}</span>
          </a>)}
    </section>
  </>;
}

function EmailSchedule({ kind, user, timeZone }: { kind: ReportKind; user: AuthUser; timeZone: string }) {
  const [schedule, setSchedule] = useState<ReportSchedule>();
  const [time, setTime] = useState('08:00');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<ReportSchedule[]>('reports/schedules').then(rows => {
      if (!active) return;
      const row = rows.find(item => item.kind === kind);
      setSchedule(row);
      if (row) setTime(row.send_at);
      setLoading(false);
    }).catch(err => { if (active) { setError(errorText(err)); setLoading(false); } });
    return () => { active = false; };
  }, [kind]);

  async function save(remove: boolean) {
    setBusy(true); setError(''); setMessage('');
    try {
      const endpoint = 'reports/schedules/' + kind;
      if (remove) {
        await api(endpoint, 'DELETE');
        setSchedule(undefined);
        setMessage('Daily email removed.');
      } else {
        setSchedule(await api<ReportSchedule>(endpoint, 'PUT', { send_at: time }));
        setMessage('Daily email scheduled.');
      }
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <details className="panel report-email">
    <summary>Schedule daily email {schedule && <span className="badge badge-confirmed">Scheduled</span>}</summary>
    <form className="detail-form billing-stack" onSubmit={event => { event.preventDefault(); void save(false); }}>
      <p className="muted">Email a CSV to your staff address, {user.email}, in clinic time ({timeZone}).
        {kind === 'daily' ? ' Includes today’s snapshot at sending time.' : ' Covers the previous clinic day.'}
        {kind === 'clinical' && ' Patient-level records stay in the workspace.'}</p>
      <Alert error={error} />
      <div className="billing-inline report-email-fields">
        <label>Send time<input name="send_at" type="time" value={time} onChange={event => setTime(event.target.value)} required /></label>
        <button className="btn primary" disabled={busy || loading}>{schedule ? 'Update schedule' : 'Schedule email'}</button>
        {schedule && <button type="button" className="btn" disabled={busy} onClick={() => void save(true)}>Remove schedule</button>}
      </div>
      {schedule && <p className="muted">Next: {formatDay(schedule.next_on)} at {schedule.send_at}.
        {schedule.last_status && ' Last attempt: ' + schedule.last_status + '.'}</p>}
      {message && <p role="status">{message}</p>}
    </form>
  </details>;
}

type AlertMetric = { alert_code: AlertCode; title: string; default_tier: AlertTier; effective_tier: AlertTier; status: AlertStatus;
  tuning_note: string; shown_count: number; overridden_count: number; fixed_count: number; blocked_count: number;
  override_rate: number; needs_review: boolean };
type AlertAnalytics = { metrics: AlertMetric[]; recent_overrides: { id: string; alert_code: AlertCode; override_reason: string;
  actor_name: string; patient_name: string; created_at: string }[] };

function ClinicalAlertReport({ user, clinic }: { user: AuthUser; clinic: Clinic }) {
  const [data, setData] = useState<AlertAnalytics>();
  const [error, setError] = useState('');
  const [update, setUpdate] = useState<{ row: AlertMetric; status: AlertStatus; label: string }>();
  const [editError, setEditError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const manage = can(user, 'clinical.templates.manage') || can(user, 'compliance.manage') || can(user, 'staff.manage');
  useEffect(() => {
    let live = true;
    api<AlertAnalytics>('clinical-alerts/analytics').then(value => { if (live) { setData(value); setError(''); } })
      .catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [revision]);
  const edit = (row: AlertMetric, status: AlertStatus, label: string) => { setEditError(''); setUpdate({ row, status, label }); };
  return <section className="panel">
    <div className="panel-head"><div><h2>Clinical alert overrides</h2>
      <p>All-time rates use interruptive warnings shown during submission. Review rules overridden more than 90% of the time.</p></div></div>
    <Alert error={error} />
    {!data && !error && <p role="status">Loading alert analytics…</p>}
    {data && <>
      <div className="table-scroll"><table aria-label="Clinical alert override rates">
        <thead><tr><th>Rule</th><th>Tier / status</th><th>Shown</th><th>Blocked</th><th>Fixed</th><th>Overrides</th><th>Rate</th>
          {manage && <th>Actions</th>}</tr></thead>
        <tbody>{data.metrics.map(row => <tr key={row.alert_code}>
          <td><strong>{row.title}</strong>{row.tuning_note && <><br />{row.tuning_note}</>}</td>
          <td>{alertTierLabels[row.effective_tier]} · {row.status}</td>
          <td>{row.shown_count}</td><td>{row.blocked_count}</td><td>{row.fixed_count}</td><td>{row.overridden_count}</td>
          <td>{row.shown_count ? decimal.format(row.override_rate) + '%' : '—'}
            {row.needs_review && row.status === 'active' && <div><span className="badge badge-awaiting">Needs review</span></div>}</td>
          {manage && <td>{row.default_tier === 'hard_stop' ? 'Protected' : <div className="actions">
            {row.status !== 'retired' && <button className="btn compact" onClick={() => edit(row, 'retired', 'Retire')}>Retire</button>}
            <button className="btn compact" onClick={() => edit(row, 'retuned', 'Retune')}>Retune</button>
            {row.status !== 'active' && <button className="btn compact" onClick={() => edit(row, 'active', 'Reactivate')}>Reactivate</button>}
          </div>}</td>}
        </tr>)}</tbody>
      </table></div>
      <div className="panel-head"><div><h3>Recent override audit</h3></div></div>
      {data.recent_overrides.length ? <div className="table-scroll"><table aria-label="Recent clinical alert overrides">
        <thead><tr><th>When</th><th>Alert</th><th>Staff</th><th>Patient</th><th>Reason</th></tr></thead>
        <tbody>{data.recent_overrides.map(row => <tr key={row.id}>
          <td>{formatDay(row.created_at, clinic.time_zone)} · {formatTime(row.created_at, clinic)}</td>
          <td>{data.metrics.find(rule => rule.alert_code === row.alert_code)?.title ?? row.alert_code}</td>
          <td>{row.actor_name}</td><td>{row.patient_name}</td><td>{row.override_reason}</td>
        </tr>)}</tbody>
      </table></div> : <Empty>No clinical alert overrides recorded.</Empty>}
    </>}
    {update && <Dialog title={update.label + ' alert rule'} hint={update.row.title} onClose={() => { if (!busy) setUpdate(undefined); }}>
      <form className="detail-form billing-stack" onSubmit={async event => {
        const values = formValues(event);
        setBusy(true); setEditError('');
        try {
          await api('clinical-alerts/rules/' + update.row.alert_code, 'POST', { status: update.status,
            tuning_note: values.tuning_note, tier_override: values.tier_override || undefined });
          setUpdate(undefined); setRevision(value => value + 1);
        } catch (err) { setEditError(errorText(err)); } finally { setBusy(false); }
      }}>
        {update.status === 'retuned' && <label>Alert tier<select name="tier_override" defaultValue={update.row.effective_tier} disabled={busy}>
          <option value="interruptive_warning">Interruptive warning</option><option value="passive_info">Passive information</option>
        </select></label>}
        <label>Tuning note<textarea name="tuning_note" required maxLength={1000} disabled={busy} /></label>
        <Alert error={editError} />
        <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={() => setUpdate(undefined)}>Cancel</button>
          <button className="btn primary" disabled={busy}>{update.label} rule</button></div>
      </form>
    </Dialog>}
  </section>;
}

export function ReportsScreen({ kind, clinic, user }: { kind: ReportKind; clinic: Clinic; user: AuthUser }) {
  const [range, setRange] = useState({ from: clinic.today, to: clinic.today });
  const [result, setResult] = useState<{ query: string; report: Report }>();
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const query = kind === 'daily' ? '' : '?' + new URLSearchParams(range);
  const report = result?.query === query ? result.report : undefined;
  useEffect(() => {
    let active = true;
    setError('');
    api<Report>('reports/' + kind + query)
      .then(next => { if (active) setResult({ query, report: next }); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [kind, query]);

  async function download(format?: 'quickbooks' | 'xero') {
    setExporting(true); setExportError('');
    try {
      const path = format ? 'accounting/export?' + new URLSearchParams({ ...range, format }) : kind + '/export' + query;
      const response = await fetch('/api/v1/reports/' + path);
      if (!response.ok) throw new Error((await response.json()).message ?? 'Could not export the report.');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? kind + '-report.csv';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setExportError(errorText(err)); }
    finally { setExporting(false); }
  }

  return <div className="billing-stack reports-page">
    <header className="page-head">
      <div><div className="eyebrow">CLINIC REPORTING</div><h1>{reportTitles[kind]}</h1><p>{descriptions[kind]}</p></div>
      {can(user, 'reports.export') && <div className="actions">
        <button type="button" className="btn" disabled={!report || exporting} onClick={() => void download()}>
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
        {kind === 'financial' && <>
          <button type="button" className="btn" disabled={!report || exporting} onClick={() => void download('quickbooks')}>Export QuickBooks CSV</button>
          <button type="button" className="btn" disabled={!report || exporting} onClick={() => void download('xero')}>Export Xero CSV</button>
        </>}
      </div>}
    </header>
    <ReportNavigation active={kind} user={user} />
    {kind !== 'daily' && <form className="panel detail-form billing-inline report-filter" onSubmit={event => {
      const { from, to } = formValues(event);
      setExportError(''); setRange({ from, to });
    }}>
      <label>From<input name="from" type="date" defaultValue={range.from} required /></label>
      <label>Through<input name="to" type="date" defaultValue={range.to} required /></label>
      <button className="btn primary">Apply dates</button>
      <span className="muted">Clinic time: {clinic.time_zone}</span>
    </form>}
    {kind === 'clinical' && (can(user, 'reports.clinical') || can(user, 'audit.read')) &&
      <ClinicalAlertReport user={user} clinic={clinic} />}
    <Alert error={error || exportError} />
    {!report && !error && <p role="status">Loading report…</p>}
    {report && <>
      <p className="muted report-period">{formatDay(report.from)}{report.from !== report.to && ' – ' + formatDay(report.to)}</p>
      {report.sections.map(section => <section className="panel" key={section.title}>
        <div className="panel-head"><div><h2>{section.title}</h2>{section.description && <p>{section.description}</p>}</div></div>
        {section.rows.length ? <div className="table-scroll"><table aria-label={section.title}>
          <thead><tr>{section.columns.map(column => <th scope="col" key={column.key}>{column.label}</th>)}</tr></thead>
          <tbody>{section.rows.map((row, index) => <tr key={index}>
            {section.columns.map(column => <td key={column.key}>
              {column.key === 'appointment_id' && can(user, 'clinical.read') ?
                <a href={'#visit/' + row[column.key]}>Open visit</a> : display(row[column.key] ?? null, column, report.currency)}
            </td>)}
          </tr>)}</tbody>
        </table></div> : <Empty>No data for this period.</Empty>}
      </section>)}
    </>}
    {can(user, 'reports.export') && <EmailSchedule kind={kind} user={user} timeZone={clinic.time_zone} />}
  </div>;
}
