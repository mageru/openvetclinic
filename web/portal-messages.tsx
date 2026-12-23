import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText } from './api.js';
import { Alert, formValues } from './ui.js';

type Message = {
  id: string; patient_name: string | null; sender_type: 'staff' | 'client';
  sender_name: string; body: string; created_at: string;
};

export function PortalMessages({ path, pets, staff, write, stamp }: {
  path: string; pets: { id: string; name: string }[]; staff?: boolean; write: boolean; stamp: (value: string) => string;
}) {
  const [rows, setRows] = useState<Message[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api<Message[]>(path, 'GET', undefined, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setRows(value); setError(''); } })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [path, revision]);

  async function send(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const { body, patient_id } = formValues(event);
    setBusy(true); setError('');
    try {
      await api(path, 'POST', { body, patient_id: patient_id || null });
      form.reset();
      setRevision(value => value + 1);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  const title = staff ? 'Portal Messages' : 'Messages';
  return <section className={staff ? undefined : 'panel portal-card'} aria-label={title}>
    {staff ? <h3>{title}</h3> : <h2>{title}</h2>}
    {!staff && <p>Send a non-urgent message to your clinic. For urgent concerns, call the clinic.</p>}
    <Alert error={error} />
    {!rows && !error && <p role="status">Loading messages…</p>}
    {rows?.length === 0 && <p className="muted">No messages yet.</p>}
    {!!rows?.length && <ul className="chart-items">{rows.map(row => <li key={row.id}>
      <strong>{row.sender_name}</strong> <span className="badge">{row.sender_type === 'staff' ? 'Clinic' : 'Household'}</span>
      <small>{stamp(row.created_at)}{row.patient_name && ' · ' + row.patient_name}</small>
      <p className="clinical-body">{row.body}</p>
    </li>)}</ul>}
    <button type="button" className="btn compact" disabled={busy} onClick={() => { setError(''); setRevision(value => value + 1); }}>
      Refresh messages
    </button>
    {write && <form className="portal-card-form" onSubmit={send}>
      {pets.length > 0 && <label>Pet (optional)<select name="patient_id"><option value="">No specific pet</option>
        {pets.map(pet => <option key={pet.id} value={pet.id}>{pet.name}</option>)}
      </select></label>}
      <label>{staff ? 'Reply' : 'Message'}<textarea name="body" maxLength={4000} required /></label>
      <button className="btn primary" disabled={busy}>{busy ? 'Sending…' : staff ? 'Send reply' : 'Send message'}</button>
    </form>}
  </section>;
}
