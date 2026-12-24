import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { ClinicalAlert } from '../shared/clinical-alerts.js';
import { amountText, decimalText, doseUnits, frequencies, quantityUnits, routes, strengthUnits } from '../shared/medication.js';
import { api, ApiError, can, errorText, formatDay, type AuthUser, type Clinic } from './api.js';
import { useConfirmPatient } from './patient-context.js';
import { ThermalPrint } from './thermal-print.js';
import { Alert, ClinicalAlertList, Dialog, Icon } from './ui.js';

type Prescription = {
  id: string; drug: string; ingredients: string; strength: string; strength_unit: string;
  dose: string; dose_unit: string; route: string; frequency: string; duration_days: number;
  quantity: string; quantity_unit: string; refills: number; prescriber_name: string; created_at: string;
};
type Calculation = {
  species: string; alerts: ClinicalAlert[]; dose_mg: string | null;
  range: { min: number; max: number; source: string } | null;
};

export function Options({ values }: { values: readonly string[] }) {
  return <>{values.map(value => <option key={value}>{value}</option>)}</>;
}

const normalizeInput = (value: string) => /^(?:\d{1,8}(?:\.\d{1,6})?|\.\d{1,6})$/.test(value.trim()) ? decimalText(value.trim()) : value;

export function Prescriptions({ id, patient, species, latestWeight, clinic, user, onChange }: {
  id: string; patient: string; species: string; latestWeight?: string; clinic: Clinic; user: AuthUser; onChange: () => void;
}) {
  const [rows, setRows] = useState<Prescription[]>();
  const [editor, setEditor] = useState<'write' | 'calculate'>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const path = 'patients/' + id + '/prescriptions';
  useEffect(() => {
    let current = true;
    api<Prescription[]>(path).then(data => { if (current) { setRows(data); setError(''); } })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path, revision]);
  return <section className="panel chart-card">
    <header><h2>Prescriptions</h2><div className="actions">
      <button className="btn" onClick={() => setEditor('calculate')}>Dose calculator</button>
      {can(user, 'clinical.sign') && <button className="btn primary" onClick={() => setEditor('write')}>
        <Icon name="plus" /> Write prescription</button>}
    </div></header>
    <p className="muted">Review prescribed medications and print dispensing labels for {patient}.</p>
    <Alert error={error} />
    {!rows ? !error && <p role="status">Loading prescriptions…</p> : rows.length === 0 ? <p>No prescriptions issued.</p> :
      <div className="table-scroll"><table><thead><tr><th>Medication</th><th>Directions</th><th>Dispense</th><th>Issued by</th><th>Label</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <td><strong>{row.drug}</strong><br />{row.ingredients} · {amountText(row.strength, row.strength_unit)}</td>
          <td>{amountText(row.dose, row.dose_unit)} · {row.route}<br />{row.frequency} for {amountText(row.duration_days, row.duration_days === 1 ? 'day' : 'days')}</td>
          <td>{amountText(row.quantity, row.quantity_unit)}<br />{amountText(row.refills, row.refills === 1 ? 'refill' : 'refills')}</td>
          <td>{row.prescriber_name}<br />{formatDay(row.created_at, clinic.time_zone)}</td>
          <td><div className="actions">
            <a className="btn compact" href={'/api/v1/' + path + '/' + row.id + '/label.pdf'} target="_blank" rel="noreferrer">Print label</a>
            <ThermalPrint kind="rx-label" label="Thermal label">
              <header><h1>{clinic.name}</h1><p>Rx issued {formatDay(row.created_at, clinic.time_zone)}</p></header>
              <p>{patient} · {species}</p>
              <h2>{row.drug} · {amountText(row.strength, row.strength_unit)}</h2>
              <p>{amountText(row.dose, row.dose_unit)} · {row.route}<br />
                {row.frequency} for {amountText(row.duration_days, row.duration_days === 1 ? 'day' : 'days')}</p>
              <p>Quantity: {amountText(row.quantity, row.quantity_unit)} · Refills: {row.refills}</p>
              <p>Prescriber: {row.prescriber_name}</p>
              <p><strong>For veterinary use only</strong><br />Rx ID: {row.id}</p>
            </ThermalPrint>
          </div></td>
        </tr>)}</tbody>
      </table></div>}
    {editor && <PrescriptionEditor id={id} path={path} patient={patient} species={species} latestWeight={latestWeight} writer={editor === 'write'}
      logFixes={can(user, 'clinical.write')}
      close={() => setEditor(undefined)} saved={() => { setEditor(undefined); setRevision(value => value + 1); onChange(); }} />}
  </section>;
}

