import { useEffect, useState, type FormEvent } from 'react';
import { api, errorText, type Client, type Patient } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

export type RegistryAction = { kind: 'client-merge'; owner: Client }
  | { kind: 'patient-merge' | 'transfer' | 'history'; owner: Client; patient: Patient };

type History = {
  ownership: { id: string; from_client_name: string; to_client_name: string; reason: string; occurred_at: string }[];
  sympathy_cards: { id: string; method: 'logged' | 'email'; message: string; occurred_at: string }[];
};

export function RegistryActionDialog({ action, close, saved }: {
  action: RegistryAction; close: () => void; saved: (name: string, destinationId: string) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<Client[]>();
  const [target, setTarget] = useState('');
  const [history, setHistory] = useState<History>();
  const [notice, setNotice] = useState('');
  const base = 'clients/' + action.owner.id;
  const path = action.kind === 'client-merge' ? base : base + '/patients/' + action.patient.id;
  const eligibleOptions = options?.filter(client => client.id !== action.owner.id);
  const patientOptions = action.kind === 'patient-merge' ? action.owner.patients.filter(p => p.id !== action.patient.id) : [];

  useEffect(() => {
    if (action.kind === 'patient-merge') return;
    let current = true;
    if (action.kind === 'history') {
      api<History>(path + '/history').then(result => { if (current) setHistory(result); })
        .catch(e => { if (current) setError(errorText(e)); });
      return () => { current = false; };
    }
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(query)).then(result => { if (current) setOptions(result); })
        .catch(e => { if (current) { setError(errorText(e)); setOptions([]); } });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [action.kind, path, query]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    if (busy) return;
    const form = event.currentTarget;
    const values = formValues(event);
    setBusy(true); setError(''); setNotice('');
    try {
      if (action.kind === 'history') {
        await api(path + '/sympathy-cards', 'POST', { method: values.method, message: values.message });
        setNotice(values.method === 'email' ? 'Sympathy card emailed.' : 'Sympathy card logged.');
        form.reset();
        setHistory(await api<History>(path + '/history'));
      } else {
        await api(path + '/' + (action.kind === 'transfer' ? 'transfer' : 'merge'), 'POST',
          { target_id: target, reason: values.reason });
        saved(eligibleOptions?.find(client => client.id === target)?.name ?? action.owner.name, target);
      }
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  const titles = { 'client-merge': 'Merge duplicate client', 'patient-merge': 'Merge duplicate patient',
    transfer: 'Transfer ownership', history: 'Ownership & bereavement' };
  return <Dialog title={titles[action.kind]} hint={action.kind === 'client-merge' ? action.owner.name : action.patient.name}
    onClose={() => { if (!busy) close(); }}>
    <Alert error={error} />
    {action.kind === 'history' ? <>
      {!history && !error && <p role="status">Loading patient history…</p>}
      {history && <div className="registry-history">
        <section><h3>Ownership history</h3>
          {!history.ownership.length && <p className="muted">No ownership changes recorded.</p>}
          {history.ownership.map(item => <p key={item.id}><strong>{item.from_client_name} → {item.to_client_name}</strong><br />
            {new Date(item.occurred_at).toLocaleString()} · {item.reason}</p>)}
        </section>
        {action.patient.deceased && <section><h3>Sympathy cards</h3>
          {!history.sympathy_cards.length && <p className="muted">No sympathy cards recorded.</p>}
          {history.sympathy_cards.map(item => <p key={item.id}><strong>{item.method === 'email' ? 'Emailed' : 'Logged'}</strong>
            {' · '}{new Date(item.occurred_at).toLocaleString()}<br />{item.message}</p>)}
          {notice && <p className="reconnecting" role="status">{notice}</p>}
          <form onSubmit={submit}>
            <label>Delivery method<select name="method"><option value="logged">Log a card sent outside the app</option>
              {action.owner.reminder_email && action.owner.email && <option value="email">Email to {action.owner.email}</option>}
            </select></label>
            <label>Card message<textarea name="message" rows={4} required maxLength={1500} /></label>
            <div className="dialog-actions"><button className="btn primary" disabled={busy}>Save sympathy card</button></div>
          </form>
        </section>}
      </div>}
    </> : <form onSubmit={submit}>
      <p className="muted registry-action-hint">{action.kind === 'transfer'
        ? 'Open bookings move to the new owner. Prior visits and their billing stay with the original owner.'
        : 'This record will be replaced by the selected record. Review the destination carefully; this cannot be undone.'}</p>
      {action.kind !== 'patient-merge' && <label>Find destination client<input value={query} maxLength={100}
        onChange={e => { setQuery(e.target.value); setTarget(''); setOptions(undefined); setError(''); }} /></label>}
      <label>{action.kind === 'patient-merge' ? 'Patient to keep' : action.kind === 'transfer' ? 'New owner' : 'Client to keep'}
        <select value={target} onChange={e => setTarget(e.target.value)} required>
          <option value="">{action.kind === 'patient-merge'
            ? patientOptions.length ? 'Choose a patient' : 'No other patients on this account'
            : !options ? 'Searching…' : eligibleOptions?.length ? 'Choose a client' : 'No matching clients'}</option>
          {action.kind === 'patient-merge' ? patientOptions.map(item => <option key={item.id} value={item.id}>
            {item.name} · {item.species}{item.microchip && ' · ' + item.microchip}</option>)
            : eligibleOptions?.map(item => <option key={item.id} value={item.id}>{item.name}
              {(item.phone || item.email) && ' · ' + (item.phone || item.email)}</option>)}
        </select></label>
      <label>Reason<textarea name="reason" rows={3} required maxLength={500} /></label>
      <div className="dialog-actions"><button disabled={busy} type="button" className="btn" onClick={close}>Cancel</button>
        <button className="btn primary" disabled={busy || !target}>{titles[action.kind]}</button></div>
    </form>}
  </Dialog>;
}
