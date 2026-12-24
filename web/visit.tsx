import { useEffect, useRef, useState } from 'react';
import { amount, paymentMethods, variance, type Charge, type ChargeReconciliation, type ClinicalOrder, type Estimate, type PaymentMethod } from '../shared/billing.js';
import type { ClinicalBillingOptions } from '../shared/dental-anesthesia.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { wellnessRedemptions, type WellnessContext } from '../shared/wellness.js';
import { api, can, errorText, methods, money, positiveMinor, formatDate, formatDateTime } from './api.js';
import type { Appointment, AuthUser, Clinic, ClinicBranding, Receipt } from './api.js';
import { ClinicalAttachments } from './attachments.js';
import { ChargeEditor, MissedChargeCheck, OrderExportLinks, ProviderOptions } from './billing.js';
import { TaskWorkspace, VisitDocuments } from './clinical-tools.js';
import { CommunicationLog, IntakeAction, SubmittedIntake } from './communications.js';
import { AnesthesiaWorkspace, DentalWorkspace } from './dental-anesthesia.js';
import { InvoiceInsurance } from './insurance.js';
import { useConfirmPatient } from './patient-context.js';
import { SoapNote } from './soap-note.js';
import { TextToPayLinkDialog } from './text-to-pay.js';
import { ThermalPrint } from './thermal-print.js';
import { VisitActions } from './visit-actions.js';
import { Alert, Dialog, Icon, PatientBanner, formValues } from './ui.js';
import { invoiceDraftKey, readDraft, useNavigationWarning, writeDraft } from './drafts.js';
import { useOfferUndo } from './undo.js';

const visitSections = [['notes', 'SOAP note'], ['consent', 'Consent forms'], ['discharge', 'Discharge instructions'],
  ['dental', 'Dental chart'], ['anesthesia', 'Anesthesia'], ['tasks', 'Staff tasks'], ['attachments', 'Attachments'],
  ['communications', 'Communications & intake']] as const;
type VisitSection = typeof visitSections[number][0];

