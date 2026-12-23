import { Fragment, useContext, useEffect, useState } from 'react';
import { entryKinds, examSystems, safetyKinds, soapSections, vitalsFields, type EntryKind, type Exam, type SoapText, type VitalKey, type Vitals } from '../shared/clinical.js';
import { labMeasurement } from '../shared/labs.js';
import { kgToLb } from '../shared/weight.js';
import { api, can, errorText, formatDay, formatTime, money, type AuthUser, type Clinic, type Patient, type Recall, type Vaccination } from './api.js';
import { ClinicalAttachments } from './attachments.js';
import { CommunicationLog, SubmittedIntake } from './communications.js';
import { ExportRecord } from './clinical-tools.js';
import { useNavigationWarning } from './drafts.js';
import { PatientLabs, RecentLabOrders, type LabOrder, type LabOrderSummary } from './labs.js';
import { OfflineWorkspace, readOfflineSnapshot, saveOfflineSnapshot, staffScope } from './offline.js';
import { useConfirmPatient } from './patient-context.js';
import { photoTypes, readPhoto } from './photo.js';
import { Prescriptions } from './prescriptions.js';
import { Alert, Dialog, Icon, LoadingSkeleton, PatientBanner, formValues, type WeightReading } from './ui.js';
import { VaccinesAndRecalls } from './vaccines.js';

const timelineLabels = {
  visit: 'Visit', note: 'Clinical note', ...entryKinds, invoice: 'Invoice', recall: 'Preventive care recall', attachment: 'Attachment',
} as const;
type TimelineKind = keyof typeof timelineLabels;
type ChartEntry = {
  id: string; kind: TimelineKind; title: string; detail: string; venom_code: string | null;
  occurred_on: string; appointment_id: string | null; resolved_at: string | null;
};
type HistoryFact = string | number | null | undefined;
type TimelineEntry = ChartEntry & {
  event_at: string | null; author: string | null; has_visit: boolean;
  facts: Record<string, HistoryFact> | null;
  record: {
    soap?: SoapText; vitals?: Vitals | null; weight_kg?: string | null; exam?: Partial<Exam> | null;
    notes?: string; review_notes?: string;
    results?: { name: string; numeric_value: number | null; text_value: string; unit: string; reference: string | null; flag: string; observed_at: string }[] | null;
    invoice?: { total_minor: string; currency: string; lines: { description: string; quantity: number }[] | null };
  } | null;
};
type Chart = {
  patient: Patient & { client: string };
  visits: { appointment_id: string; reason: string; starts_at: string }[];
  reminders: { id: string; channel: string; scheduled_at: string; starts_at: string; reason: string }[];
  entries: ChartEntry[];
  weights: WeightReading[];
  vaccinations: Vaccination[];
  recalls: Recall[];
  recent_labs: LabOrder[];
  insurance_policies: { id: string; insurer: string; policy_number: string }[];
};
type ChartSection = 'summary' | 'timeline' | 'prescriptions' | 'vaccines' | 'labs' | 'attachments' | 'weights' | 'reminders' | 'communications' | 'identity';
const sections: Record<ChartSection, string> = {
  summary: 'Summary', timeline: 'History', prescriptions: 'Prescriptions', vaccines: 'Vaccines & Recalls',
  labs: 'Labs', attachments: 'Attachments',
  weights: 'Weight history', reminders: 'Reminders', communications: 'Communications & intake', identity: 'Demographics',
};
const categories = [
  ['allergy', 'Allergies'], ['problem', 'Active problems'], ['medication', 'Current medications'], ['alert', 'Safety alerts'],
] as const;

type SummaryEntry = Pick<ChartEntry, 'kind' | 'id' | 'title' | 'venom_code' | 'occurred_on'>;
type Summary = Pick<Chart, 'visits' | 'reminders' | 'weights'> & {
  patient: Pick<Patient, 'name' | 'species' | 'alerts'>;
  entries: SummaryEntry[];
  recent_labs: LabOrderSummary[];
};

