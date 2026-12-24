import { useEffect, useState, type FormEvent } from 'react';
import { api, download, errorText, recallStages, formatDate, type Recall, type RecallCatalogItem, type RecallRule } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

export function RecallRules() {
  const [rules, setRules] = useState<RecallRule[]>();
  const [editor, setEditor] = useState<RecallRule | 'new'>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    api<RecallRule[]>('recall-rules').then(rows => {
      if (active) { setRules(rows); setError(''); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [revision]);
  return <section className="panel chart-card">
    <header><div><h2>Recall rules</h2><p className="muted">Schedule follow-up when a product or service is recorded.</p></div>
      <button className="btn primary" onClick={() => setEditor('new')}>Add recall rule</button></header>
    <Alert error={error} />
    {!rules && !error && <p role="status">Loading recall rules…</p>}
    {rules?.length === 0 && <p>No recall rules configured.</p>}
    {!!rules?.length && <div className="table-scroll">
      <table><thead><tr><th>Rule</th><th>Catalog item</th><th>Interval</th><th>Channels</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{rules.map(row => <tr key={row.id}>
          <th scope="row">{row.name}</th><td>{row.catalog_code} · {row.catalog_name}</td>
          <td>{row.interval_months} months</td>
          <td>{[row.email && 'Email', row.sms && 'SMS', row.postcard && 'Postcard'].filter(Boolean).join(', ')}</td>
          <td><span className="note-state">{row.active ? 'Active' : 'Inactive'}</span></td>
          <td><button className="btn compact" onClick={() => setEditor(row)}>Edit</button></td>
        </tr>)}</tbody></table>
    </div>}
    {editor && <RecallRuleEditor rule={editor === 'new' ? undefined : editor} onClose={() => setEditor(undefined)} onSaved={() => {
      setEditor(undefined); setRevision(value => value + 1);
    }} />}
  </section>;
}

function RecallRuleEditor({ rule, onClose, onSaved }: { rule?: RecallRule; onClose: () => void; onSaved: () => void }) {
  const [catalog, setCatalog] = useState<RecallCatalogItem[]>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    api<RecallCatalogItem[]>('recall-rules/catalog-items').then(rows => {
      if (active) setCatalog(rows.filter(row => row.active || row.id === rule?.catalog_item_id));
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [rule]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const form = formValues(event);
    setError(''); setSaving(true);
    try {
      await api(rule ? 'recall-rules/' + rule.id : 'recall-rules', rule ? 'PUT' : 'POST', {
        name: form.name, catalog_item_id: form.catalog_item_id, template: form.template,
        interval_months: Number(form.interval_months), first_notice_days: Number(form.first_notice_days),
        second_notice_days: Number(form.second_notice_days), overdue_notice_days: Number(form.overdue_notice_days),
        email: form.email === 'on', sms: form.sms === 'on', postcard: form.postcard === 'on', active: form.active === 'on',
      });
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  }
  return <Dialog title={rule ? 'Edit recall rule' : 'Add recall rule'} onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={submit}>
      <Alert error={error} />
      <div className="form-grid">
        <label>Rule name<input name="name" required maxLength={160} defaultValue={rule?.name} /></label>
        <label>Catalog item{catalog ? <select name="catalog_item_id" required defaultValue={rule?.catalog_item_id ?? ''}>
          <option value="">Select a product or service</option>{catalog.map(row =>
            <option key={row.id} value={row.id}>{row.code} · {row.description}</option>)}</select>
          : <span className="muted">{error ? 'Catalog unavailable.' : 'Loading catalog…'}</span>}</label>
        <label>Interval in months<input name="interval_months" type="number" required min={1} max={120} defaultValue={rule?.interval_months ?? 12} /></label>
        <label>First notice (days before)<input name="first_notice_days" type="number" required min={1} max={365} defaultValue={rule?.first_notice_days ?? 28} /></label>
        <label>Second notice (days before)<input name="second_notice_days" type="number" required min={0} max={365} defaultValue={rule?.second_notice_days ?? 7} /></label>
        <label>Overdue notice (days after)<input name="overdue_notice_days" type="number" required min={1} max={365} defaultValue={rule?.overdue_notice_days ?? 7} /></label>
      </div>
      <fieldset className="reminder-options"><legend>Delivery channels</legend>
        <label><input type="checkbox" name="email" defaultChecked={rule?.email ?? true} /> Email</label>
        <label><input type="checkbox" name="sms" defaultChecked={rule?.sms ?? true} /> SMS</label>
        <label><input type="checkbox" name="postcard" defaultChecked={rule?.postcard ?? false} /> Postcard</label>
      </fieldset>
      <label>Message template<textarea name="template" required rows={3} maxLength={1500}
        defaultValue={rule?.template ?? '{pet} is due for {service} on {due_date}. Contact {clinic} to schedule.'} /></label>
      <p className="muted">Available placeholders: {'{pet}, {client}, {service}, {due_date}, {clinic}'}</p>
      <fieldset className="reminder-options"><legend>Rule status</legend>
        <label><input type="checkbox" name="active" defaultChecked={rule?.active ?? true} /> Active</label>
      </fieldset>
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={saving} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={saving || !catalog?.length}>Save recall rule</button>
      </div>
    </form>
  </Dialog>;
}

export function RecallQueue() {
  const [rows, setRows] = useState<Recall[]>();
  const [filter, setFilter] = useState('open');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    api<Recall[]>('recalls' + (filter ? '?status=' + filter : '')).then(data => {
      if (active) { setRows(data); setError(''); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [filter, revision]);
  async function run(action: 'process' | 'export') {
    setBusy(true); setError(''); setStatus('');
    try {
      if (action === 'process') {
        const result = await api<{ sent: number; failed: number; suppressed: number }>('recalls/process', 'POST');
        setStatus(result.sent || result.failed || result.suppressed
          ? result.sent + ' sent, ' + result.failed + ' failed, ' + result.suppressed + ' suppressed.'
          : 'No new notices to process.');
      } else {
        await download('recalls/postcards.csv', 'postcards.csv');
        setStatus('Postcard CSV downloaded.');
      }
      setRevision(value => value + 1);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <section className="panel chart-card">
    <header><div><h2>Due recalls &amp; delivery</h2><p className="muted">Review upcoming and overdue care, and see which notices went out.</p></div>
      <div className="chart-entry-actions">
        <button className="btn" disabled={busy} onClick={() => void run('export')}>Export postcards CSV</button>
        <button className="btn primary" disabled={busy} onClick={() => void run('process')}>Process due recalls</button>
      </div></header>
    <label className="chart-filter">Status<select value={filter} onChange={e => { setRows(undefined); setFilter(e.target.value); }}>
      <option value="open">Open</option><option value="completed">Completed</option><option value="dismissed">Dismissed</option>
      <option value="suppressed">Suppressed</option><option value="">All statuses</option>
    </select></label>
    <Alert error={error} />{status && <p role="status">{status}</p>}
    {!rows && !error && <p role="status">Loading recalls…</p>}
    {rows?.length === 0 && <p>No recalls match this status.</p>}
    {!!rows?.length && <div className="table-scroll">
      <table><thead><tr><th>Recall</th><th>Patient / client</th><th>Due</th><th>Stage</th><th>Delivery history</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}><th scope="row">{row.title}</th>
          <td><strong>{row.patient}</strong><br />{row.client}</td><td>{formatDate(row.due_on)}</td>
          <td><span className="note-state">{row.status === 'open' ? recallStages[row.stage] : row.status}</span>
            {row.status_reason && <div className="muted">{row.status_reason}</div>}</td>
          <td>{row.deliveries.length ? <ul className="chart-items">{row.deliveries.map(d => <li key={d.id}>
            <strong>{recallStages[d.stage]} · {d.channel} · {d.status}</strong>{d.detail && <small>{d.detail}</small>}
          </li>)}</ul> : 'No delivery attempts'}</td></tr>)}</tbody></table>
    </div>}
  </section>;
}
