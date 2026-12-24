import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { depositMethods, type CatalogItem } from '../shared/billing.js';
import { vitalsFields, type Vitals } from '../shared/clinical.js';
import { api, can, errorText, formatDay, money, positiveMinor, formatDate, formatTime } from './api.js';
import type { Admission, AuthUser, Clinic, InpatientFlowsheet, Kennel, TreatmentCategory, TreatmentOrder, TreatmentSlot } from './api.js';
import { OwnerUpdateAction } from './communications.js';
import { Alert, Dialog, Empty, formValues, Icon, PatientBanner } from './ui.js';

const admissionsPath = 'inpatient/admissions';
const optionsPath = 'inpatient/admission-options';
const categories: Record<TreatmentCategory, string> = {
  medication: 'Medication', fluids: 'Fluids', feeding: 'Feeding', walk: 'Walk', vitals: 'Vitals', procedure: 'Procedure',
};
const hours = Array.from({ length: 24 }, (_, hour) => hour);
const hourLabel = (hour: number) => formatTime(String(hour).padStart(2, '0') + ':00');
const methods = { cash: 'Cash', check: 'Check', external_card: 'Card', card_not_present: 'Card not present', gift_card: 'Gift card' };

function useInpatientData<T>(path: string | undefined, revision = 0) {
  const [data, setData] = useState<{ path: string; value: T }>();
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    if (!path) return;
    const request = new AbortController();
    api<T>(path, 'GET', undefined, { passive: true, signal: request.signal })
      .then(value => { if (!request.signal.aborted) setData({ path, value }); })
      .catch(e => { if (!request.signal.aborted) setError(errorText(e)); });
    return () => request.abort();
  }, [path, revision]);
  return { data: data?.path === path ? data?.value : undefined, latest: data?.value, error };
}

function SaveActions({ busy, onClose, label, disabled = false }: {
  busy: boolean; onClose: () => void; label: string; disabled?: boolean;
}) {
  return <div className="dialog-actions"><button className="btn" type="button" onClick={onClose}>Cancel</button>
    <button className="btn primary" disabled={busy || disabled}>{busy ? 'Saving…' : label}</button></div>;
}

interface AdmissionOptions {
  appointments: { id: string; patient_id: string; patient: string; species: string; client: string; starts_at: string }[];
  kennels: Pick<Kennel, 'id' | 'name' | 'code' | 'species_allowed'>[];
}
interface AdmissionLinks {
  estimates: { version: number; expires_on: string }[];
  deposits: { id: string; amount_minor: string; method: keyof typeof methods; recorded_at: string }[];
}