export function VisitScreen({ id, clinic, user, branding, mode, revision, onChange, initialSection }: {
  id: string; clinic: Clinic; user: AuthUser; branding?: ClinicBranding; mode: 'visit' | 'checkout'; revision: number; onChange: () => void;
  initialSection?: string;
}) {
  const [appointment, setAppointment] = useState<Appointment>();
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(0);
  const [identityRevision, refreshIdentity] = useState(0);
  const [clinicalRevision, refreshClinical] = useState(0);
  const [actionRevision, refreshActions] = useState(0);
  const [actionReady, setActionReady] = useState(false);
  const [section, setSection] = useState<VisitSection>(() => visitSections.find(([key]) => key === initialSection &&
    (key !== 'tasks' || can(user, 'clinical.tasks')))?.[0] ?? 'notes');
  const [openedSections, setOpenedSections] = useState<ReadonlySet<VisitSection>>(() => new Set(['notes', section]));
  const openSection = (next: VisitSection) => {
    setOpenedSections(opened => opened.has(next) ? opened : new Set([...opened, next]));
    setSection(next);
  };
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
      <p>{mode === 'visit' ? 'Document the clinical encounter using a SOAP note.' : 'Review visit charges and record a payment.'}</p></div>
      {mode === 'visit' && appointment && can(user, 'appointments.book') && !['cancelled', 'no_show'].includes(appointment.status) &&
        <IntakeAction appointmentId={appointment.id} patient={appointment.patient} clinic={clinic} />}
    </header>
    <Alert error={error} />
    {!appointment && !error && <p role="status">Loading visit…</p>}
    {appointment && <>
      <PatientBanner id={appointment.patient_id} name={appointment.patient} species={appointment.species} status={appointment.status}
        revision={identityRevision + checkoutRevision + focused} chartLink={can(user, 'clinical.read')}
        showDetails={can(user, 'clients.read') && (user.role !== 'accounting' || patientRegistryPermissions.some(permission => can(user, permission)))} />
      {mode === 'visit' ? <>
        {appointment.has_visit && <nav className="chart-sections" aria-label="Visit sections">
          {visitSections
            .filter(([key]) => key !== 'tasks' || can(user, 'clinical.tasks')).map(([key, label]) =>
              <button key={key} type="button" className="btn" data-park-section={key} aria-current={section === key ? 'page' : undefined}
                onClick={() => openSection(key)}>{label}</button>)}
        </nav>}
        <div hidden={section !== 'notes'}>
          <div className="billing-stack"><SoapNote key={user.id} appointment={appointment} user={user} clinic={clinic}
            onSave={() => refreshIdentity(value => value + 1)} actionRevision={actionRevision} onActionReady={setActionReady} />
          {appointment.has_visit && <VisitActions appointment={appointment} user={user} ready={actionReady} onRecorded={() => {
            refreshActions(value => value + 1); refreshClinical(value => value + 1); refreshIdentity(value => value + 1); onChange();
          }} />}
          {appointment.has_visit && can(user, 'charges.write') && <VisitCharges appointment={appointment} clinic={clinic} user={user}
            revision={revision + clinicalRevision} />}</div>
        </div>
        {(['consent', 'discharge'] as const).map(kind => openedSections.has(kind) && <div key={kind} hidden={section !== kind}>
          <VisitDocuments kind={kind} appointmentId={appointment.id} patient={appointment.patient} clinic={clinic} user={user} />
        </div>)}
        {openedSections.has('tasks') && can(user, 'clinical.tasks') && <div hidden={section !== 'tasks'}>
          <TaskWorkspace appointmentId={appointment.id} today={clinic.today} user={user} onChange={onChange} />
        </div>}
        {section === 'attachments' && <ClinicalAttachments id={appointment.patient_id} patient={appointment.patient}
          appointmentId={appointment.id} clinic={clinic} user={user} />}
        {section === 'communications' && <div className="billing-stack">
          <CommunicationLog patientId={appointment.patient_id} appointmentId={appointment.id} clinic={clinic} user={user} />
          <SubmittedIntake patientId={appointment.patient_id} appointmentId={appointment.id} clinic={clinic} />
        </div>}
        {openedSections.has('dental') && <div hidden={section !== 'dental'}>
          <DentalWorkspace appointment={appointment} clinic={clinic} user={user} onChange={() => refreshClinical(value => value + 1)} />
        </div>}
        {openedSections.has('anesthesia') && <div hidden={section !== 'anesthesia'}>
          <AnesthesiaWorkspace appointment={appointment} clinic={clinic} user={user} onChange={() => refreshClinical(value => value + 1)} />
        </div>}
      </>
        : <Checkout appointment={appointment} clinic={clinic} user={user} branding={branding}
          revision={checkoutRevision + focused} onPaid={() => {
          setAppointment({ ...appointment, status: 'checked_out' }); onChange();
        }} />}
    </>}
  </>;
}

type Line = { id: number; description: string; quantity: string; price: string; reason: string; provider_id?: string };
const makeLine = (id: number): Line => ({ id, description: '', quantity: '1', price: '', reason: '' });
type DraftCharges = { charges: Charge[]; orders: ClinicalOrder[]; approved: Estimate | null; tax_exempt: boolean;
  providers: ClinicalBillingOptions['providers'] };
const emptyCharges: DraftCharges = { charges: [], orders: [], approved: null, tax_exempt: false, providers: [] };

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
  const [reconciliation, setReconciliation] = useState<ChargeReconciliation>();
  const [missedError, setMissedError] = useState('');
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    let current = true;
    api<ChargeReconciliation>('appointments/' + appointment.id + '/charge-reconciliation', 'GET', undefined, { passive: true }).then(result => {
      if (current) { setReconciliation(result); setMissedError(''); }
    }).catch(e => { if (current) setMissedError(errorText(e)); });
    return () => { current = false; };
  }, [appointment.id, changes, revision]);
  function reload() { setReconciliation(undefined); setChanges(value => value + 1); refresh(); }
  return <><Alert error={error || missedError} />
    {draft && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...draft} onChange={reload} />}
    {reconciliation && <MissedChargeCheck appointment={appointment} clinic={clinic} user={user} reconciliation={reconciliation} onChange={reload} />}</>;
}
function minor(value: string) {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return result <= 10000000 ? result : null;
}

