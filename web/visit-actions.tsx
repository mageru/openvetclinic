import { useEffect, useState, type FormEvent } from 'react';
import { api, can, errorText, formatDate, type Appointment, type AuthUser } from './api.js';
import { useConfirmPatient } from './patient-context.js';
import { PrescriptionEditor } from './prescriptions.js';
import { Alert, Dialog, Icon, formValues } from './ui.js';

const actionLabels = { treatment: 'Treatment / Bundle', vaccine: 'Vaccination', prescription: 'Prescription' };
type Kind = keyof typeof actionLabels;
type CatalogItem = { id: string; code: string; description: string; kind: 'service' | 'product' | 'bundle'; track_stock: boolean;
  components: { description: string; quantity: number; track_stock: boolean }[] };
type Options = {
  catalog: CatalogItem[];
  lots: { id: string; item_id: string; lot_number: string; expires_on: string | null; on_hand: number }[];
  actions: { id: string; kind: Kind; note_section: string; note_text: string; charge_id: string | null;
    charge_excluded: boolean; charge_posted: boolean; stock_summary: { id: string; lot_number: string; quantity: number }[] }[];
};

export function VisitActions({ appointment, user, ready, onRecorded }: {
  appointment: Appointment; user: AuthUser; ready: boolean; onRecorded: () => void;
}) {
  const [data, setData] = useState<Options>();
  const [editor, setEditor] = useState<Kind>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const endpoint = 'appointments/' + appointment.id + '/clinical-actions';
  const canBill = can(user, 'charges.write');
  const editable = can(user, 'clinical.write') && !['checked_out', 'cancelled', 'no_show'].includes(appointment.status);
  useEffect(() => {
    let active = true;
    api<Options>(endpoint).then(value => { if (active) { setData(value); setError(''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [endpoint, revision]);
  const saved = () => { setEditor(undefined); setRevision(value => value + 1); onRecorded(); };
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>One-step clinical actions</h2>
      <p>Record care, add it to the SOAP note, and capture any charge and stock use together.</p></div></div>
    <div className="detail-form billing-stack">
      {editable && <div className="actions">
        {(Object.entries(actionLabels) as [Kind, string][]).filter(([kind]) => kind === 'treatment' ? canBill
          : kind === 'prescription' ? can(user, 'clinical.sign') : true).map(([kind, label]) =>
          <button key={kind} type="button" className="btn" disabled={!ready || !data} onClick={() => setEditor(kind)}>
            <Icon name="plus" /> {label}</button>)}
      </div>}
      {editable && data && !ready && <p className="muted">Save any pending SOAP edits before recording an action.</p>}
      <Alert error={error} />
      {!data ? !error && <p role="status">Loading clinical actions…</p> : !data.actions.length ? <p className="muted">No one-step actions recorded.</p>
        : <div className="table-scroll"><table aria-label="Recorded one-step actions"><thead><tr><th>Clinical action</th><th>Note</th>
          <th>Charge</th><th>Stock</th></tr></thead><tbody>{data.actions.map(row => <tr key={row.id}>
          <td><strong>{actionLabels[row.kind]}</strong><br />{row.note_text}</td>
          <td><span className="note-state">{row.note_section === 'addendum' ? 'Signed addendum' : 'SOAP · ' + row.note_section}</span></td>
          <td>{row.charge_id ? <span className="note-state">{row.charge_excluded ? 'Excluded' : row.charge_posted ? 'Invoiced' : 'Draft charge'}</span> : '—'}</td>
          <td>{row.stock_summary.length ? row.stock_summary.map(move =>
            <div key={move.id}><span className="note-state">{-move.quantity} used · lot {move.lot_number}</span></div>) : '—'}</td>
        </tr>)}</tbody></table></div>}
    </div>
    {editor && data && (editor === 'prescription' ? <PrescriptionEditor id={appointment.patient_id}
      path={'patients/' + appointment.patient_id + '/prescriptions'} patient={appointment.patient}
      species={appointment.species} writer close={() => setEditor(undefined)} saved={saved} visit={{
        appointmentId: appointment.id, billingFields: canBill ? <ChargeFields catalog={data.catalog} kind={editor} /> : <p>No charge will be added.</p>,
      }} /> : <ActionEditor kind={editor} data={data} appointment={appointment} endpoint={endpoint} canBill={canBill}
        close={() => setEditor(undefined)} saved={saved} />)}
  </section>;
}

function ChargeFields({ catalog, kind, onItem }: { catalog: CatalogItem[]; kind: Kind; onItem?: (item?: CatalogItem) => void }) {
  const [selected, setSelected] = useState('');
  const options = kind === 'vaccine' ? catalog.filter(item => item.kind === 'product') : catalog;
  const item = options.find(row => row.id === selected);
  return <>
    <div className="form-grid">
      <label>{kind === 'vaccine' ? 'Vaccine catalog product' : 'Catalog item'}
        <select name="catalog_item_id" required={kind === 'treatment'} value={selected} onChange={event => {
          const value = event.target.value;
          setSelected(value); onItem?.(options.find(row => row.id === value));
        }}>
          <option value="">{kind === 'treatment' ? 'Select a service, product or bundle' : 'No charge'}</option>
          {options.map(row => <option key={row.id} value={row.id}>{row.code} · {row.description}{row.track_stock ? ' (tracked)' : ''}</option>)}
        </select>
      </label>
      {kind !== 'vaccine' && (item || kind === 'treatment') &&
        <label>Charge quantity<input name="charge_quantity" type="number" min="1" max="999" defaultValue="1" required /></label>}
    </div>
    {!!item?.components.length && <p>Bundle includes {item.components.map(part =>
      part.quantity + ' × ' + part.description + (part.track_stock ? ' (tracked)' : '')).join(', ')}.</p>}
  </>;
}

function ActionEditor({ kind, data, appointment, endpoint, canBill, close, saved }: {
  kind: 'treatment' | 'vaccine'; data: Options; appointment: Appointment; endpoint: string; canBill: boolean;
  close: () => void; saved: () => void;
}) {
  const [item, setItem] = useState<CatalogItem>();
  const [vaccineName, setVaccineName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmPatient = useConfirmPatient(appointment.patient_id, appointment.patient);
  const availableLots = data.lots.filter(lot => lot.item_id === item?.id);
  async function record(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    if (!confirmPatient('record ' + actionLabels[kind].toLowerCase())) return;
    setBusy(true); setError('');
    try {
      await api(endpoint, 'POST', { kind, catalog_item_id: item?.id, quantity: Number(values.charge_quantity || 1),
        ...(kind === 'vaccine' && { vaccination: { vaccine_name: vaccineName, stock_lot_id: values.stock_lot_id || undefined,
          lot_number: values.lot_number, dose: values.dose, route: values.route, site: values.site,
          tag_number: values.tag_number || undefined, administered_on: values.administered_on || undefined,
          due_on: values.due_on || undefined } }),
      });
      saved();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title={'Record ' + actionLabels[kind].toLowerCase()} hint={appointment.patient} onClose={() => { if (!busy) close(); }}>
    <form onSubmit={record}>
      <fieldset className="visit-vitals" disabled={busy}>
        <legend>Clinical action</legend>
        {canBill && <ChargeFields catalog={data.catalog} kind={kind} onItem={next => {
          setItem(next);
          if (kind === 'vaccine' && (!vaccineName || vaccineName === item?.description)) setVaccineName(next?.description ?? '');
        }} />}
        {kind === 'vaccine' && <div className="form-grid">
          <label>Vaccine name<input value={vaccineName} onChange={event => setVaccineName(event.target.value)} required maxLength={160} /></label>
          {item?.track_stock ? <label>Stock lot<select name="stock_lot_id" key={item.id} required><option value="">Select a lot</option>
            {availableLots.map(lot => <option key={lot.id} value={lot.id}>{lot.lot_number} · {lot.on_hand} available
              {lot.expires_on ? ' · expires ' + formatDate(lot.expires_on) : ''}</option>)}</select></label>
            : <label>Lot number<input name="lot_number" maxLength={80} /></label>}
          <label>Dose<input name="dose" maxLength={60} /></label>
          <label>Route<input name="route" maxLength={60} /></label>
          <label>Site<input name="site" maxLength={60} /></label>
          <label>Rabies tag<input name="tag_number" maxLength={60} /></label>
          <label>Administered on<input name="administered_on" type="date" defaultValue={appointment.local_date} /></label>
          <label>Next due date<input name="due_on" type="date" /></label>
        </div>}
        {item?.track_stock && !availableLots.length && kind === 'vaccine' && <p className="reconnecting">No unexpired stock is available for this vaccine.</p>}
      </fieldset>
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn" type="button" disabled={busy} onClick={close}>Close</button>
        <button className="btn primary" disabled={busy}>Record action</button></div>
    </form>
  </Dialog>;
}
