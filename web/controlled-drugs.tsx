import { useEffect, useState, type FormEvent } from 'react';
import { amountText, quantityUnits, strengthUnits } from '../shared/medication.js';
import { api, can, errorText, formatDay, formatTime, type AuthUser, type Clinic } from './api.js';
import { Options } from './prescriptions.js';
import { Alert, Dialog, Icon, formValues } from './ui.js';

type Bottle = {
  id: string; bottle_code: string; drug: string; strength: string; strength_unit: string;
  schedule: string; lot: string; unit: string; balance: string; discrepancy: boolean; pending: boolean;
};
type Entry = {
  id: string; kind: 'dispense' | 'waste' | 'count'; amount: string; balance_before: string;
  balance_after: string; patient_name: string | null; client_name: string | null; reference: string;
  actor_id: string; actor_name: string; witness_name: string | null; witnessed_at: string | null;
  created_at: string; discrepancy: boolean;
};
type Rx = { id: string; patient: string; client: string; created_at: string };
const path = 'controlled-drugs';
const kinds = { dispense: 'Dispense', waste: 'Waste', count: 'Physical count' } as const;

export function ControlledDrugsScreen({ user, clinic }: { user: AuthUser; clinic: Clinic }) {
  const [bottles, setBottles] = useState<Bottle[]>();
  const [selected, setSelected] = useState('');
  const [revision, setRevision] = useState(0);
  const [register, setRegister] = useState(false);
  const [error, setError] = useState('');
  const bottle = bottles?.find(row => row.id === selected) ?? bottles?.[0];
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let current = true;
    api<Bottle[]>(path).then(data => { if (current) { setBottles(data); setError(''); } })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [revision]);
  return <>
    <header className="page-head"><div><div className="eyebrow">MEDICATION COMPLIANCE</div><h1>Controlled drug log</h1>
      <p>Track individual bottles, witnessed movements and physical counts.</p></div>
      {can(user, 'clinical.sign') && can(user, 'controlled.record') && <button className="btn primary" onClick={() => setRegister(true)}><Icon name="plus" /> Register bottle</button>}
    </header>
    <Alert error={error} />
    {bottles?.some(row => row.discrepancy) && <p className="error" role="alert">Physical count discrepancy: {
      bottles.filter(row => row.discrepancy).map(row => row.bottle_code).join(', ')}. Verify and follow your controlled-substance procedure.</p>}
    {!bottles ? !error && <p role="status">Loading bottles…</p> : !bottle ? <section className="panel chart-card"><p>No bottles registered.</p></section> :
      <section className="panel chart-card">
        <header><label>Bottle<select value={bottle.id} onChange={e => setSelected(e.target.value)}>
          {bottles.map(row => <option key={row.id} value={row.id}>
            {row.bottle_code} · {row.drug}{row.pending ? ' · Awaiting witness' : ''}
          </option>)}</select></label>
          <div><strong>{bottle.drug} · {amountText(bottle.strength, bottle.strength_unit)}</strong>
            <p className="muted">Schedule {bottle.schedule} · Lot {bottle.lot}</p></div>
          <div><strong>{amountText(bottle.balance, bottle.unit)}</strong><p className="muted">Recorded balance</p></div>
        </header>
        <Ledger key={bottle.id} bottle={bottle} user={user} clinic={clinic} revision={revision} refresh={refresh} />
      </section>}
    {register && <RegisterBottle clinic={clinic} close={() => setRegister(false)} saved={id => { setRegister(false); setSelected(id); refresh(); }} />}
  </>;
}