function patientSummary(chart: Chart): Summary {
  const { name, species, alerts } = chart.patient;
  return {
    patient: { name, species, alerts },
    visits: chart.visits.slice(0, 1),
    reminders: chart.reminders.slice(0, 3),
    weights: chart.weights.slice(0, 8),
    entries: chart.entries.filter(row => safetyKinds.some(kind => kind === row.kind) || row.kind === 'lab')
      .map(({ kind, id, title, venom_code, occurred_on }) => ({ kind, id, title, venom_code, occurred_on })),
    recent_labs: chart.recent_labs.map(({ id, panel_name, provider_name, resulted_at, ordered_at, results, status, abnormal_count, critical_count }) =>
      ({ id, panel_name, provider_name, resulted_at, ordered_at, resultCount: results.length, status, abnormal_count, critical_count })),
  };
}

export function ChartScreen({ id, clinic, user, showHistory }: { id: string; clinic: Clinic; user: AuthUser; showHistory: boolean }) {
  const offline = useContext(OfflineWorkspace)?.offline;
  const scope = staffScope(user);
  const [chart, setChart] = useState<Chart>();
  const [section, setSection] = useState<ChartSection>(showHistory ? 'timeline' : 'summary');
  const [filter, setFilter] = useState<TimelineKind | ''>('');
  const [timeline, setTimeline] = useState<{ filter: string; rows: TimelineEntry[] }>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [timelineError, setTimelineError] = useState('');
  const [editor, setEditor] = useState<EntryKind>();
  const [exporting, setExporting] = useState(false);
  const [resolve, setResolve] = useState<TimelineEntry>();
  const [image, setImage] = useState<{ title: string; url: string }>();
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const canWrite = can(user, 'clinical.write');
  const path = 'patients/' + id + '/chart';
  useEffect(() => {
    if (offline) {
      setEditor(undefined); setExporting(false); setResolve(undefined); setImage(undefined);
      setSection(showHistory ? 'timeline' : 'summary');
      return;
    }
    let active = true;
    api<Chart>(path, 'GET', undefined, { expectedStaff: user.id }).then(value => {
      if (active) { saveOfflineSnapshot(scope, path, patientSummary(value)); setChart(value); setError(''); }
    })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [scope, user.id, path, revision, offline, showHistory]);
  useEffect(() => {
    if (offline || section !== 'timeline') return;
    let active = true;
    api<TimelineEntry[]>(path + '/timeline' + (filter ? '?kind=' + filter : '')).then(rows => {
      if (active) { setTimeline({ filter, rows }); setTimelineError(''); }
    }).catch(e => { if (active) setTimelineError(errorText(e)); });
    return () => { active = false; };
  }, [path, section, filter, revision, offline]);
  const drill = (kind: TimelineKind | '' = '') => { setFilter(kind); setSection('timeline'); };
  async function resolveEntry(row: TimelineEntry) {
    setBusy(true); setActionError('');
    try {
      await api(path + '/entries/' + row.id + '/resolve', 'PATCH', {});
      setRevision(value => value + 1);
      setResolve(undefined);
    } catch (e) { setActionError(errorText(e)); } finally { setBusy(false); }
  }
  async function openImage(row: TimelineEntry) {
    setActionError('');
    try {
      const { image_data_url } = await api<{ image_data_url: string | null }>(path + '/images/' + row.id);
      if (image_data_url) setImage({ title: row.title, url: image_data_url });
      else setActionError('No image is attached to this imaging record.');
    } catch (e) { setActionError(errorText(e)); }
  }
  const instant = (value: string) => formatDay(value, clinic.time_zone) + ', ' + formatTime(value, clinic);
  if (offline) {
    const summary = readOfflineSnapshot<Summary>(scope, path);
    return <>
      <a className="back-link" href="#schedule"><Icon name="back" size={17} /> Back to schedule</a>
      <header className="page-head"><div><div className="eyebrow">CLINICAL RECORD</div>
        <h1>Patient chart</h1><p>Read-only offline summary.</p></div></header>
      {summary ? <>
        <PatientBanner id={id} name={summary.patient.name} species={summary.patient.species} onChart showDetails={false} />
        {summary.patient.alerts && <p className="patient-alert">Alert: {summary.patient.alerts}</p>}
        <SummaryCards summary={summary} clinic={clinic} />
      </> : <Alert error="No offline copy of this patient summary. Reconnect to open it." />}
    </>;
  }
  return <>
    <a className="back-link" href="#clients"><Icon name="back" size={17} /> Back to clients &amp; pets</a>
    <header className="page-head"><div><div className="eyebrow">CLINICAL RECORD</div>
      <h1>Patient chart</h1><p>Review the patient summary and longitudinal health record.</p></div>
      {chart && <div className="chart-sections">
        {can(user, 'clinical.export') && <button className="btn" onClick={() => setExporting(true)}>Export record</button>}
        {canWrite && <button className="btn primary" onClick={() => setEditor(filter && filter in entryKinds ? filter as EntryKind : 'allergy')}>
          <Icon name="plus" /> Add chart entry</button>}
      </div>}</header>
    <Alert error={error} />
    {!chart && !error && <LoadingSkeleton label="Loading chart…" />}
    {chart && <>
      {exporting && <ExportRecord patientId={id} patient={chart.patient.name} onClose={() => setExporting(false)} />}
      <PatientBanner id={id} name={chart.patient.name} species={chart.patient.species} revision={revision} onChart />
      <nav className="chart-sections" aria-label="Chart sections">{(Object.keys(sections) as ChartSection[]).map(key =>
        <button className="btn" type="button" key={key} aria-current={section === key ? 'page' : undefined} onClick={() => {
          if (key === 'timeline') drill(); else setSection(key);
        }}>{sections[key]}</button>)}</nav>
      {section === 'summary' && <SummaryCards summary={patientSummary(chart)} clinic={clinic} drill={drill} setSection={setSection} />}
      {section === 'timeline' && <section className="history-sheet" aria-labelledby="history-title">
        <HistoryHeading patient={chart.patient.name} filter={filter} canReadBilling={can(user, 'billing.read')}
          onFilter={kind => { setTimelineError(''); setFilter(kind); }} />
        <Alert error={timelineError || (!resolve ? actionError : '')} />
        {timeline?.filter === filter ? timeline.rows.length ? <div className="history-flow">{timeline.rows.map((row, index) =>
          <Fragment key={row.kind + row.id}>
          {row.occurred_on !== timeline.rows[index - 1]?.occurred_on && <h3 className="history-day">
            <time dateTime={row.occurred_on}>{formatDay(row.occurred_on)}</time>
          </h3>}
          <article className="history-entry">
            <header><div className="history-meta">
              <span className="note-state">{timelineLabels[row.kind]}</span>
              {row.event_at && <time dateTime={row.event_at}>{formatTime(row.event_at, clinic)}</time>}
              {row.author && <span>{row.author}</span>}
              {row.resolved_at && <span className="note-state">Resolved</span>}</div>
            <h4>{row.title}{row.venom_code && <small> · VeNom {row.venom_code}</small>}</h4></header>
            {row.detail && <p>{row.detail}</p>}
            <HistoryContent row={row} instant={instant} />
            <div className="chart-entry-actions">
              {row.has_visit && row.appointment_id && <a href={`#${row.kind === 'invoice' ? 'checkout' : 'visit'}/${row.appointment_id}`}
                className="btn compact">{row.kind === 'invoice' ? 'Open invoice' : 'Open visit'}</a>}
              {row.kind === 'image' && <button className="btn compact" onClick={() => void openImage(row)}>View image</button>}
              {row.kind === 'attachment' && <button className="btn compact" onClick={() => setSection('attachments')}>View attachments</button>}
              {canWrite && !row.resolved_at && safetyKinds.some(kind => kind === row.kind) &&
                <button className="btn compact" onClick={() => { setResolve(row); setActionError(''); }}>Mark resolved</button>}
            </div>
          </article></Fragment>)} </div> : <p className="muted">No history entries for this filter.</p> : !timelineError && <p role="status">Loading patient history…</p>}
      </section>}
      {section === 'weights' && <section className="panel chart-card"><h2>Weight history</h2><WeightHistory weights={chart.weights} detail /></section>}
      {section === 'labs' && <PatientLabs id={id} patient={chart.patient.name} clinic={clinic} user={user}
        onChange={() => setRevision(value => value + 1)} />}
      {section === 'attachments' && <ClinicalAttachments id={id} patient={chart.patient.name} clinic={clinic} user={user}
        onChange={() => setRevision(value => value + 1)} />}
      {section === 'prescriptions' && <Prescriptions key={id} id={id} patient={chart.patient.name} species={chart.patient.species}
        latestWeight={chart.weights[0]?.weight_kg} user={user} clinic={clinic} onChange={() => setRevision(value => value + 1)} />}
      {section === 'vaccines' && <VaccinesAndRecalls id={id} user={user} today={clinic.today} vaccinations={chart.vaccinations}
        recalls={chart.recalls} onChange={() => setRevision(value => value + 1)} />}
      {section === 'reminders' && <section className="panel chart-card"><h2>Due reminders</h2><Reminders rows={chart.reminders} instant={instant} /></section>}
      {section === 'communications' && <div className="billing-stack">
        <CommunicationLog key={id} patientId={id} visits={chart.visits} clinic={clinic} user={user} />
        <SubmittedIntake patientId={id} clinic={clinic} />
      </div>}
      {section === 'identity' && <section className="panel chart-card"><h2>Demographics and identifiers</h2>
        <dl className="chart-demographics">{([
          ['Birth date', chart.patient.birth_date && formatDay(chart.patient.birth_date)],
          ['Estimated age at entry', chart.patient.estimated_age_months === null ? null : `${chart.patient.estimated_age_months} months`],
          ['Color / markings', chart.patient.markings], ['Microchip', chart.patient.microchip], ['Rabies tag', chart.patient.rabies_tag],
          ...(chart.insurance_policies.length ? [] : [
            ['Insurer', chart.patient.insurer], ['Insurance policy', chart.patient.insurance_policy],
          ]),
        ] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Not recorded'}</dd></div>)}
        {chart.insurance_policies.length > 0 && <div><dt>Insurance policies</dt>
          {chart.insurance_policies.map(policy => <dd key={policy.id}>{policy.insurer} · {policy.policy_number}</dd>)}
        </div>}</dl></section>}
      {editor && <EntryEditor initial={editor} chart={chart} clinic={clinic} user={user} path={path}
        onClose={() => setEditor(undefined)} onSave={kind => {
          setEditor(undefined); setRevision(value => value + 1); drill(kind);
        }} />}
      {resolve && <Dialog title={`Resolve ${resolve.title}?`} hint="This removes it from the active summary and safety banner; it stays in the timeline."
        onClose={() => { if (!busy) { setResolve(undefined); setActionError(''); } }}>
        <Alert error={actionError} /><div className="dialog-actions">
          <button className="btn" disabled={busy} onClick={() => { setResolve(undefined); setActionError(''); }}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void resolveEntry(resolve)}>Resolve entry</button></div>
      </Dialog>}
      {image && <Dialog title={image.title} onClose={() => setImage(undefined)}><img className="chart-image" src={image.url} alt={image.title} /></Dialog>}
    </>}
  </>;
}

export function HistoryHeading({ patient, filter, canReadBilling, onFilter }: {
  patient: string; filter: TimelineKind | ''; canReadBilling: boolean; onFilter: (kind: TimelineKind | '') => void;
}) {
  return <header className="history-heading"><div><div className="eyebrow">LONGITUDINAL RECORD</div>
    <h2 id="history-title">{patient}’s patient history</h2>
    <p className="muted">Most recent first{filter && <> · <strong>Filtered to: {timelineLabels[filter]}</strong></>}</p></div>
    <label className="chart-filter">Filter by type<select value={filter} onChange={e => onFilter(e.target.value as TimelineKind | '')}>
      <option value="">All record types</option>{(Object.entries(timelineLabels) as [TimelineKind, string][])
        .filter(([kind]) => kind !== 'invoice' || canReadBilling)
        .map(([kind, title]) => <option key={kind} value={kind}>{title}</option>)}</select></label></header>;
}

function HistoryFacts({ facts, prose = false }: { facts: [string, HistoryFact][]; prose?: boolean }) {
  const recorded = facts.filter(([, value]) => value != null && value !== '');
  return recorded.length ? <dl className={prose ? 'history-prose' : 'history-facts'}>{recorded.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> : null;
}

function HistoryContent({ row, instant }: { row: TimelineEntry; instant: (value: string) => string }) {
  const record = row.record;
  const display = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ');
  const invoice = record?.invoice;
  return <>
    {row.facts && <HistoryFacts facts={Object.entries(row.facts)} />}
    {record?.soap && <HistoryFacts prose facts={soapSections.map(key => [display(key), record.soap?.[key]])} />}
    {record?.soap && <HistoryFacts facts={[
      ['Weight (kg)', record.weight_kg == null ? null : Number(record.weight_kg)],
      ...(Object.keys(vitalsFields) as VitalKey[]).map((key): [string, HistoryFact] => [vitalsFields[key].label, record.vitals?.[key]]),
      ['Mucous membranes', record.vitals?.mucous_membranes],
    ]} />}
    {record?.exam && <HistoryFacts facts={(Object.keys(examSystems) as (keyof Exam)[]).flatMap(key => {
      const status = record.exam?.[key];
      return status ? [[examSystems[key], display(status)]] : [];
    })} />}
    {record?.notes && <p>{record.notes}</p>}
    {!!record?.results?.length && <table className="history-results" aria-label={row.title + ' results'}>
      <thead><tr><th scope="col">Analyte</th><th scope="col">Result</th><th scope="col">Reference</th><th scope="col">Flag</th><th scope="col">Observed</th></tr></thead>
      <tbody>{record.results.map((result, index) => <tr key={index}>
        <th scope="row">{result.name}</th><td>{labMeasurement(result.numeric_value, result.text_value, result.unit)}</td>
        <td>{result.reference ?? '—'}</td><td>{display(result.flag)}</td>
        <td><time dateTime={result.observed_at}>{instant(result.observed_at)}</time></td>
      </tr>)}</tbody>
    </table>}
    {record?.review_notes && <p><strong>Review:</strong> {record.review_notes}</p>}
    {invoice && <><HistoryFacts facts={[[ 'Invoice total', money(invoice.total_minor, invoice.currency) ]]} />
      {invoice.lines?.length ? <ul className="history-invoice-lines">{invoice.lines.map((line, index) =>
        <li key={index}>{line.quantity} × {line.description}</li>)}</ul> : null}</>}
  </>;
}

function SummaryCards({ summary, clinic, drill, setSection }: {
  summary: Summary; clinic: Clinic; drill?: (kind: TimelineKind) => void; setSection?: (section: ChartSection) => void;
}) {
  const lastVisit = summary.visits[0];
  const instant = (value: string) => formatDay(value, clinic.time_zone) + ', ' + formatTime(value, clinic);
  const labEntries = summary.entries.filter(row => row.kind === 'lab');
  return <div className="chart-summary">
    <div className="chart-safety-grid">{categories.map(([kind, label]) => <section className="panel chart-card" key={kind}>
      <header><h2>{label}</h2>{drill && <button className="btn compact" onClick={() => drill(kind)}>View {label.toLowerCase()}</button>}</header>
      <ChartItems rows={summary.entries.filter(row => row.kind === kind)} empty="None recorded." />
    </section>)}</div>
    <div className="chart-summary-grid">
      <section className="panel chart-card">
        <header><h2>Last visit</h2>{drill && lastVisit && <a className="btn compact" href={'#visit/' + lastVisit.appointment_id}>Open visit</a>}</header>
        {lastVisit ? <><p><strong>{lastVisit.reason}</strong></p><p className="muted">{instant(lastVisit.starts_at)}</p></> : <p className="muted">No visits yet.</p>}
      </section>
      <section className="panel chart-card">
        <header><h2>Due reminders</h2>{setSection && <button className="btn compact" onClick={() => setSection('reminders')}>View reminders</button>}</header>
        <Reminders rows={summary.reminders} instant={instant} />
      </section>
      <section className="panel chart-card">
        <header><h2>Recent labs</h2>{setSection && <button className="btn compact" onClick={() => {
          if (!summary.recent_labs.length && labEntries.length) drill?.('lab');
          else setSection('labs');
        }}>View lab results</button>}</header>
        {summary.recent_labs.length > 0 && <RecentLabOrders orders={summary.recent_labs} clinic={clinic} />}
        {(summary.recent_labs.length === 0 || labEntries.length > 0) && <ChartItems rows={labEntries} empty="No lab results yet." />}
      </section>
      <section className="panel chart-card">
        <header><h2>Weight trend</h2>{setSection && <button className="btn compact" onClick={() => setSection('weights')}>View weight history</button>}</header>
        <WeightHistory weights={summary.weights} />
      </section>
    </div>
  </div>;
}

function ChartItems({ rows, empty }: { rows: SummaryEntry[]; empty: string }) {
  return rows.length ? <ul className="chart-items">{rows.map(row => <li key={row.id}><strong>{row.title}</strong>
    {row.venom_code && <small>VeNom {row.venom_code}</small>}
    {row.kind === 'lab' && <small>{formatDay(row.occurred_on)}</small>}</li>)}</ul> : <p className="muted">{empty}</p>;
}

function Reminders({ rows, instant }: { rows: Chart['reminders']; instant: (time: string) => string }) {
  return rows.length ? <ul className="chart-items">{rows.map(row => <li key={row.id}><strong>{row.reason}</strong>
    <small>{row.channel.toUpperCase()} · {instant(row.scheduled_at)}</small></li>)}</ul> : <p className="muted">No reminders due.</p>;
}

function WeightHistory({ weights, detail }: { weights: WeightReading[]; detail?: boolean }) {
  const [unit, setUnit] = useState<'kg' | 'lb'>('kg');
  if (!weights.length) return <p className="muted">No weights recorded yet.</p>;
  const data = [...weights].reverse().map(row => ({
    ...row, value: unit === 'kg' ? Number(row.weight_kg) : kgToLb(Number(row.weight_kg)), time: Date.parse(row.date),
  }));
  const firstTime = data[0].time;
  const endTime = data.at(-1)!.time;
  const values = data.map(row => row.value);
  const min = Math.min(...values), max = Math.max(...values);
  const points = data.map((row, i) => [
    12 + 336 * (endTime !== firstTime ? (row.time - firstTime) / (endTime - firstTime) : data.length > 1 ? i / (data.length - 1) : 0.5),
    max === min ? 52 : 88 - 72 * (row.value - min) / (max - min),
  ]);
  const format = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 3 });
  return <div className="weight-history">
    <div className="chart-weight-head"><strong>{format(values.at(-1)!)} {unit}</strong><label>Units <select value={unit}
      onChange={e => setUnit(e.target.value as 'kg' | 'lb')}><option value="kg">kg</option><option value="lb">lb</option></select></label></div>
    <svg className="weight-plot" viewBox="0 0 360 104" role="img" aria-label={`Weight trend in ${unit}, ${points.length} measurement(s), latest ${format(values.at(-1)!)} ${unit}`}>
      <path d="M12 16H348 M12 52H348 M12 88H348" fill="none" stroke="var(--line)" />
      <polyline points={points.map(point => point.join(',')).join(' ')} fill="none" stroke="var(--forest)" strokeWidth="2.5" />
      {points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="4" fill="var(--forest)"><title>{data[i].date}: {format(values[i])} {unit}</title></circle>)}
    </svg>
    <div className="chart-weight-range"><time>{data[0].date}</time><time>{data.at(-1)!.date}</time></div>
    {detail && <table><thead><tr><th>Date</th><th>Weight ({unit})</th></tr></thead>
      <tbody>{data.reverse().map((row, i) => <tr key={i}><td>{formatDay(row.date)}</td><td>{format(row.value)} {unit}</td></tr>)}</tbody></table>}
  </div>;
}

