import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { followupChannels, labFlags, labMeasurement, labPanels, labProviders, labStatuses, type LabFlag, type PanelAnalyte } from '../shared/labs.js';
import { api, can, errorText, formatDay, formatDateTime, type AuthUser, type Clinic } from './api.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, Dialog, Empty, formValues, PatientBanner } from './ui.js';

type Result = {
  id: string; order_id: string; analyte_name: string; value_numeric: number | null; value_text: string; unit: string;
  ref_low: number | null; ref_high: number | null; ref_text: string; flag: LabFlag; observed_at: string;
};
export type LabOrder = {
  id: string; patient_id: string; patient_name: string; species: string;
  client_id: string; client_name: string; client_phone: string; client_email: string;
  patient_deceased: boolean; email_allowed: boolean; sms_allowed: boolean;
  status: keyof typeof labStatuses; destination_type: keyof typeof labProviders; provider_name: string;
  panel_code: string; panel_name: string; ordered_at: string; resulted_at: string | null;
  accession_number: string; specimen: string; notes: string;
  ordered_by_name: string; assigned_doctor_name: string; reviewed_at: string | null;
  reviewed_by_name: string | null; review_notes: string;
  client_notified_at: string | null; client_notified_by_name: string | null;
  client_notification_channel: keyof typeof followupChannels | null; client_notification_summary: string;
  results: Result[]; abnormal_count: number; critical_count: number;
};
type Series = {
  analyte_code: string; analyte_name: string; unit: string; ref_low: number | null; ref_high: number | null;
  points: (Pick<Result, 'order_id' | 'observed_at' | 'value_text' | 'flag' | 'ref_low' | 'ref_high'> & { value_numeric: number })[];
};
type ChartAction = { order: LabOrder; kind: 'results' | 'review' | 'followup' | 'cancel' };
type Action = ChartAction | { order: LabOrder; kind: 'send_followup'; channel: 'email' | 'sms' };
type QueuedLabOrder = LabOrder & { email_configured: boolean; sms_configured: boolean };
const stamp = (date: string, clinic: Clinic) => formatDateTime(date, clinic);
const canReview = (user: AuthUser) => can(user, 'clinical.sign') && (user.role === 'veterinarian' || user.role === 'admin');
const needsFollowup = (order: LabOrder) => order.status === 'reviewed' && !order.client_notified_at;

function Flag({ flag }: { flag: LabFlag }) {
  return flag === 'normal' ? <span>{labFlags[flag]}</span>
    : <span className={`lab-flag ${flag.startsWith('critical') ? 'lab-critical' : ''}`}>
      <span aria-hidden="true">{flag.startsWith('critical') ? '▲' : '⚠'}</span> {labFlags[flag]}
    </span>;
}

type LabStatus = Pick<LabOrder, 'status' | 'abnormal_count' | 'critical_count'>;

function OrderState({ order }: { order: LabStatus }) {
  return <span className="timeline-meta"><span className="note-state">{labStatuses[order.status]}</span>
    {!!order.abnormal_count && <span className="lab-flag"><span aria-hidden="true">⚠</span> {order.abnormal_count} abnormal</span>}
    {!!order.critical_count && <span className="lab-flag lab-critical"><span aria-hidden="true">▲</span> {order.critical_count} critical</span>}
  </span>;
}

export type LabOrderSummary = LabStatus & Pick<LabOrder, 'id' | 'panel_name' | 'provider_name' | 'resulted_at' | 'ordered_at'> & { resultCount: number };

export function RecentLabOrders({ orders, clinic }: { orders: LabOrderSummary[]; clinic: Clinic }) {
  return <ul className="chart-items">{orders.map(order => <li key={order.id}>
    <strong>{order.panel_name}</strong> · {order.provider_name}
    <small>{stamp(order.resulted_at ?? order.ordered_at, clinic)} · {order.resultCount} {order.resultCount === 1 ? 'result' : 'results'}</small>
    <OrderState order={order} />
  </li>)}</ul>;
}