function AdmitDialog({ clinic, user, onClose, onSave }: {
  clinic: Clinic; user: AuthUser; onClose: () => void; onSave: (admission: Admission) => void;
}) {
  const [appointmentId, setAppointmentId] = useState('');
  const [day, setDay] = useState(clinic.today);
  const [depositMode, setDepositMode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { data: options, error: optionsError } = useInpatientData<AdmissionOptions>(optionsPath + '?expected_discharge_on=' + day);
  const { data: links, error: linksError } = useInpatientData<AdmissionLinks>(appointmentId ? optionsPath + '/' + appointmentId : undefined);
  const appt = options?.appointments.find(row => row.id === appointmentId);
  const species = appt?.species.toLowerCase();
  const kennels = options?.kennels.filter(k => k.species_allowed === 'any' || k.species_allowed === species
    || (k.species_allowed === 'exotic' && species !== 'dog' && species !== 'cat'));
  async function save(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    const amount = positiveMinor(data.deposit_amount ?? '');
    if (!appt || busy) return;
    if (depositMode === 'new' && amount === null) { setError('Enter a positive deposit amount.'); return; }
    setBusy(true); setError('');
    try {
      onSave(await api<Admission>(admissionsPath, 'POST', {
        patient_id: appt.patient_id, appointment_id: appt.id, kennel_id: data.kennel_id, ward: data.ward, reason: data.reason,
        expected_discharge_on: day, attending_vet_id: data.attending_vet_id, assigned_tech_id: data.assigned_tech_id || null,
        estimate_version: data.estimate_version ? Number(data.estimate_version) : null,
        deposit_id: depositMode === 'link' ? data.deposit_id : null,
        deposit: depositMode === 'new' ? { amount_minor: amount, method: data.deposit_method, note: data.deposit_note } : undefined,
      }));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Admit patient" hint="Assign a cage and link an estimate or deposit to a checked-in visit." onClose={onClose}>
    <form onSubmit={save}>
      <Alert error={error || optionsError || linksError} />
      <label>Patient / active appointment<select required value={appointmentId} onChange={e => {
        setAppointmentId(e.target.value); setDepositMode('');
      }}>
        <option value="">Select a checked-in patient</option>
        {options?.appointments.map(row => <option key={row.id} value={row.id}>
          {row.patient} · {row.client} · {formatDay(row.starts_at, clinic)}
        </option>)}
      </select></label>
      {options && !options.appointments.length && <p className="muted">Check a patient in before admitting them.</p>}
      <div className="form-grid">
        <label>Expected discharge<input required type="date" min={clinic.today} value={day}
          onChange={e => setDay(e.target.value)} /></label>
        <label>Ward<input name="ward" required maxLength={80} placeholder="e.g. ICU" list="inpatient-wards" />
          <datalist id="inpatient-wards">{['ICU', 'Dog Ward', 'Cat Ward', 'Isolation', 'Treatment'].map(ward =>
            <option key={ward} value={ward} />)}</datalist></label>
        <label>Cage / kennel<select key={appointmentId + day} name="kennel_id" disabled={!appt || !options} required>
          <option value="">{kennels?.length ? 'Select an available cage' : 'No available cages'}</option>
          {kennels?.map(k => <option key={k.id} value={k.id}>{k.code} · {k.name}</option>)}
        </select></label>
        <label>Attending veterinarian<select name="attending_vet_id" required><option value="">Select veterinarian</option>
          {clinic.doctors.map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}</select></label>
        <label>Assigned technician<select name="assigned_tech_id"><option value="">Unassigned</option>
          {clinic.technicians.map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}</select></label>
        <label>Estimate revision<select key={appointmentId} name="estimate_version" disabled={!links}><option value="">None</option>
          {links?.estimates.map(estimate => <option key={estimate.version} value={estimate.version}>
            v{estimate.version} · expires {formatDate(estimate.expires_on, clinic)}</option>)}</select></label>
      </div>
      <label>Admission reason<textarea name="reason" maxLength={500} required rows={2} /></label>
      <label>Deposit<select value={depositMode} disabled={!appt} onChange={e => setDepositMode(e.target.value)}>
        <option value="">No deposit</option>
        {can(user, 'billing.read') && <option value="link" disabled={!links?.deposits.length}>Link an existing deposit</option>}
        {can(user, 'billing.write') && <option value="new">Record a new deposit</option>}
      </select></label>
      {depositMode === 'link' && <label>Existing deposit<select name="deposit_id" required><option value="">Select a deposit</option>
        {links?.deposits.map(d => <option key={d.id} value={d.id}>{money(d.amount_minor, clinic.currency)} · {methods[d.method]} · {
          formatDay(d.recorded_at, clinic)}</option>)}</select></label>}
      {depositMode === 'new' && <><div className="form-grid">
        <label>Amount ({clinic.currency})<input name="deposit_amount" required inputMode="decimal" placeholder="0.00" /></label>
        <label>Method<select name="deposit_method">{depositMethods.map(method => <option key={method} value={method}>{methods[method]}</option>)}</select></label>
      </div><label>Deposit note<input name="deposit_note" maxLength={500} /></label></>}
      <SaveActions busy={busy} label="Admit patient" onClose={onClose} disabled={!appt || !kennels?.length} />
    </form>
  </Dialog>;
}

function DischargeDialog({ admission, onClose, onSave }: { admission: Admission; onClose: () => void; onSave: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    const { discharge_notes } = formValues(event);
    if (busy) return;
    setBusy(true); setError('');
    try { await api(admissionsPath + '/' + admission.id + '/discharge', 'POST', { discharge_notes }); onSave(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title={'Discharge ' + admission.patient} hint={'This releases ' + admission.kennel_code + ' and closes the flowsheet for editing.'} onClose={onClose}>
    <form onSubmit={save}><Alert error={error} /><label>Discharge notes<textarea name="discharge_notes" maxLength={2000} rows={3} /></label>
      <SaveActions busy={busy} onClose={onClose} label="Discharge" /></form>
  </Dialog>;
}

function OrderDialog({ admissionId, user, onClose, onSave }: { admissionId: string; user: AuthUser; onClose: () => void; onSave: () => void }) {
  const { data: catalog, error: catalogError } = useInpatientData<CatalogItem[]>(can(user, 'catalog.read') ? 'catalog' : undefined);
  const [scheduled, setScheduled] = useState<number[]>([]);
  const [catalogId, setCatalogId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api(admissionsPath + '/' + admissionId + '/orders', 'POST', {
        category: data.category, title: data.title, instructions: data.instructions, scheduled_hours: scheduled,
        catalog_item_id: catalogId || null, quantity: catalogId ? Number(data.quantity) : 1,
      });
      onSave();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Add treatment order" hint="Choose the clinic-local hours when treatment is due each day." onClose={onClose}>
    <form onSubmit={save}>
      <Alert error={error || catalogError} />
      <div className="form-grid">
        <label>Category<select name="category">{Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label>Treatment name<input name="title" required maxLength={160} /></label>
      </div>
      <label>Instructions<textarea name="instructions" maxLength={2000} rows={2} /></label>
      <fieldset className="inpatient-hours"><legend>Scheduled hours</legend>
        <div className="inpatient-actions">{[4, 6, 8, 12].map(n => <button key={n} type="button" className="btn"
          onClick={() => setScheduled(hours.filter(hour => hour % n === 0))}>Every {n}h</button>)}</div>
        <div className="inpatient-hour-options">{hours.map(hour => <label key={hour}>
          <input type="checkbox" checked={scheduled.includes(hour)} onChange={e => setScheduled(previous => e.target.checked
            ? [...previous, hour].sort((a, b) => a - b) : previous.filter(h => h !== hour))} />
          {hourLabel(hour)}</label>)}</div>
      </fieldset>
      {can(user, 'catalog.read') && <div className="form-grid">
        <label>Auto-charge catalog item<select value={catalogId} onChange={e => setCatalogId(e.target.value)}>
          <option value="">No charge</option>
          {catalog?.filter(item => item.active).map(item => <option key={item.id} value={item.id}>{item.code} · {item.description}</option>)}
        </select></label>
        {catalogId && <label>Quantity per treatment<input name="quantity" type="number" min={1} max={999} defaultValue={1} required /></label>}
      </div>}
      <SaveActions busy={busy} label="Add order" onClose={onClose} disabled={!scheduled.length} />
    </form>
  </Dialog>;
}

function StopOrderDialog({ admissionId, order, onClose, onSave }: {
  admissionId: string; order: TreatmentOrder; onClose: () => void; onSave: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try { await api(admissionsPath + '/' + admissionId + '/orders/' + order.id + '/stop', 'POST'); onSave(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title={'Stop ' + order.title} hint="Pending slots and overdue alerts will be removed. Recorded treatments and any charges will stay on the chart." onClose={onClose}>
    <form onSubmit={save}><Alert error={error} /><SaveActions busy={busy} onClose={onClose} label="Stop order" /></form>
  </Dialog>;
}

function SlotDialog({ admissionId, order, slot, editable, canCharge, onClose, onSave }: {
  admissionId: string; order: TreatmentOrder; slot: TreatmentSlot; editable: boolean; canCharge: boolean; onClose: () => void; onSave: () => void;
}) {
  const requiresChargePermission = Boolean(order.catalog_item_id && !slot.charge_id && !canCharge);
  const [status, setStatus] = useState(slot.status === 'skipped' || requiresChargePermission ? 'skipped' : 'done');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    const { notes, ...values } = formValues(event);
    if (busy || !editable) return;
    const vitals = order.category === 'vitals' ? Object.fromEntries(Object.entries(values)
      .filter(([, value]) => value !== '').map(([key, value]) => [key, key === 'mucous_membranes' ? value : Number(value)])) : undefined;
    setBusy(true); setError('');
    try {
      await api(admissionsPath + '/' + admissionId + '/entries', 'POST', {
        order_id: order.id, scheduled_for: slot.scheduled_for, status, notes, vitals,
      });
      onSave();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const vitals = slot.vitals ?? {};
  return <Dialog title={order.title + ' · ' + hourLabel(slot.hour)} hint={order.instructions || undefined} onClose={onClose}>
    <form onSubmit={save}>
      <Alert error={error} />
      {slot.charge_id ? <p className="inpatient-chip inpatient-clear">Charged to the visit</p>
        : editable && order.catalog_item_id && <p className="muted">{requiresChargePermission
          ? 'Marking Done requires permission to record the charge.' : 'Marking Done adds a charge to this visit.'}</p>}
      {editable ? <label>Status<select value={status} onChange={e => setStatus(e.target.value)}>
        <option value="done" disabled={requiresChargePermission}>Done</option><option value="skipped" disabled={Boolean(slot.charge_id)}>Skipped</option></select></label>
        : <p>Status: {slot.status === 'scheduled' ? (slot.overdue ? 'Overdue' : 'Scheduled') : slot.status === 'done' ? 'Done' : 'Skipped'}</p>}
      <label>Notes<textarea name="notes" defaultValue={slot.notes ?? ''} maxLength={2000} rows={3} readOnly={!editable} /></label>
      {order.category === 'vitals' && <div className="form-grid">
        {Object.entries(vitalsFields).map(([key, field]) => <label key={key}>{field.label}<input name={key}
          type="number" min={field.min} max={field.max} step={field.step} defaultValue={vitals[key as keyof Vitals]} readOnly={!editable} /></label>)}
        <label>Mucous membranes<input name="mucous_membranes" maxLength={100} defaultValue={vitals.mucous_membranes} readOnly={!editable} /></label>
      </div>}
      {editable ? <SaveActions busy={busy} onClose={onClose} label="Save treatment" />
        : <div className="dialog-actions"><button className="btn" type="button" onClick={onClose}>Close</button></div>}
    </form>
  </Dialog>;
}

function Flowsheet({ clinic, user, id, revision, onChange }: {
  clinic: Clinic; user: AuthUser; id: string; revision: number; onChange: () => void;
}) {
  const [day, setDay] = useState(clinic.today);
  const [add, setAdd] = useState(false);
  const [stop, setStop] = useState<TreatmentOrder>();
  const [slot, setSlot] = useState<{ order: TreatmentOrder; entry: TreatmentSlot }>();
  const [discharge, setDischarge] = useState(false);
  const { data: sheet, latest, error } = useInpatientData<InpatientFlowsheet>(day ? admissionsPath + '/' + id + '/flowsheet?date=' + day : undefined, revision);
  const editable = sheet?.admission.status === 'admitted' && can(user, 'clinical.write');
  const entries = new Map(sheet?.entries.map(entry => [entry.order_id + ':' + entry.hour, entry]));
  const saved = () => { setAdd(false); setStop(undefined); setSlot(undefined); setDischarge(false); onChange(); };
  return <>
    <a className="back-link" href="#inpatient">← Back to inpatient</a>
    <header className="page-head"><div><div className="eyebrow">INPATIENT CARE</div><h1>{sheet?.admission.patient ?? 'Inpatient'} · Flowsheet</h1>
      {sheet && <p>{sheet.admission.ward} · {sheet.admission.kennel_code} · {sheet.admission.attending_vet}</p>}</div>
      {editable && <div className="inpatient-actions">
        <OwnerUpdateAction path={admissionsPath + '/' + id} patient={sheet.admission.patient} clinic={clinic} />
        <button type="button" className="btn" onClick={() => setDischarge(true)}>Discharge</button>
        <button type="button" className="btn primary" onClick={() => setAdd(true)}><Icon name="plus" size={16} /> Add treatment order</button></div>}
    </header>
    {latest && <PatientBanner id={latest.admission.patient_id} name={latest.admission.patient} revision={revision} chartLink passive />}
    <Alert error={error} />
    <section className="panel inpatient-flow"><div className="panel-head inpatient-flow-head">
      <div><h2>Hourly treatment grid</h2><p>Clinic-local time · {clinic.time_zone}</p></div>
      <label>Treatment date<input type="date" required value={day} onChange={e => setDay(e.target.value)} /></label></div>
      {!day ? <Empty>Choose a treatment date.</Empty> : !sheet && !error ? <p className="inpatient-loading" role="status">Loading flowsheet…</p> : null}
      {sheet?.admission.status === 'discharged' && <p className="inpatient-loading muted">Discharged · {sheet.admission.discharge_notes || 'No discharge notes'}</p>}
      {sheet && !sheet.orders.length ? <Empty>No treatment orders yet.</Empty> : sheet && <>
        <div className="flow-legend" aria-label="Treatment status legend">{['Overdue', 'Scheduled', 'Done', 'Skipped'].map(label =>
          <span key={label} className={'flow-slot flow-' + label.toLowerCase()}>{label}</span>)}</div>
        <div className="flow-scroll" tabIndex={0} role="region" aria-label="Scrollable hourly treatment grid">
          <table className="flow-grid"><thead><tr><th scope="col">Treatment</th>{hours.map(hour =>
            <th key={hour} scope="col">{hourLabel(hour)}</th>)}</tr></thead>
            <tbody>{sheet.orders.map(order => <tr key={order.id}><th scope="row"><strong>{order.title}</strong>
              <small>{categories[order.category]}{order.catalog_item_id ? ' · Auto-charge' : ''}</small>
              {order.instructions && <small>{order.instructions}</small>}
              {order.active ? editable && <button type="button" className="btn" aria-label={'Stop ' + order.title} onClick={() => setStop(order)}>Stop</button>
                : <small>Stopped</small>}</th>
              {hours.map(hour => {
                const entry = entries.get(order.id + ':' + hour);
                const state = entry?.overdue ? 'overdue' : entry?.status ?? 'none';
                const status = state === 'done' ? 'Done' : state === 'skipped' ? 'Skipped' : state === 'overdue' ? 'Overdue' : 'Scheduled';
                return <td key={hour}>{entry ? <button type="button" className={'flow-slot flow-' + state}
                  aria-label={order.title + ' ' + hourLabel(hour) + ': ' + status + (entry.charge_id ? ', Charged' : '')}
                  onClick={() => setSlot({ order, entry })}>{state === 'done' ? '✓ Done' : status}
                  {entry.charge_id && <small>Charged</small>}</button> : <span className="flow-dash">—</span>}</td>;
              })}</tr>)}</tbody></table></div>
        {!sheet.entries.length && <p className="inpatient-loading muted">No treatment slots for this date.</p>}
      </>}
    </section>
    {add && <OrderDialog admissionId={id} user={user} onClose={() => setAdd(false)} onSave={saved} />}
    {stop && <StopOrderDialog admissionId={id} order={stop} onClose={() => setStop(undefined)} onSave={saved} />}
    {slot && <SlotDialog admissionId={id} order={slot.order} slot={slot.entry} editable={Boolean(editable)
      && Boolean(sheet?.orders.find(order => order.id === slot.order.id)?.active)
      && new Date(slot.entry.scheduled_for).getTime() <= Date.now()}
      canCharge={can(user, 'charges.write')} onClose={() => setSlot(undefined)} onSave={saved} />}
    {discharge && sheet && <DischargeDialog admission={sheet.admission} onClose={() => setDischarge(false)} onSave={saved} />}
  </>;
}

export function InpatientScreen({ clinic, user, id, revision, onChange }: {
  clinic: Clinic; user: AuthUser; id?: string; revision: number; onChange: () => void;
}) {
  const [admit, setAdmit] = useState(false);
  const [discharge, setDischarge] = useState<Admission>();
  const [all, setAll] = useState(false);
  const { data: admissions, error } = useInpatientData<Admission[]>(!id ? admissionsPath + '?status=' + (all ? 'all' : 'admitted') : undefined, revision);
  if (id) return <Flowsheet key={id} id={id} clinic={clinic} user={user} revision={revision} onChange={onChange} />;
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC OPERATIONS</div><h1>Inpatient</h1>
      <p>Manage hospital admissions, cage assignments and hourly care.</p></div>
      <div className="inpatient-actions">{can(user, 'appointments.read') && <a className="btn" href="#wall">Wall TV view</a>}
        {can(user, 'clinical.write') && <button className="btn primary" type="button" onClick={() => setAdmit(true)}>
          <Icon name="plus" size={16} /> Admit patient</button>}</div></header>
    <Alert error={error} />
    <section className="panel"><div className="panel-head inpatient-flow-head"><div><h2>{all ? 'Admission history' : 'Current census'}</h2>
      <p>{admissions ? admissions.length + (all ? ' total' : ' admitted') : 'Admissions'}</p></div>
      <label className="inpatient-filter"><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> Include discharged</label></div>
      {!admissions && !error && <p className="inpatient-loading" role="status">Loading admissions…</p>}
      {admissions?.length === 0 && <Empty>{all ? 'No admissions on record.' : 'No patients currently admitted.'}</Empty>}
      {Boolean(admissions?.length) && <div className="inpatient-census">{admissions?.map(a => <article className="inpatient-card" key={a.id}>
        <header><div><h3>{a.patient}</h3><p>{a.client}</p></div>
          {a.status === 'discharged' ? <span className="inpatient-chip">Discharged</span>
            : <span className={'inpatient-chip ' + (a.overdue_count ? 'inpatient-urgent' : 'inpatient-clear')}>
              {a.overdue_count ? a.overdue_count + ' overdue' : 'No overdue treatments'}</span>}</header>
        <dl><div><dt>Ward / cage</dt><dd>{a.ward} · {a.kennel_code}</dd></div>
          <div><dt>Expected discharge</dt><dd>{formatDay(a.expected_discharge_on)}</dd></div>
          <div><dt>Attending veterinarian</dt><dd>{a.attending_vet}</dd></div>
          <div><dt>Technician</dt><dd>{a.assigned_tech ?? 'Unassigned'}</dd></div></dl>
        <p className="inpatient-reason">{a.reason}</p>
        <div className="inpatient-actions">
          {a.deposit_amount_minor ? <span className="inpatient-chip inpatient-clear">Deposit {money(a.deposit_amount_minor, clinic.currency)}</span>
            : <span className="inpatient-chip">No deposit linked</span>}
          {a.estimate_version !== null && (can(user, 'estimate.read') ? <a href={'#estimate/' + a.appointment_id + '/v' + a.estimate_version}>
            Estimate v{a.estimate_version}</a> : <span>Estimate v{a.estimate_version}</span>)}
        </div>
        <footer className="inpatient-actions"><a className="btn" href={'#inpatient/' + a.id}>Open flowsheet</a>
          {a.status === 'admitted' && can(user, 'clinical.write') && <button className="btn" type="button" onClick={() => setDischarge(a)}>Discharge</button>}</footer>
      </article>)}</div>}
    </section>
    {admit && <AdmitDialog clinic={clinic} user={user} onClose={() => setAdmit(false)}
      onSave={a => { setAdmit(false); onChange(); location.hash = 'inpatient/' + a.id; }} />}
    {discharge && <DischargeDialog admission={discharge} onClose={() => setDischarge(undefined)}
      onSave={() => { setDischarge(undefined); onChange(); }} />}
  </>;
}
