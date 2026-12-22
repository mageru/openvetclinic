import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorText, methods, money } from './api.js';
import type { Appointment, Clinic, Note, Receipt } from './api.js';
import { Alert, Dialog, Icon, PatientBanner } from './ui.js';

const soap = [
  ['subjective', 'Subjective', 'Owner’s concerns and history'],
  ['objective', 'Objective', 'Physical exam findings and observations'],
  ['assessment', 'Assessment', 'Clinical impression and working diagnosis'],
  ['plan', 'Plan', 'Treatment, follow-up and instructions'],
] as const;
const blank: Note = { version: 0, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, signed_at: null };

export function VisitScreen({ id, clinic, mode, onChange }: {
  id: string; clinic: Clinic; mode: 'visit' | 'checkout'; onChange: () => void;
}) {
  const [appointment, setAppointment] = useState<Appointment>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<Appointment>('appointments/' + id).then(a => { if (current) setAppointment(a); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id]);
  return <>
    <a className="back-link" href="#board"><Icon name="back" size={17} /> Back to status board</a>
    <header className="page-head"><div><div className="eyebrow">{mode === 'visit' ? 'CLINICAL RECORD' : 'BILLING'}</div>
      <h1>{mode === 'visit' ? 'Visit notes' : 'Checkout'}</h1>
      <p>{mode === 'visit' ? 'Document the clinical encounter using a SOAP note.' : 'Review visit charges and record a payment.'}</p></div></header>
    <Alert error={error} />
    {!appointment && !error && <p role="status">Loading visit…</p>}
    {appointment && <>
      <PatientBanner appointment={appointment} />
      {mode === 'visit' ? <Notes appointment={appointment} />
        : <Checkout appointment={appointment} clinic={clinic} onPaid={() => {
          setAppointment({ ...appointment, status: 'checked_out' }); onChange();
        }} />}
    </>}
  </>;
}

