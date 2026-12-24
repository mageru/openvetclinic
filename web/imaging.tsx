import { useEffect, useState, type FormEvent } from 'react';
import { imagingModalities } from '../shared/imaging.js';
import { api, can, errorText, formatDateTime, type AuthUser, type Clinic } from './api.js';
import { DicomViewer } from './dicom-viewer.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

type Order = { id: string; patient_id: string; modality: keyof typeof imagingModalities; description: string;
  accession_number: string; status: 'requested' | 'completed' | 'cancelled'; created_at: string };
type WorklistRow = Order & { patient_name: string; client_name: string; ordered_by_name: string };
type Study = { id: string; study_instance_uid: string; accession_number: string; modality: string; description: string;
  study_date: string | null };
type Result = Omit<Study, 'id'> & { patient_name: string; patient_identifier: string };
type Instance = { series_uid: string; sop_uid: string };

function useLoad<T>(path: string, revision = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api<T>(path).then(value => { if (active) { setData(value); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [path, revision]);
  return { data, error };
}

function StudyViewer({ path, study, onClose }: { path: string; study: Study; onClose: () => void }) {
  const base = path + '/studies/' + study.id;
  const { data, error } = useLoad<Instance[]>(base + '/instances');
  const [index, setIndex] = useState(0);
  const instance = data?.[index];
  const url = instance && `/api/v1/${base}/series/${instance.series_uid}/instances/${instance.sop_uid}`;
  return <Dialog title={study.description || 'PACS study'} onClose={onClose}>
    <Alert error={error} />
    {!data && !error && <p role="status">Loading study from PACS…</p>}
    {data && !instance && <Empty>The PACS has no images for this study.</Empty>}
    {data && data.length > 1 && <label>Image {index + 1} of {data.length}
      <input type="range" min={0} max={data.length - 1} value={index} onChange={e => setIndex(Number(e.target.value))} /></label>}
    {url && <>
      <DicomViewer url={url} />
      <a className="btn compact" href={url} download={instance.sop_uid + '.dcm'}>Download</a>
    </>}
  </Dialog>;
}

export function PatientImaging({ id, patient, clinic, user }: { id: string; patient: string; clinic: Clinic; user: AuthUser }) {
  const path = 'patients/' + id + '/imaging';
  const [revision, setRevision] = useState(0);
  const { data, error } = useLoad<{ orders: Order[]; studies: Study[] }>(path, revision);
  const status = useLoad<{ pacs: boolean }>('imaging/status');
  const [results, setResults] = useState<Result[]>();
  const [viewing, setViewing] = useState<Study>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [orderId, setOrderId] = useState('');
  const confirmPatient = useConfirmPatient(id, patient);
  const write = can(user, 'clinical.write');
  const openOrders = data?.orders.filter(order => order.status !== 'cancelled') ?? [];
  const linked = new Set(data?.studies.map(study => study.study_instance_uid));

  async function run(operation: () => Promise<unknown>) {
    setBusy(true); setActionError('');
    try { await operation(); setRevision(value => value + 1); return true; }
    catch (e) { setActionError(errorText(e)); return false; }
    finally { setBusy(false); }
  }
  async function order(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const values = formValues(event);
    if (confirmPatient('request imaging') && await run(() => api(path + '/orders', 'POST', values))) form.reset();
  }
  function search(event: FormEvent<HTMLFormElement>) {
    const query = new URLSearchParams(Object.entries(formValues(event)).map(([key, value]) => [key, String(value)]));
    setResults(undefined);
    void run(async () => setResults(await api<Result[]>('imaging/studies?' + query)));
  }

  return <div className="billing-stack">
    <section className="panel chart-card">
      <header><h2>Imaging studies</h2></header>
      <Alert error={error || actionError} />
      {!data && !error && <p role="status">Loading imaging…</p>}
      {data?.studies.length === 0 && <Empty>No PACS studies linked. Upload .dcm files under Attachments to view them without a PACS.</Empty>}
      {!!data?.studies.length && <ul className="chart-items">{data.studies.map(study => <li key={study.id}>
        <strong>{study.description || 'Study'}</strong> <span className="note-state">{study.modality}</span>
        <p>{[study.study_date, study.accession_number && 'Accession ' + study.accession_number].filter(Boolean).join(' · ')}</p>
        <div className="chart-entry-actions">
          <button className="btn compact" disabled={!status.data?.pacs} onClick={() => setViewing(study)}>View images</button>
          {write && <button className="btn compact" disabled={busy} onClick={() => {
            if (confirmPatient('unlink a study')) void run(() => api(path + '/studies/' + study.id, 'DELETE'));
          }}>Unlink</button>}
        </div>
      </li>)}</ul>}
    </section>
    <section className="panel chart-card">
      <header><h2>Imaging worklist</h2></header>
      {data?.orders.length === 0 && <Empty>No imaging requested.</Empty>}
      {!!data?.orders.length && <ul className="chart-items">{data.orders.map(row => <li key={row.id}>
        <strong>{row.description}</strong> <span className="note-state">{row.status}</span>
        <p>{imagingModalities[row.modality]} · Accession {row.accession_number} · {formatDateTime(row.created_at, clinic)}</p>
        {write && row.status === 'requested' && <button className="btn compact" disabled={busy}
          onClick={() => void run(() => api(path + '/orders/' + row.id + '/cancel', 'POST'))}>Cancel request</button>}
      </li>)}</ul>}
      {write && <form className="imaging-form" onSubmit={order}>
        <label>Modality<select name="modality">{Object.entries(imagingModalities).map(([key, value]) =>
          <option key={key} value={key}>{value}</option>)}</select></label>
        <label>Study requested<input name="description" maxLength={200} required /></label>
        <button className="btn primary" disabled={busy}>Request imaging</button>
      </form>}
    </section>
    {write && <section className="panel chart-card">
      <header><h2>Find PACS studies</h2></header>
      {status.data && !status.data.pacs ? <p className="muted">No PACS is connected. An administrator can add an Orthanc or other
        DICOMweb server under Integrations. Uploaded DICOM files can still be viewed.</p> : <>
        <form className="imaging-form" onSubmit={search}>
          <label>Patient name<input name="patient_name" maxLength={100} defaultValue={patient} /></label>
          <label>PACS patient ID<input name="patient_id" maxLength={64} /></label>
          <label>Accession number<input name="accession_number" maxLength={64} /></label>
          <label>Study date<input name="study_date" type="date" /></label>
          <button className="btn primary" disabled={busy || !status.data}>Search PACS</button>
        </form>
        {openOrders.length > 0 && <label>Link to worklist request<select value={orderId} onChange={e => setOrderId(e.target.value)}>
          <option value="">Match by accession number</option>
          {openOrders.map(row => <option key={row.id} value={row.id}>{row.description} · {row.accession_number}</option>)}
        </select></label>}
        {results?.length === 0 && <Empty>No matching studies.</Empty>}
        {!!results?.length && <ul className="chart-items" aria-label="PACS results">{results.map(result => <li key={result.study_instance_uid}>
          <strong>{result.description || 'Study'}</strong> <span className="note-state">{result.modality}</span>
          <p>{[result.patient_name, result.patient_identifier, result.study_date, result.accession_number].filter(Boolean).join(' · ')}</p>
          <button className="btn compact" disabled={busy || linked.has(result.study_instance_uid)} onClick={() => {
            // Without an explicit choice, use the request whose accession number the modality echoed back.
            const match = openOrders.find(row => row.accession_number === result.accession_number)?.id;
            if (confirmPatient('link a study')) void run(() => api(path + '/studies', 'POST', {
              study_instance_uid: result.study_instance_uid, order_id: orderId || match || null,
            }));
          }}>{linked.has(result.study_instance_uid) ? 'Linked' : 'Link to ' + patient}</button>
        </li>)}</ul>}
      </>}
    </section>}
    {viewing && <StudyViewer path={path} study={viewing} onClose={() => setViewing(undefined)} />}
  </div>;
}

export function ImagingWorklist({ clinic }: { clinic: Clinic }) {
  const { data, error } = useLoad<WorklistRow[]>('imaging/worklist');
  return <section className="panel chart-card">
    <header><h2>Imaging worklist</h2></header>
    <Alert error={error} />
    {!data && !error && <p role="status">Loading worklist…</p>}
    {data?.length === 0 && <Empty>No open imaging requests. Request imaging from a patient chart.</Empty>}
    {!!data?.length && <ul className="chart-items">{data.map(row => <li key={row.id}>
      <strong>{row.patient_name}</strong> · {row.client_name} <span className="note-state">{row.modality}</span>
      <p>{row.description} · Accession {row.accession_number} · {row.ordered_by_name} · {formatDateTime(row.created_at, clinic)}</p>
      <a className="btn compact" href={'#chart/' + row.patient_id + '/imaging'}>Open patient imaging</a>
    </li>)}</ul>}
  </section>;
}

type PacsSettings = { enabled: boolean; base_url: string; auth_type: 'none' | 'basic' | 'bearer'; username: string;
  has_secret: boolean; private_network_allowed: boolean };

export function PacsPanel() {
  const [config, setConfig] = useState<PacsSettings>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<PacsSettings>('integrations/pacs').then(setConfig).catch(e => setError(errorText(e))); }, []);
  async function run(operation: () => Promise<string>) {
    setBusy(true); setError(''); setMessage('');
    try { setMessage(await operation()); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const { base_url, auth_type, username = '', secret } = formValues(event);
    const enabled = new FormData(form).has('enabled');
    void run(async () => {
      setConfig(await api<PacsSettings>('integrations/pacs', 'PUT', { enabled, base_url, auth_type, username, secret: secret || undefined }));
      form.reset();
      return 'PACS settings saved.';
    });
  }
  return <section className="panel" style={{ marginBottom: 14 }} aria-label="PACS connection">
    <div className="panel-head"><div><h2>Imaging PACS (optional)</h2>
      <p>Connect your own Orthanc or DICOMweb server to search, link and view studies.</p></div>
      {config && <span className={`badge badge-${config.enabled ? 'confirmed' : 'booked'}`}><i />{config.enabled ? 'Connected' : 'Not configured'}</span>}
    </div>
    <div className="detail-form">
      <Alert error={error} />
      {config && <PacsForm key={JSON.stringify(config)} config={config} busy={busy} onSubmit={save} onTest={() => void run(async () => {
        await api('integrations/pacs/test', 'POST');
        return 'The PACS answered the test search.';
      })} />}
      <p role="status">{message}</p>
    </div>
  </section>;
}

function PacsForm({ config, busy, onSubmit, onTest }: {
  config: PacsSettings; busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; onTest: () => void;
}) {
  const [auth, setAuth] = useState(config.auth_type);
  return <form onSubmit={onSubmit}>
    <div className="form-grid">
      <label>DICOMweb root URL<input name="base_url" type="url" defaultValue={config.base_url} maxLength={2048}
        placeholder="https://pacs.example.com/dicom-web" /></label>
      <label>Authentication<select name="auth_type" value={auth} onChange={e => setAuth(e.target.value as PacsSettings['auth_type'])}>
        <option value="none">None</option><option value="basic">Username and password</option><option value="bearer">Bearer token</option>
      </select></label>
      {auth === 'basic' && <label>Username<input name="username" defaultValue={config.username} maxLength={200} autoComplete="off" /></label>}
      {auth !== 'none' && <label>{auth === 'basic' ? 'Password' : 'Token'}<input name="secret" type="password" maxLength={4096}
        autoComplete="new-password" placeholder={config.has_secret ? 'Saved — leave blank to keep' : ''} /></label>}
      <label className="checkbox-label"><input name="enabled" type="checkbox" defaultChecked={config.enabled} /> Enable PACS</label>
    </div>
    {!config.private_network_allowed && <p className="muted">For a PACS on your clinic network or over HTTP, the server operator
      must set PACS_ALLOW_PRIVATE_NETWORK=1.</p>}
    <div className="dialog-actions">
      <button type="button" className="btn" disabled={busy || !config.base_url} onClick={onTest}>Test connection</button>
      <button className="btn primary" disabled={busy}>Save PACS settings</button>
    </div>
  </form>;
}
