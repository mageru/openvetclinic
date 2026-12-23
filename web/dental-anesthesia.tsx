import { useEffect, useState } from 'react';
import { anesthesiaPhases, dentalFindings, dentalProcedures, dentalSpecies, monitoringFields, quadrants, teethFor,
  type AnesthesiaDrug, type AnesthesiaLog, type AnesthesiaPhase, type ClinicalBillingOptions, type DentalChart, type DentalSpecies,
  type MonitoringField } from '../shared/dental-anesthesia.js';
import { api, can, errorText, formatDay, formatTime, type Appointment, type AuthUser, type Clinic } from './api.js';
import { useConfirmPatient } from './patient-context.js';
import { Alert, formValues } from './ui.js';

type WorkspaceProps = { appointment: Appointment; clinic: Clinic; user: AuthUser; onChange: () => void };

function useClinicalWorkspace<T>(kind: string, { appointment, user, onChange }: WorkspaceProps) {
  const path = 'appointments/' + appointment.id + '/' + kind;
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  const editable = can(user, 'clinical.write') && !['checked_out', 'cancelled', 'no_show'].includes(appointment.status);
  useEffect(() => {
    let current = true;
    api<T>(path, 'GET', undefined, { passive: true }).then(result => { if (current) setData(result); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path, revision]);
  async function save(endpoint: string, method: string, body: unknown, done?: () => void) {
    if (busy || !editable || !confirmPatient('update the ' + kind + ' record')) return;
    setBusy(true); setError('');
    try { await api(path + endpoint, method, body); done?.(); setRevision(value => value + 1); onChange(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return { data, error, busy, editable, save };
}

function BillingLinks({ options, item, provider }: { options: ClinicalBillingOptions; item?: string | null; provider?: string | null }) {
  return <>
    <label>Catalog item (optional)<select name="catalog_item_id" defaultValue={item ?? ''}>
      <option value="">No linked item</option>
      {item && !options.catalog_items.some(row => row.id === item) && <option value={item}>Inactive item</option>}
      {options.catalog_items.map(row => <option key={row.id} value={row.id}>{row.code} · {row.description}</option>)}
    </select></label>
    <label>Provider (optional)<select name="provider_id" defaultValue={provider ?? ''}>
      <option value="">Visit provider</option>
      {provider && !options.providers.some(row => row.id === provider) && <option value={provider}>Inactive provider</option>}
      {options.providers.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
  </>;
}

function displayOption(options: Record<string, string>, key: string) {
  return Object.hasOwn(options, key) ? options[key] : key;
}

export function DentalWorkspace(props: WorkspaceProps) {
  const { data, error, busy, editable, save } = useClinicalWorkspace<DentalChart>('dental', props);
  const [selected, setSelected] = useState<number>();
  const teeth = data?.species ? teethFor(data.species) : [];
  const tooth = teeth.find(row => row.number === selected);
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Dental chart</h2><p>Adult Modified Triadan chart · patient’s right and left.</p></div>
      {!!teeth.length && <span className="note-state">{teeth.length} teeth</span>}</div>
    <div className="detail-form billing-stack">
      <Alert error={error} />
      {!data && !error && <p role="status">Loading dental chart…</p>}
      {data && <>
        {editable ? <form key={data.chart?.updated_at ?? 'new'} className="billing-stack" onSubmit={event => {
          const fields = formValues(event);
          void save('', 'PUT', { species: fields.species, notes: fields.notes });
        }}>
          <fieldset className="clinical-fields" disabled={busy}>
            <label>Chart species<select name="species" defaultValue={data.species ?? ''} required>
              <option value="">Select species</option>
              {dentalSpecies.map(row => <option key={row} value={row}>{row === 'canine' ? 'Canine' : 'Feline'}</option>)}
            </select></label>
            <label>Chart notes<textarea name="notes" defaultValue={data.chart?.notes ?? ''} maxLength={4000} rows={2} /></label>
          </fieldset>
          <div><button className="btn" disabled={busy}>Save dental chart</button></div>
        </form> : <p>{data.chart?.notes || 'No chart notes recorded.'}</p>}
        {!!teeth.length && <div className="dental-map" aria-label={data.species + ' tooth chart'}>
          {[quadrants[0], quadrants[1], quadrants[3], quadrants[2]].map(quadrant => <div className="dental-quadrant" key={quadrant}>
            <h3>{quadrant}</h3><div className="dental-teeth">
              {teeth.filter(row => row.quadrant === quadrant).map(row => {
                const entries = data.entries.filter(entry => entry.tooth_number === row.number);
                const procedure = entries.some(entry => entry.procedure_code || entry.procedure_label || entry.catalog_item_id);
                return <button key={row.number} className="btn tooth" type="button"
                  title={row.label} aria-label={row.label + (entries.length ? ' · ' + entries.length + ' entries' : '')}
                  aria-pressed={tooth?.number === row.number} onClick={() => setSelected(row.number)}>
                  {row.number}{!!entries.length && <span className={'tooth-badge' + (procedure ? ' tooth-procedure' : '')}>{entries.length}</span>}</button>;
              })}
            </div>
          </div>)}
        </div>}
        {tooth && editable && <form key={tooth.number} className="clinical-subpanel billing-stack" onSubmit={event => {
          const form = event.currentTarget;
          const fields = formValues(event);
          void save('/teeth', 'POST', { ...fields, tooth_number: tooth.number, catalog_item_id: fields.catalog_item_id || null,
            provider_id: fields.provider_id || null }, () => form.reset());
        }}>
          <h3>Tooth {tooth.label}</h3>
          <fieldset className="clinical-fields" disabled={busy}>
            <label>Finding<select name="finding"><option value="">No finding selected</option>
              {Object.entries(dentalFindings).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <label>Procedure<select name="procedure_code"><option value="">No procedure selected</option>
              {Object.entries(dentalProcedures).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <BillingLinks options={data} />
            <label>Tooth notes<textarea name="notes" rows={2} maxLength={4000} /></label>
          </fieldset>
          <div><button className="btn primary" disabled={busy}>Add tooth entry</button></div>
        </form>}
        <h3>Recorded tooth entries</h3>
        {!data.entries.length ? <p className="muted">No tooth entries recorded.</p> :
          <div className="table-scroll"><table><thead><tr><th>Tooth</th><th>Finding</th><th>Procedure</th><th>Notes</th>
            {editable && <th>Action</th>}</tr></thead>
            <tbody>{data.entries.map(row => <tr key={row.id} className={row.tooth_number === tooth?.number ? 'selected-tooth-entry' : undefined}>
              <td>{row.tooth_number}</td><td>{displayOption(dentalFindings, row.finding) || '—'}</td>
              <td>{row.procedure_label || displayOption(dentalProcedures, row.procedure_code) || '—'}
                {row.catalog_item_id && <small className="price-source">{data.catalog_items.find(item => item.id === row.catalog_item_id)?.description ?? 'Linked catalog item'}</small>}
                {row.provider_id && <small className="price-source">{data.providers.find(provider => provider.id === row.provider_id)?.name ?? 'Inactive provider'}</small>}</td>
              <td>{row.notes || '—'}</td>
              {editable && <td><button type="button" className="btn compact" disabled={busy} aria-label={'Delete entry for tooth ' + row.tooth_number}
                onClick={() => void save('/teeth/' + row.id, 'DELETE', undefined)}>Delete</button></td>}
            </tr>)}</tbody></table></div>}
      </>}
    </div>
  </section>;
}

const phaseKeys = Object.keys(anesthesiaPhases) as AnesthesiaPhase[];
const metricKeys = Object.keys(monitoringFields) as MonitoringField[];
const toInputTime = (value: string) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
};
const blankDrug = (): AnesthesiaDrug => ({ drug: '', dose: '', route: '', time: toInputTime(new Date().toISOString()) });

function DrugRows({ phase, initial, editable, clinic }: {
  phase: AnesthesiaPhase; initial: AnesthesiaDrug[]; editable: boolean; clinic: Clinic;
}) {
  const [rows, setRows] = useState(() => initial.map((row, index) => ({ ...row, id: index, time: toInputTime(row.time) })));
  function update(index: number, key: keyof AnesthesiaDrug, value: string) {
    setRows(old => old.map((row, i) => i === index ? { ...row, [key]: value } : row));
  }
  return <div className="clinical-subpanel billing-stack">
    <h3>{anesthesiaPhases[phase]}</h3>
    {editable ? <>
      <input type="hidden" name={phase + '_count'} value={rows.length} />
      {rows.map((row, index) => <div className="anesthesia-drug" key={row.id}>
        {(['drug', 'dose', 'route', 'time'] as const).map(key => <label key={key}>
          {key === 'time' ? 'Time (device time)' : key[0].toUpperCase() + key.slice(1)}
          <input name={phase + '_' + index + '_' + key} type={key === 'time' ? 'datetime-local' : 'text'} required
            step={key === 'time' ? 1 : undefined} maxLength={key === 'route' ? 80 : 120}
            value={row[key]} onChange={e => update(index, key, e.target.value)} />
        </label>)}
        <button type="button" className="btn compact" aria-label={'Remove ' + anesthesiaPhases[phase] + ' drug ' + (index + 1)}
          onClick={() => setRows(old => old.filter(item => item.id !== row.id))}>Remove</button>
      </div>)}
      <div><button className="btn compact" type="button" disabled={rows.length >= 50}
        onClick={() => setRows(old => [...old, { ...blankDrug(), id: (old.at(-1)?.id ?? 0) + 1 }])}>
        Add {anesthesiaPhases[phase].toLowerCase()} drug</button></div>
    </> : initial.length ? <ul>{initial.map((row, index) => <li key={index}>
      {row.drug} · {row.dose} · {row.route} · {formatDay(row.time, clinic.time_zone)} at {formatTime(row.time, clinic)}</li>)}</ul>
      : <p className="muted">No drugs charted.</p>}
  </div>;
}

function readDrugs(fields: Record<string, string>, phase: AnesthesiaPhase) {
  return Array.from({ length: Number(fields[phase + '_count']) }, (_, index) => {
    const prefix = phase + '_' + index + '_';
    return { drug: fields[prefix + 'drug'], dose: fields[prefix + 'dose'], route: fields[prefix + 'route'],
      time: new Date(fields[prefix + 'time']).toISOString() };
  });
}

export function AnesthesiaWorkspace(props: WorkspaceProps) {
  const { data, error, busy, editable, save } = useClinicalWorkspace<AnesthesiaLog>('anesthesia', props);
  const record = data?.record;
  const clinic = props.clinic;
  return <div className="billing-stack">
    <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Anesthesia record</h2><p>Document anesthetic drugs, airway, fluids and recovery.</p></div></div>
      <div className="detail-form billing-stack">
        <Alert error={error} />
        {!data && !error && <p role="status">Loading anesthesia record…</p>}
        {data && (editable ? <form key={record?.updated_at ?? 'new'} className="billing-stack" onSubmit={event => {
          const fields = formValues(event);
          void save('', 'PUT', { asa_status: fields.asa_status ? Number(fields.asa_status) : null, expected_updated_at: record?.updated_at,
            pre_med: readDrugs(fields, 'pre_med'), induction: readDrugs(fields, 'induction'), maintenance: readDrugs(fields, 'maintenance'),
            airway_notes: fields.airway_notes, fluid_rate_ml_hr: fields.fluid_rate_ml_hr ? Number(fields.fluid_rate_ml_hr) : null,
            recovery_status: fields.recovery_status, recovery_notes: fields.recovery_notes,
            extubated_at: fields.extubated_at ? new Date(fields.extubated_at).toISOString() : null,
            provider_id: fields.provider_id || null, catalog_item_id: fields.catalog_item_id || null });
        }}>
          <fieldset className="anesthesia-form billing-stack" disabled={busy}>
            <div className="clinical-fields">
              <label>ASA status<select name="asa_status" defaultValue={record?.asa_status ?? ''}><option value="">Not recorded</option>
                {[1, 2, 3, 4, 5].map(row => <option key={row} value={row}>ASA {row}</option>)}</select></label>
              <BillingLinks options={data} item={record?.catalog_item_id} provider={record?.provider_id} />
            </div>
            {phaseKeys.map(phase => <DrugRows key={phase} phase={phase} initial={record?.[phase] ?? []} editable clinic={clinic} />)}
            <div className="clinical-fields">
              <label>Airway notes<textarea name="airway_notes" rows={2} maxLength={4000} defaultValue={record?.airway_notes} /></label>
              <label>Fluid rate (mL/hr)<input type="number" name="fluid_rate_ml_hr" min="0" max="100000" step="any" defaultValue={record?.fluid_rate_ml_hr ?? ''} /></label>
            </div>
            <h3>Recovery</h3>
            <div className="clinical-fields">
              <label>Recovery status<input name="recovery_status" maxLength={120} defaultValue={record?.recovery_status} /></label>
              <label>Extubated at (device time)<input name="extubated_at" type="datetime-local" step="1"
                defaultValue={record?.extubated_at ? toInputTime(record.extubated_at) : ''} /></label>
              <label>Recovery notes<textarea name="recovery_notes" rows={2} maxLength={4000} defaultValue={record?.recovery_notes} /></label>
            </div>
            <div><button className="btn primary">Save anesthesia record</button></div>
          </fieldset>
        </form> : !record ? <p>No anesthesia record saved.</p> : <>
          <p>ASA status: {record.asa_status ?? 'Not recorded'}</p>
          {phaseKeys.map(phase => <DrugRows key={phase} phase={phase} initial={record[phase]} editable={false} clinic={clinic} />)}
          <p>Airway: {record.airway_notes || 'Not recorded'} · Fluids: {record.fluid_rate_ml_hr == null ? 'Not recorded' : record.fluid_rate_ml_hr + ' mL/hr'}</p>
          <p>Recovery: {record.recovery_status || 'Not recorded'}{record.recovery_notes && ' · ' + record.recovery_notes}</p>
          {record.extubated_at && <p>Extubated: {formatDay(record.extubated_at, clinic.time_zone)} at {formatTime(record.extubated_at, clinic)}</p>}
          {record.catalog_item_id && <p>Catalog item: {data.catalog_items.find(item => item.id === record.catalog_item_id)?.description ?? 'Inactive item'}</p>}
          {record.provider_id && <p>Provider: {data.providers.find(provider => provider.id === record.provider_id)?.name ?? 'Inactive provider'}</p>}
        </>)}
      </div>
    </section>
    {data && <section className="panel detail-panel">
      <div className="panel-head"><div><h2>Timed monitoring log</h2><p>Record observations in chronological order; displayed in clinic time.</p></div>
        <span className="note-state">{data.monitoring.length} entries</span></div>
      <div className="detail-form billing-stack">
        {editable && <form className="billing-stack" onSubmit={event => {
          const form = event.currentTarget;
          const fields = formValues(event);
          void save('/monitoring', 'POST', {
            recorded_at: fields.recorded_at ? new Date(fields.recorded_at).toISOString() : undefined, plane: fields.plane, notes: fields.notes,
            ...Object.fromEntries(metricKeys.map(key => [key, fields[key] === '' ? null : Number(fields[key])])),
          }, () => form.reset());
        }}>
          <fieldset className="clinical-fields" disabled={busy}>
            <label>Observed at (device time)<input name="recorded_at" type="datetime-local" step="1" />
              <small className="muted">Leave blank to use the current time at save.</small></label>
            {metricKeys.map(key => {
              const { label, max, step } = monitoringFields[key];
              return <label key={key}>{label}<input name={key} type="number" min="0" max={max} step={step} /></label>;
            })}
            <label>Anesthetic plane<input name="plane" maxLength={120} /></label>
            <label>Monitoring notes<textarea name="notes" rows={2} maxLength={4000} /></label>
          </fieldset>
          <div><button className="btn primary" disabled={busy}>Add monitoring entry</button></div>
        </form>}
        {error && <Alert error={error} />}
        {!data.monitoring.length ? <p className="muted">No timed observations recorded.</p> :
          <div className="table-scroll"><table><thead><tr><th>Observed at</th>
            {metricKeys.map(key => <th key={key}>{monitoringFields[key].label}</th>)}<th>Plane</th><th>Notes</th>
            {editable && <th>Action</th>}</tr></thead>
            <tbody>{data.monitoring.map(row => <tr key={row.id}><td>{formatDay(row.recorded_at, clinic.time_zone)} · {formatTime(row.recorded_at, clinic)}</td>
              {metricKeys.map(key => <td key={key}>{row[key] ?? '—'}</td>)}<td>{row.plane || '—'}</td><td>{row.notes || '—'}</td>
              {editable && <td><button type="button" className="btn compact" disabled={busy}
                onClick={() => void save('/monitoring/' + row.id, 'DELETE', undefined)}>Delete</button></td>}</tr>)}</tbody>
          </table></div>}
      </div>
    </section>}
  </div>;
}