function Ledger({ bottle, user, clinic, revision, refresh }: {
  bottle: Bottle; user: AuthUser; clinic: Clinic; revision: number; refresh: () => void;
}) {
  const [rows, setRows] = useState<Entry[]>();
  const [editor, setEditor] = useState<Entry['kind']>();
  const [attest, setAttest] = useState<{ entry: Entry; action: 'witness' | 'cancel' }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const bottlePath = path + '/' + bottle.id;
  const entriesPath = bottlePath + '/entries';
  const canWrite = can(user, 'controlled.record');
  useEffect(() => {
    let current = true;
    api<Entry[]>(entriesPath).then(data => { if (current) { setRows(data); setError(''); } })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [entriesPath, revision]);
  const instant = (value: string) => formatDay(value, clinic.time_zone) + ' · ' + formatTime(value, clinic);
  async function confirm() {
    if (!attest) return;
    setBusy(true); setError('');
    try {
      await api(entriesPath + '/' + attest.entry.id + '/' + attest.action, 'POST', {});
      setAttest(undefined); refresh();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <>
    <header><h2>Bottle activity</h2><div className="actions">
      <button type="button" className="btn compact" onClick={refresh}>Refresh</button>
      {can(user, 'reports.export') && <a className="btn compact" href={'/api/v1/' + bottlePath + '/report.csv'}>Export bottle report</a>}
      {canWrite && (Object.keys(kinds) as Entry['kind'][]).filter(kind => kind !== 'dispense' || can(user, 'clinical.read')).map(kind => <button className="btn compact" key={kind}
        disabled={bottle.pending} onClick={() => setEditor(kind)}>Record {kinds[kind].toLowerCase()}</button>)}
    </div></header>
    {bottle.pending && <p className="reconnecting" role="status">Awaiting a second staff member. Pending entries do not change the recorded balance.</p>}
    {!attest && <Alert error={error} />}
    {!rows ? !error && <p role="status">Loading bottle activity…</p> : rows.length === 0 ? <p>No movements or counts recorded.</p> :
      <div className="table-scroll"><table><thead><tr><th>Activity</th><th>Amount</th><th>Balance after</th>
        <th>Recorded by</th><th>Witness</th></tr></thead><tbody>{rows.map(row => <tr key={row.id}>
        <td><div><strong>{kinds[row.kind]}</strong></div>
          {row.discrepancy && row.witnessed_at && <div className="error controlled-discrepancy">Count discrepancy</div>}
          {row.patient_name && <div>{row.patient_name} · {row.client_name}</div>}{row.reference}</td>
        <td>{amountText(row.amount, bottle.unit)}</td>
        <td>{row.witnessed_at ? amountText(row.balance_after, bottle.unit) : 'Pending'}</td>
        <td>{row.actor_name}<br />{instant(row.created_at)}</td>
        <td>{row.witnessed_at ? <>{row.witness_name}<br />{instant(row.witnessed_at)}</> : <div className="actions">
          {canWrite && row.actor_id !== user.id && <button className="btn compact primary" onClick={() => setAttest({ entry: row, action: 'witness' })}>Witness entry</button>}
          {canWrite && (row.actor_id === user.id || can(user, 'clinical.sign')) && <button className="btn compact" onClick={() => setAttest({ entry: row, action: 'cancel' })}>Cancel entry</button>}
          {!canWrite || row.actor_id === user.id ? 'Needs a second staff member' : null}
        </div>}</td>
      </tr>)}</tbody></table></div>}
    {editor && <RecordEntry bottle={bottle} clinic={clinic} kind={editor} entriesPath={entriesPath} bottlePath={bottlePath}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); refresh(); }} />}
    {attest && <Dialog title={attest.action === 'witness' ? 'Witness controlled drug entry' : 'Cancel pending entry'}
      hint={bottle.bottle_code + ' · ' + bottle.drug} onClose={() => { if (!busy) { setAttest(undefined); setError(''); } }}>
      <p><strong>{kinds[attest.entry.kind]}: {amountText(attest.entry.amount, bottle.unit)}</strong></p>
      {attest.entry.patient_name && <p>Patient: {attest.entry.patient_name}</p>}
      <p>Recorded by {attest.entry.actor_name} · {attest.entry.reference}</p>
      <p>{attest.action === 'witness'
        ? 'Confirm only if you personally witnessed the activity and verified the recorded amount.'
        : 'The entry will remain in the report but will not affect the bottle balance.'}</p>
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => { setAttest(undefined); setError(''); }}>Back</button>
        <button className="btn primary" disabled={busy} onClick={() => void confirm()}>{attest.action === 'witness' ? 'Confirm witness' : 'Confirm cancellation'}</button></div>
    </Dialog>}
  </>;
}

