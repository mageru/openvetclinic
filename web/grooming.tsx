import { useEffect, useState, type FormEvent } from 'react';
import { api, can, errorText, money } from './api.js';
import type { AuthUser, Client, Clinic } from './api.js';
import { Alert, Dialog, Empty, formValues } from './ui.js';

const flow = [
  ['scheduled', 'Scheduled', 'Check in'], ['checked_in', 'Checked in', 'Start bathing'],
  ['bathing', 'Bathing', 'Start drying'], ['drying', 'Drying', 'Start styling'],
  ['styling', 'Styling', 'Mark ready for pickup'], ['ready_for_pickup', 'Ready for pickup', 'Confirm pickup'],
  ['picked_up', 'Picked up', ''], ['cancelled', 'Cancelled', ''],
] as const;
type Status = typeof flow[number][0];
type Service = { id: string; name: string; description: string; default_duration_min: number; price_minor: number;
  species_allowed: string; notes: string; active: boolean };
type GroomingRow = { id: string; patient_id: string; patient: string; species: string; client: string;
  service_id: string; service: string; groomer_staff_id: string; groomer: string; local_time: string; local_end_time: string;
  duration_min: number; status: Status; version: number; pickup_ready_at: string | null; picked_up_at: string | null;
  cancel_reason: string; coat_notes: string; style_instructions: string; special_handling: string };