export function PatientLabs({ id, patient, user, clinic, onChange }: {
  id: string; patient: string; user: AuthUser; clinic: Clinic; onChange: () => void;
}) {
  const path = 'patients/' + id + '/labs';
  const [data, setData] = useState<{ orders: LabOrder[]; trends: Series[] }>();
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState<ChartAction | 'order'>();
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [busy, setBusy] = useState(false);
  const write = can(user, 'clinical.write');
  const confirmPatient = useConfirmPatient(id, patient);
  useEffect(() => {
    let active = true;
    api<{ orders: LabOrder[]; trends: Series[] }>(path).then(value => { if (active) { setData(value); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [path, revision]);
  function refresh() {
    setAction(undefined); setStatusError(''); setRevision(n => n + 1); onChange();
  }
  function open(next: NonNullable<typeof action>) {
    const verb = next === 'order' ? 'place a lab order' : {
      results: 'enter lab results', review: 'review lab results', followup: 'log lab follow-up', cancel: 'cancel a lab order',
    }[next.kind];
    if (confirmPatient(verb)) { setStatusError(''); setAction(next); }
  }
  async function updateStatus(order: LabOrder, status: 'collected' | 'in_progress') {
    if (!confirmPatient('update the lab order')) return;
    setBusy(true); setStatusError('');
    try { await api(`${path}/orders/${order.id}/status`, 'PATCH', { status }); refresh(); }
    catch (e) { setStatusError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="chart-summary">
    <section className="panel chart-card">
      <header><h2>Lab orders and results</h2>{write && <button className="btn primary" disabled={busy} onClick={() => open('order')}>New lab order</button>}</header>
      <Alert error={error || statusError} />
      {!data && !error && <p role="status">Loading lab orders…</p>}
      {data?.orders.length === 0 && <Empty>No lab orders yet.</Empty>}
      {!!data?.orders.length && <ul className="chart-items">{data.orders.map(order => <li key={order.id}>
        <header><h3>{order.panel_name} <small>{order.panel_code}</small></h3><OrderState order={order} /></header>
        <p>{order.destination_type === 'in_house' ? 'In-house' : 'Reference lab'} · {order.provider_name} · Assigned to {order.assigned_doctor_name}</p>
        <small>Ordered by {order.ordered_by_name} · {stamp(order.ordered_at, clinic)}
          {order.specimen && ' · Specimen: ' + order.specimen}{order.accession_number && ' · Accession: ' + order.accession_number}</small>
        {order.notes && <p>{order.notes}</p>}
        {order.results.length > 0 && <Results results={order.results} clinic={clinic} />}
        <ReviewSummary order={order} clinic={clinic} />
        <div className="chart-entry-actions">
          {write && order.status === 'ordered' && <button className="btn compact" disabled={busy}
            onClick={() => void updateStatus(order, 'collected')}>Mark collected</button>}
          {write && ['ordered', 'collected'].includes(order.status) && <button className="btn compact" disabled={busy}
            onClick={() => void updateStatus(order, 'in_progress')}>Mark in progress</button>}
          {write && !['reviewed', 'cancelled'].includes(order.status) && <button className="btn compact" disabled={busy}
            onClick={() => open({ order, kind: 'results' })}>Enter results</button>}
          {write && ['ordered', 'collected', 'in_progress'].includes(order.status) && <button className="btn compact" disabled={busy}
            onClick={() => open({ order, kind: 'cancel' })}>Cancel order</button>}
          {!busy && <ReviewActions order={order} user={user} open={open} />}
        </div>
      </li>)}</ul>}
    </section>
    {!!data?.trends.some(series => series.points.length > 1) && <section className="panel chart-card">
      <h2>Lab trends</h2><div className="lab-trends">{data.trends.filter(series => series.points.length > 1).map(series =>
        <Trend key={JSON.stringify([series.analyte_code, series.unit])} series={series} clinic={clinic} />)}</div>
    </section>}
    {action === 'order' ? <OrderDialog path={path} patientId={id} patient={patient} user={user} close={() => setAction(undefined)} saved={refresh} />
      : action && <LabAction action={action} clinic={clinic} close={() => setAction(undefined)} saved={refresh} />}
  </div>;
}

function Results({ results, clinic }: { results: Result[]; clinic: Clinic }) {
  return <div className="table-scroll"><table className="lab-results"><thead><tr>
    <th>Analyte</th><th>Result</th><th>Reference range</th><th>Flag</th><th>Observed</th>
  </tr></thead><tbody>{results.map(result => <tr key={result.id}>
    <th scope="row">{result.analyte_name}</th><td>{labMeasurement(result.value_numeric, result.value_text, result.unit)}</td>
    <td>{[range(result.ref_low, result.ref_high, result.unit), result.ref_text].filter(Boolean).join(' · ') || 'Not provided'}</td>
    <td><Flag flag={result.flag} /></td><td>{stamp(result.observed_at, clinic)}</td>
  </tr>)}</tbody></table></div>;
}

function range(low: number | null, high: number | null, unit: string) {
  return low !== null && high !== null ? `${low}–${high} ${unit}`
    : low !== null ? `≥ ${low} ${unit}` : high !== null ? `≤ ${high} ${unit}` : '';
}

function Trend({ series, clinic }: { series: Series; clinic: Clinic }) {
  const points = series.points;
  const times = points.map(p => Date.parse(p.observed_at));
  const start = times[0], end = times.at(-1)!;
  const numbers = [...points.map(p => p.value_numeric), ...[series.ref_low, series.ref_high].filter(n => n !== null)];
  const low = Math.min(...numbers), high = Math.max(...numbers), padding = (high - low) * .08 || 1;
  const x = (time: number, index: number) => 54 + 420 * (end === start ? index / (times.length - 1) : (time - start) / (end - start));
  const y = (n: number) => 142 - 124 * (n - low + padding) / (high - low + 2 * padding);
  const reference = range(series.ref_low, series.ref_high, series.unit);
  const bandTop = series.ref_high === null ? 18 : y(series.ref_high);
  const bandBottom = series.ref_low === null ? 142 : y(series.ref_low);
  const axisText = (n: number) => String(Number(n.toPrecision(5)));
  return <figure className="lab-trend">
    <figcaption><strong>{series.analyte_name}{series.unit && ` (${series.unit})`}</strong>
      <small>{reference ? 'Latest reference range: ' + reference : 'No numeric reference range supplied'}</small></figcaption>
    <svg viewBox="0 0 500 172" role="img" aria-label={series.analyte_name + ' trend chart; individual values listed below'}>
      {reference && <rect x="54" y={bandTop} width="420" height={Math.max(1, bandBottom - bandTop)} fill="#dceee5" />}
      <path d="M54 18V142H474" fill="none" stroke="#9caea5" />
      <text x="48" y="23" textAnchor="end">{axisText(high + padding)}</text>
      <text x="48" y="142" textAnchor="end">{axisText(low - padding)}</text>
      <polyline points={points.map((p, i) => `${x(times[i], i)},${y(p.value_numeric)}`).join(' ')}
        fill="none" stroke="#286956" strokeWidth="2" />
      {points.map((p, i) => {
        const px = x(times[i], i), py = y(p.value_numeric);
        const label = `${stamp(p.observed_at, clinic)}: ${labMeasurement(p.value_numeric, p.value_text, series.unit)}, ${labFlags[p.flag]}`;
        return p.flag === 'normal'
          ? <circle key={i} cx={px} cy={py} r="4" fill="#286956"><title>{label}</title></circle>
          : <path key={i} d={`M${px} ${py - 7} l7 13 h-14 z`} fill={p.flag.startsWith('critical') ? '#a03327' : '#8e5108'}>
            <title>{label}</title></path>;
      })}
      <text x="54" y="163">{formatDay(points[0].observed_at, clinic)}</text>
      {start !== end && <text x="474" y="163" textAnchor="end">{formatDay(points.at(-1)!.observed_at, clinic)}</text>}
    </svg>
    <details><summary>Trend values</summary><ul className="chart-items">{points.map((p, i) => <li key={i}>
      {stamp(p.observed_at, clinic)} · {labMeasurement(p.value_numeric, p.value_text, series.unit)} · <Flag flag={p.flag} />
      {range(p.ref_low, p.ref_high, series.unit) && <small>Reference: {range(p.ref_low, p.ref_high, series.unit)}</small>}
    </li>)}</ul></details>
  </figure>;
}

function OrderDialog({ path, patientId, patient, user, close, saved }: {
  path: string; patientId: string; patient: string; user: AuthUser; close: () => void; saved: () => void;
}) {
  const [destination, setDestination] = useState<keyof typeof labProviders>('in_house');
  const [panel, setPanel] = useState('CBC');
  const [doctors, setDoctors] = useState<{ id: string; name: string }[]>();
  const [doctorError, setDoctorError] = useState('');
  useEffect(() => {
    let active = true;
    api<{ id: string; name: string }[]>('labs/doctors').then(rows => { if (active) setDoctors(rows); })
      .catch(e => { if (active) setDoctorError(errorText(e)); });
    return () => { active = false; };
  }, []);
  return <SaveDialog identity={{ id: patientId, name: patient }} title="New lab order" hint={`Ordering for ${patient}. Record the destination here and send the order through your lab's usual system.`}
    label="Create order" close={close} saved={saved} disabled={!doctors?.length} submit={event => {
      const fields = formValues(event);
      return api(path + '/orders', 'POST', { ...fields, destination_type: destination,
        panel_code: panel || fields.panel_code, panel_name: panel ? labPanels[panel].name : fields.panel_name });
    }}>
    <div className="form-grid">
      <label>Destination<select value={destination} onChange={e => setDestination(e.target.value as typeof destination)}>
        <option value="in_house">In-house analyzer</option><option value="reference">Reference lab</option></select></label>
      <label>Provider<input key={destination} name="provider_name" list="lab-providers" defaultValue={labProviders[destination][0]} maxLength={120} required />
        <datalist id="lab-providers">{labProviders[destination].map(name => <option key={name} value={name} />)}</datalist></label>
      <label>Panel<select value={panel} onChange={e => setPanel(e.target.value)}>
        {Object.entries(labPanels).map(([code, { name }]) => <option key={code} value={code}>{code} — {name}</option>)}
        <option value="">Custom panel</option></select></label>
      <label>Assigned doctor<select key={String(!!doctors)} name="assigned_doctor_id" required defaultValue={doctors?.some(row => row.id === user.id) ? user.id : ''}>
        <option value="">{doctors ? 'Select a doctor' : 'Loading doctors…'}</option>
        {doctors?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      {!panel && <><label>Panel code<input name="panel_code" maxLength={40} required /></label>
        <label>Panel name<input name="panel_name" maxLength={120} required /></label></>}
      <label>Specimen<input name="specimen" maxLength={120} /></label><label>Accession number<input name="accession_number" maxLength={100} /></label>
    </div>
    {doctors?.length === 0 && <Alert error="No active doctors are available." />}
    <Alert error={doctorError} /><label>Order notes<textarea name="notes" maxLength={4000} /></label>
  </SaveDialog>;
}

function ReviewSummary({ order, clinic }: { order: LabOrder; clinic: Clinic }) {
  return <>
    {order.reviewed_at && <p>Reviewed by {order.reviewed_by_name} · {stamp(order.reviewed_at, clinic)}{order.review_notes && ' — ' + order.review_notes}</p>}
    {order.client_notified_at && <p>Follow-up by {order.client_notified_by_name} · {stamp(order.client_notified_at, clinic)}
      {order.client_notification_channel && ' · ' + followupChannels[order.client_notification_channel]} — {order.client_notification_summary}</p>}
  </>;
}

function ReviewActions({ order, user, open }: { order: LabOrder; user: AuthUser; open: (action: ChartAction) => void }) {
  return <>
    {order.status === 'resulted' && canReview(user) && <button className="btn primary compact"
      onClick={() => open({ order, kind: 'review' })}>Review &amp; sign off</button>}
    {order.status === 'reviewed' && can(user, 'clinical.write') && <button className="btn compact"
      onClick={() => open({ order, kind: 'followup' })}>Log client follow-up</button>}
  </>;
}

function LabAction({ action, clinic, close, saved }: { action: Action; clinic: Clinic; close: () => void; saved: () => void }) {
  const { order, kind } = action;
  const orderPath = `patients/${order.patient_id}/labs/orders/${order.id}`;
  const queuePath = 'labs/orders/' + order.id;
  const hint = order.patient_name + ' · ' + order.panel_name + ' · ' + order.provider_name;
  const identity = { id: order.patient_id, name: order.patient_name, species: order.species };
  const [rows, setRows] = useState<{ id: number; preset?: PanelAnalyte }[]>(() => {
    const presets = labPanels[order.panel_code]?.analytes;
    return presets && !order.results.length ? presets.map((preset, id) => ({ id, preset })) : [{ id: 0 }];
  });
  if (kind === 'review') return <SaveDialog identity={identity} title="Review and sign off" hint={hint} label="Sign off" close={close} saved={saved}
    submit={event => api(queuePath + '/review', 'POST', { ...formValues(event), expected_result_ids: order.results.map(r => r.id) })}>
    <Results results={order.results} clinic={clinic} /><label>Review notes<textarea name="notes" maxLength={4000} /></label>
  </SaveDialog>;
  if (kind === 'followup') return <SaveDialog identity={identity} title="Log client follow-up" hint={hint} label="Log follow-up" close={close} saved={saved}
    submit={event => api(queuePath + '/client-followup', 'POST', formValues(event))}>
    <p>{order.client_name}{order.client_phone && ' · ' + order.client_phone}{order.client_email && ' · ' + order.client_email}</p>
    <label>Channel<select name="channel">{Object.entries(followupChannels).map(([value, name]) =>
      <option key={value} value={value}>{name}</option>)}</select></label>
    <label>Communication summary<textarea name="summary" maxLength={4000} required /></label>
  </SaveDialog>;
  if (kind === 'send_followup') {
    const { channel } = action;
    const destination = channel === 'email' ? order.client_email : order.client_phone;
    const subject = 'Lab result follow-up: ' + order.panel_name;
    return <SaveDialog identity={identity} title={`Send ${followupChannels[channel]} follow-up`} hint={hint} label={`Send ${followupChannels[channel]}`}
      close={close} saved={saved} submit={async event => {
        const delivered = await api<{ delivery_status: string; delivery_error?: string }>(queuePath + '/send-followup', 'POST', {
          body: formValues(event).body, channel, expected_client_id: order.client_id,
        });
        if (delivered.delivery_status !== 'sent') throw new Error(delivered.delivery_error || 'Delivery could not be confirmed.');
      }}>
      <p><strong>To:</strong> {order.client_name} · {destination}</p>
      {channel === 'email' && <p><strong>Subject:</strong> {subject}</p>}
      <label>Message<textarea name="body" maxLength={600} required /></label>
    </SaveDialog>;
  }
  if (kind === 'cancel') return <SaveDialog identity={identity} title="Cancel lab order?" hint={hint} label="Cancel order" cancelLabel="Keep order" close={close} saved={saved}
    submit={event => { formValues(event); return api(orderPath + '/status', 'PATCH', { status: 'cancelled' }); }} />;
  return <SaveDialog identity={identity} title="Enter lab results" hint={hint} label="Save results" close={close} saved={saved}
    submit={event => {
      const values = formValues(event);
      const observed_at = values.observed_at ? new Date(values.observed_at).toISOString() : undefined;
      const results = rows.flatMap(({ id, preset }) => {
        const get = (field: string) => values[id + '_' + field].trim();
        const value_numeric = get('value_numeric') || null;
        const value_text = get('value_text');
        if (preset && !value_numeric && !value_text) return [];
        return [{ analyte_code: get('code'), analyte_name: get('name'), value_numeric, value_text,
          unit: get('unit'), ref_low: get('low') || null, ref_high: get('high') || null, ref_text: get('ref_text'),
          flag: get('flag') || undefined, observed_at }];
      });
      if (!results.length) throw new Error('Enter at least one result.');
      return api(orderPath + '/results', 'POST', { results });
    }}>
    <p className="muted">Use the lab report's units and reference limits. Enter a numeric or text value; a reported flag can be entered when supplied.</p>
    <label>Observed at (optional, device time)<input name="observed_at" type="datetime-local" /></label>
    {rows.map(({ id, preset }) => <fieldset className="lab-analyte" key={id}><legend>{preset?.[1] ?? 'Analyte'}</legend>
      <div className="form-grid">
        <label>Analyte code<input name={id + '_code'} defaultValue={preset?.[0]} maxLength={40} required /></label>
        <label>Analyte name<input name={id + '_name'} defaultValue={preset?.[1]} maxLength={120} required /></label>
        <label>Numeric value<input name={id + '_value_numeric'} type="number" step="0.0001" /></label>
        <label>Text value<input name={id + '_value_text'} maxLength={200} /></label>
        <label>Units<input name={id + '_unit'} defaultValue={preset?.[2]} maxLength={40} /></label>
        <label>Flag<select name={id + '_flag'}><option value="">Auto from reference limits</option>
          {Object.entries(labFlags).filter(([value]) => value !== 'normal').map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></label>
        <label>Lower reference limit<input name={id + '_low'} type="number" step="0.0001" /></label>
        <label>Upper reference limit<input name={id + '_high'} type="number" step="0.0001" /></label>
        <label>Reference text<input name={id + '_ref_text'} maxLength={200} /></label>
      </div>
      {rows.length > 1 && <button type="button" className="btn compact" onClick={() => setRows(previous => previous.filter(row => row.id !== id))}>Remove analyte</button>}
    </fieldset>)}
    <button type="button" className="btn" disabled={rows.length >= 100}
      onClick={() => setRows(previous => [...previous, { id: Math.max(...previous.map(row => row.id)) + 1 }])}>Add analyte</button>
  </SaveDialog>;
}

function SaveDialog({ identity, title, hint, label, cancelLabel = 'Cancel', disabled = false, close, saved, submit, children }: {
  identity: { id: string; name: string; species?: string };
  title: string; hint: string; label: string; cancelLabel?: string; disabled?: boolean;
  close: () => void; saved: () => void; submit: (event: FormEvent<HTMLFormElement>) => Promise<unknown>; children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dismiss = () => { if (!busy) close(); };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try { await submit(event); saved(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={title} hint={hint} onClose={dismiss}>
    <PatientBanner {...identity} inDialog />
    <form onSubmit={save}>{children}<Alert error={error} /><div className="dialog-actions">
      <button type="button" className="btn" onClick={dismiss} disabled={busy}>{cancelLabel}</button>
      <button className="btn primary" disabled={busy || disabled}>{busy ? 'Saving…' : label}</button>
    </div></form>
  </Dialog>;
}

export function LabQueueScreen({ user, clinic }: { user: AuthUser; clinic: Clinic }) {
  const [scope, setScope] = useState(canReview(user) ? 'mine' : 'all');
  const [status, setStatus] = useState('pending_review');
  const [abnormalOnly, setAbnormalOnly] = useState(false);
  const [data, setData] = useState<{ scope: string; orders: QueuedLabOrder[] }>();
  const [error, setError] = useState('');
  const [action, setAction] = useState<Action>();
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const sendAllowed = can(user, 'clinical.write') && (user.role === 'veterinarian' || user.role === 'admin');
  const open = (next: Action) => { setNotice(''); setAction(next); };
  useEffect(() => {
    let active = true;
    api<QueuedLabOrder[]>(`labs/queue?scope=${scope}&status=all`).then(orders => { if (active) { setData({ scope, orders }); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [scope, revision]);
  const orders = data?.scope === scope ? data.orders : undefined;
  const pending = orders?.filter(o => o.status === 'resulted');
  const followup = orders?.filter(needsFollowup);
  const visible = (status === 'pending_review' ? pending : status === 'needs_followup' ? followup : orders)
    ?.filter(o => !abnormalOnly || o.abnormal_count > 0);
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINICAL WORKSPACE</div><h1>Lab results queue</h1>
      <p>Review returned results and send or log follow-up with clients.</p></div></header>
    <section className="panel chart-card">
      <div className="lab-queue-summary">
        <div><strong>{pending?.length ?? '—'}</strong> Pending review</div>
        <div><strong>{pending?.filter(o => o.abnormal_count > 0).length ?? '—'}</strong> Abnormal pending</div>
        <div><strong>{followup?.length ?? '—'}</strong> Needs client follow-up</div>
      </div>
      <div className="lab-filters">
        <label>Doctor<select value={scope} onChange={e => { setError(''); setScope(e.target.value); }}>
          <option value="mine">My queue</option><option value="all">All doctors</option></select></label>
        <label>Status<select value={status} onChange={e => setStatus(e.target.value)}>
          <option value="pending_review">Pending review</option><option value="needs_followup">Needs client follow-up</option>
          <option value="all">All results</option></select></label>
        <label className="lab-checkbox"><input type="checkbox" checked={abnormalOnly} onChange={e => setAbnormalOnly(e.target.checked)} /> Abnormal only</label>
      </div>
      <Alert error={error} />
      {notice && <p role="status">{notice}</p>}
      {!orders && !error && <p role="status">Loading lab results…</p>}
      {visible?.length === 0 && <Empty>No lab results match these filters.</Empty>}
      {!!visible?.length && <ul className="chart-items">{visible.map(order => <li key={order.id}>
        <header><h3><a href={'#chart/' + order.patient_id}>{order.patient_name}</a> · {order.panel_name}</h3><OrderState order={order} /></header>
        <p>{order.species} · {order.provider_name} · Assigned to {order.assigned_doctor_name}
          {order.resulted_at && ' · ' + stamp(order.resulted_at, clinic)}</p>
        <p>Client: {order.client_name}{order.client_phone && ' · ' + order.client_phone}{order.client_email && ' · ' + order.client_email}</p>
        {order.abnormal_count > 0 && <Results results={order.results.filter(r => r.flag !== 'normal')} clinic={clinic} />}
        <ReviewSummary order={order} clinic={clinic} />
        {order.status === 'reviewed' && sendAllowed && <p>
          {order.patient_deceased ? 'Direct messages are suppressed for deceased patients.' :
            `Direct follow-up: Email ${!order.email_configured ? 'provider not configured' : order.email_allowed ? 'available' : 'not available'} · SMS ${!order.sms_configured ? 'provider not configured' : order.sms_allowed ? 'available' : 'not available'}`}
        </p>}
        <div className="chart-entry-actions">
          <ReviewActions order={order} user={user} open={open} />
          {order.status === 'reviewed' && sendAllowed && !order.patient_deceased && <>
            {order.email_configured && order.email_allowed && <button className="btn compact"
              onClick={() => open({ order, kind: 'send_followup', channel: 'email' })}>Send email</button>}
            {order.sms_configured && order.sms_allowed && <button className="btn compact"
              onClick={() => open({ order, kind: 'send_followup', channel: 'sms' })}>Send SMS</button>}
          </>}
        </div>
      </li>)}</ul>}
    </section>
    {action && <LabAction action={action} clinic={clinic} close={() => setAction(undefined)} saved={() => {
      if (action.kind === 'send_followup') setNotice(`${followupChannels[action.channel]} follow-up sent to ${action.order.client_name}.`);
      setAction(undefined); setRevision(value => value + 1);
    }} />}
  </>;
}