type Tender = { id: number; method: PaymentMethod; amount: string; payer: string; reference: string };
type CheckoutStatus = ChargeReconciliation & { receipt: Receipt | null; note_signed: boolean; tax_exempt: boolean; available_credit_minor: string;
  estimate_version?: number | null; wellness: WellnessContext | null };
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
  const { charges, approved, providers } = recorded ?? emptyCharges;
  const draftKey = invoiceDraftKey(user.id, appointment.id);
  const [draft, setDraft] = useState(() => readDraft<{ lines: Line[]; method: keyof typeof methods; payments?: Tender[] | null }>(draftKey)
    ?? { lines: [], method: 'cash' as const });
  const draftRef = useRef(draft);
  const undoLine = useRef<() => void>(undefined);
  const offerUndo = useOfferUndo();
  const lines = canOverride ? draft.lines : [];
  const { method } = draft;
  const [receipt, setReceipt] = useState<Receipt | null>();
  const payments = draft.payments ?? null;
  const [availableCredit, setAvailableCredit] = useState(0);
  const [taxExempt, setTaxExempt] = useState(false);
  const [wellness, setWellness] = useState<WellnessContext | null>(null);
  const [acceptedWellness, setAcceptedWellness] = useState('');
  const [noteSigned, setNoteSigned] = useState(false);
  const [estimateVersion, setEstimateVersion] = useState<number | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [acceptedReview, setAcceptedReview] = useState('');
  const [reconciliation, setReconciliation] = useState<ChargeReconciliation>();
  const [missedRevision, setMissedRevision] = useState(0);
  const [acceptedMissed, setAcceptedMissed] = useState('');
  const path = 'appointments/' + appointment.id + '/checkout';
  useNavigationWarning(storageError && !receipt, 'Your checkout draft could not be kept in this tab. Leave and lose it?');
  useEffect(() => () => undoLine.current?.(), []);
  useEffect(() => { if (receipt || busy || !canOverride) undoLine.current?.(); }, [receipt, busy, canOverride]);
  useEffect(() => {
    if (busy) return;
    let current = true;
    api<CheckoutStatus>(path + '?include=account', 'GET', undefined, { passive: true }).then(result => {
      if (!current) return;
      setReceipt(result.receipt); setNoteSigned(result.note_signed);
      setReconciliation(result);
      setTaxExempt(result.tax_exempt); setAvailableCredit(Number(result.available_credit_minor));
      setWellness(result.wellness);
      setEstimateVersion(result.estimate_version ?? null);
      if (result.receipt) writeDraft(draftKey);
    })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path, draftKey, revision, missedRevision, busy]);
  function reloadCharges() {
    setReconciliation(undefined); setAcceptedMissed(''); setMissedRevision(value => value + 1); refresh();
  }
  function updateDraft(next: typeof draft) {
    draftRef.current = next;
    setDraft(next);
    setStorageError(!writeDraft(draftKey, next));
  }
  function setLines(next: Line[]) { updateDraft({ ...draft, lines: next }); }
  function setPayments(next: Tender[]) { updateDraft({ ...draft, payments: next }); }
  function removeLine(line: Line, index: number) {
    setLines(lines.filter(item => item.id !== line.id));
    undoLine.current = offerUndo({ label: 'Removed ' + (line.description.trim() || 'draft invoice line') + '.', run: () => {
      const current = draftRef.current;
      if (current.lines.length >= 50) throw new Error('The draft already has 50 lines.');
      const restored = current.lines.some(row => row.id === line.id)
        ? { ...line, id: Math.max(...current.lines.map(row => row.id)) + 1 } : line;
      const next = [...current.lines];
      next.splice(index, 0, restored);
      updateDraft({ ...current, lines: next });
    } });
  }
  function update(index: number, key: 'description' | 'quantity' | 'price' | 'reason' | 'provider_id', value: string) {
    setLines(lines.map((line, i) => i === index ? { ...line, [key]: value } : line));
  }
  const invoiceLines = lines.flatMap(line => {
    const description = line.description.trim();
    const quantity = Number(line.quantity);
    const unit_price_minor = minor(line.price);
    const override_reason = line.reason?.trim();
    return description && override_reason && Number.isInteger(quantity) && quantity >= 1 && quantity <= 999 && unit_price_minor !== null
      ? [{ description, quantity, unit_price_minor, override_reason, provider_id: line.provider_id || null }] : [];
  });
  const customTotal = invoiceLines.reduce((sum, line) => sum + line.quantity * line.unit_price_minor, 0);
  const review = approved ? variance(approved, charges, invoiceLines, taxExempt) : null;
  const reviewKey = JSON.stringify([approved?.version, charges.map(row => row.id), invoiceLines, taxExempt]);
  const currentEstimateVersion = can(user, 'estimate.read') ? approved?.version ?? null : estimateVersion;
  const stale = charges.some(row => row.estimate_version !== null && row.estimate_version !== currentEstimateVersion);
  const eligible = wellness ? wellnessRedemptions(wellness, charges, taxExempt) : [];
  const wellnessKey = JSON.stringify([wellness?.enrollment_id, eligible]);
  const applyWellness = Boolean(eligible.length && acceptedWellness === wellnessKey);
  const savings = eligible.reduce((sum, row) => sum + row.savings_minor, 0);
  const total = recorded && invoiceLines.length === lines.length
    ? charges.reduce((sum, row) => sum + amount(row.price, row.quantity, { taxExempt }).total_minor, customTotal)
      - (applyWellness ? savings : 0) : null;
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
  const missed = reconciliation?.missed_charges ?? [];
  const missedKey = JSON.stringify(missed.map(row => row.source_action));
  const blocked = total === null || charges.length + lines.length === 0 || stale || !!chargeError || !reconciliation
    || reconciliation.pending_orders.length > 0 || (missed.length > 0 && missedKey !== acceptedMissed)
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
        acknowledge_missed_charges: acceptedMissed === missedKey,
        wellness: wellness && applyWellness ? { enrollment_id: wellness.enrollment_id, redemptions: eligible } : undefined,
      }));
      writeDraft(draftKey);
      onPaid();
    } catch (e) { setError(errorText(e)); reloadCharges(); } finally { setBusy(false); setConfirm(false); }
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
          <p><time dateTime={recordedAt}>{formatDateTime(recordedAt, clinic)}</time></p>
        </div>
      </div>
      <span className="note-state">{receipt.voided_at ? 'Voided' : Number(receipt.balance_due_minor) ? 'Balance due' : 'Paid'}</span></div>
    <div className="detail-form"><OrderExportLinks appointment={appointment} />
      <ThermalReceipt {...{ receipt, recordedAt, appointment, clinic, branding }} />
    </div>
    {receipt.voided_at && <div className="detail-form"><Alert error={'Invoice voided: ' + receipt.void_reason} /></div>}
    <div className="table-scroll"><table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead>
      <tbody>{receipt.lines.map(line => <tr key={line.position}><td>{line.description}
        {line.provider_name && <small className="price-source">Provider: {line.provider_name}</small>}
        {line.price_snapshot && <small className="price-source">{line.price_snapshot.code} · {line.price_snapshot.level.replaceAll('_', ' ')} · {formatDate(line.price_snapshot.effective_on, clinic)}</small>}
        {!!line.wellness_quantity && <small className="price-source">Wellness benefit: {line.wellness_quantity} included · {money(line.wellness_savings_minor ?? 0, receipt.currency)} saved</small>}
        {line.override_reason && <small className="price-source">Override: {line.override_reason}</small>}</td><td>{line.quantity}</td>
        <td>{money(line.unit_price_minor, receipt.currency)}</td><td>{money(line.total_minor, receipt.currency)}
          <small className="price-source">Fee {money(line.fee_minor, receipt.currency)} · Discount {money(line.discount_minor, receipt.currency)} · Tax {money(line.tax_minor, receipt.currency)}
            {receipt.tax_exempt ? ' (client exempt)' : line.price_snapshot?.tax_category === 'medical_exempt' ? ' (medical exempt)' : ''}</small>
        </td></tr>)}</tbody></table></div>
    <div className="invoice-total"><span>Invoice total</span><strong>{money(receipt.total_minor, receipt.currency)}</strong></div>
    <ReceiptLedger receipt={receipt} user={user} clinic={clinic} patient={appointment.patient} availableCredit={availableCredit} refresh={async () => {
      const result = await api<CheckoutStatus>(path + '?include=account');
      setReceipt(result.receipt);
      setAvailableCredit(Number(result.available_credit_minor));
    }} />
    <InvoiceInsurance key={receipt.invoice_id} invoice={receipt.invoice_id} patientName={appointment.patient}
      user={user} voided={Boolean(receipt.voided_at)} />
  </section>;
  if (!canWrite) {
    return <div className="billing-stack"><p className="reconnecting" role="status">Read-only payment view. Only receptionists, practice managers, or admins can create invoices and record payments.</p>
      <Alert error={chargeError || error} />
      {recorded && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...recorded} onChange={reloadCharges} />}
      {reconciliation && <MissedChargeCheck appointment={appointment} clinic={clinic} user={user}
        reconciliation={reconciliation} onChange={reloadCharges} />}
    </div>;
  }
  if (appointment.status !== 'ready_for_checkout') {
    return <Alert error="Move this patient to Ready for checkout on the status board before recording payment." />;
  }
  return <div className="billing-stack"><Alert error={chargeError} />
    {recorded && <ChargeEditor appointment={appointment} clinic={clinic} user={user} {...recorded} onChange={reloadCharges} />}
    {reconciliation && <MissedChargeCheck appointment={appointment} clinic={clinic} user={user} reconciliation={reconciliation} onChange={reloadCharges}
      acknowledged={acceptedMissed === missedKey} onAcknowledge={checked => setAcceptedMissed(checked ? missedKey : '')} />}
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
          <label>Production provider<select value={line.provider_id ?? ''} onChange={e => update(i, 'provider_id', e.target.value)}>
            <ProviderOptions providers={providers} appointment={appointment} /></select></label>
          <button type="button" className="btn icon-btn" aria-label={'Remove line ' + (i + 1)}
            onClick={() => removeLine(line, i)}><Icon name="trash" /></button>
        </div>)}
        {canOverride && <button type="button" className="btn" disabled={lines.length >= 50}
          onClick={() => setLines([...lines, makeLine(Math.max(0, ...lines.map(line => line.id)) + 1)])}>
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
        {wellness && <div className="variance-review">
          <h3>Wellness benefits · {wellness.name}</h3>
          <dl className="billing-facts benefit-balances">{wellness.services.map(service => <div key={service.item_id}>
            <dt>{service.description}</dt><dd>{service.remaining} of {service.quantity} remaining</dd>
          </div>)}</dl>
          {eligible.length ? <>
            <label className="billing-check"><input type="checkbox" checked={applyWellness}
              onChange={e => setAcceptedWellness(e.target.checked ? wellnessKey : '')} /> Apply wellness benefits · {money(savings, clinic.currency)} savings</label>
            <p className="muted">{eligible.map(row => row.quantity + ' × ' + row.description).join(' · ')}</p>
          </> : <p className="muted">No invoice services can be covered by the remaining benefits.</p>}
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

function ThermalReceipt({ receipt, recordedAt, appointment, clinic, branding }: {
  receipt: Receipt; recordedAt: string; appointment: Appointment; clinic: Clinic; branding?: ClinicBranding;
}) {
  const cash = (value: string | number) => money(value, receipt.currency);
  const totals = receipt.lines.reduce((sum, line) => ({
    discount: sum.discount + Number(line.discount_minor), tax: sum.tax + Number(line.tax_minor),
  }), { discount: 0, tax: 0 });
  const subtotal = Number(receipt.total_minor) + totals.discount - totals.tax;
  return <ThermalPrint kind="receipt" label="Print 80mm receipt">
    <header>
      {branding?.logo_data_url && <img src={branding.logo_data_url} alt="" />}
      <h1>{branding?.clinic_name ?? clinic.name}</h1>
      <p>Invoice #{receipt.invoice_number}</p>
      <p>{formatDateTime(recordedAt, clinic)}</p>
    </header>
    {receipt.voided_at && <p className="thermal-void">VOID · {receipt.void_reason}</p>}
    <p>Patient: {appointment.patient}<br />Client: {appointment.client}</p>
    <table>
      <thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Amount</th></tr></thead>
      <tbody>{receipt.lines.map(line => <tr key={line.position}>
        <td>{line.description}</td><td>{line.quantity}</td><td>{cash(line.total_minor)}</td>
      </tr>)}</tbody>
    </table>
    <dl>
      <div><dt>Subtotal</dt><dd>{cash(subtotal)}</dd></div>
      <div><dt>Discount</dt><dd>{cash(0 - totals.discount)}</dd></div>
      <div><dt>Tax{receipt.tax_exempt ? ' (exempt)' : ''}</dt><dd>{cash(totals.tax)}</dd></div>
      <div><dt><strong>Total</strong></dt><dd><strong>{cash(receipt.total_minor)}</strong></dd></div>
      {receipt.payments.map(row => <div key={row.id}><dt>{methods[row.method]}</dt><dd>{cash(row.amount_minor)}</dd></div>)}
      {receipt.refunds.map(row => <div key={row.id}><dt>Refund · {methods[row.method]}</dt><dd>{cash(-Number(row.amount_minor))}</dd></div>)}
      {receipt.credit_notes.map(row => <div key={row.id}><dt>Credit note</dt><dd>{cash(-Number(row.amount_minor))}</dd></div>)}
      <div><dt><strong>Balance due</strong></dt><dd><strong>{cash(receipt.balance_due_minor)}</strong></dd></div>
    </dl>
  </ThermalPrint>;
}

function ReceiptLedger({ receipt, user, clinic, patient, availableCredit, refresh }: {
  receipt: Receipt; user: AuthUser; clinic: Clinic; patient: string; availableCredit: number; refresh: () => Promise<void>;
}) {
  const [action, setAction] = useState<ReceiptAction>();
  const [textToPay, setTextToPay] = useState(false);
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
      {can(user, 'billing.write') && due > 0 && <button className="btn" onClick={() => setTextToPay(true)}>Text-to-pay link</button>}
      {can(user, 'billing.refund') && <>
        <button className="btn" disabled={netPaid <= 0} onClick={() => open('refunds')}>{receiptActions.refunds}</button>
        <button className="btn" disabled={Number(receipt.total_minor) <= receipt.credit_notes.reduce((sum, row) => sum + Number(row.amount_minor), 0)}
          onClick={() => open('credit-notes')}>{receiptActions['credit-notes']}</button>
        <button className="btn" onClick={() => open('void')}>{receiptActions.void}</button>
      </>}
    </div>}
    {textToPay && <TextToPayLinkDialog invoiceId={receipt.invoice_id} clinic={clinic} onClose={() => setTextToPay(false)} />}
    {action && <Dialog title={action === 'void' ? `Void invoice #${receipt.invoice_number} for ${patient}?` : receiptActions[action]}
      onClose={() => { if (!busy) setAction(undefined); }}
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
