import { useEffect, useState, type FormEvent } from 'react';
import { api, can, download, errorText, recallStages, formatDate, type AuthUser, type Recall, type RecallCatalogItem, type Vaccination } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

type Editor = 'vaccine' | 'recall';

export function VaccinesAndRecalls({ id, user, today, vaccinations, recalls, onChange }: {
  id: string; user: AuthUser; today: string; vaccinations: Vaccination[]; recalls: Recall[]; onChange: () => void;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [sign, setSign] = useState<Vaccination>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = 'patients/' + id;
  const canWrite = can(user, 'clinical.write');
  const canManageRecalls = canWrite || can(user, 'reminders.manage');
  async function perform(action: () => Promise<unknown>, changed = true) {
    setBusy(true); setError('');
    try {
      await action();
      if (changed) { setSign(undefined); onChange(); }
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <div className="chart-summary">
    {!sign && <Alert error={error} />}
    <section className="panel chart-card">
      <header><h2>Vaccination history</h2>{canWrite && <button className="btn primary" onClick={() => setEditor('vaccine')}>Record vaccination</button>}</header>
      {!vaccinations.length ? <p className="muted">No vaccinations recorded.</p> : <div className="table-scroll">
        <table><thead><tr><th>Vaccine</th><th>Antigen</th><th>Lot / expiration</th><th>Administered</th><th>Due</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>{vaccinations.map(row => <tr key={row.id}>
            <th scope="row">{row.vaccine_name}</th><td>{row.antigen || '—'}</td>
            <td>{row.lot_number || '—'} / {row.expiration_date ? formatDate(row.expiration_date) : '—'}</td><td>{formatDate(row.administered_on)}</td><td>{row.due_on ? formatDate(row.due_on) : '—'}</td>
            <td><span className="note-state">{row.signed_at ? 'Signed' : 'Unsigned'}</span>
              {row.signed_by_name && <div className="muted">{row.signed_by_name}</div>}</td>
            <td>{row.signed_at ? <button className="btn compact" disabled={busy} onClick={() =>
              void perform(() => download(path + '/vaccines/' + row.id + '/certificate.pdf', 'vaccination-certificate.pdf'), false)}>Download PDF</button>
              : can(user, 'clinical.sign') && <button className="btn compact" disabled={busy} onClick={() => {
                setError(''); setSign(row);
              }}>Sign</button>}</td>
          </tr>)}</tbody></table></div>}
    </section>
    <section className="panel chart-card">
      <header><h2>Open preventive care recalls</h2>{canManageRecalls && <button className="btn" onClick={() => setEditor('recall')}>Add recall</button>}</header>
      {!recalls.length ? <p className="muted">No open preventive care recalls.</p> : <div className="table-scroll">
        <table><thead><tr><th>Recall</th><th>Due</th><th>Stage</th>{canManageRecalls && <th>Actions</th>}</tr></thead>
          <tbody>{recalls.map(row => <tr key={row.id}><th scope="row">{row.title}</th><td>{formatDate(row.due_on)}</td>
            <td><span className="note-state">{recallStages[row.stage]}</span></td>
            {canManageRecalls && <td><div className="chart-entry-actions">{(['completed', 'dismissed'] as const).map(status =>
              <button key={status} className="btn compact" disabled={busy} onClick={() =>
                void perform(() => api('recalls/' + row.id, 'PATCH', { status }))}>{status === 'completed' ? 'Complete' : 'Dismiss'}</button>)}</div></td>}
          </tr>)}</tbody></table></div>}
    </section>
    {editor && <PreventiveCareEditor kind={editor} path={path} today={today} onClose={() => setEditor(undefined)} onSaved={() => {
      setEditor(undefined); onChange();
    }} />}
    {sign && <Dialog title={'Sign ' + sign.vaccine_name + '?'} hint="Signing locks this record and makes its certificate available for download."
      onClose={() => { if (!busy) setSign(undefined); }}>
      <Alert error={error} />
      <div className="dialog-actions">
        <button className="btn" disabled={busy} onClick={() => setSign(undefined)}>Cancel</button>
        <button className="btn primary" disabled={busy} onClick={() =>
          void perform(() => api(path + '/vaccines/' + sign.id + '/sign', 'POST'))}>Sign vaccination</button>
      </div>
    </Dialog>}
  </div>;
}

const vaccineFields = [
  ['antigen', 'Antigen', 100], ['manufacturer', 'Manufacturer', 120], ['lot_number', 'Lot number', 80],
  ['dose', 'Dose', 60], ['route', 'Route', 60], ['site', 'Site', 60], ['rabies_tag', 'Rabies tag', 60],
] as const;

function PreventiveCareEditor({ kind, path, today, onClose, onSaved }: {
  kind: Editor; path: string; today: string; onClose: () => void; onSaved: () => void;
}) {
  const [catalog, setCatalog] = useState<RecallCatalogItem[]>([]);
  const [catalogError, setCatalogError] = useState('');
  const [name, setName] = useState('');
  const [selected, setSelected] = useState('');
  const [lots, setLots] = useState<{ id: string; lot_number: string; expires_on: string | null }[]>([]);
  const tracked = catalog.some(item => item.id === selected && item.track_stock);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (kind === 'recall') return;
    let active = true;
    api<RecallCatalogItem[]>('recall-rules/catalog-items').then(rows => {
      if (active) setCatalog(rows.filter(row => row.active));
    }).catch(e => { if (active) setCatalogError(errorText(e)); });
    return () => { active = false; };
  }, [kind]);
  useEffect(() => {
    setLots([]);
    if (!tracked) return;
    let current = true;
    api<typeof lots>('inventory/clinical-lots?item_id=' + selected).then(rows => {
      if (current) setLots(rows);
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [selected, tracked]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const form = formValues(event);
    setSaving(true); setError('');
    try {
      const data = form;
      if (kind === 'vaccine') {
        await api(path + '/vaccines', 'POST', { ...data, catalog_item_id: data.catalog_item_id || null,
          stock_lot_id: data.stock_lot_id || null, expiration_date: data.expiration_date || null, due_on: data.due_on || null });
      } else await api(path + '/recalls', 'POST', data);
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  }
  return <Dialog title={kind === 'vaccine' ? 'Record vaccination' : 'Add preventive care recall'} onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={submit}>
      <Alert error={error || catalogError} />
      <div className="form-grid">
        {kind === 'vaccine' ? <>
          <label>Catalog item<select name="catalog_item_id" onChange={e => {
            setSelected(e.target.value);
            const item = catalog.find(row => row.id === e.target.value);
            if (item) setName(item.description);
          }}><option value="">No catalog item</option>{catalog.map(item =>
            <option key={item.id} value={item.id}>{item.code} · {item.description}</option>)}</select></label>
          <label>Vaccine name<input name="vaccine_name" required maxLength={160} value={name} onChange={e => setName(e.target.value)} /></label>
          {vaccineFields.filter(([field]) => !tracked || field !== 'lot_number').map(([field, label, max]) =>
            <label key={field}>{label}<input name={field} maxLength={max} /></label>)}
          {tracked ? <label>Stock lot<select name="stock_lot_id" key={selected} required>
            <option value="">{lots.length ? 'Select a lot' : 'No available lots'}</option>
            {lots.map(lot => <option key={lot.id} value={lot.id}>{lot.lot_number} · {lot.expires_on ?? 'No expiry'}</option>)}
          </select></label> : <label>Expiration date<input type="date" name="expiration_date" /></label>}
          <label>Administered on<input type="date" name="administered_on" required defaultValue={today} /></label>
        </> : <label>Recall title<input name="title" required maxLength={160} /></label>}
        <label>Due date<input name="due_on" type="date" required={kind === 'recall'} />
          {kind === 'vaccine' && <small>Leave blank to use the catalog recall interval, if configured.</small>}</label>
      </div>
      {kind === 'vaccine' && <label>Notes<textarea name="notes" rows={2} maxLength={3000} /></label>}
      <div className="dialog-actions"><button type="button" className="btn" disabled={saving} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={saving}>{kind === 'vaccine' ? 'Save vaccination' : 'Save recall'}</button></div>
    </form>
  </Dialog>;
}