function ServiceEditor({ services, clinic, close, changed }: {
  services: Service[]; clinic: Clinic; close: () => void; changed: () => void;
}) {
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const row = services.find(item => item.id === selected);
  async function save(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    setBusy(true); setError('');
    try {
      await api(row ? 'grooming/services/' + row.id : 'grooming/services', row ? 'PATCH' : 'POST', {
        ...values, default_duration_min: Number(values.default_duration_min), price_minor: Math.round(Number(values.price) * 100),
        active: values.active === 'on',
      });
      changed();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title="Grooming services" onClose={() => { if (!busy) close(); }}>
    <label>Service<select value={selected} disabled={busy} onChange={e => { select(e.target.value); setError(''); }}>
      <option value="">Add a service</option>
      {services.map(s => <option key={s.id} value={s.id}>{s.name}{s.active ? '' : ' (inactive)'}</option>)}
    </select></label>
    <form key={selected} onSubmit={save}>
      <div className="form-grid">
        <label>Service name<input name="name" maxLength={100} defaultValue={row?.name} required /></label>
        <label>Duration (minutes)<input name="default_duration_min" type="number" min={5} max={480} defaultValue={row?.default_duration_min ?? 60} required /></label>
        <label>Price ({clinic.currency})<input name="price" type="number" step=".01" min={0} max={100000} defaultValue={(row?.price_minor ?? 0) / 100} required /></label>
        <label>Species restriction<input name="species_allowed" maxLength={50} defaultValue={row?.species_allowed} placeholder="Any species" /></label>
      </div>
      <label>Description<textarea name="description" maxLength={500} defaultValue={row?.description} /></label>
      <label>Service notes<textarea name="notes" maxLength={500} defaultValue={row?.notes} /></label>
      <label className="checkbox-label"><input name="active" type="checkbox" defaultChecked={row?.active ?? true} /> Active</label>
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn primary" disabled={busy}>Save service</button></div>
    </form>
  </Dialog>;
}

function BookingEditor({ row, day, clinic, services, close, saved }: {
  row?: GroomingRow; day: string; clinic: Clinic; services: Service[]; close: () => void; saved: (day: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [clients, setClients] = useState<Client[]>([]);
  const [clientId, setClient] = useState('');
  const [patientId, setPatient] = useState(row?.patient_id ?? '');
  const [staff, setStaff] = useState<{id: string; name: string}[]>([]);
  const [groomerId, selectGroomer] = useState(row?.groomer_staff_id ?? '');
  const [serviceId, selectService] = useState(row?.service_id ?? '');
  const [duration, setDuration] = useState(row?.duration_min.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<typeof staff>('grooming/groomers', 'GET', undefined, { signal: controller.signal }).then(setStaff)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (row) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(search), 'GET', undefined, { signal: controller.signal }).then(setClients)
        .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, row]);
  const patients = clients.find(c => c.id === clientId)?.patients ?? [];
  const species = row?.species ?? patients.find(p => p.id === patientId)?.species;
  const availableServices = services.filter(s => s.id === row?.service_id ||
    (s.active && (!species || !s.species_allowed || species.trim().toLowerCase() === s.species_allowed.toLowerCase())));
  const selectedService = availableServices.find(s => s.id === serviceId);
  async function save(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    setBusy(true); setError('');
    try {
      await api(row ? 'grooming/appointments/' + row.id : 'grooming/appointments', row ? 'PATCH' : 'POST', {
        ...values, patient_id: patientId, duration_min: duration ? Number(duration) : undefined, version: row?.version,
      });
      saved(values.date);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={row ? 'Edit grooming appointment' : 'Book grooming'} onClose={() => { if (!busy) close(); }}>
    <form onSubmit={save}>
      {row ? <p><strong>{row.patient}</strong> · {row.client}</p> : <>
        <label>Find client or pet<input value={search} onChange={e => { setSearch(e.target.value); setClient(''); setPatient(''); selectService(''); setDuration(''); }} /></label>
        <div className="form-grid">
          <label>Client<select value={clientId} required onChange={e => { setClient(e.target.value); setPatient(''); selectService(''); setDuration(''); }}>
            <option value="">Select client</option>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select></label>
          <label>Patient<select value={patientId} required onChange={e => { setPatient(e.target.value); selectService(''); setDuration(''); }}>
            <option value="">Select patient</option>{patients.filter(p => !p.deceased).map(p => <option key={p.id} value={p.id}>{p.name} ({p.species})</option>)}
          </select></label>
        </div>
      </>}
      <div className="form-grid">
        <label>Groomer<select name="groomer_staff_id" required value={groomerId} onChange={e => selectGroomer(e.target.value)}>
          <option value="">Select groomer</option>
          {row && !staff.some(s => s.id === row.groomer_staff_id) && <option value={row.groomer_staff_id}>{row.groomer}</option>}
          {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
        <label>Service<select name="service_id" required value={serviceId} onChange={e => { selectService(e.target.value); setDuration(''); }}>
          <option value="">Select service</option>
          {availableServices.map(s => <option key={s.id} value={s.id}>{s.name} · {s.default_duration_min} min · {money(s.price_minor, clinic.currency)}</option>)}
        </select></label>
        <label>Date<input name="date" type="date" defaultValue={day} required /></label>
        <label>Start time<input name="time" type="time" defaultValue={row?.local_time ?? '09:00'} required /></label>
        <label>Duration override (minutes)<input type="number" min={5} max={480} value={duration} placeholder={selectedService?.default_duration_min.toString()} onChange={e => setDuration(e.target.value)} /></label>
      </div>
      {selectedService && (selectedService.description || selectedService.notes) &&
        <p>{[selectedService.description, selectedService.notes].filter(Boolean).join(' · ')}</p>}
      <label>Coat notes<textarea name="coat_notes" rows={2} maxLength={500} defaultValue={row?.coat_notes} /></label>
      <label>Style instructions<textarea name="style_instructions" rows={2} maxLength={500} defaultValue={row?.style_instructions} /></label>
      <label>Special handling<textarea name="special_handling" rows={2} maxLength={500} defaultValue={row?.special_handling} /></label>
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn primary" disabled={busy}>{row ? 'Save appointment' : 'Book grooming'}</button></div>
    </form>
  </Dialog>;
}

export function GroomingScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [day, setDay] = useState(clinic.today);
  const [revision, refresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ day: string; rows: GroomingRow[] }>();
  const [services, setServices] = useState<Service[]>([]);
  const [editor, setEditor] = useState<{ kind: 'service' | 'booking' | 'cancel'; row?: GroomingRow }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      api<GroomingRow[]>('grooming/appointments?date=' + day, 'GET', undefined, { signal: controller.signal }),
      api<Service[]>('grooming/services', 'GET', undefined, { signal: controller.signal }),
    ]).then(([rows, items]) => { setSnapshot({ day, rows }); setServices(items); setError(''); })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [day, revision]);
  function changed() { setEditor(undefined); refresh(r => r + 1); }
  async function transition(row: GroomingRow, status: Status, cancel_reason?: string) {
    setPending(true); setActionError('');
    try {
      await api('grooming/appointments/' + row.id + '/status', 'POST', { status, version: row.version, cancel_reason });
      changed();
    } catch (e) { setActionError(errorText(e)); }
    finally { setPending(false); }
  }
  const rows = snapshot?.day === day ? snapshot.rows : undefined;
  const manage = can(user, 'boarding.manage');
  const cancel = editor?.kind === 'cancel' ? editor.row : undefined;
  function time(value: string) {
    return new Intl.DateTimeFormat(undefined, { timeZone: clinic.time_zone, timeStyle: 'short' }).format(new Date(value));
  }
  return <>
    <header className="page-head"><div><div className="eyebrow">PATIENT SERVICES</div><h1>Grooming</h1>
      <p>Book services, follow grooming in progress, and see who is ready to go home.</p></div>
      <div className="actions">
        {can(user, 'schedules.manage') && <button className="btn" onClick={() => setEditor({ kind: 'service' })}>Manage services</button>}
        {manage && <button className="btn primary" onClick={() => setEditor({ kind: 'booking' })}>Book grooming</button>}
      </div>
    </header>
    <section className="panel detail-form">
      <label>Grooming date<input type="date" value={day} onChange={e => { if (e.target.value) setDay(e.target.value); }} /></label>
      {rows && <p role="status"><strong>{rows.filter(r => r.status === 'ready_for_pickup').length} ready for pickup</strong> · {rows.length} appointments</p>}
      <Alert error={error || (!cancel ? actionError : '')} />
      {!rows && !error && <p role="status">Loading grooming appointments…</p>}
      {rows?.length === 0 && <Empty>No grooming appointments for this date.</Empty>}
      <div className="workflow-stack">{rows?.map(row => {
        const index = flow.findIndex(([status]) => status === row.status);
        const [, label, action] = flow[index];
        return <article className="panel detail-form" key={row.id}>
          <h2>{row.patient} <span className={row.status === 'ready_for_pickup' ? 'badge badge-confirmed' : 'badge'}>{label}</span></h2>
          <p>{row.local_time}–{row.local_end_time} · {row.service} · Groomer: {row.groomer} · Client: {row.client}</p>
          {row.coat_notes && <p><strong>Coat:</strong> {row.coat_notes}</p>}
          {row.style_instructions && <p><strong>Style:</strong> {row.style_instructions}</p>}
          {row.special_handling && <p><strong>Special handling:</strong> {row.special_handling}</p>}
          {row.pickup_ready_at && <p>Ready since {time(row.pickup_ready_at)}{row.picked_up_at && ' · Picked up at ' + time(row.picked_up_at)}</p>}
          {row.cancel_reason && <p>Cancellation: {row.cancel_reason}</p>}
          {manage && action && <div className="actions">
            <button className="btn primary" disabled={pending} onClick={() => void transition(row, flow[index + 1][0])}>{action}</button>
            {row.status === 'scheduled' && <button className="btn" onClick={() => setEditor({ kind: 'booking', row })}>Edit booking</button>}
            <button className="btn" onClick={() => { setActionError(''); setEditor({ kind: 'cancel', row }); }}>Cancel booking</button>
          </div>}
        </article>;
      })}</div>
    </section>
    {editor?.kind === 'service' && <ServiceEditor clinic={clinic} services={services} close={() => setEditor(undefined)} changed={changed} />}
    {editor?.kind === 'booking' && <BookingEditor row={editor.row} day={day} clinic={clinic} services={services}
      close={() => setEditor(undefined)} saved={next => { setDay(next); changed(); }} />}
    {cancel && <Dialog title="Cancel grooming booking" onClose={() => { if (!pending) setEditor(undefined); }}>
      <form onSubmit={e => { const values = formValues(e); void transition(cancel, 'cancelled', values.cancel_reason); }}>
        <label>Cancellation reason<textarea name="cancel_reason" maxLength={500} required /></label>
        <Alert error={actionError} />
        <div className="dialog-actions"><button className="btn danger" disabled={pending}>Confirm cancellation</button></div>
      </form>
    </Dialog>}
  </>;
}
