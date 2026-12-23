import { useEffect, useState, type FormEvent } from 'react';
import { api, can, errorText, formatDay, formatTime } from './api.js';
import type { AuthUser, Clinic, Communication, CommunicationChannel, IntakeForm, IntakeInvitation, OwnerUpdates } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

const channels: Record<CommunicationChannel, string> = { call: 'Call', email: 'Email', sms: 'SMS', in_person: 'In person' };
const directions = { note: 'Note', inbound: 'Inbound', outbound: 'Outbound' };
const statuses = { logged: 'Logged', sent: 'Sent', failed: 'Delivery not confirmed' };
const intakeStatuses = { sent: 'Sent', submitted: 'Submitted', expired: 'Expired', revoked: 'Revoked' };
const channelOptions = Object.entries(channels).map(([value, label]) => <option key={value} value={value}>{label}</option>);
const presets = ['Checked in and comfortable', 'Out of surgery and waking up', 'Ready for pickup'];
const responseLabels: Record<string, string> = {
  phone: 'Phone number', email: 'Email address', address: 'Mailing address', emergency_contact: 'Emergency contact',
  visit_reason: 'Reason for visit', concerns: 'Current concerns', medications: 'Medications or supplements',
  allergies: 'Known allergies or reactions', history: 'Previous illnesses, surgeries, or other history',
};

function useData<T>(path: string) {
  const [data, setData] = useState<{ path: string; result: T }>();
  const [issue, setIssue] = useState<{ path: string; message: string }>();
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<T>(path, 'GET', undefined, { passive: true, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setData({ path, result }); setIssue(undefined); }
    }).catch(e => { if (!controller.signal.aborted) setIssue({ path, message: errorText(e) }); });
    return () => controller.abort();
  }, [path, revision]);
  return { data: data?.path === path ? data.result : undefined, error: issue?.path === path ? issue.message : '',
    refresh: () => refresh(value => value + 1) };
}

function Timestamp({ value, clinic }: { value: string; clinic: Clinic }) {
  return <time dateTime={value}>{formatDay(value, clinic.time_zone)} · {formatTime(value, clinic)}</time>;
}

function MessageList({ rows, clinic }: { rows: Communication[]; clinic: Clinic }) {
  return <ul className="timeline comms-list">{rows.map(row =>
    <li key={row.id}>
      <div className="timeline-meta"><span className="note-state">{channels[row.channel]}</span>
        <span className="note-state">{statuses[row.delivery_status]}</span><Timestamp value={row.occurred_at} clinic={clinic} />
        {row.direction && <span>{directions[row.direction]}{row.author && ' · ' + row.author}</span>}</div>
      {row.subject && <h3>{row.subject}</h3>}<p>{row.body}</p>
      {row.contact_value && <small className="muted">{row.contact_value}</small>}
      <Alert error={row.delivery_error ?? ''} />
    </li>)}</ul>;
}

function SaveActions({ close, busy, label }: { close: () => void; busy: boolean; label: string }) {
  return <div className="dialog-actions"><button className="btn" type="button" onClick={close} disabled={busy}>Close</button>
    <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : label}</button></div>;
}

export function CommunicationLog({ patientId, appointmentId, visits = [], clinic, user }: {
  patientId: string; appointmentId?: string; visits?: { appointment_id: string; reason: string; starts_at: string }[];
  clinic: Clinic; user: AuthUser;
}) {
  const root = 'patients/' + patientId + '/communications';
  const [filter, setFilter] = useState('');
  const query = new URLSearchParams();
  if (appointmentId) query.set('appointmentId', appointmentId);
  if (filter) query.set('channel', filter);
  const { data, error, refresh } = useData<Communication[]>(root + '?' + query);
  const [logging, setLogging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    const { appointment_id, ...entry } = formValues(event);
    setBusy(true); setSaveError('');
    try {
      await api(root, 'POST', { ...entry, appointment_id: appointmentId || appointment_id || null });
      setLogging(false); refresh();
    } catch (e) { setSaveError(errorText(e)); }
    finally { setBusy(false); }
  }
  const close = () => { if (!busy) setLogging(false); };
  return <section className="panel chart-card">
    <header><h2>Communication log</h2><div className="actions">
      <label className="chart-filter">Channel<select value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="">All channels</option>{channelOptions}</select></label>
      {can(user, 'clinical.write') && <button className="btn primary compact" type="button"
        onClick={() => { setSaveError(''); setLogging(true); }}>Log communication</button>}</div></header>
    <Alert error={error} />
    {data?.length ? <MessageList rows={data} clinic={clinic} /> : !error &&
      <p className="muted" role="status">{data ? 'No communications for this filter.' : 'Loading communications…'}</p>}
    {logging && <Dialog title="Log communication" hint="Record a conversation or message. Nothing will be sent." onClose={close}>
      <form onSubmit={save}>
        <div className="form-grid">
          <label>Channel<select name="channel">{channelOptions}</select></label>
          <label>Direction<select name="direction">{Object.entries(directions).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>)}</select></label>
        </div>
        {!appointmentId && visits.length > 0 && <label>Visit (optional)<select name="appointment_id">
          <option value="">Patient only</option>{visits.map(visit => <option key={visit.appointment_id} value={visit.appointment_id}>
            {formatDay(visit.starts_at, clinic.time_zone)} · {visit.reason}</option>)}</select></label>}
        <label>Subject (optional)<input name="subject" maxLength={160} /></label>
        <label>Communication details<textarea name="body" rows={4} maxLength={6000} required /></label>
        <Alert error={saveError} /><SaveActions close={close} busy={busy} label="Save communication" />
      </form></Dialog>}
  </section>;
}

