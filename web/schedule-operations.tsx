import { Fragment, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, can, errorText, formatDay, formatTime, triageApi, waitlistApi } from './api.js';
import type { Appointment, AuthUser, Client, Clinic, OfferChannel, TriageEntry, TriagePriority, TriageStatus, TriageUpdate, WaitlistEntry, WaitlistInput } from './api.js';
import { Alert, Dialog, Empty, formValues, Icon } from './ui.js';

function PatientPicker({ patientId, onChange }: { patientId: string; onChange: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const [clients, setClients] = useState<Client[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(search), 'GET', undefined, { signal: controller.signal })
        .then(setClients).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search]);
  return <>
    <label>Find a client or pet<input value={search} placeholder="Name, phone or microchip" onChange={e => {
      onChange(''); setClients([]); setError(''); setSearch(e.target.value);
    }} /></label>
    <label>Patient<select required value={patientId} onChange={e => onChange(e.target.value)}>
      <option value="">Select a patient</option>
      {clients.map(client => {
        const patients = client.patients.filter(patient => !patient.deceased);
        return patients.length > 0 && <optgroup label={client.name} key={client.id}>
          {patients.map(patient => <option key={patient.id} value={patient.id}>{patient.name} · {client.name}</option>)}
        </optgroup>;
      })}
    </select></label>
    <Alert error={error} />
  </>;
}

const appointmentLabel = (instant: string, clinic: Clinic) =>
  formatDay(instant, clinic.time_zone) + ' at ' + formatTime(instant, clinic);
const pretty = (status: string) => status.charAt(0).toUpperCase() + status.slice(1).replaceAll('_', ' ');
const providersFor = (clinic: Clinic, typeId: string) => {
  const type = clinic.types.find(type => type.id === typeId);
  const providers = type?.provider_role === 'technician' ? clinic.technicians : clinic.doctors;
  const eligible = type?.eligible_primary_provider_ids;
  return eligible?.length ? providers.filter(provider => eligible.includes(provider.id)) : providers;
};

