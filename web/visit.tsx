import { useEffect, useState } from 'react';
import { amount, paymentMethods, variance, type Charge, type Estimate, type PaymentMethod } from '../shared/billing.js';
import { vitalsFields, type VitalKey, type Vitals } from '../shared/clinical.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { isWeightWarning, parseWeight, weightDeviation, weightError } from '../shared/weight.js';
import { api, can, errorText, formatDay, formatTime, methods, money, positiveMinor } from './api.js';
import type { Appointment, AuthUser, Clinic, ClinicBranding, Note, Receipt } from './api.js';
import { ChargeEditor } from './billing.js';
import { useConfirmPatient, usePatientWorkspace } from './patient-context.js';
import { Alert, Dialog, Icon, PatientBanner, formValues, type WeightReading } from './ui.js';
import { readDraft, useNavigationWarning, writeDraft } from './drafts.js';

const soap = [
  ['subjective', 'Subjective', 'Owner’s concerns and history'],
  ['objective', 'Objective', 'Physical exam findings and observations'],
  ['assessment', 'Assessment', 'Clinical impression and working diagnosis'],
  ['plan', 'Plan', 'Treatment, follow-up and instructions'],
] as const;
const blank: Note = { version: 0, subjective: '', objective: '', assessment: '', plan: '', weight_kg: null, signed_at: null };