function EntryEditor({ initial, chart, clinic, user, path, onClose, onSave }: {
  initial: EntryKind; chart: Chart; clinic: Clinic; user: AuthUser; path: string; onClose: () => void; onSave: (kind: EntryKind) => void;
}) {
  const canDiagnose = can(user, 'clinical.sign');
  const kindChoices = (Object.keys(entryKinds) as EntryKind[]).filter(kind =>
    canDiagnose || (kind !== 'diagnosis' && kind !== 'prescription'));
  const [kind, setKind] = useState(kindChoices.includes(initial) ? initial : kindChoices[0]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  useNavigationWarning(dirty, 'Leave this chart and discard the unsaved chart entry?');
  const confirmPatient = useConfirmPatient(chart.patient.id, chart.patient.name);
  const coded = kind === 'problem' || kind === 'diagnosis';
  return <Dialog title={`Add chart entry for ${chart.patient.name}`} hint="The entry becomes part of the patient’s clinical history."
    onClose={() => { if (!busy) onClose(); }}>
    <form onChange={() => setDirty(true)} onSubmit={async e => {
      const data = new FormData(e.currentTarget);
      const values = formValues(e);
      if (busy || (kind === 'prescription' && !confirmPatient('record a prescription'))) return;
      setBusy(true); setError('');
      try {
        const file = data.get('image');
        const image_data_url = file instanceof File && file.size ? await readPhoto(file) : undefined;
        await api(path + '/entries', 'POST', {
          kind, title: values.title, detail: values.detail, occurred_on: values.occurred_on,
          appointment_id: values.appointment_id || null, venom_code: values.venom_code || null, image_data_url,
        });
        onSave(kind);
      } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
    }}>
      <div className="form-grid">
        <label>Entry type<select value={kind} onChange={e => setKind(e.target.value as EntryKind)}>
          {kindChoices.map(choice => <option key={choice} value={choice}>{entryKinds[choice]}</option>)}</select></label>
        <label>Date<input name="occurred_on" type="date" required defaultValue={clinic.today} /></label>
      </div>
      <label>Title<input name="title" maxLength={160} required /></label>
      {coded && <label>VeNom code<input name="venom_code" inputMode="numeric" pattern="[0-9]{1,20}" required maxLength={20} />
        <small>Use the code from the official VeNom terminology list.</small></label>}
      {!!chart.visits.length && <label>Related visit<select name="appointment_id"><option value="">No linked visit</option>
        {chart.visits.map(row => <option key={row.appointment_id} value={row.appointment_id}>
          {formatDay(row.starts_at, clinic.time_zone)} · {row.reason}</option>)}</select></label>}
      {kind === 'image' && <label>Image (up to 250 KB)<input name="image" type="file" accept={photoTypes} /></label>}
      <label>Details<textarea name="detail" rows={3} maxLength={6000} /></label>
      <Alert error={error} /><div className="dialog-actions">
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save chart entry'}</button>
      </div>
    </form>
  </Dialog>;
}
