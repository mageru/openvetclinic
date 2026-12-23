import { useEffect, useState } from 'react';
import { api, can, download, errorText, formatDay, formatTime, type AuthUser, type Clinic } from './api.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

type Template = { kind: string; title: string; body: string };
type Document = { id: string; title: string; body: string; created_at: string };
type Consent = Document & { signer_name: string | null; signer_capacity: string | null; signed_at: string | null };
type DeliveryStatus = 'sent' | 'pending' | 'unconfirmed' | null;
type Discharge = Document & { recipient: string | null; delivery_status: DeliveryStatus; sent_at: string | null;
  sms_recipient: string | null; sms_delivery_status: DeliveryStatus; sms_sent_at: string | null };
type Documents = { consent: Consent[]; discharge: Discharge[]; email: string; phone: string; sms_available: boolean };
const kinds: Record<string, string> = { surgery: 'Surgery', anesthesia: 'Anesthesia', euthanasia: 'Euthanasia', discharge: 'Home care' };

export function DocumentTemplatesScreen() {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [draft, setDraft] = useState<Template>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const path = 'clinical-document-templates';
  useEffect(() => {
    let active = true;
    api<Template[]>(path).then(data => { if (active) setTemplates(data); })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, []);
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC SETTINGS</div>
      <h1>Clinical templates</h1><p>Edit clinic-wide language for consent forms and discharge instructions.</p></div></header>
    <section className="panel chart-card">
      <Alert error={error} />
      {message && <p className="success" role="status">{message}</p>}
      <label>Template<select value={draft?.kind ?? ''} disabled={busy || !templates.length} onChange={event => {
        setDraft(templates.find(t => t.kind === event.target.value)); setError(''); setMessage('');
      }}><option value="">Choose a template</option>{templates.map(t =>
        <option key={t.kind} value={t.kind}>{kinds[t.kind]}</option>)}</select></label>
      {draft && <form onSubmit={async event => {
        event.preventDefault();
        setBusy(true); setError(''); setMessage('');
        try {
          const saved = await api<Template>(path + '/' + draft.kind, 'PUT', draft);
          setTemplates(items => items.map(t => t.kind === saved.kind ? saved : t));
          setDraft(saved); setMessage('Clinic template updated.');
        } catch (e) { setError(errorText(e)); }
        finally { setBusy(false); }
      }}>
        <p className="muted">Use generic text only. Keep patient-specific information in the visit.</p>
        <label>Title<input name="title" required maxLength={100} disabled={busy}
          value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
        <label>Template text<textarea required rows={8} maxLength={12000} disabled={busy}
          value={draft.body} onChange={e => setDraft({ ...draft, body: e.target.value })} /></label>
        <div className="form-actions"><button className="btn primary" disabled={busy}>Save template</button></div>
      </form>}
    </section>
  </>;
}

export function VisitDocuments({ appointmentId, patient, kind, clinic, user }: {
  appointmentId: string; patient: string; kind: 'consent' | 'discharge'; clinic: Clinic; user: AuthUser;
}) {
  const [rows, setRows] = useState<Documents>();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [draft, setDraft] = useState<Template>();
  const [signing, setSigning] = useState<Consent>();
  const [emailing, setEmailing] = useState<Discharge>();
  const [texting, setTexting] = useState<Discharge>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const canWrite = can(user, 'clinical.write');
  const path = 'appointments/' + appointmentId + '/clinical-documents';
  useEffect(() => {
    let active = true;
    api<Documents>(path).then(data => { if (active) setRows(data); })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [path, revision]);
  useEffect(() => {
    if (!canWrite) return;
    let active = true;
    api<Template[]>('clinical-document-templates').then(data => {
      if (active) setTemplates(data.filter(t => kind === 'discharge' ? t.kind === 'discharge' : t.kind !== 'discharge'));
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [kind, canWrite]);

  async function act(callback: () => Promise<void>, inDialog = false) {
    setBusy(true); setError(''); setDialogError(''); setMessage('');
    try { await callback(); }
    catch (e) { (inDialog ? setDialogError : setError)(errorText(e)); }
    finally { setBusy(false); }
  }
  const instant = (value: string) => formatDay(value, clinic.time_zone) + ' at ' + formatTime(value, clinic);
  return <div className="billing-stack">
    <section className="panel chart-card">
      <div className="panel-head"><div>
        <h2>{kind === 'consent' ? 'Consent forms' : 'Discharge instructions'}</h2>
        <p>{kind === 'consent' ? 'Prepare an in-clinic form, collect the client’s signature and archive the signed PDF.'
          : 'Save patient-specific home care instructions to the client portal, or send a copy by email or SMS.'}</p>
      </div></div>
      <Alert error={error} />
      {message && <p className="success" role="status">{message}</p>}
      {canWrite && <><label>Template<select value={draft?.kind ?? ''} disabled={busy || !templates.length} onChange={event => {
        setDraft(templates.find(t => t.kind === event.target.value)); setMessage('');
      }}><option value="">Choose a template</option>{templates.map(t =>
        <option key={t.kind} value={t.kind}>{kinds[t.kind]}</option>)}</select></label>
      {draft && <form onSubmit={event => {
        event.preventDefault();
        void act(async () => {
          await api(path + '/' + kind, 'POST', draft);
          setDraft(undefined); refresh(n => n + 1);
          setMessage(kind === 'consent' ? 'Consent form prepared.' : 'Discharge instructions saved.');
        });
      }}>
        <label>Title<input required maxLength={100} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
        <label>{kind === 'consent' ? 'Consent text and procedure details' : 'Home care instructions'}
          <textarea rows={8} required maxLength={12000} value={draft.body} onChange={e => setDraft({ ...draft, body: e.target.value })} />
        </label>
        <div className="form-actions">
          <button className="btn primary" disabled={busy}>{kind === 'consent' ? 'Prepare consent form' : 'Save instructions'}</button>
        </div>
      </form>}</>}
    </section>
    {!rows && !error && <p role="status">Loading documents…</p>}
    {rows && rows[kind].length === 0 && <Empty>{kind === 'consent' ? 'No consent forms for this visit.' : 'No discharge instructions for this visit.'}</Empty>}
    {kind === 'consent' && rows?.consent.map(form => <section key={form.id} className="panel chart-card">
      <header><h2>{form.title}</h2><span className="muted">{form.signed_at ? 'Signed · PDF archived' : 'Awaiting signature'}</span></header>
      <p className="clinical-body">{form.body}</p>
      {form.signed_at ? <>
        <p>Signed by <strong>{form.signer_name}</strong> ({form.signer_capacity}) · {instant(form.signed_at)}</p>
        <button className="btn" disabled={busy} onClick={() => void act(() => download(path + '/consent/' + form.id + '/archive.pdf', 'signed-consent.pdf'))}>
          Download archived PDF</button>
      </> : canWrite && <button className="btn primary" onClick={() => { setDialogError(''); setSigning(form); }}>Collect signature</button>}
    </section>)}
    {kind === 'discharge' && rows?.discharge.map(instruction => <section key={instruction.id} className="panel chart-card">
      <header><h2>{instruction.title}</h2><span className="muted">{instruction.sent_at ? 'Email sent' : instruction.delivery_status === 'unconfirmed'
        ? 'Delivery not confirmed' : instruction.delivery_status === 'pending' ? 'Delivery pending' : 'Not emailed'}</span></header>
      <p className="clinical-body">{instruction.body}</p>
      {instruction.recipient ? <p>{instruction.recipient}{instruction.sent_at && ' · ' + instant(instruction.sent_at)}</p> :
        canWrite && (rows.email ? <button className="btn primary" onClick={() => { setDialogError(''); setEmailing(instruction); }}>
          Email to client</button> : <p className="muted">Add an email to the client profile before sending.</p>)}
      <p className="muted">SMS {instruction.sms_delivery_status ?? 'not sent'}
        {instruction.sms_recipient && ' · ' + instruction.sms_recipient}
        {instruction.sms_sent_at && ' · ' + instant(instruction.sms_sent_at)}</p>
      {canWrite && !instruction.sms_delivery_status && (rows.sms_available ?
        <button className="btn" onClick={() => { setDialogError(''); setTexting(instruction); }}>Send SMS</button> :
        <p className="muted">SMS requires a phone number with country code that has not opted out.</p>)}
    </section>)}
    {signing && <Dialog title="Sign consent form" hint={'Review the exact form with the owner or authorized representative for ' + patient + '.'}
      onClose={() => { if (!busy) setSigning(undefined); }}>
      <form onSubmit={event => {
        const values = formValues(event);
        void act(async () => {
          await api(path + '/consent/' + signing.id + '/sign', 'POST', {
            signer_name: values.signer_name, signer_capacity: values.signer_capacity, accepted: values.accepted === 'on',
          });
          setSigning(undefined); refresh(n => n + 1); setMessage('Consent signed and PDF archived.');
        }, true);
      }}>
        <h3>{signing.title}</h3><p className="clinical-body">{signing.body}</p>
        <label>Signer’s full name<input name="signer_name" required maxLength={120} autoComplete="off" /></label>
        <label>Signing as<select name="signer_capacity" required><option>Owner</option><option>Authorized representative</option></select></label>
        <label className="checkbox-label"><input name="accepted" required type="checkbox" /> I agree to this consent and intend my typed name to be my electronic signature.</label>
        <Alert error={dialogError} />
        <div className="form-actions"><button className="btn primary" disabled={busy}>Sign and archive</button></div>
      </form>
    </Dialog>}
    {emailing && rows && <Dialog title="Email discharge instructions" hint={'Confirm the recipient for ' + patient + '.'}
      onClose={() => { if (!busy) setEmailing(undefined); }}>
      <p><strong>To:</strong> {rows.email}</p><p><strong>Instructions:</strong> {emailing.title}</p>
      <Alert error={dialogError} />
      <div className="form-actions"><button className="btn primary" disabled={busy || !!dialogError} onClick={() => void act(async () => {
        try {
          await api(path + '/discharge/' + emailing.id + '/email', 'POST', { recipient: rows.email });
          setEmailing(undefined); setMessage('Discharge instructions emailed.');
        } finally { refresh(n => n + 1); }
      }, true)}>Send email</button></div>
    </Dialog>}
    {texting && rows && <Dialog title="Text discharge instructions" hint={'Confirm the recipient for ' + patient + '.'}
      onClose={() => { if (!busy) setTexting(undefined); }}>
      <p><strong>To:</strong> {rows.phone}</p><p><strong>Instructions:</strong> {texting.title}</p>
      <Alert error={dialogError} />
      <div className="form-actions"><button className="btn primary" disabled={busy || !!dialogError} onClick={() => void act(async () => {
        try {
          await api(path + '/discharge/' + texting.id + '/sms', 'POST', { recipient: rows.phone });
          setTexting(undefined); setMessage('Discharge SMS accepted by the provider.');
        } finally { refresh(n => n + 1); }
      }, true)}>Send SMS</button></div>
    </Dialog>}
  </div>;
}

type Task = { id: string; title: string; notes: string; assignee: string; due_on: string; completed_at: string | null;
  overdue: boolean; patient: string; appointment_id: string };
type VisitTasks = { patient: string; tasks: Task[]; staff: { id: string; name: string }[] };

function TaskList({ rows, user, busy, complete }: { rows: Task[]; user: AuthUser; busy: boolean; complete: (id: string) => void }) {
  if (!rows.length) return <Empty>No tasks match this view.</Empty>;
  return <div className="billing-stack">{rows.map(task => <section key={task.id} className="panel chart-card">
    <header><h2>{task.title}</h2><strong className={task.overdue ? 'clinical-overdue' : 'muted'}>
      {task.completed_at ? 'Completed' : task.overdue ? 'Overdue' : 'Open'}</strong></header>
    <p><a href={(can(user, 'clinical.read') ? '#visit/' : '#tasks/') + task.appointment_id}>{task.patient}</a>
      {' · Assigned to ' + task.assignee + ' · Due ' + formatDay(task.due_on)}</p>
    {task.notes && <p className="clinical-body">{task.notes}</p>}
    {!task.completed_at && <button className="btn" disabled={busy} onClick={() => complete(task.id)}>Mark complete</button>}
  </section>)}</div>;
}

export function TaskWorkspace({ appointmentId, standalone, today, user, onChange }: {
  appointmentId?: string; standalone?: boolean; today: string; user: AuthUser; onChange: () => void;
}) {
  const [rows, setRows] = useState<Task[]>();
  const [staff, setStaff] = useState<VisitTasks['staff']>([]);
  const [patient, setPatient] = useState('');
  const [status, setStatus] = useState('open');
  const [mine, setMine] = useState(false);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = appointmentId ? 'clinical-tasks/visit/' + appointmentId : 'clinical-tasks?status=' + status + '&mine=' + mine;
  useEffect(() => {
    let active = true;
    api<Task[] | VisitTasks>(path).then(result => {
      if (!active) return;
      if (Array.isArray(result)) setRows(result);
      else { setRows(result.tasks); setStaff(result.staff); setPatient(result.patient); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [path, revision]);
  async function act(callback: () => Promise<unknown>) {
    setBusy(true); setError('');
    try { await callback(); refresh(n => n + 1); onChange(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="billing-stack">
    {standalone && appointmentId && <><a className="back-link" href="#tasks">Back to staff task queue</a>
      <header className="page-head"><div><div className="eyebrow">VISIT FOLLOW-UP</div>
        <h1>Staff tasks{patient && ' for ' + patient}</h1><p>Assign a follow-up or review open tasks for this visit.</p></div></header></>}
    {!appointmentId && <header className="page-head"><div><div className="eyebrow">CLINIC WORK QUEUE</div>
      <h1>Staff tasks</h1><p>Review assigned clinical follow-ups and due dates.</p></div></header>}
    <section className="panel chart-card">
      {appointmentId ? <>
        <header><div><h2>Assign a staff task</h2><p className="muted">Internal notes are visible only in the staff workspace.</p></div></header>
        <form onSubmit={event => {
          const form = event.currentTarget;
          const values = formValues(event);
          void act(async () => { await api(path, 'POST', values); form.reset(); });
        }}>
          <label>Task title<input name="title" required maxLength={160} /></label>
          <div className="form-grid">
            <label>Assigned to<select name="assignee_id" defaultValue="" required><option value="">Choose staff</option>
              {staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
            <label>Due date<input type="date" name="due_on" defaultValue={today} required /></label>
          </div>
          <label>Internal notes<textarea name="notes" rows={3} maxLength={4000} /></label>
          <div className="form-actions"><button className="btn primary" disabled={busy || !staff.length}>Create task</button></div>
        </form>
      </> : <div className="form-grid">
        <label>Status<select value={status} onChange={e => { setRows(undefined); setError(''); setStatus(e.target.value); }}>
          <option value="open">Open</option><option value="overdue">Overdue</option><option value="completed">Completed</option>
        </select></label>
        <label className="checkbox-label"><input type="checkbox" checked={mine} onChange={e => { setRows(undefined); setError(''); setMine(e.target.checked); }} />
          Only tasks assigned to me</label>
      </div>}
      <Alert error={error} />
    </section>
    {rows ? <TaskList rows={rows} user={user} busy={busy}
      complete={id => void act(() => api('clinical-tasks/' + id, 'PATCH', { completed: true }))} />
      : !error && <p role="status">Loading staff tasks…</p>}
  </div>;
}

type SharedFile = { id: string; title: string; file_name: string };
type RecordShare = { id: string; recipient_email: string; recipient_name: string; created_at: string; expires_at: string;
  status: 'pending' | 'sent' | 'unconfirmed' | 'link_only'; revoked_at: string | null; access_count: number };
type ShareResult = RecordShare & { share_url: string; email_sent: boolean };
const shareStatuses = { pending: 'Sending', sent: 'Email sent', unconfirmed: 'Email unconfirmed', link_only: 'Link only' };

export function ExportRecord({ patientId, patient, ownerId, canReadOwner, onClose, onShare }: {
  patientId: string; patient: string; ownerId: string; canReadOwner: boolean; onClose: () => void; onShare: () => void;
}) {
  const [mode, setMode] = useState<'download' | 'share'>('download');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attachments, setAttachments] = useState<SharedFile[]>();
  const [shares, setShares] = useState<RecordShare[]>();
  const [owner, setOwner] = useState<{ email: string; name: string }>();
  const [email, setEmail] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientType, setRecipientType] = useState('owner');
  const [result, setResult] = useState<ShareResult>();
  const [copied, setCopied] = useState(false);
  const root = 'patients/' + patientId + '/record-export/';
  useEffect(() => {
    if (mode !== 'share') return;
    const abort = new AbortController();
    const options = { signal: abort.signal };
    Promise.all([
      api<SharedFile[]>('patients/' + patientId + '/attachments', 'GET', undefined, options),
      api<RecordShare[]>(root + 'shares', 'GET', undefined, options),
    ]).then(([files, recent]) => { setAttachments(files); setShares(recent); })
      .catch(e => { if (!abort.signal.aborted) setError(errorText(e)); });
    if (canReadOwner) api<{ email: string; name: string }[]>('clients?client=' + ownerId, 'GET', undefined, options)
      .then(([client]) => setOwner(client)).catch(() => {});
    return () => abort.abort();
  }, [mode, patientId, root, ownerId, canReadOwner]);

  async function run(op: () => Promise<void>) {
    setBusy(true); setError('');
    try { await op(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  return <Dialog title="Export clinical record" hint={'Download or share clinical history for ' + patient + '.'}
    onClose={() => { if (!busy) onClose(); }}>
    <div className="record-share-dialog">
    <nav className="chart-sections" aria-label="Export mode">
      <button type="button" className="btn" aria-pressed={mode === 'download'} disabled={busy}
        onClick={() => { setMode('download'); setError(''); }}>Download</button>
      <button type="button" className="btn" aria-pressed={mode === 'share'} disabled={busy}
        onClick={() => { setMode('share'); setError(''); }}>Share via email</button>
    </nav>
    <Alert error={error} />
    <form onSubmit={event => {
      const selected = new FormData(event.currentTarget).getAll('attachment_ids');
      const { format, from, to, message, expires_in_days } = formValues(event);
      void run(async () => {
        if (mode === 'download') {
          const query = new URLSearchParams();
          if (from) query.set('from', from);
          if (to) query.set('to', to);
          await download(root + format + '?' + query, 'clinical-record.' + format); onClose();
        } else {
          const shared = await api<ShareResult>(root + 'share', 'POST', {
            recipient_email: email, recipient_name: recipientName, recipient_type: recipientType, message,
            from: from || undefined, to: to || undefined, attachment_ids: selected, expires_in_days: Number(expires_in_days),
          });
          setResult(shared); setCopied(false); setShares(previous => [shared, ...(previous ?? [])]); onShare();
        }
      });
    }}>
      <p>Leave the dates blank for all available history. The summary excludes SOAP and consent drafts, billing, internal tasks, communications and attachment files.</p>
      <div className="form-grid"><label>From date<input name="from" type="date" /></label><label>Through date<input name="to" type="date" /></label></div>
      {mode === 'download' ? <>
        <label>Format<select name="format"><option value="pdf">PDF</option><option value="json">Structured JSON</option></select></label>
        <div className="form-actions"><button disabled={busy} className="btn primary">Download record</button></div>
      </> : <>
        <p>Share the summary PDF and only the attachments you select. Anyone with the link can open it until it expires or is revoked.</p>
        {owner?.email && <button type="button" className="btn compact" onClick={() => {
          setEmail(owner.email); setRecipientName(owner.name); setRecipientType('owner');
        }}>Use owner email</button>}
        <div className="form-grid">
          <label>Recipient email<input type="email" value={email} onChange={e => setEmail(e.target.value)} maxLength={254} required /></label>
          <label>Recipient name<input value={recipientName} onChange={e => setRecipientName(e.target.value)} maxLength={160} /></label>
          <label>Recipient type<select value={recipientType} onChange={e => setRecipientType(e.target.value)}>
            <option value="owner">Owner</option><option value="clinic">Referring clinic</option><option value="other">Other</option>
          </select></label>
          <label>Expires in (days)<input name="expires_in_days" type="number" min={1} max={30} defaultValue={7} required /></label>
        </div>
        <label>Note to recipient<textarea name="message" maxLength={2000} rows={3} /></label>
        <fieldset><legend>Clinical attachments</legend>
          {attachments ? attachments.length ? attachments.map(file => <label className="checkbox-label" key={file.id}>
            <input type="checkbox" name="attachment_ids" value={file.id} /> {file.title} ({file.file_name})</label>)
            : <p>No clinical attachments available.</p> : !error && <p role="status">Loading attachments…</p>}
        </fieldset>
        <div className="form-actions"><button disabled={busy || !attachments || !shares} className="btn primary">Share clinical record</button></div>
      </>}
    </form>
    {mode === 'share' && <>
      {result && <section aria-label="Share confirmation">
        <p role="status">{result.email_sent ? 'Email sent.' : result.status === 'unconfirmed' ?
          'Email delivery could not be confirmed. Verify with the recipient before sending the link manually.' :
          'Email is not configured. Copy the link to share it securely.'}</p>
        <label>Share link<input readOnly value={new URL(result.share_url, window.location.origin).href} onFocus={e => e.target.select()} /></label>
        <button type="button" className="btn compact" disabled={busy} onClick={() => void run(async () => {
          await navigator.clipboard.writeText(new URL(result.share_url, window.location.origin).href); setCopied(true);
        })}>{copied ? 'Copied' : 'Copy share link'}</button>
      </section>}
      <h2>Recent shares</h2>
      {shares?.length ? <ul className="timeline">{shares.map(share => {
        const expired = Date.parse(share.expires_at) <= Date.now();
        return <li key={share.id}>
          <strong>{share.recipient_name || share.recipient_email}</strong>
          {share.recipient_name && <p>{share.recipient_email}</p>}
          <p>{share.revoked_at ? 'Revoked' : expired ? 'Expired' : shareStatuses[share.status]} · Expires {new Date(share.expires_at).toLocaleString()} · {share.access_count} views</p>
          {!share.revoked_at && !expired && <button type="button" className="btn compact" disabled={busy}
            onClick={() => void run(async () => {
              const updated = await api<RecordShare>(root + 'shares/' + share.id + '/revoke', 'POST');
              setShares(previous => previous?.map(row => row.id === share.id ? updated : row));
              if (result?.id === share.id) setResult(undefined);
            })}>Revoke</button>}
        </li>;
      })}</ul> : shares && <p>No shares yet.</p>}
    </>}
    </div>
  </Dialog>;
}
