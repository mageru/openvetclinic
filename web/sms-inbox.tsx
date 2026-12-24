import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorText, formatDateTime, formatRelativeTime } from './api.js';
import type { Client, SmsConversation, SmsMessage, SmsTemplate, SmsThread } from './api.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

const base = 'sms-inbox/';
type Staff = { id: string; name: string };
type Link = { client_id: string | null; patient_id: string | null };

export function SmsInbox() {
  const [threads, setThreads] = useState<SmsThread[]>();
  const [staff, setStaff] = useState<Staff[]>([]);
  const [templates, setTemplates] = useState<SmsTemplate[]>([]);
  const [selected, setSelected] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('open');
  const [assignee, setAssignee] = useState('');
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<'thread' | 'templates'>();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([api<Staff[]>(base + 'staff', 'GET', undefined, { signal: controller.signal }),
      api<SmsTemplate[]>(base + 'templates', 'GET', undefined, { signal: controller.signal })])
      .then(([people, items]) => { setStaff(people); setTemplates(items); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [revision]);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query });
    if (status) params.set('status', status);
    if (assignee) params.set('assigned_staff_id', assignee);
    const load = (passive = false) => api<SmsThread[]>(base + 'threads?' + params, 'GET', undefined, { passive, signal: controller.signal })
      .then(rows => { setThreads(rows); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    const initial = window.setTimeout(load, 150);
    const poll = window.setInterval(() => { if (!document.hidden) void load(true); }, 8000);
    return () => { controller.abort(); window.clearTimeout(initial); window.clearInterval(poll); };
  }, [query, status, assignee, revision]);
  const active = threads?.find(t => t.id === selected);
  return <>
    <header className="page-head"><div><div className="eyebrow">CLIENT COMMUNICATIONS</div><h1>SMS Inbox</h1>
      <p>Read and reply to client texts from the clinic’s shared number.</p></div>
      <div className="actions"><button className="btn" onClick={() => setDialog('templates')}>Manage templates</button>
        <button className="btn primary" onClick={() => setDialog('thread')}>New thread</button></div></header>
    <Alert error={error} />
    <div className="outreach-split">
      <section className="panel outreach-panel"><h2>Threads</h2>
        <label>Search inbox<input value={query} maxLength={120} placeholder="Name, number or message" onChange={e => setQuery(e.target.value)} /></label>
        <div className="form-grid"><label>Status<select value={status} onChange={e => setStatus(e.target.value)}>
          <option value="open">Open</option><option value="closed">Closed</option><option value="">All</option></select></label>
          <label>Assigned staff<select value={assignee} onChange={e => setAssignee(e.target.value)}>
            <option value="">Anyone</option>{staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label></div>
        {!threads && !error && <p role="status">Loading threads…</p>}
        {threads?.length === 0 && <Empty>No SMS threads match these filters.</Empty>}
        <div className="sms-thread-list">{threads?.map(thread => <button className="btn sms-thread" key={thread.id}
          aria-pressed={selected === thread.id} onClick={() => setSelected(thread.id)}>
          <strong>{thread.client_name ?? thread.phone}</strong>
          {thread.unread_count > 0 && <span className="badge tone-green">{thread.unread_count} unread</span>}
          <small>{thread.patient_name ? thread.patient_name + ' · ' : ''}{thread.last_message_preview || 'No messages yet'}</small>
        </button>)}</div>
      </section>
      <section className="panel outreach-panel">
        {selected ? <Conversation key={selected} id={selected} name={active?.client_name} staff={staff} templates={templates}
          refresh={refresh} /> : <Empty>Select a thread to read and reply.</Empty>}
      </section>
    </div>
    {dialog === 'thread' && <LinkDialog title="Start an SMS thread" initial={{ client_id: null, patient_id: null }} close={() => setDialog(undefined)}
      save={async link => {
        const thread = await api<SmsThread>(base + 'threads', 'POST', link);
        setSelected(thread.id); setStatus('open'); setAssignee(''); setQuery(''); refresh();
      }} />}
    {dialog === 'templates' && <Templates templates={templates} onChange={refresh} close={() => setDialog(undefined)} />}
  </>;
}