function Notes({ appointment }: { appointment: Appointment }) {
  const [note, setNote] = useState<Note>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState('');
  const path = 'appointments/' + appointment.id + '/visit';
  useEffect(() => {
    let current = true;
    api<{ note: Note | null }>(path).then(row => { if (current) setNote(row.note ?? blank); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path]);
  async function save(sign: boolean) {
    if (!note) return;
    setMessage(''); setError(''); setBusy(true);
    try {
      setNote(await api<Note>(path + '/note', 'PUT', { ...note, sign, weight_kg: note.weight_kg ? Number(note.weight_kg) : null }));
      setMessage(sign ? 'Note signed and locked.' : 'Draft saved.');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); setConfirm(false); }
  }
  if (!note) return error ? <Alert error={error} /> : <p role="status">Loading note…</p>;
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>SOAP note</h2><p>Clinical observations, assessment and plan</p></div>
      <span className={'note-state' + (note.signed_at ? ' signed' : '')}>{note.signed_at ? 'Signed · locked' : note.version ? 'Draft' : 'New draft'}</span></div>
    <form className="detail-form" onSubmit={e => { e.preventDefault(); void save(false); }}>
      <label className="weight">Weight (kg)<input type="number" min=".001" max="9999" step=".001" inputMode="decimal"
        value={note.weight_kg ?? ''} readOnly={Boolean(note.signed_at) || busy}
        onChange={e => { setMessage(''); setNote({ ...note, weight_kg: e.target.value || null }); }} /></label>
      <div className="soap-grid">{soap.map(([key, label, hint]) => <label key={key}>{label}<small>{hint}</small>
        <textarea rows={4} maxLength={12000} value={note[key]} readOnly={Boolean(note.signed_at) || busy}
          onChange={e => { setMessage(''); setNote({ ...note, [key]: e.target.value }); }} /></label>)}</div>
      <Alert error={error} />{message && <p className="success" role="status">{message}</p>}
      {!note.signed_at && <div className="detail-actions"><button className="btn" disabled={busy}>Save draft</button>
        <button className="btn primary" type="button" disabled={busy || !soap.some(([key]) => note[key].trim())}
          onClick={e => { if (e.currentTarget.form?.reportValidity()) setConfirm(true); }}><Icon name="check" /> Sign note</button></div>}
    </form>
    {confirm && <Dialog title={'Sign ' + appointment.patient + '’s note?'} hint="Signing locks the note against further changes."
      onClose={() => { if (!busy) setConfirm(false); }}><div className="dialog-actions">
        <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Keep draft</button>
        <button className="btn primary" disabled={busy} onClick={() => save(true)}>Sign and lock</button>
      </div></Dialog>}
  </section>;
}

type Line = { id: number; description: string; quantity: string; price: string };
const makeLine = (id: number): Line => ({ id, description: '', quantity: '1', price: '' });
function minor(value: string) {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return result <= 10000000 ? result : null;
}

function Checkout({ appointment, clinic, onPaid }: { appointment: Appointment; clinic: Clinic; onPaid: () => void }) {
  const [receipt, setReceipt] = useState<Receipt | null>();
  const [lines, setLines] = useState([makeLine(1)]);
  const [method, setMethod] = useState<keyof typeof methods>('cash');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = 'appointments/' + appointment.id + '/checkout';
  useEffect(() => {
    let current = true;
    api<{ receipt: Receipt | null }>(path).then(result => { if (current) setReceipt(result.receipt); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path]);
  function update(index: number, key: 'description' | 'quantity' | 'price', value: string) {
    setLines(items => items.map((line, i) => i === index ? { ...line, [key]: value } : line));
  }
  const invoiceLines = lines.flatMap(line => {
    const description = line.description.trim();
    const quantity = Number(line.quantity);
    const unit_price_minor = minor(line.price);
    return description && Number.isInteger(quantity) && quantity >= 1 && quantity <= 999 && unit_price_minor !== null
      ? [{ description, quantity, unit_price_minor }] : [];
  });
  const total = invoiceLines.length === lines.length
    ? invoiceLines.reduce((sum, line) => sum + line.quantity * line.unit_price_minor, 0) : null;
  async function pay(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (total === null || total <= 0) return;
    setBusy(true); setError('');
    try {
      setReceipt(await api<Receipt>(path, 'POST', {
        version: appointment.version, method, lines: invoiceLines,
      }));
      onPaid();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  if (receipt === undefined) return error ? <Alert error={error} /> : <p role="status">Loading invoice…</p>;
  if (receipt) return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Invoice #{receipt.invoice_number}</h2><p>Payment recorded · {methods[receipt.method]}</p></div>
      <span className="note-state signed"><Icon name="check" size={16} /> Paid</span></div>
    <div className="table-scroll"><table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead>
      <tbody>{receipt.lines.map(line => <tr key={line.position}><td>{line.description}</td><td>{line.quantity}</td>
        <td>{money(line.unit_price_minor, receipt.currency)}</td><td>{money(line.total_minor, receipt.currency)}</td></tr>)}</tbody></table></div>
    <div className="invoice-total"><span>Total paid</span><strong>{money(receipt.total_minor, receipt.currency)}</strong></div>
  </section>;
  if (appointment.status !== 'ready_for_checkout') {
    return <Alert error="Move this patient to Ready for checkout on the status board before recording payment." />;
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Visit invoice</h2><p>Add the services or products provided during this visit.</p></div></div>
    <form className="detail-form" onSubmit={pay}>
      <fieldset disabled={busy} className="invoice-fields">
        {lines.map((line, i) => <div className="invoice-line" key={line.id}>
          <label>Description<input aria-label={'Description ' + (i + 1)} value={line.description} placeholder="e.g. Wellness exam" maxLength={160} required
            onChange={e => update(i, 'description', e.target.value)} /></label>
          <label>Quantity<input aria-label={'Quantity ' + (i + 1)} type="number" min="1" max="999" step="1" value={line.quantity} required
            onChange={e => update(i, 'quantity', e.target.value)} /></label>
          <label>Unit price ({clinic.currency})<input aria-label={'Unit price ' + (i + 1)} inputMode="decimal" pattern="[0-9]{1,6}(\.[0-9]{1,2})?"
            title="Enter a price from 0 to 100,000.00" value={line.price} placeholder="0.00" required onChange={e => update(i, 'price', e.target.value)} /></label>
          <button type="button" className="btn icon-btn" disabled={lines.length === 1} aria-label={'Remove line ' + (i + 1)}
            onClick={() => setLines(items => items.filter(item => item.id !== line.id))}><Icon name="trash" /></button>
        </div>)}
        <button type="button" className="btn" disabled={lines.length >= 50} onClick={() => setLines(items => [...items, makeLine(items.at(-1)!.id + 1)])}>
          <Icon name="plus" size={17} /> Add line item</button>
        <div className="invoice-total"><span>Total due</span>
          {total === null ? <small>Complete all line items to see the total.</small> : <strong>{money(total, clinic.currency)}</strong>}</div>
        <label className="method">Payment method<select value={method} onChange={e => setMethod(e.target.value as keyof typeof methods)}>
          {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
          <small>Record a payment already received. This demo does not process cards.</small></label>
      </fieldset>
      <Alert error={error} /><div className="detail-actions"><button className="btn primary" disabled={busy || total === null || total <= 0}>
        <Icon name="check" /> {busy ? 'Recording…' : 'Record payment'}</button></div>
    </form>
  </section>;
}