function RegisterBottle({ clinic, close, saved }: { clinic: Clinic; close: () => void; saved: (id: string) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    setBusy(true); setError('');
    try { saved((await api<{ id: string }>(path, 'POST', values)).id); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Register controlled drug bottle" hint="Record the original receipt and inventory before any movements."
    onClose={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset className="visit-vitals" disabled={busy}><legend>Bottle &amp; receipt</legend><div className="form-grid">
        <label>Bottle ID<input name="bottle_code" required maxLength={60} /></label>
        <label>Drug or product name<input name="drug" required maxLength={100} /></label>
        <label>Strength<input name="strength" inputMode="decimal" required /></label>
        <label>Strength unit<select name="strength_unit"><Options values={strengthUnits} /></select></label>
        <label>Schedule<select name="schedule"><Options values={['II', 'III', 'IV', 'V']} /></select></label>
        <label>Lot number<input name="lot" required maxLength={80} /></label>
        <label>Opening quantity<input name="opening_quantity" inputMode="decimal" required /></label>
        <label>Inventory unit<select name="unit"><Options values={quantityUnits} /></select></label>
        <label>Receipt date<input name="received_on" type="date" max={clinic.today} defaultValue={clinic.today} required /></label>
        <label>Invoice / receipt reference<input name="receipt_reference" required maxLength={100} /></label>
      </div></fieldset>
      <fieldset className="visit-vitals" disabled={busy}><legend>Supplier &amp; registrant</legend><div className="form-grid">
        <label>Supplier name<input name="supplier_name" maxLength={120} required /></label>
        <label>Registrant name<input name="registrant_name" maxLength={120} required /></label>
        <label>Supplier address<input name="supplier_address" maxLength={250} required /></label>
        <label>Registrant address<input name="registrant_address" maxLength={250} required /></label>
        <label>Supplier DEA number<input name="supplier_registration" maxLength={40} required /></label>
        <label>Registrant DEA number<input name="registrant_number" maxLength={40} required /></label>
      </div></fieldset>
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={close}>Cancel</button>
        <button className="btn primary" disabled={busy}>Register bottle</button></div>
    </form>
  </Dialog>;
}

function RecordEntry({ bottle, clinic, kind, entriesPath, bottlePath, close, saved }: {
  bottle: Bottle; clinic: Clinic; kind: Entry['kind']; entriesPath: string; bottlePath: string; close: () => void; saved: () => void;
}) {
  const [prescriptions, setPrescriptions] = useState<Rx[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (kind !== 'dispense') return;
    let current = true;
    api<Rx[]>(bottlePath + '/prescriptions').then(data => { if (current) setPrescriptions(data); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [bottlePath, kind]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    setBusy(true); setError('');
    try { await api(entriesPath, 'POST', { ...values, kind }); saved(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title={'Record ' + kinds[kind].toLowerCase()} hint={bottle.bottle_code + ' · ' + bottle.drug +
    ' · Recorded balance ' + amountText(bottle.balance, bottle.unit)} onClose={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <p>A second authorized staff member must sign in to witness this entry.</p>
      {kind === 'dispense' && <>
        <label>Matching prescription<select name="prescription_id" required defaultValue="">
          <option value="">{!prescriptions ? 'Loading prescriptions…' : !prescriptions.length ? 'No matching prescriptions' : 'Select prescription'}</option>
          {prescriptions?.map(row => <option value={row.id} key={row.id}>{row.patient} · {row.client} · {formatDay(row.created_at, clinic.time_zone)}</option>)}
        </select></label>
        <label>Client address<input name="client_address" required maxLength={250} /></label>
      </>}
      <label>{kind === 'count' ? 'Observed quantity' : 'Amount'} ({bottle.unit})<input name="amount" inputMode="decimal" required /></label>
      <label>{kind === 'waste' ? 'Waste reason / method' : kind === 'count' ? 'Count reference / notes' : 'Dispensing reference'}
        <input name="reference" required maxLength={250} /></label>
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={close}>Cancel</button>
        <button className="btn primary" disabled={busy || (kind === 'dispense' && !prescriptions?.length)}>Send for witness</button></div>
    </form>
  </Dialog>;
}