function Conversation({ id, name, staff, templates, refresh }: {
  id: string; name?: string; staff: Staff[]; templates: SmsTemplate[]; refresh: () => void;
}) {
  const [data, setData] = useState<SmsConversation>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [linking, setLinking] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = (passive = false) => api<SmsConversation>(base + 'threads/' + id + (passive ? '?markRead=false' : ''),
      'GET', undefined, { passive, signal: controller.signal })
      .then(setData).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    void load();
    const poll = window.setInterval(() => { if (!document.hidden) void load(true); }, 6000);
    return () => { controller.abort(); window.clearInterval(poll); };
  }, [id, revision]);
  async function change(patch: Link | { assigned_staff_id: string | null } | { status: SmsThread['status'] }) {
    await api(base + 'threads/' + id, 'PATCH', patch);
    setRevision(n => n + 1); refresh();
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function reply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await perform(async () => {
      const message = await api<SmsMessage>(base + 'threads/' + id + '/messages', 'POST', { body: draft });
      if (message.delivery_status === 'failed') setError(message.delivery_error ?? 'Delivery could not be confirmed.');
      else setDraft('');
      setRevision(n => n + 1); refresh();
    });
  }
  const thread = data?.thread;
  return <>
    <Alert error={error} />
    {!thread || !data ? (!error && <p role="status">Loading conversation…</p>) : <>
      <div className="outreach-title"><div><h2>{name ?? thread.phone}</h2><p className="muted">{name && thread.phone + ' · '}{thread.status}</p></div>
        <div className="actions">
          {thread.unread_count > 0 && <button className="btn compact" disabled={busy} onClick={() => {
            setRevision(n => n + 1); refresh();
          }}>Mark as read</button>}
          <button className="btn compact" disabled={busy} onClick={() => setLinking(true)}>Link client or pet</button>
          <button className="btn compact" disabled={busy} onClick={() => void perform(() =>
            change({ status: thread.status === 'open' ? 'closed' : 'open' }))}>{thread.status === 'open' ? 'Close thread' : 'Reopen thread'}</button>
        </div></div>
      <label>Assign thread<select disabled={busy} value={thread.assigned_staff_id ?? ''} onChange={e => {
        const assigned_staff_id = e.target.value || null;
        void perform(() => change({ assigned_staff_id }));
      }}><option value="">Unassigned</option>
        {staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <div className="sms-conversation" aria-label="Thread messages">
        {data.messages.length === 0 && <Empty>No messages have been recorded.</Empty>}
        {data.messages.map(message => <article key={message.id} className={'sms-bubble ' + message.direction}>
          <small>{message.direction === 'inbound' ? name ?? thread.phone : message.staff_name ?? 'Clinic'} · {formatDateTime(message.created_at)} · {formatRelativeTime(message.created_at)}</small>
          <p>{message.body || 'No text content'}</p>
          {message.delivery_status === 'failed' && <span className="badge">Delivery failed</span>}
        </article>)}
      </div>
      {thread.status === 'open' && <form className="outreach-form" onSubmit={reply}>
        <label>Reply template<select value="" disabled={busy || !templates.length} onChange={e => {
          const match = templates.find(t => t.id === e.target.value);
          if (match) setDraft(match.body);
        }}><option value="">{templates.length ? 'Choose a template…' : 'No saved templates'}</option>
          {templates.map(item => <option key={item.id} value={item.id}>{item.name}{item.category && ' · ' + item.category}</option>)}</select></label>
        <label>SMS reply<textarea rows={3} maxLength={1500} required value={draft} onChange={e => setDraft(e.target.value)} /></label>
        <button className="btn primary" disabled={busy || !draft.trim()}>Send SMS</button>
      </form>}
      {linking && <LinkDialog title="Link client or pet" initial={thread} close={() => setLinking(false)} save={change} allowUnlink />}
    </>}
  </>;
}

