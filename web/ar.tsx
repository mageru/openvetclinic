import { useEffect, useState } from 'react';
import { agingBuckets, agingLabels, collectionsChannels, type CollectionsEntry, type ReceivableClient, type Receivables } from '../shared/ar.js';
import { api, can, download, errorText, formatDay, money, type AuthUser, type Clinic } from './api.js';
import { ReportNavigation } from './reports.js';
import { Alert, Empty, formValues } from './ui.js';

function ClientFollowUps({ client, user, path, onChange }: {
  client: ReceivableClient; user: AuthUser; path: string; onChange: () => void;
}) {
  const [entries, setEntries] = useState<CollectionsEntry[]>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    api<CollectionsEntry[]>(path + '/collections')
      .then(rows => { if (active) setEntries(rows); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [path]);
  return <section className="panel" aria-label="Collections follow-up log">
    <div className="panel-head"><div><h2>Collections follow-up log</h2><p>{client.name}</p></div></div>
    <Alert error={error} />
    {!entries && !error && <p role="status">Loading follow-ups…</p>}
    {entries && (entries.length ? <div className="table-scroll"><table>
      <thead><tr><th>Date</th><th>Staff</th><th>Channel</th><th>Outcome</th><th>Note</th><th>Next follow-up</th></tr></thead>
      <tbody>{entries.map(entry => <tr key={entry.id}>
        <td><time dateTime={entry.recorded_at}>{new Date(entry.recorded_at).toLocaleString()}</time></td>
        <td>{entry.actor_name}</td><td>{entry.channel}</td><td>{entry.outcome}</td><td>{entry.note}</td>
        <td>{entry.next_follow_up_on ? formatDay(entry.next_follow_up_on) : '—'}</td>
      </tr>)}</tbody>
    </table></div> : <Empty>No follow-ups logged yet.</Empty>)}
    {entries && can(user, 'billing.write') && <form className="detail-form" onSubmit={async event => {
      const form = event.currentTarget;
      const { channel, outcome, note, next_follow_up_on } = formValues(event);
      setSaving(true); setError('');
      try {
        const entry = await api<CollectionsEntry>(path + '/collections', 'POST', { channel, outcome, note, next_follow_up_on: next_follow_up_on || null });
        setEntries(list => [entry, ...(list ?? [])]); form.reset(); onChange();
      } catch (err) { setError(errorText(err)); }
      finally { setSaving(false); }
    }}>
      <div className="billing-inline">
        <label>Channel<select name="channel">{collectionsChannels.map(channel => <option key={channel}>{channel}</option>)}</select></label>
        <label>Outcome<input name="outcome" maxLength={120} required /></label>
        <label>Next follow-up<input name="next_follow_up_on" type="date" /></label>
      </div>
      <label>Note<textarea name="note" maxLength={2000} required /></label>
      <div><button className="btn primary" disabled={saving}>{saving ? 'Saving…' : 'Log follow-up'}</button></div>
    </form>}
  </section>;
}

export function ReceivablesScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [bucket, setBucket] = useState('');
  const [collectionsOnly, setCollectionsOnly] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ path: string; data: Receivables }>();
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [status, setStatus] = useState('');
  const refresh = () => setRevision(value => value + 1);
  const query = new URLSearchParams({ collections_only: String(collectionsOnly) });
  if (bucket) query.set('bucket', bucket);
  const path = 'ar/aging?' + query;
  const data = result?.path === path ? result.data : undefined;
  const client = data?.clients.find(row => row.id === selected);
  const clientPath = 'ar/clients/' + selected;
  const canWrite = can(user, 'billing.write');
  const formatAmount = (amount: string) => money(amount, data?.currency ?? clinic.currency);

  useEffect(() => {
    let active = true;
    setLoadError('');
    api<Receivables>(path).then(data => { if (active) setResult({ path, data }); })
      .catch(err => { if (active) setLoadError(errorText(err)); });
    return () => { active = false; };
  }, [path, revision]);

  async function act(operation: () => Promise<unknown>, success: string) {
    setBusy(true); setActionError(''); setStatus('');
    try { await operation(); setStatus(success); refresh(); }
    catch (err) { setActionError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <div className="billing-stack reports-page">
    <header className="page-head"><div><div className="eyebrow">CLINIC REPORTING</div>
      <h1>Accounts Receivable</h1><p>Review open balances, send statements and track collections follow-ups.</p></div></header>
    <ReportNavigation active="ar" user={user} />
    <Alert error={loadError || actionError} />
    {status && <p role="status">{status}</p>}
    <section className="metrics dashboard-metrics" aria-label="Clinic-wide aging totals">
      {[...agingLabels, 'Total AR'].map((label, index) => <div className="panel metric" key={label}>
        <strong>{data ? formatAmount(index === agingBuckets.length ? data.total_due_minor : data.buckets_minor[index]) : '—'}</strong>
        <span>{label}</span>
      </div>)}
    </section>
    <section className="panel">
      <div className="panel-head"><div><h2>Client balances</h2>
        <p>Aged from the original invoice date{data && ' as of ' + formatDay(data.as_of_date)}.</p></div></div>
      <div className="detail-form billing-inline">
        <label>Age bucket<select value={bucket} onChange={event => { setBucket(event.target.value); setSelected(''); }}>
          <option value="">All buckets</option>
          {agingBuckets.map((key, index) => <option value={key} key={key}>{agingLabels[index]}</option>)}
        </select></label>
        <label className="billing-check"><input type="checkbox" checked={collectionsOnly}
          onChange={event => { setCollectionsOnly(event.target.checked); setSelected(''); }} /> Collections flagged only</label>
      </div>
      {!data && !loadError && <p role="status">Loading client balances…</p>}
      {data && (data.clients.length ? <div className="table-scroll"><table>
        <thead><tr><th>Client</th>{agingLabels.map(label => <th key={label}>{label}</th>)}<th>Open balance</th>
          <th>Available credit</th><th>Last statement</th><th>Next follow-up</th><th>Actions</th></tr></thead>
        <tbody>{data.clients.map(row => <tr key={row.id}>
          <td><strong>{row.name}</strong>{row.collections_flag && <div>Collections flagged</div>}</td>
          {row.buckets_minor.map((amount, index) => <td key={index}>{formatAmount(amount)}</td>)}
          <td>{formatAmount(row.total_due_minor)}</td><td>{formatAmount(row.available_credit_minor)}</td>
          <td>{row.last_statement_on ? formatDay(row.last_statement_on) : '—'}</td>
          <td>{row.next_follow_up_on ? formatDay(row.next_follow_up_on) : '—'}</td>
          <td><button className="btn" aria-label={'Account details for ' + row.name} aria-expanded={row.id === selected}
            onClick={() => { setSelected(row.id === selected ? '' : row.id); setActionError(''); setStatus(''); }}>Account details</button></td>
        </tr>)}</tbody>
      </table></div> : <Empty>No clients match these filters.</Empty>)}
    </section>
    {client && <>
      <section className="panel" aria-label="Client account details">
        <div className="panel-head"><div><h2>{client.name}</h2>
          <p>{[client.email, client.phone].filter(Boolean).join(' · ') || 'No contact details recorded'}</p></div>
          <div className="actions">
            <button className="btn" disabled={busy} onClick={() => void act(
              () => download(clientPath + '/statement.pdf', 'account-statement-' + data?.as_of_date + '.pdf'), 'Statement PDF downloaded.')}>Download Statement PDF</button>
            {canWrite && <><button className="btn" disabled={busy || !client.email} onClick={() => {
              if (window.confirm('Email the account statement to ' + client.email + '?')) {
                void act(() => api(clientPath + '/statement/email', 'POST', {}), 'Statement emailed.');
              }
            }}>Email Statement</button>
              <button className="btn" disabled={busy} onClick={() => void act(
                () => api(clientPath + '/collections-flag', 'PATCH', { collections_flag: !client.collections_flag }),
                client.collections_flag ? 'Collections flag removed.' : 'Collections flag added.')}>
                {client.collections_flag ? 'Remove collections flag' : 'Flag for collections'}</button></>}
          </div></div>
        {client.open_invoice_count ? <div className="table-scroll"><table aria-label="Open invoices">
          <thead><tr><th>Invoice</th><th>Posted</th><th>Invoiced</th><th>Paid</th><th>Balance due</th></tr></thead>
          <tbody>{client.open_invoices.map(invoice => <tr key={invoice.id}>
            <td>#{invoice.invoice_number}</td><td>{formatDay(invoice.posted_on)}</td><td>{formatAmount(invoice.total_minor)}</td>
            <td>{formatAmount(invoice.paid_minor)}</td><td>{formatAmount(invoice.balance_due_minor)}</td>
          </tr>)}</tbody>
        </table></div> : <Empty>No open invoices.</Empty>}
      </section>
      {can(user, 'billing.read') && <ClientFollowUps key={client.id} client={client} path={clientPath} user={user} onChange={refresh} />}
    </>}
  </div>;
}