export function OwnerUpdateAction({ path, patient, clinic, disabled }: {
  path: string; patient: string; clinic: Clinic; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <><button className="btn compact" type="button" disabled={disabled} onClick={() => setOpen(true)}>
    Owner update<span className="sr-only"> for {patient}</span></button>
    {open && <OwnerUpdateDialog path={path} patient={patient} clinic={clinic} onClose={() => setOpen(false)} />}</>;
}

function OwnerUpdateDialog({ path, patient, clinic, onClose }: { path: string; patient: string; clinic: Clinic; onClose: () => void }) {
  const { data, error, refresh } = useData<OwnerUpdates>(path + '/status-updates');
  const [channel, setChannel] = useState<'sms' | 'email'>('sms');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState('');
  const [notice, setNotice] = useState('');
  const blocked = data?.blocked[channel];
  const close = () => { if (!busy) onClose(); };
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setSendError(''); setNotice('');
    try {
      const row = await api<Communication>(path + '/status-updates', 'POST', { channel, body });
      if (row.delivery_status === 'sent') { setBody(''); setNotice('Owner update sent.'); }
      else setSendError(row.delivery_error ?? 'Delivery could not be confirmed.');
    } catch (e) { setSendError(errorText(e)); }
    finally { setBusy(false); refresh(); }
  }
  return <Dialog title={'Owner update · ' + patient} hint="Send a short status update to the owner’s opted-in contact." onClose={close}>
    <form onSubmit={send}>
      <div className="form-grid">
        <label>Channel<select value={channel} onChange={e => setChannel(e.target.value as 'sms' | 'email')}>
          <option value="sms">SMS</option><option value="email">Email</option></select></label>
        <label>Preset<select value="" onChange={e => { if (e.target.value) setBody(patient + ': ' + e.target.value + '.'); }}>
          <option value="">Choose a preset</option>{presets.map(preset => <option key={preset}>{preset}</option>)}</select></label>
      </div>
      <label>Message<textarea rows={3} maxLength={600} required value={body} onChange={e => setBody(e.target.value)} /></label>
      <Alert error={error || sendError || blocked || ''} />
      {notice && <p role="status">{notice}</p>}
      <div className="dialog-actions"><button className="btn" type="button" onClick={close} disabled={busy}>Close</button>
        <button className="btn primary" disabled={busy || !data || !!blocked || !body.trim()}>{busy ? 'Sending…' : 'Send update'}</button></div>
    </form>
    <section className="comms-recent"><h3>Recent updates</h3>
      {data?.updates.length ? <MessageList rows={data.updates} clinic={clinic} /> : !error &&
        <p className="muted" role="status">{data ? 'No owner updates yet.' : 'Checking consent and loading updates…'}</p>}</section>
  </Dialog>;
}

export function IntakeAction({ appointmentId, patient, clinic }: { appointmentId: string; patient: string; clinic: Clinic }) {
  const [open, setOpen] = useState(false);
  return <><button className="btn compact" type="button" onClick={() => setOpen(true)}>
    Send intake form<span className="sr-only"> for {patient}</span></button>
    {open && <IntakeDialog appointmentId={appointmentId} patient={patient} clinic={clinic} onClose={() => setOpen(false)} />}</>;
}