export function PrescriptionEditor({ id, path, patient, species, latestWeight, writer, close, saved, visit, logFixes = true }: {
  id: string; path: string; patient: string; species: string; latestWeight?: string; writer: boolean; close: () => void; saved: () => void;
  visit?: { appointmentId: string; billingFields: ReactNode };
  logFixes?: boolean;
}) {
  const [drug, setDrug] = useState('');
  const [ingredients, setIngredients] = useState('');
  const [route, setRoute] = useState<string>(routes[0]);
  const [frequency, setFrequency] = useState('Every 24 hours');
  const [weight, setWeight] = useState(latestWeight ?? '');
  const [rate, setRate] = useState('');
  const [dose, setDose] = useState('');
  const [doseUnit, setDoseUnit] = useState<string>(doseUnits[0]);
  const [result, setResult] = useState<Calculation>();
  const [issueAlerts, setIssueAlerts] = useState<ClinicalAlert[]>([]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const confirmPatient = useConfirmPatient(id, patient);
  const base = { drug, ingredients, route, frequency };
  const duplicate = result?.range?.min === result?.range?.max;
  function clearCalculation() {
    setResult(undefined); setIssueAlerts([]); setReason(''); setError('');
  }
  const alerts = issueAlerts.length ? issueAlerts : result?.alerts ?? [];
  const needsReason = issueAlerts.some(alert => alert.tier === 'interruptive_warning');
  const blocked = issueAlerts.some(alert => alert.tier === 'hard_stop');
  async function calculate(target = rate) {
    clearCalculation(); setBusy(true);
    try {
      setResult(await api<Calculation>(path + '/calculate', 'POST', { ...base, weight_kg: weight, rate_mg_kg: target }));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function fix(alert: ClinicalAlert) {
    if (!alert.fix) return;
    const patch = alert.fix.patch;
    const next = String(patch.rate_mg_kg);
    setRate(next); setDose(String(patch.dose)); setDoseUnit(String(patch.dose_unit)); clearCalculation();
    setBusy(true);
    try {
      if (logFixes) await api('clinical-alerts/events', 'POST', { alert_code: alert.code, patient_id: id, source: visit ? 'visit_action' : 'prescription',
        appointment_id: visit?.appointmentId, outcome: 'fixed' });
      if (!writer) await calculate(next);
    } catch (e) { setError('Dose changed; the fix could not be logged. ' + errorText(e)); } finally { setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writer) { await calculate(); return; }
    const values = Object.fromEntries(new FormData(event.currentTarget));
    setError(''); setBusy(true);
    try {
      if (!confirmPatient('issue a prescription')) return;
      const prescription = { ...base, strength: values.strength, strength_unit: values.strength_unit, dose, dose_unit: doseUnit,
        weight_kg: weight || undefined, duration_days: Number(values.duration_days), quantity: values.quantity,
        quantity_unit: values.quantity_unit, schedule: values.schedule || undefined,
        refills: Number(values.refills), override_reason: reason.trim() || undefined };
      if (!prescription.override_reason) {
        const safety = await api<{ alerts: ClinicalAlert[] }>(path + '/assess', 'POST', prescription);
        if (!safety.alerts.some(alert => alert.tier === 'hard_stop') &&
          safety.alerts.some(alert => alert.tier === 'interruptive_warning')) {
          setIssueAlerts(safety.alerts); setResult(undefined);
          return;
        }
      }
      if (visit) await api('appointments/' + visit.appointmentId + '/clinical-actions', 'POST', {
        kind: 'prescription', prescription, catalog_item_id: values.catalog_item_id || undefined, quantity: Number(values.charge_quantity || 1),
      });
      else await api(path, 'POST', prescription);
      saved();
    } catch (e) {
      const details = e instanceof ApiError ? e.details as { alerts?: ClinicalAlert[] } | undefined : undefined;
      if (details?.alerts?.length) { setIssueAlerts(details.alerts); setResult(undefined); }
      else setError(errorText(e));
    } finally { setBusy(false); }
  }
  return <Dialog title={visit ? 'Record visit prescription' : writer ? 'Write prescription' : 'Dose calculator'} hint={patient + ' · ' + species}
    onClose={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="visit-vitals"><legend>Medication &amp; dosing safety</legend>
        <div className="form-grid" onChange={clearCalculation}>
          <label>Drug or product name<input required maxLength={100} value={drug} onChange={e => setDrug(e.target.value)} /></label>
          <label>Ingredients (include excipients of concern)<input required maxLength={160} value={ingredients}
            placeholder="Separate ingredients with commas" onChange={e => setIngredients(e.target.value)} /></label>
          <label>Route<select value={route} onChange={e => setRoute(e.target.value)}><Options values={routes} /></select></label>
          <label>Frequency<select value={frequency} onChange={e => setFrequency(e.target.value)}><Options values={frequencies} /></select></label>
          <label>Weight (kg)<input inputMode="decimal" required={!writer} value={weight} onChange={e => setWeight(e.target.value)}
            onBlur={e => setWeight(normalizeInput(e.target.value))} /></label>
          <label>Target rate (mg/kg)<input inputMode="decimal" required={!writer} value={rate} onChange={e => setRate(e.target.value)}
            onBlur={e => setRate(normalizeInput(e.target.value))} /></label>
        </div>
        {writer && <button className="btn" type="button" disabled={busy || !drug || !ingredients || !weight || !rate} onClick={() => void calculate()}>Calculate dose</button>}
        {result && <div aria-live="polite">
          {result.dose_mg && <p className="success"><strong>Calculated dose: {amountText(result.dose_mg, 'mg')}</strong></p>}
          {result.range && <p>{result.species} reference: {amountText(result.range.min, 'mg/kg')}
            {!duplicate && ' to ' + amountText(result.range.max, 'mg/kg')} · {result.range.source}</p>}
          {writer && result.dose_mg && (/(\.\d{7,})/.test(result.dose_mg) || Number(result.dose_mg) >= 1e8
            ? <p className="muted">Enter a clinically appropriate dose manually.</p>
            : <button type="button" className="btn compact" onClick={() => { setDose(result.dose_mg!); setDoseUnit('mg'); }}>Use calculated dose</button>)}
        </div>}
      </fieldset>
      {writer && <fieldset disabled={busy} className="visit-vitals"><legend>Prescription directions</legend>
        <div className="form-grid" onChange={clearCalculation}>
          <label>Strength<input name="strength" inputMode="decimal" required onBlur={e => { e.target.value = normalizeInput(e.target.value); }} /></label>
          <label>Strength unit<select name="strength_unit">{strengthUnits.map(unit =>
            <option key={unit} value={unit}>{unit === '%' ? '% (weight/volume)' : unit}</option>)}</select></label>
          <label>Dose per administration<input inputMode="decimal" required value={dose} onChange={e => setDose(e.target.value)}
            onBlur={e => setDose(normalizeInput(e.target.value))} /></label>
          <label>Dose unit<select value={doseUnit} onChange={e => setDoseUnit(e.target.value)}><Options values={doseUnits} /></select></label>
          <label>Duration (days)<input name="duration_days" type="number" min="1" max="3650" required /></label>
          <label>Refills<input name="refills" type="number" min="0" max="99" defaultValue="0" required /></label>
          <label>Quantity to dispense<input name="quantity" inputMode="decimal" required onBlur={e => { e.target.value = normalizeInput(e.target.value); }} /></label>
          <label>Quantity unit<select name="quantity_unit"><Options values={quantityUnits} /></select></label>
          <label>Controlled substance schedule<select name="schedule"><option value="">Not controlled</option><Options values={['II', 'III', 'IV', 'V']} /></select></label>
        </div>
      </fieldset>}
      {visit && <fieldset disabled={busy} className="visit-vitals"><legend>Draft charge and stock</legend>{visit.billingFields}</fieldset>}
      <ClinicalAlertList alerts={alerts} disabled={busy} onFix={alert => void fix(alert)} overrideReason={reason}
        onReasonChange={needsReason ? setReason : undefined} />
      <Alert error={error} />
      <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={close}>Close</button>
        <button className="btn primary" disabled={busy || blocked || (needsReason && !reason.trim())}>
          {visit ? 'Record prescription' : writer ? 'Issue prescription' : 'Calculate dose'}</button></div>
    </form>
  </Dialog>;
}