export function VisitScreen({ id, clinic, user, branding, mode, revision, onChange }: {
  id: string; clinic: Clinic; user: AuthUser; branding?: ClinicBranding; mode: 'visit' | 'checkout'; revision: number; onChange: () => void;
}) {
  const [appointment, setAppointment] = useState<Appointment>();
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(0);
  const [identityRevision, refreshIdentity] = useState(0);
  const checkoutRevision = mode === 'checkout' ? revision : 0;
  useEffect(() => {
    if (mode !== 'checkout') return;
    const focus = () => setFocused(value => value + 1);
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [mode]);
  useEffect(() => {
    let current = true;
    api<Appointment>('appointments/' + id, 'GET', undefined, { passive: true }).then(a => { if (current) setAppointment(a); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id, checkoutRevision, focused]);
  return <>
    <a className="back-link" href="#board"><Icon name="back" size={17} /> Back to status board</a>
    <header className="page-head"><div><div className="eyebrow">{mode === 'visit' ? 'CLINICAL RECORD' : 'BILLING'}</div>
      <h1>{mode === 'visit' ? 'Visit notes' : 'Checkout'}</h1>
      <p>{mode === 'visit' ? 'Document the clinical encounter using a SOAP note.' : 'Review visit charges and record a payment.'}</p></div></header>
    <Alert error={error} />
    {!appointment && !error && <p role="status">Loading visit…</p>}
    {appointment && <>
      <PatientBanner id={appointment.patient_id} name={appointment.patient} species={appointment.species} status={appointment.status}
        revision={identityRevision + checkoutRevision + focused} chartLink={can(user, 'clinical.read')}
        showDetails={can(user, 'clients.read') && (user.role !== 'accounting' || patientRegistryPermissions.some(permission => can(user, permission)))} />
      {mode === 'visit' ? <div className="billing-stack"><Notes appointment={appointment} user={user} onSave={() => refreshIdentity(value => value + 1)} />
        {can(user, 'charges.write') && <VisitCharges appointment={appointment} clinic={clinic} user={user} revision={revision} />}</div>
        : <Checkout appointment={appointment} clinic={clinic} user={user} branding={branding}
          revision={checkoutRevision + focused} onPaid={() => {
          setAppointment({ ...appointment, status: 'checked_out' }); onChange();
        }} />}
    </>}
  </>;
}

function Notes({ appointment, user, onSave }: { appointment: Appointment; user: AuthUser; onSave: () => void }) {
  const [note, setNote] = useState<Note>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState('');
  const [dirty, setDirty] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [conflict, setConflict] = useState('');
  const [previousWeight, setPreviousWeight] = useState<WeightReading | null>(null);
  const canWrite = can(user, 'clinical.write');
  const canSign = can(user, 'clinical.sign');
  const { recentlySwitched } = usePatientWorkspace();
  const path = 'appointments/' + appointment.id + '/visit';
  const draftKey = 'ovc:soap:' + user.id + ':' + appointment.id;
  useNavigationWarning(dirty, storageError
    ? 'Your SOAP edits could not be kept in this tab. Leave and lose them?'
    : 'Your SOAP edits are not saved to the visit record. Leave and keep them in this tab?');
  useEffect(() => {
    let current = true;
    const local = canWrite ? readDraft<Note>(draftKey) : null;
    if (local) { setNote(local); setDirty(true); }
    api<{ note: Note | null; previous_weight?: WeightReading }>(path).then(row => {
      if (!current) return;
      setPreviousWeight(row.previous_weight ?? null);
      const saved = row.note ?? blank;
      if (!local) setNote(saved);
      else if (saved.version !== local.version || saved.signed_at) {
        setConflict('The server note has changed. Your local text is preserved below. Copy it before opening the saved version.');
      }
    })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path, draftKey, canWrite]);
  function edit(next: Note) {
    if (!canWrite) return;
    setMessage(''); setNote(next); setDirty(true);
    setStorageError(!writeDraft(draftKey, next));
  }
  async function save(sign: boolean) {
    if (!note || conflict || !canWrite) return;
    const weight = note.weight_kg?.trim();
    if (weight && parseWeight(weight) === null) { setError(weightError); setConfirm(false); return; }
    setMessage(''); setError(''); setBusy(true);
    try {
      setNote(await api<Note>(path + '/note', 'PUT', { ...note, sign, weight_kg: weight || null }));
      writeDraft(draftKey);
      setDirty(false); setStorageError(false);
      setMessage(sign ? 'Note signed and locked.' : 'Draft saved.');
      onSave();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); setConfirm(false); }
  }
  if (!note) return error ? <Alert error={error} /> : <p role="status">Loading note…</p>;
  const locked = Boolean(note.signed_at) || !canWrite;
  const weight = note.weight_kg ? parseWeight(note.weight_kg) : null;
  const priorKg = previousWeight ? Number(previousWeight.weight_kg) : null;
  const warn = weight !== null && priorKg !== null && isWeightWarning(weight, priorKg);
  function editVital(key: keyof Vitals, value: string) {
    const vitals = { ...note!.vitals };
    if (!value) delete vitals[key];
    else if (key === 'mucous_membranes') vitals.mucous_membranes = value;
    else vitals[key] = Number(value);
    edit({ ...note!, vitals });
  }
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>SOAP note</h2><p>Clinical observations, assessment and plan</p></div>
      <span className={'note-state' + (note.signed_at ? ' signed' : '')}>{note.signed_at ? 'Signed · locked' : note.version ? 'Draft' : 'New draft'}</span></div>
    <form className="detail-form" onSubmit={e => { e.preventDefault(); void save(false); }}>
      {!canWrite && <p className="reconnecting" role="status">Read-only view. Your role can review clinical notes but cannot edit them.</p>}
      {canWrite && !canSign && !note.signed_at && <p className="reconnecting" role="status">You can save drafts and vitals. Only veterinarians or admins can sign and lock SOAP notes.</p>}
      <fieldset className="visit-vitals"><legend>Vitals</legend>
        <div className="billing-fields">
          <label>Weight (kg)<input type="text" inputMode="decimal" maxLength={12}
            value={note.weight_kg ?? ''} readOnly={locked || busy} className={warn ? 'weight-warning' : undefined}
            aria-describedby={warn ? 'weight-deviation' : undefined}
            onChange={e => edit({ ...note, weight_kg: e.target.value || null })} /></label>
          {(Object.keys(vitalsFields) as VitalKey[]).map(key => {
            const { label, min, max, step } = vitalsFields[key];
            return <label key={key}>{label}<input type="number" min={min} max={max} step={step}
              value={note.vitals?.[key] ?? ''} readOnly={locked || busy} onChange={e => editVital(key, e.target.value)} /></label>;
          })}
          <label>Mucous membranes<input maxLength={100} value={note.vitals?.mucous_membranes ?? ''} readOnly={locked || busy}
            onChange={e => editVital('mucous_membranes', e.target.value)} /></label>
        </div>
        {warn && previousWeight && <p className="reconnecting" id="weight-deviation" role="alert">
          Weight changed by {weightDeviation(weight, priorKg).toFixed(1)}% from {priorKg} kg on {formatDay(previousWeight.date)}. Verify the weight and units.
        </p>}
      </fieldset>
      <div className="soap-grid">{soap.map(([key, label, hint]) => <label key={key}>{label}<small>{hint}</small>
        <textarea rows={4} maxLength={12000} value={note[key]} readOnly={locked || busy}
          onChange={e => edit({ ...note, [key]: e.target.value })} /></label>)}</div>
      <Alert error={conflict || error} />{message && <p className="success" role="status">{message}</p>}
      {dirty && !conflict && <p className="reconnecting" role="status">{storageError
        ? 'Unsaved edits could not be kept in this tab. Save before leaving.'
        : 'Unsaved edits are kept in this tab. Save draft to add them to the visit record.'}</p>}
      {conflict && <button className="btn" type="button" onClick={() => {
        if (window.confirm('Discard the local draft and reopen the saved note?')) { writeDraft(draftKey); location.reload(); }
      }}>Open saved note</button>}
      {!note.signed_at && canWrite && <div className="detail-actions"><button className="btn" disabled={busy || Boolean(conflict)}>Save draft</button>
        {canSign && <button className="btn primary" type="button" disabled={busy || Boolean(conflict) || !soap.some(([key]) => note[key].trim())}
          onClick={e => { if (e.currentTarget.form?.reportValidity()) setConfirm(true); }}><Icon name="check" /> Sign note</button>}</div>}
    </form>
    {confirm && <Dialog title={'Sign ' + appointment.patient + '’s note?'}
      hint={(recentlySwitched(appointment.patient_id) ? 'You switched patients within the last 60 seconds. Confirm this is the correct patient. ' : '')
        + 'Signing locks the note against further changes.'}
      onClose={() => { if (!busy) setConfirm(false); }}><div className="dialog-actions">
        <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Keep draft</button>
        <button className="btn primary" disabled={busy} onClick={() => save(true)}>Sign and lock</button>
      </div></Dialog>}
  </section>;
}

type Line = { id: number; description: string; quantity: string; price: string; reason: string };
const makeLine = (id: number): Line => ({ id, description: '', quantity: '1', price: '', reason: '' });
type DraftCharges = { charges: Charge[]; approved: Estimate | null; tax_exempt: boolean };
const emptyCharges: DraftCharges = { charges: [], approved: null, tax_exempt: false };

function useCharges(id: string, revision: number) {
  const [draft, setDraft] = useState<DraftCharges>();
  const [error, setError] = useState('');
  const [changes, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    api<DraftCharges>('appointments/' + id + '/charges', 'GET', undefined, { passive: true }).then(next => {
      if (current) { setDraft(next); setError(''); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id, changes, revision]);
  return { draft, error, refresh: () => { setDraft(undefined); refresh(n => n + 1); } };
}

function VisitCharges({ appointment, clinic, user, revision }: {
  appointment: Appointment; clinic: Clinic; user: AuthUser; revision: number;
}) {
  const { draft, error, refresh } = useCharges(appointment.id, revision);
  return <><Alert error={error} />{draft && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...draft} onChange={refresh} />}</>;
}
function minor(value: string) {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return result <= 10000000 ? result : null;
}

type Tender = { id: number; method: PaymentMethod; amount: string; payer: string; reference: string };
type CheckoutStatus = { receipt: Receipt | null; note_signed: boolean; tax_exempt: boolean; available_credit_minor: string; estimate_version?: number | null };
const nextTender = (rows: Tender[], method: PaymentMethod = 'cash', amount = '') =>
  [...rows, { id: (rows.at(-1)?.id ?? 0) + 1, method, amount, payer: '', reference: '' }];

function MethodOptions() {
  return <>{paymentMethods.map(method => <option key={method} value={method}>{methods[method]}</option>)}</>;
}

function Checkout({ appointment, clinic, user, branding, revision, onPaid }: {
  appointment: Appointment; clinic: Clinic; user: AuthUser; branding?: ClinicBranding; revision: number; onPaid: () => void;
}) {
  const canWrite = can(user, 'billing.write');
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  const canOverride = can(user, 'billing.override');
  const { draft: recorded, error: chargeError, refresh } = useCharges(appointment.id, revision);
  const { charges, approved } = recorded ?? emptyCharges;
  const draftKey = 'ovc:invoice:' + user.id + ':' + appointment.id;
  const [draft, setDraft] = useState(() => readDraft<{ lines: Line[]; method: keyof typeof methods }>(draftKey)
    ?? { lines: [], method: 'cash' as const });
  const lines = canOverride ? draft.lines : [];
  const { method } = draft;
  const [receipt, setReceipt] = useState<Receipt | null>();
  const [payments, setPayments] = useState<Tender[] | null>(null);
  const [availableCredit, setAvailableCredit] = useState(0);
  const [taxExempt, setTaxExempt] = useState(false);
  const [noteSigned, setNoteSigned] = useState(false);
  const [estimateVersion, setEstimateVersion] = useState<number | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [acceptedReview, setAcceptedReview] = useState('');
  const path = 'appointments/' + appointment.id + '/checkout';
  useNavigationWarning(storageError && !receipt, 'Your invoice lines could not be kept in this tab. Leave and lose them?');
  useEffect(() => {
    if (busy) return;
    let current = true;
    api<CheckoutStatus>(path + '?include=account', 'GET', undefined, { passive: true }).then(result => {
      if (!current) return;
      setReceipt(result.receipt); setNoteSigned(result.note_signed);
      setTaxExempt(result.tax_exempt); setAvailableCredit(Number(result.available_credit_minor));
      setEstimateVersion(result.estimate_version ?? null);
      if (result.receipt) writeDraft(draftKey);
    })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path, draftKey, revision, busy]);
  function updateDraft(next: typeof draft) {
    setDraft(next);
    setStorageError(!writeDraft(draftKey, next));
  }
  function setLines(next: Line[]) { updateDraft({ ...draft, lines: next }); }
  function update(index: number, key: 'description' | 'quantity' | 'price' | 'reason', value: string) {
    setLines(lines.map((line, i) => i === index ? { ...line, [key]: value } : line));
  }
  const invoiceLines = lines.flatMap(line => {
    const description = line.description.trim();
    const quantity = Number(line.quantity);
    const unit_price_minor = minor(line.price);
    const override_reason = line.reason?.trim();
    return description && override_reason && Number.isInteger(quantity) && quantity >= 1 && quantity <= 999 && unit_price_minor !== null
      ? [{ description, quantity, unit_price_minor, override_reason }] : [];
  });
  const customTotal = invoiceLines.reduce((sum, line) => sum + line.quantity * line.unit_price_minor, 0);
  const review = approved ? variance(approved, charges, invoiceLines, taxExempt) : null;
  const reviewKey = JSON.stringify([approved?.version, charges.map(row => row.id), invoiceLines, taxExempt]);
  const currentEstimateVersion = can(user, 'estimate.read') ? approved?.version ?? null : estimateVersion;
  const stale = charges.some(row => row.estimate_version !== null && row.estimate_version !== currentEstimateVersion);
  const total = recorded && invoiceLines.length === lines.length
    ? charges.reduce((sum, row) => sum + amount(row.price, row.quantity, { taxExempt }).total_minor, customTotal) : null;
  const intended = payments?.flatMap(row => {
    const amount_minor = positiveMinor(row.amount);
    return amount_minor === null ? [] : [{ method: row.method, amount_minor, payer_name: row.payer || undefined,
      processor_ref: row.reference || undefined }];
  }) ?? (total ? [{ method, amount_minor: total }] : []);
  const batch = total === 0 ? [] : intended;
  const totalPayment = batch.reduce((sum, row) => sum + row.amount_minor, 0);
  const usedCredit = batch.reduce((sum, row) => sum + (row.method === 'account_credit' ? row.amount_minor : 0), 0);
  const remaining = Math.max(0, (total ?? 0) - (payments ? totalPayment : 0));
  const applicable = Math.min(remaining, Math.max(0, availableCredit - (payments ? usedCredit : 0)));
  const paymentError = total === null || total === 0 ? '' : totalPayment > total ? 'Payments cannot exceed the invoice balance due.'
    : usedCredit > availableCredit ? 'The selected payments exceed available account credit.' : '';
  const blocked = total === null || charges.length + lines.length === 0 || stale || !!chargeError || charges.length + lines.length > 50
    || (!!review?.overage && acceptedReview !== reviewKey) || Boolean(paymentError)
    || (total !== 0 && payments !== null && intended.length !== payments.length);
  async function pay(acknowledgeUnsigned = false) {
    if (blocked || !canWrite) return;
    if (!noteSigned && !acknowledgeUnsigned) { setConfirm(true); return; }
    if (!confirmPatient(total === 0 ? 'close the invoice' : 'record payment')) return;
    setBusy(true); setError('');
    try {
      setReceipt(await api<Receipt>(path, 'POST', {
        version: appointment.version, payments: batch, expected_total_minor: total,
        lines: invoiceLines, acknowledge_unsigned: acknowledgeUnsigned,
        charge_ids: charges.map(row => row.id), estimate_version: currentEstimateVersion,
        acknowledge_variance: acceptedReview === reviewKey,
      }));
      writeDraft(draftKey);
      onPaid();
    } catch (e) { setError(errorText(e)); refresh(); } finally { setBusy(false); setConfirm(false); }
  }
  if (receipt === undefined) return error ? <Alert error={error} /> : <p role="status">Loading invoice…</p>;
  const recordedAt = receipt?.recorded_at ?? receipt?.posted_at;
  if (receipt && recordedAt) return <section className="panel detail-panel">
    <div className="panel-head">
      <div className="receipt-brand">
        {branding?.logo_data_url && <img className="receipt-logo" src={branding.logo_data_url} alt="" />}
        <div>
          <div className="eyebrow" style={{ marginBottom: 4 }}>{branding?.clinic_name ?? clinic.name}</div>
          <h2>Invoice #{receipt.invoice_number}</h2>
          {receipt.tax_exempt && <p>Client tax exemption applied</p>}
          <p><time dateTime={recordedAt}>{formatDay(recordedAt, clinic.time_zone)} at {formatTime(recordedAt, clinic)}</time></p>
        </div>
      </div>
      <span className="note-state">{receipt.voided_at ? 'Voided' : Number(receipt.balance_due_minor) ? 'Balance due' : 'Paid'}</span></div>
    {receipt.voided_at && <div className="detail-form"><Alert error={'Invoice voided: ' + receipt.void_reason} /></div>}
    <div className="table-scroll"><table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead>
      <tbody>{receipt.lines.map(line => <tr key={line.position}><td>{line.description}
        {line.price_snapshot && <small className="price-source">{line.price_snapshot.code} · {line.price_snapshot.level.replaceAll('_', ' ')} · {line.price_snapshot.effective_on}</small>}
        {line.override_reason && <small className="price-source">Override: {line.override_reason}</small>}</td><td>{line.quantity}</td>
        <td>{money(line.unit_price_minor, receipt.currency)}</td><td>{money(line.total_minor, receipt.currency)}
          <small className="price-source">Fee {money(line.fee_minor, receipt.currency)} · Discount {money(line.discount_minor, receipt.currency)} · Tax {money(line.tax_minor, receipt.currency)}
            {receipt.tax_exempt ? ' (client exempt)' : line.price_snapshot?.tax_category === 'medical_exempt' ? ' (medical exempt)' : ''}</small>
        </td></tr>)}</tbody></table></div>
    <div className="invoice-total"><span>Invoice total</span><strong>{money(receipt.total_minor, receipt.currency)}</strong></div>
    <ReceiptLedger receipt={receipt} user={user} availableCredit={availableCredit} refresh={async () => {
      const result = await api<CheckoutStatus>(path + '?include=account');
      setReceipt(result.receipt);
      setAvailableCredit(Number(result.available_credit_minor));
    }} />
  </section>;
  if (!canWrite) {
    return <div className="billing-stack"><p className="reconnecting" role="status">Read-only payment view. Only receptionists, practice managers, or admins can create invoices and record payments.</p>
      <Alert error={chargeError} />{recorded && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...recorded} onChange={refresh} />}</div>;
  }
  if (appointment.status !== 'ready_for_checkout') {
    return <Alert error="Move this patient to Ready for checkout on the status board before recording payment." />;
  }
  return <div className="billing-stack"><Alert error={chargeError} />
    {recorded && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...recorded} onChange={refresh} />}
    <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Visit invoice</h2><p>Add the services or products provided during this visit.</p></div></div>
    <form className="detail-form" onSubmit={e => { e.preventDefault(); void pay(); }}>
      <fieldset disabled={busy} className="invoice-fields">
        {lines.map((line, i) => <div className="estimate-fields" key={line.id}>
          <label>Description<input aria-label={'Description ' + (i + 1)} value={line.description} placeholder="e.g. Wellness exam" maxLength={160} required
            onChange={e => update(i, 'description', e.target.value)} /></label>
          <label>Quantity<input aria-label={'Quantity ' + (i + 1)} type="number" min="1" max="999" step="1" value={line.quantity} required
            onChange={e => update(i, 'quantity', e.target.value)} /></label>
          <label>Unit price ({clinic.currency})<input aria-label={'Unit price ' + (i + 1)} inputMode="decimal" pattern="[0-9]{1,6}(\.[0-9]{1,2})?"
            title="Enter a price from 0 to 100,000.00" value={line.price} placeholder="0.00" required onChange={e => update(i, 'price', e.target.value)} /></label>
          <label>Override reason<input value={line.reason ?? ''} maxLength={160} required onChange={e => update(i, 'reason', e.target.value)} /></label>
          <button type="button" className="btn icon-btn" aria-label={'Remove line ' + (i + 1)}
            onClick={() => setLines(lines.filter(item => item.id !== line.id))}><Icon name="trash" /></button>
        </div>)}
        {canOverride && <button type="button" className="btn" disabled={lines.length + charges.length >= 50}
          onClick={() => setLines([...lines, makeLine((lines.at(-1)?.id ?? 0) + 1)])}>
          <Icon name="plus" size={17} /> Add custom line</button>}
        {stale && <Alert error="Exclude lines from a superseded or expired estimate before recording payment." />}
        {review && <div className="variance-review">
          <h3>Variance from approved estimate v{approved?.version}</h3>
          <p>Approved {money(review.low, clinic.currency)} – {money(review.high, clinic.currency)} · Actual {money(review.actual, clinic.currency)}</p>
          <div className="table-scroll"><table><thead><tr><th>Code</th><th>Approved quantity</th><th>Actual quantity</th><th>Approved amount</th><th>Actual amount</th></tr></thead>
            <tbody>{review.items.map(row => <tr key={row.code}><td>{row.code}</td><td>{row.low_quantity}–{row.high_quantity}</td><td>{row.quantity}</td>
              <td>{money(row.low, clinic.currency)} – {money(row.high, clinic.currency)}</td><td>{money(row.actual, clinic.currency)}</td></tr>)}</tbody></table></div>
          {review.custom_count > 0 && <p>Unquoted custom charges: {money(review.custom_total, clinic.currency)}</p>}
          {review.overage && <label className="billing-check"><input type="checkbox" checked={acceptedReview === reviewKey}
            onChange={e => setAcceptedReview(e.target.checked ? reviewKey : '')} /> I reviewed the overage or unquoted charges.</label>}
        </div>}
        <div className="invoice-total"><span>Total due</span>
          {total === null ? <small>Complete all line items to see the total.</small> : <strong>{money(total, clinic.currency)}</strong>}</div>
        {total !== 0 && <div className="billing-stack">
          <h3>Payments</h3>
          <p className="muted">Record payments received outside OpenVetClinic. Enter processor references only, never card numbers.</p>
          {payments === null ? <label className="method">Payment method<select value={method} onChange={e => updateDraft({ ...draft, method: e.target.value as PaymentMethod })}>
            <MethodOptions /></select></label> : payments.map((row, i) => {
            const updatePayment = (patch: Partial<Tender>) => setPayments(payments.map(item => item.id === row.id ? { ...item, ...patch } : item));
            return <div className="billing-fields" key={row.id}>
              <label>Method<select aria-label={'Payment method ' + (i + 1)} value={row.method} onChange={e => updatePayment({ method: e.target.value as PaymentMethod })}><MethodOptions /></select></label>
              <label>Amount ({clinic.currency})<input aria-label={'Payment amount ' + (i + 1)} inputMode="decimal" value={row.amount} required
                onChange={e => updatePayment({ amount: e.target.value })} /></label>
              <label>Payer name (optional)<input aria-label={'Payer name ' + (i + 1)} maxLength={120} value={row.payer} onChange={e => updatePayment({ payer: e.target.value })} /></label>
              <label>Processor reference (optional)<input aria-label={'Processor reference ' + (i + 1)} value={row.reference} onChange={e => updatePayment({ reference: e.target.value })} /></label>
              <button type="button" className="btn icon-btn" aria-label={'Remove payment ' + (i + 1)} onClick={() => setPayments(payments.filter(item => item.id !== row.id))}><Icon name="trash" /></button>
            </div>;
          })}
          <div className="billing-inline">
            {payments === null ? <button type="button" className="btn" onClick={() => setPayments(nextTender([], method))}>Split or partial payment</button> :
              <button type="button" className="btn" disabled={payments.length >= 50} onClick={() => setPayments(nextTender(payments))}>Add payment</button>}
            <button type="button" className="btn" disabled={applicable <= 0 || (payments?.length ?? 0) >= 50}
              onClick={() => setPayments(nextTender(payments ?? [], 'account_credit', (applicable / 100).toFixed(2)))}>Apply credit</button>
            <span>Available credit: <strong>{money(availableCredit, clinic.currency)}</strong></span>
          </div>
          {payments !== null && !payments.length && <p className="muted">No payment entered. The invoice will be posted with its full balance due.</p>}
          {total !== null && <p>Remaining balance after payments: <strong>{money(Math.max(0, total - totalPayment), clinic.currency)}</strong></p>}
          <Alert error={paymentError} />
        </div>}
      </fieldset>
      {!noteSigned && <p className="reconnecting">The SOAP note is unsigned. You can sign it in <a href={'#visit/' + appointment.id}>Visit notes</a> before checkout.</p>}
      {storageError && <p className="reconnecting" role="status">Invoice edits could not be kept in this tab. Do not leave before recording payment.</p>}
      <Alert error={error} /><div className="detail-actions"><button className="btn primary" disabled={busy || blocked}>
        <Icon name="check" /> {busy ? 'Recording…' : total === 0 ? 'Close without payment' : totalPayment ? 'Record payment' : 'Post invoice'}</button></div>
    </form>
    {confirm && <Dialog title={'Check out ' + appointment.patient + ' without a signed note?'}
      hint={!totalPayment ? 'The SOAP note is unsigned. Continue only if you intend to post the invoice without signing the note.'
        : 'The SOAP note is unsigned. Continue only if you intend to record payment without signing the note.'}
      onClose={() => { if (!busy) setConfirm(false); }}>
      <div className="dialog-actions"><button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Review checkout</button>
        <button className="btn primary" disabled={busy} onClick={() => pay(true)}>{!totalPayment ? 'Post invoice anyway' : 'Record payment anyway'}</button></div>
    </Dialog>}
  </section></div>;
}

const receiptActions = { payments: 'Record additional payment', refunds: 'Issue refund', 'credit-notes': 'Issue credit note', void: 'Void invoice' };
type ReceiptAction = keyof typeof receiptActions;

function ReceiptLedger({ receipt, user, availableCredit, refresh }: {
  receipt: Receipt; user: AuthUser; availableCredit: number; refresh: () => Promise<void>;
}) {
  const [action, setAction] = useState<ReceiptAction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const due = Number(receipt.balance_due_minor);
  const netPaid = Number(receipt.paid_minor) - Number(receipt.refunded_minor) - Number(receipt.credit_minor);
  const amount = (value: string | number) => money(value, receipt.currency);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    const fields = formValues(event);
    const amount_minor = action === 'void' ? null : positiveMinor(fields.amount);
    if (action !== 'void' && amount_minor === null) { setError('Enter a positive amount with up to two decimal places.'); return; }
    if (action === undefined) return;
    const payment = { amount_minor, method: fields.method, processor_ref: fields.reference || undefined };
    const body = action === 'payments' ? { payments: [{ ...payment, payer_name: fields.payer || undefined }] }
      : action === 'refunds' ? { ...payment, reason: fields.reason, payment_id: fields.payment_id || undefined }
      : action === 'credit-notes' ? { amount_minor, reason: fields.reason } : { reason: fields.reason };
    setBusy(true); setError('');
    try {
      await api('invoices/' + receipt.invoice_id + '/' + action, 'POST', body);
      setAction(undefined);
      setNotice(({ payments: 'Payment recorded.', refunds: 'Refund recorded.', 'credit-notes': 'Credit note issued.', void: 'Invoice voided.' })[action]);
      await refresh();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function open(next: ReceiptAction) { setError(''); setNotice(''); setAction(next); }
  return <div className="detail-form billing-stack">
    <h3>Payments &amp; corrections</h3>
    {notice && <p className="reconnecting" role="status">{notice}</p>}
    {!action && <Alert error={error} />}
    <div className="table-scroll"><table><thead><tr><th>Entry</th><th>Amount</th><th>Details</th></tr></thead><tbody>
      {receipt.payments.map(row => <tr key={row.id}><td>Payment · {methods[row.method]}</td><td>{amount(row.amount_minor)}</td>
        <td>{[row.payer_name, row.processor_ref].filter(Boolean).join(' · ') || '—'}</td></tr>)}
      {receipt.refunds.map(row => <tr key={row.id}><td>Refund · {methods[row.method]}</td><td>{amount(row.amount_minor)}</td>
        <td>{row.reason}{row.processor_ref && ' · ' + row.processor_ref}<small className="price-source">Tax: {amount(row.tax_minor)}</small></td></tr>)}
      {receipt.credit_notes.map(row => <tr key={row.id}><td>Credit note</td><td>{amount(row.amount_minor)}</td>
        <td>{row.reason}<small className="price-source">Tax: {amount(row.tax_minor)} · Account credit: {amount(row.credit_minor)}</small></td></tr>)}
      {!receipt.payments.length && !receipt.refunds.length && !receipt.credit_notes.length && <tr><td colSpan={3}>No payment entries recorded.</td></tr>}
    </tbody></table></div>
    <div className="invoice-total"><span>Balance due</span><strong>{amount(due)}</strong></div>
    {!receipt.voided_at && <div className="billing-inline">
      {can(user, 'billing.write') && due > 0 && <button className="btn primary" onClick={() => open('payments')}>{receiptActions.payments}</button>}
      {can(user, 'billing.refund') && <>
        <button className="btn" disabled={netPaid <= 0} onClick={() => open('refunds')}>{receiptActions.refunds}</button>
        <button className="btn" disabled={Number(receipt.total_minor) <= receipt.credit_notes.reduce((sum, row) => sum + Number(row.amount_minor), 0)}
          onClick={() => open('credit-notes')}>{receiptActions['credit-notes']}</button>
        <button className="btn" onClick={() => open('void')}>{receiptActions.void}</button>
      </>}
    </div>}
    {action && <Dialog title={receiptActions[action]} onClose={() => { if (!busy) setAction(undefined); }}
      hint={action === 'payments' ? 'Available account credit: ' + amount(availableCredit) : action === 'refunds'
        ? 'Record an external refund or return the amount as clinic account credit. Available to refund: ' + amount(netPaid)
        : action === 'credit-notes' ? 'Reduces the balance due first. Any remaining amount becomes client account credit.'
        : 'Refund any remaining payments before voiding. Posted records are retained.'}>
      <form onSubmit={submit} className="billing-stack">
        <fieldset disabled={busy} className="billing-fields">
          {action !== 'void' && <label>Amount ({receipt.currency})<input name="amount" inputMode="decimal" placeholder="0.00" required /></label>}
          {(action === 'refunds' || action === 'payments') && <>
            <label>{action === 'refunds' ? 'Refund method' : 'Payment method'}<select name="method"><MethodOptions /></select></label>
            <label>Processor reference (optional)<input name="reference" placeholder="Token only; no card data" /></label>
          </>}
          {action === 'payments' ? <label>Payer name (optional)<input name="payer" maxLength={120} /></label> :
            <label>Reason<input name="reason" maxLength={500} required /></label>}
          {action === 'refunds' && <label>Original payment (optional)<select name="payment_id">
            <option value="">No specific payment</option>
            {receipt.payments.map(row => <option key={row.id} value={row.id}>{methods[row.method]} · {amount(row.amount_minor)}{row.payer_name && ' · ' + row.payer_name}</option>)}
          </select></label>}
        </fieldset>
        <Alert error={error} />
        <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={() => setAction(undefined)}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : receiptActions[action]}</button></div>
      </form>
    </Dialog>}
  </div>;
}