function IntakeDialog({ appointmentId, patient, clinic, onClose }: {
  appointmentId: string; patient: string; clinic: Clinic; onClose: () => void;
}) {
  const { data, error, refresh } = useData<IntakeForm[]>('intake-forms?appointmentId=' + appointmentId);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [invite, setInvite] = useState<IntakeInvitation>();
  const [notice, setNotice] = useState('');
  const close = () => { if (!busy) onClose(); };
  async function create(event: FormEvent<HTMLFormElement>) {
    const form = formValues(event);
    setBusy(true); setSaveError(''); setNotice('');
    try {
      setInvite(await api<IntakeInvitation>('appointments/' + appointmentId + '/intake-forms', 'POST',
        { ...form, expires_hours: Number(form.expires_hours) }));
      refresh();
    } catch (e) { setSaveError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function revoke(id: string) {
    setBusy(true); setSaveError(''); setNotice('');
    try {
      await api('intake-forms/' + id + '/revoke', 'POST');
      if (invite?.id === id) setInvite(undefined);
      setNotice('Intake link revoked.'); refresh();
    } catch (e) { setSaveError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={'Send intake form · ' + patient} hint="Create a private, expiring link. Each link can be submitted once." onClose={close}>
    <form onSubmit={create}>
      <label>Form<select name="form_type"><option value="new_client">New client form</option>
        <option value="history_questionnaire">History questionnaire</option></select></label>
      <div className="form-grid">
        <label>Delivery<select name="channel"><option value="link">Link only</option><option value="sms">SMS</option><option value="email">Email</option></select></label>
        <label>Expires in (hours)<input type="number" name="expires_hours" min={1} max={168} defaultValue={48} required /></label>
      </div>
      <Alert error={saveError} /><SaveActions close={close} busy={busy} label="Create intake link" />
    </form>
    {invite && <section className="comms-recent"><label>Signed intake link<input type="url" readOnly value={invite.link}
      onFocus={event => event.currentTarget.select()} /></label>
      <button type="button" className="btn compact" onClick={async () => {
        try { await navigator.clipboard.writeText(invite.link); setNotice('Intake link copied.'); }
        catch { setNotice('Select and copy the link manually.'); }
      }}>Copy link</button><Alert error={invite.delivery_error ?? ''} />
      {invite.delivery_status === 'sent' && <p role="status">Intake invitation sent.</p>}</section>}
    {notice && <p role="status">{notice}</p>}
    <section className="comms-recent"><h3>Previous requests</h3><Alert error={error} />
      {data?.length ? <ul className="timeline comms-list">{data.map(row => <li key={row.id}>
        <div className="timeline-meta"><strong>{row.title}</strong><span className="note-state">{intakeStatuses[row.status]}</span></div>
        <small>Expires <Timestamp value={row.expires_at} clinic={clinic} /></small>
        {row.status === 'sent' && <div><button type="button" className="btn compact" disabled={busy}
          onClick={() => void revoke(row.id)}>Revoke link</button></div>}
      </li>)}</ul> : !error && <p className="muted" role="status">{data ? 'No intake forms requested yet.' : 'Loading intake requests…'}</p>}
    </section>
  </Dialog>;
}

export function SubmittedIntake({ patientId, appointmentId, clinic }: { patientId: string; appointmentId?: string; clinic: Clinic }) {
  const params = new URLSearchParams({ patientId });
  if (appointmentId) params.set('appointmentId', appointmentId);
  const { data, error } = useData<IntakeForm[]>('intake-forms?' + params);
  const submitted = data?.filter(row => row.status === 'submitted');
  return <section className="panel chart-card"><header><h2>Submitted pre-visit intake forms</h2></header>
    <Alert error={error} />
    {submitted?.length ? <ul className="timeline comms-list">{submitted.map(row => <li key={row.id}>
      <div className="timeline-meta"><h3>{row.title}</h3><span className="note-state">Submitted</span></div>
      <p>{row.submitted_by_name}{row.submitted_at && <> · <Timestamp value={row.submitted_at} clinic={clinic} /></>}</p>
      <dl className="chart-demographics">{Object.entries(row.responses ?? {}).filter(([, value]) => value).map(([key, value]) =>
        <div key={key}><dt>{responseLabels[key] ?? key}</dt><dd>{value}</dd></div>)}</dl>
    </li>)}</ul> : !error && <p className="muted" role="status">{data ? 'No submitted intake forms yet.' : 'Loading intake forms…'}</p>}
  </section>;
}