export function Waitlist({ clinic, user, onChange }: { clinic: Clinic; user?: AuthUser; onChange: () => void }) {
  const [rows, setRows] = useState<WaitlistEntry[]>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState(false);
  const [offering, setOffering] = useState<WaitlistEntry>();
  const [cancelling, setCancelling] = useState<WaitlistEntry>();
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const canBook = can(user, 'appointments.book');
  useEffect(() => {
    let active = true;
    function load(passive = false) {
      waitlistApi.list(passive).then(entries => { if (active) { setRows(entries); setLoadError(''); } })
        .catch(e => { if (active) setLoadError(errorText(e)); });
    }
    load();
    const timer = window.setInterval(() => load(true), 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, [revision]);

  function saved(message: string) {
    setAdding(false); setOffering(undefined); setCancelling(undefined); setNotice(message);
    refresh(value => value + 1); onChange();
  }
  async function respond(action: 'accept' | 'decline' | 'cancel', id: string) {
    setBusy(true); setError(''); setNotice('');
    try {
      await waitlistApi[action](id);
      saved(action === 'accept' ? 'Offer accepted and appointment booked.' : action === 'decline' ? 'Offer declined.' : 'Waitlist entry cancelled.');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  return <section className="panel">
    <div className="panel-head"><div><h2>Appointment waitlist</h2><p>Offer an earlier visit by SMS or email. The slot stays open until the offer is accepted.</p></div>
      <div className="actions">
        <button className="btn" onClick={() => refresh(value => value + 1)}>Refresh waitlist</button>
        {canBook && <button className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={16} /> Add to waitlist</button>}
      </div>
    </div>
    {!cancelling && <Alert error={error || loadError} />}
    {notice && <p className="workflow-notice" role="status">{notice}</p>}
    {!rows && !loadError && <p className="workflow-notice" role="status">Loading waitlist…</p>}
    {rows?.length === 0 && <Empty>No waitlist entries.</Empty>}
    {!!rows?.length && <div className="table-scroll"><table>
      <thead><tr><th>Patient / client</th><th>Visit preferences</th><th>Status</th><th>Latest offer</th>{canBook && <th>Actions</th>}</tr></thead>
      <tbody>{rows.map(row => {
        const offer = row.latest_offer;
        const open = row.status === 'waiting' || row.status === 'offered';
        return <Fragment key={row.id}><tr>
          <td><strong>{row.patient}</strong><small>{row.client}</small>{row.notes && <small>{row.notes}</small>}</td>
          <td><strong>{row.type}</strong><small>{formatDay(row.earliest_date)} – {formatDay(row.latest_date)} · {pretty(row.preferred_time_window)}</small>
            <small>{row.preferred_provider ?? 'Any eligible provider'}</small>
            {row.current_starts_at && <small>Current: {appointmentLabel(row.current_starts_at, clinic)}</small>}
          </td>
          <td><span className={'badge badge-' + (row.status === 'booked' ? 'confirmed' : row.status === 'cancelled' ? 'cancelled' : 'booked')}>
            {pretty(row.status)}</span></td>
          <td>{offer ? <>
            <span className={'badge badge-' + (offer.status === 'sent' ? 'confirmed' : offer.status === 'failed' ? 'cancelled' : 'booked')}>
              {pretty(offer.status)} · {offer.channel === 'sms' ? 'SMS' : 'Email'}</span>
            <small>{appointmentLabel(offer.slot_starts_at, clinic)}</small>
            {row.status === 'offered' && <small>Expires {appointmentLabel(offer.expires_at, clinic)}</small>}
          </> : '—'}</td>
          {canBook && <td><div className="actions">
            {row.status === 'waiting' && <button className="btn compact primary" aria-expanded={offering?.id === row.id}
              onClick={() => setOffering(offering?.id === row.id ? undefined : row)}>Offer slot</button>}
            {row.status === 'offered' && offer?.status === 'sent' && <>
              <button className="btn compact primary" disabled={busy} onClick={() => void respond('accept', offer.id)}>Accept offer</button>
              <button className="btn compact" disabled={busy} onClick={() => void respond('decline', offer.id)}>Decline offer</button>
            </>}
            {open && <button className="btn compact" disabled={busy} onClick={() => { setError(''); setCancelling(row); }}>Cancel entry</button>}
          </div></td>}
        </tr>{offering?.id === row.id && row.status === 'waiting' && <tr><td colSpan={5}>
          <OfferSlot entry={offering} clinic={clinic} onClose={() => setOffering(undefined)} onSaved={() => saved('Offer queued for delivery.')} />
        </td></tr>}</Fragment>;
      })}</tbody>
    </table></div>}
    {adding && <AddWaitlist clinic={clinic} onClose={() => setAdding(false)} onSaved={() => saved('Patient added to the waitlist.')} />}
    {cancelling && <Dialog title="Cancel waitlist entry?" hint={cancelling.patient + ' · ' + cancelling.type}
      onClose={() => { if (!busy) setCancelling(undefined); }}>
      <p>This closes the waitlist entry and any open offer. Existing appointments will not be changed.</p>
      <Alert error={error} /><div className="dialog-actions">
        <button className="btn" disabled={busy} onClick={() => setCancelling(undefined)}>Keep entry</button>
        <button className="btn primary" disabled={busy} onClick={() => void respond('cancel', cancelling.id)}>Cancel entry</button>
      </div>
    </Dialog>}
  </section>;
}

function AddWaitlist({ clinic, onClose, onSaved }: { clinic: Clinic; onClose: () => void; onSaved: () => void }) {
  const [patientId, setPatientId] = useState('');
  const [typeId, setTypeId] = useState('');
  const [upcoming, setUpcoming] = useState<Appointment[]>();
  const [lookupError, setLookupError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!patientId) return;
    let active = true;
    waitlistApi.upcoming(patientId).then(items => { if (active) setUpcoming(items); })
      .catch(e => { if (active) setLookupError(errorText(e)); });
    return () => { active = false; };
  }, [patientId]);
  const appointments = upcoming?.filter(row => row.type_id === typeId);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    setBusy(true); setError('');
    try {
      await waitlistApi.create({
        patient_id: patientId, type_id: typeId, earliest_date: data.earliest_date, latest_date: data.latest_date,
        preferred_provider_id: data.preferred_provider_id || null, current_appointment_id: data.current_appointment_id || null,
        preferred_time_window: data.preferred_time_window as WaitlistInput['preferred_time_window'], notes: data.notes,
      });
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Add to waitlist" onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <PatientPicker patientId={patientId} onChange={id => { setUpcoming(undefined); setLookupError(''); setPatientId(id); }} />
      <div className="form-grid">
        <label>Visit type<select required value={typeId} onChange={e => setTypeId(e.target.value)}>
          <option value="">Select a type</option>{clinic.types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select></label>
        <label>Preferred provider (optional)<select name="preferred_provider_id" key={typeId} disabled={!typeId}>
          <option value="">Any eligible provider</option>
          {providersFor(clinic, typeId).map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}
        </select></label>
        <label>Earliest date<input name="earliest_date" type="date" min={clinic.today} defaultValue={clinic.today} required /></label>
        <label>Latest date<input name="latest_date" type="date" min={clinic.today} required /></label>
        <label>Preferred time window<select name="preferred_time_window">
          <option value="any">Any time</option><option value="morning">Morning</option><option value="afternoon">Afternoon</option>
        </select></label>
      </div>
      <label>Current appointment (optional)<select name="current_appointment_id" key={patientId + typeId} disabled={!appointments?.length}>
        <option value="">{patientId && !upcoming && !lookupError ? 'Loading upcoming visits…'
          : 'None — book a new visit'}</option>
        {appointments?.map(row => <option key={row.id} value={row.id}>{appointmentLabel(row.starts_at, clinic)} · {row.provider}</option>)}
      </select><small>Link an upcoming visit to call the client if an earlier slot opens.</small></label>
      <Alert error={lookupError} />
      <label>Notes<textarea rows={2} name="notes" maxLength={500} /></label>
      <Alert error={error} /><div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>Add to waitlist</button>
      </div>
    </form>
  </Dialog>;
}

function OfferSlot({ entry, clinic, onClose, onSaved }: { entry: WaitlistEntry; clinic: Clinic; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const providers = providersFor(clinic, entry.type_id)
    .filter(staff => !entry.preferred_provider_id || staff.id === entry.preferred_provider_id);
  const [providerId, setProviderId] = useState(providers.some(staff => staff.id === entry.preferred_provider_id) ? entry.preferred_provider_id! : '');
  const [assistantId, setAssistantId] = useState('');
  const type = clinic.types.find(type => type.id === entry.type_id);
  const requiresTechnician = type?.requires_technician;
  const showAssistant = requiresTechnician || type?.provider_role !== 'technician';
  const eligibleTechnicians = type?.eligible_technician_ids;
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    setBusy(true); setError('');
    try {
      await waitlistApi.offer(entry.id, { date: data.date, time: data.time, provider_id: data.provider_id,
        technician_id: data.technician_id || null, channel: data.channel ? data.channel as OfferChannel : undefined });
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <form className="workflow-inline-form" aria-label={'Offer slot for ' + entry.patient} onSubmit={submit}>
      <div className="form-grid">
        <label>Date<input name="date" type="date" min={entry.earliest_date > clinic.today ? entry.earliest_date : clinic.today}
          max={entry.latest_date} required /></label>
        <label>Start time<input name="time" type="time" required /></label>
        <label>Provider<select name="provider_id" required value={providerId} onChange={event => {
          const next = event.target.value;
          setProviderId(next);
          if (next === assistantId) setAssistantId('');
        }}>
          <option value="">Select a provider</option>{providers
            .map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}
        </select></label>
        {showAssistant && <label>Assisting technician<select name="technician_id" required={requiresTechnician}
          value={assistantId} onChange={event => setAssistantId(event.target.value)}>
          <option value="">{requiresTechnician ? 'Select a technician' : 'None'}</option>
          {clinic.technicians.filter(staff => staff.id !== providerId &&
            (!eligibleTechnicians?.length || eligibleTechnicians.includes(staff.id)))
            .map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}
        </select></label>}
        <label>Delivery channel<select name="channel">
          <option value="">Use client preference</option><option value="sms">SMS</option><option value="email">Email</option>
        </select></label>
      </div>
      <Alert error={error} /><div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>Send offer</button>
      </div>
    </form>;
}

const priorities: Record<TriagePriority, { label: string; color: string }> = {
  critical: { label: 'Critical', color: 'cancelled' }, urgent: { label: 'Urgent', color: 'checked_in' },
  stable: { label: 'Stable', color: 'confirmed' },
};
const triageActions: Partial<Record<TriageStatus, [TriageStatus, string][]>> = {
  waiting: [['in_treatment', 'Start treatment'], ['left', 'Left']],
  in_treatment: [['admitted', 'Admit'], ['discharged', 'Discharge'], ['left', 'Left']],
};
function priorityOptions() {
  return Object.entries(priorities).map(([value, priority]) => <option key={value} value={value}>{priority.label}</option>);
}
function waitTime(row: TriageEntry, now: number) {
  const end = row.seen_at ?? row.resolved_at;
  const minutes = Math.max(0, Math.floor(((end ? Date.parse(end) : now) - Date.parse(row.arrived_at)) / 60000));
  return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : minutes + ' min';
}

export function TriageBoardSummary() {
  const [rows, setRows] = useState<TriageEntry[]>();
  useEffect(() => {
    let active = true;
    const load = () => triageApi.list({ passive: true }).then(items => { if (active) setRows(items); })
      .catch(() => { if (active) setRows(undefined); });
    void load();
    const timer = window.setInterval(load, 15000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  const waiting = rows?.filter(row => row.status === 'waiting');
  return <aside className="panel workflow-banner" aria-label="Emergency triage summary">
    <div className="actions"><strong>Emergency triage</strong>
      {waiting && (waiting.length ? Object.entries(priorities).map(([key, priority]) =>
        <span key={key} className={'badge badge-' + priority.color}>{priority.label}: {waiting.filter(row => row.priority === key).length}</span>)
        : <span className="muted">No patients waiting</span>)}
    </div>
    <a className="btn compact" href="#schedule/triage">Open triage queue</a>
  </aside>;
}

export function EmergencyTriage({ clinic, user }: { clinic: Clinic; user?: AuthUser }) {
  const [rows, setRows] = useState<TriageEntry[]>();
  const [includeResolved, setIncludeResolved] = useState(false);
  const [add, setAdd] = useState(false);
  const [revision, refresh] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const canUpdate = can(user, 'appointments.status');
  useEffect(() => {
    let active = true;
    function load(passive = false) {
      triageApi.list({ includeResolved, passive }).then(data => { if (active) { setRows(data); setLoadError(''); } })
        .catch(e => { if (active) setLoadError(errorText(e)); });
    }
    load();
    const timer = window.setInterval(() => { load(true); setNow(Date.now()); }, 15000);
    return () => { active = false; window.clearInterval(timer); };
  }, [includeResolved, revision]);
  async function update(row: TriageEntry, change: Omit<TriageUpdate, 'version'>) {
    setBusy(true); setActionError('');
    try { await triageApi.update(row.id, { version: row.version, ...change }); }
    catch (e) { setActionError(errorText(e)); }
    finally { refresh(value => value + 1); setBusy(false); }
  }
  return <section className="panel">
    <div className="panel-head"><div><h2>Emergency triage</h2><p>Walk-ins are ordered by priority, then time of arrival.</p></div>
      <div className="actions">
        <label className="workflow-checkbox"><input type="checkbox" checked={includeResolved}
          onChange={e => setIncludeResolved(e.target.checked)} /> Include resolved</label>
        {canUpdate && <button className="btn primary" onClick={() => setAdd(true)}><Icon name="plus" size={16} /> Register walk-in</button>}
      </div>
    </div>
    <Alert error={actionError || loadError} />
    {!rows && !loadError && <p className="workflow-notice" role="status">Loading triage queue…</p>}
    {rows?.length === 0 && <Empty>No patients in the triage queue.</Empty>}
    {!!rows?.length && <div className="table-scroll"><table>
      <thead><tr><th>Priority / wait</th><th>Patient / client</th><th>Chief complaint / vitals</th><th>Provider</th><th>Status</th>{canUpdate && <th>Actions</th>}</tr></thead>
      <tbody>{rows.map(row => {
        const priority = priorities[row.priority];
        const actions = triageActions[row.status];
        return <tr key={row.id}>
          <td><span className={'badge badge-' + priority.color}>{priority.label}</span><small>{waitTime(row, now)} wait</small></td>
          <td><strong>{row.patient}</strong><small>{row.client}</small></td>
          <td><strong>{row.chief_complaint}</strong><small>{row.vitals_summary || 'No vitals recorded'}</small>
            {row.triage_notes && <small>{row.triage_notes}</small>}</td>
          <td>{canUpdate && actions
            ? <select aria-label={'Assigned provider for ' + row.patient} className="compact action-select" value={row.assigned_provider_id ?? ''}
                disabled={busy} onChange={e => void update(row, { assigned_provider_id: e.target.value || null })}>
                <option value="">Unassigned</option>
                {row.assigned_provider_id && !clinic.doctors.some(staff => staff.id === row.assigned_provider_id) &&
                  <option value={row.assigned_provider_id}>{row.assigned_provider} (inactive)</option>}
                {clinic.doctors.map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}
              </select>
            : row.assigned_provider ?? 'Unassigned'}</td>
          <td>{pretty(row.status)}</td>
          {canUpdate && <td>{actions ? <div className="actions">
            <select className="compact action-select" aria-label={'Re-triage priority for ' + row.patient} disabled={busy} value={row.priority}
              onChange={e => void update(row, { priority: e.target.value as TriagePriority })}>{priorityOptions()}</select>
            {actions.map(([status, label]) => <button key={status} className={'btn compact' + (status === 'in_treatment' ? ' primary' : '')}
              disabled={busy} onClick={() => void update(row, { status })}>{label}</button>)}
          </div> : '—'}</td>}
        </tr>;
      })}</tbody>
    </table></div>}
    {add && <RegisterWalkIn clinic={clinic} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); refresh(value => value + 1); }} />}
  </section>;
}

function RegisterWalkIn({ clinic, onClose, onSaved }: { clinic: Clinic; onClose: () => void; onSaved: () => void }) {
  const [patientId, setPatientId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = formValues(event);
    setBusy(true); setError('');
    try {
      await triageApi.register({ patient_id: patientId, priority: data.priority as TriagePriority, chief_complaint: data.chief_complaint,
        vitals_summary: data.vitals_summary, triage_notes: data.triage_notes, assigned_provider_id: data.assigned_provider_id || null });
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Register walk-in" onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <PatientPicker patientId={patientId} onChange={setPatientId} />
      <div className="form-grid">
        <label>Triage priority<select name="priority" required defaultValue="">
          <option value="" disabled>Select a priority</option>{priorityOptions()}
        </select></label>
        <label>Assigned provider<select name="assigned_provider_id">
          <option value="">Unassigned</option>{clinic.doctors.map(staff => <option key={staff.id} value={staff.id}>{staff.name}</option>)}
        </select></label>
      </div>
      <label>Chief complaint<input name="chief_complaint" maxLength={500} required /></label>
      <label>Vitals summary<textarea name="vitals_summary" rows={2} maxLength={1000} /></label>
      <label>Triage notes<textarea name="triage_notes" rows={2} maxLength={2000} /></label>
      <Alert error={error} /><div className="dialog-actions">
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy}>Register walk-in</button>
      </div>
    </form>
  </Dialog>;
}
