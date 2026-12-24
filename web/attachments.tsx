import { useEffect, useState, type FormEvent } from 'react';
import {
  attachmentCategories, attachmentMaxBytes, attachmentMimeTypes, dicomMaxBytes, dicomMimeType,
} from '../shared/labs.js';
import { api, can, errorText, formatDateTime, type AuthUser, type Clinic } from './api.js';
import { DicomViewer } from './dicom-viewer.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

type Attachment = {
  id: string; title: string; file_name: string; mime_type: string; category: keyof typeof attachmentCategories;
  size_bytes: number; uploaded_by_name: string; uploaded_by_portal: boolean; created_at: string; notes: string;
};

async function filePayload(file?: File, allowDicom = false) {
  // Browsers usually report no MIME type for .dcm files.
  const dicom = allowDicom && !!file && /\.(dcm|dicom)$/i.test(file.name);
  const mime = dicom ? dicomMimeType : file?.type;
  if (!file || !(dicom || attachmentMimeTypes.some(type => type === mime)) || file.size < 1 ||
    file.size > (dicom ? dicomMaxBytes : attachmentMaxBytes)) {
    throw new Error('Choose a non-empty JPEG, PNG, WebP or PDF file up to 4 MB' + (allowDicom ? ', or a DICOM file up to 32 MB.' : '.'));
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return { file_name: file.name, mime_type: mime, content_base64: btoa(binary) };
}

export function PortalDocuments({ pets, stamp }: { pets: { id: string; name: string }[]; stamp: (value: string) => string }) {
  const [patient, setPatient] = useState(pets[0]?.id ?? '');
  return <section className="panel portal-card" aria-label="Documents">
    <h2>Documents</h2>
    {pets.length === 0 ? <p className="muted">No pets are listed on this account.</p> : <>
      <label>Pet<select value={patient} onChange={e => setPatient(e.target.value)}>
        {pets.map(pet => <option key={pet.id} value={pet.id}>{pet.name}</option>)}
      </select></label>
      <PortalDocumentUploads key={patient} patient={patient} stamp={stamp} />
    </>}
  </section>;
}

function PortalDocumentUploads({ patient, stamp }: { patient: string; stamp: (value: string) => string }) {
  const path = 'portal/patients/' + patient + '/attachments';
  const [rows, setRows] = useState<Attachment[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api<Attachment[]>(path, 'GET', undefined, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setRows(value); setError(''); } })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [path, revision]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const file = new FormData(form).get('document');
    const { title, category, notes } = formValues(event);
    setBusy(true); setError('');
    try {
      await api(path, 'POST', { title, category, notes, ...await filePayload(file instanceof File ? file : undefined) });
      form.reset();
      setRevision(value => value + 1);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  return <>
    <Alert error={error} />
    {!rows && !error && <p role="status">Loading documents…</p>}
    {rows?.length === 0 && <p className="muted">No uploaded documents for this pet yet.</p>}
    {!!rows?.length && <ul className="chart-items">{rows.map(row => <li key={row.id}>
      <strong>{row.title}</strong> <span className="badge">{attachmentCategories[row.category]}</span>
      <small>{row.file_name} · {stamp(row.created_at)}</small>
      {row.notes && <p className="clinical-body">{row.notes}</p>}
    </li>)}</ul>}
    <form className="portal-card-form" onSubmit={upload}>
      <h3>Upload a document</h3>
      <p>Share previous records or photos with your clinic. JPEG, PNG, WebP or PDF, up to 4 MB.</p>
      <label>Title<input name="title" maxLength={160} required /></label>
      <label>Category<select name="category">{Object.entries(attachmentCategories).map(([key, value]) =>
        <option key={key} value={key}>{value}</option>)}</select></label>
      <label>Notes<textarea name="notes" maxLength={4000} /></label>
      <label>Choose a file<input name="document" type="file" accept={attachmentMimeTypes.join(',')} required /></label>
      <button className="btn primary" disabled={busy}>{busy ? 'Uploading…' : 'Upload document'}</button>
    </form>
  </>;
}

export function ClinicalAttachments({ id, patient, appointmentId, clinic, user, onChange }: {
  id: string; patient: string; appointmentId?: string; clinic: Clinic; user: AuthUser; onChange?: () => void;
}) {
  const path = 'patients/' + id + '/attachments';
  const [rows, setRows] = useState<Attachment[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<'upload' | { kind: 'preview' | 'delete'; row: Attachment }>();
  const [file, setFile] = useState<File>();
  const confirmPatient = useConfirmPatient(id, patient);
  const write = can(user, 'clinical.write');
  useEffect(() => {
    let active = true;
    api<Attachment[]>(path + (appointmentId ? '?appointment_id=' + appointmentId : ''))
      .then(value => { if (active) { setRows(value); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [path, appointmentId, revision]);
  function open(next: typeof action) {
    setActionError(''); setFile(undefined); setAction(next);
  }
  async function mutate(operation: () => Promise<unknown>) {
    setBusy(true); setActionError('');
    try {
      await operation();
      open(undefined); setRevision(value => value + 1); onChange?.();
    } catch (e) { setActionError(errorText(e)); }
    finally { setBusy(false); }
  }
  function upload(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    void mutate(async () => api(path, 'POST', { ...values, appointment_id: appointmentId, ...await filePayload(file, true) }));
  }
  const contentUrl = (row: Attachment) => '/api/v1/' + path + '/' + row.id + '/content';
  const close = () => { if (!busy) open(undefined); };
  return <section className="panel chart-card">
    <header><h2>Clinical attachments</h2>
      {write && <button className="btn primary" onClick={() => { if (confirmPatient('upload an attachment')) open('upload'); }}>Upload attachment</button>}</header>
    <Alert error={error} />
    {!rows && !error && <p role="status">Loading attachments…</p>}
    {rows?.length === 0 && <Empty>No attachments yet.</Empty>}
    {!!rows?.length && <ul className="chart-items">{rows.map(row => <li key={row.id}>
      <strong>{row.title}</strong> <span className="note-state">{attachmentCategories[row.category]}</span>
      {row.uploaded_by_portal && <span className="badge">Client portal</span>}
      <p>{row.file_name} · {Math.max(1, Math.ceil(row.size_bytes / 1024))} KB · {row.uploaded_by_name} · {formatDateTime(row.created_at, clinic)}</p>
      {row.notes && <p>{row.notes}</p>}
      <div className="chart-entry-actions">
        <button className="btn compact" onClick={() => open({ kind: 'preview', row })}>Preview</button>
        <a className="btn compact" href={contentUrl(row)} download={row.file_name}>Download</a>
        {write && <button className="btn compact" onClick={() => { if (confirmPatient('delete an attachment')) open({ kind: 'delete', row }); }}>Delete</button>}
      </div>
    </li>)}</ul>}
    {action === 'upload' && <Dialog title="Upload clinical attachment" hint="JPEG, PNG, WebP or PDF up to 4 MB, or DICOM (.dcm) up to 32 MB." onClose={close}>
      <form onSubmit={upload}>
        <label>Title<input name="title" maxLength={160} required /></label>
        <label>Category<select name="category">{Object.entries(attachmentCategories).map(([key, value]) =>
          <option key={key} value={key}>{value}</option>)}</select></label>
        <label>Notes<textarea name="notes" maxLength={4000} /></label>
        <label>Choose a file<input type="file" accept={[...attachmentMimeTypes, dicomMimeType, '.dcm', '.dicom'].join(',')} onChange={e => {
          if (e.target.files?.[0]) setFile(e.target.files[0]);
        }} /></label>
        <label>Capture from camera<input type="file" accept="image/*" capture="environment" onChange={e => {
          if (e.target.files?.[0]) setFile(e.target.files[0]);
        }} /></label>
        {file && <p>Selected: {file.name}</p>}
        <Alert error={actionError} />
        <div className="dialog-actions"><button type="button" className="btn" onClick={close} disabled={busy}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Uploading…' : 'Upload'}</button></div>
      </form>
    </Dialog>}
    {action && action !== 'upload' && (action.kind === 'preview'
      ? <Dialog title={action.row.title} onClose={close}>
        {action.row.mime_type === dicomMimeType ? <DicomViewer url={contentUrl(action.row)} />
          : action.row.mime_type === 'application/pdf'
          ? <iframe title={action.row.title} src={contentUrl(action.row)} className="attachment-pdf" />
          : <img className="attachment-image" src={contentUrl(action.row)} alt={action.row.title} />}
        <a className="btn compact" href={contentUrl(action.row)} download={action.row.file_name}>Download</a>
      </Dialog>
      : <Dialog title={`Delete ${action.row.title}?`} hint="This permanently removes the file from the clinical record." onClose={close}>
        <Alert error={actionError} />
        <div className="dialog-actions"><button className="btn" onClick={close} disabled={busy}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void mutate(() => api(path + '/' + action.row.id, 'DELETE'))}>
            Delete attachment</button></div>
      </Dialog>)}
  </section>;
}
