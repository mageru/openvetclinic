import { useEffect, useState, type FormEvent } from 'react';
import { attachmentCategories, attachmentMaxBytes, attachmentMimeTypes } from '../shared/labs.js';
import { api, can, errorText, formatDay, formatTime, type AuthUser, type Clinic } from './api.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

type Attachment = {
  id: string; title: string; file_name: string; mime_type: string; category: keyof typeof attachmentCategories;
  size_bytes: number; uploaded_by_name: string; created_at: string; notes: string;
};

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
    if (!file || !attachmentMimeTypes.some(type => type === file.type) || file.size < 1 || file.size > attachmentMaxBytes) {
      setActionError('Choose a non-empty JPEG, PNG, WebP or PDF file up to 4 MB.'); return;
    }
    void mutate(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return api(path, 'POST', { ...values, appointment_id: appointmentId, file_name: file.name,
        mime_type: file.type, content_base64: btoa(binary) });
    });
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
      <p>{row.file_name} · {Math.max(1, Math.ceil(row.size_bytes / 1024))} KB · {row.uploaded_by_name} · {formatDay(row.created_at, clinic.time_zone)} {formatTime(row.created_at, clinic)}</p>
      {row.notes && <p>{row.notes}</p>}
      <div className="chart-entry-actions">
        <button className="btn compact" onClick={() => open({ kind: 'preview', row })}>Preview</button>
        <a className="btn compact" href={contentUrl(row)} download={row.file_name}>Download</a>
        {write && <button className="btn compact" onClick={() => { if (confirmPatient('delete an attachment')) open({ kind: 'delete', row }); }}>Delete</button>}
      </div>
    </li>)}</ul>}
    {action === 'upload' && <Dialog title="Upload clinical attachment" hint="JPEG, PNG, WebP or PDF, up to 4 MB." onClose={close}>
      <form onSubmit={upload}>
        <label>Title<input name="title" maxLength={160} required /></label>
        <label>Category<select name="category">{Object.entries(attachmentCategories).map(([key, value]) =>
          <option key={key} value={key}>{value}</option>)}</select></label>
        <label>Notes<textarea name="notes" maxLength={4000} /></label>
        <label>Choose a file<input type="file" accept={attachmentMimeTypes.join(',')} onChange={e => {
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
        {action.row.mime_type === 'application/pdf'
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