function LinkDialog({ title, initial, close, save, allowUnlink }: {
  title: string; initial: Link; close: () => void; save: (link: Link) => Promise<void>; allowUnlink?: boolean;
}) {
  const [link, setLink] = useState<Link>({ client_id: initial.client_id, patient_id: initial.patient_id });
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<Client[]>([]);
  const [chosen, setChosen] = useState<Client>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!initial.client_id) return;
    const controller = new AbortController();
    api<Client[]>('clients?client=' + initial.client_id, 'GET', undefined, { signal: controller.signal })
      .then(([client]) => setChosen(previous => previous ?? client))
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [initial.client_id]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => api<Client[]>('clients?' + new URLSearchParams({ q: query }), 'GET', undefined,
      { signal: controller.signal }).then(setRows).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); }), 150);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query]);
  const clients = chosen && !rows.some(row => row.id === chosen.id) ? [chosen, ...rows] : rows;
  const client = clients.find(row => row.id === link.client_id);
  return <Dialog title={title} hint="The client must have a valid international mobile number." onClose={close}>
    <Alert error={error} />
    <form onSubmit={async e => {
      e.preventDefault(); setBusy(true); setError('');
      try { await save(link); close(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
    }}>
      <label>Search clients<input value={query} maxLength={100} onChange={e => setQuery(e.target.value)} /></label>
      <label>Client<select required={!allowUnlink} value={link.client_id ?? ''} onChange={e => {
        const next = clients.find(row => row.id === e.target.value);
        setChosen(next); setLink({ client_id: next?.id ?? null, patient_id: null });
      }}>
        <option value="">{allowUnlink ? 'No linked client' : 'Select a client'}</option>
        {clients.map(row => <option key={row.id} value={row.id}>{row.name}{row.phone && ' · ' + row.phone}</option>)}
      </select></label>
      <label>Pet (optional)<select disabled={!client} value={link.patient_id ?? ''}
        onChange={e => setLink({ ...link, patient_id: e.target.value || null })}>
        <option value="">No linked pet</option>{client?.patients.map(patient => <option key={patient.id} value={patient.id}>{patient.name}</option>)}
      </select></label>
      <button className="btn primary" disabled={busy || (!link.client_id && !allowUnlink)}>{allowUnlink ? 'Save links' : 'Start thread'}</button>
    </form>
  </Dialog>;
}

function Templates({ templates, onChange, close }: { templates: SmsTemplate[]; onChange: () => void; close: () => void }) {
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const item = templates.find(t => t.id === selected);
  async function perform(method: 'POST' | 'PATCH' | 'DELETE', body?: unknown) {
    setError(''); setBusy(true);
    try {
      const result = await api<SmsTemplate>(base + 'templates' + (selected ? '/' + selected : ''), method, body);
      setSelected(method === 'DELETE' ? '' : result.id); onChange();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="SMS templates" hint="Save reusable replies for the shared inbox." onClose={close}>
    <Alert error={error} />
    <label>Template<select value={selected} disabled={busy} onChange={e => setSelected(e.target.value)}><option value="">New template</option>
      {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
    <form key={item?.id ?? 'new'} onSubmit={e => { void perform(selected ? 'PATCH' : 'POST', formValues(e)); }}>
      <label>Name<input name="name" required maxLength={100} defaultValue={item?.name} /></label>
      <label>Category<input name="category" maxLength={80} defaultValue={item?.category} /></label>
      <label>Message<textarea name="body" required maxLength={1500} rows={4} defaultValue={item?.body} /></label>
      <div className="actions"><button className="btn primary" disabled={busy}>Save template</button>
        {item && <button type="button" className="btn" disabled={busy} onClick={() => void perform('DELETE')}>Delete template</button>}</div>
    </form>
  </Dialog>;
}
