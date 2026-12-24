import { useEffect, useRef, useState, type FormEvent } from 'react';
import { clinicSettingsApi, errorText, formatDay, formatTime } from './api.js';
import type { ClinicAppointmentType, ClinicAppointmentTypeInput, ClinicHour, ClinicResource, ClinicResourceInput, ClinicSettingsResponse } from './api.js';
import { SpeciesSettings } from './species.js';
import { Alert, formValues } from './ui.js';

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const categories = ['exam', 'surgery', 'dental', 'imaging', 'treatment', 'general'];
const emptyResource: ClinicResourceInput = { name: '', kind: 'room', category: 'exam', notes: '', active: true };
const emptyType: ClinicAppointmentTypeInput = {
  id: '', name: '', duration_minutes: 30, color: '#286348', provider_role: 'veterinarian',
  requires_technician: false, is_procedure: false, required_room_category: null, required_equipment_ids: [], active: true,
  is_telemedicine: false, online_bookable: false, online_allow_new_clients: true, online_provider_ids: [], eligible_provider_ids: [],
  online_lead_time_hours: 2, online_max_days_ahead: 30, online_deposit_cents: 0,
};

export const categoryName = (category: string) => category.charAt(0).toUpperCase() + category.slice(1);

function useSettingsSave() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function save(operation: () => Promise<string>) {
    setBusy(true); setError(''); setNotice('');
    try { setNotice(await operation()); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return { busy, save, feedback: <><Alert error={error} />{notice && <p className="settings-notice" role="status">{notice}</p>}</> };
}

function HoursSettings({ initial }: { initial: ClinicHour[] }) {
  const [hours, setHours] = useState(() => weekdays.map((_, weekday) => initial.find(row => row.weekday === weekday) ??
    { weekday, is_closed: false, open_time: '08:00', close_time: '18:00' }));
  const { save, busy, feedback } = useSettingsSave();
  function change(weekday: number, fields: Partial<ClinicHour>) {
    setHours(rows => rows.map(row => row.weekday === weekday ? { ...row, ...fields } : row));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(async () => {
      const result = await clinicSettingsApi.saveHours(hours.map(row => row.is_closed
        ? { ...row, open_time: row.open_time || '08:00', close_time: row.close_time || '18:00' } : row));
      setHours(result.hours);
      return 'Opening hours saved.';
    });
  }
  return <section className="panel">
    <div className="panel-head"><div><h2>Opening Hours</h2><p>Set regular hours for each day in the clinic’s local time.</p></div></div>
    <form onSubmit={submit}>
      <div className="table-scroll"><table className="hours-table">
        <thead><tr><th>Day</th><th>Closed</th><th>Open time</th><th>Close time</th></tr></thead>
        <tbody>{hours.map(row => {
          const day = weekdays[row.weekday];
          return <tr key={row.weekday}><th scope="row">{day}</th>
            <td><input type="checkbox" aria-label={day + ' closed'} checked={row.is_closed} disabled={busy}
              onChange={e => change(row.weekday, { is_closed: e.target.checked })} /></td>
            <td><input type="time" aria-label={day + ' open time'} value={row.open_time} disabled={busy || row.is_closed} required
              onChange={e => change(row.weekday, { open_time: e.target.value })} /></td>
            <td><input type="time" aria-label={day + ' close time'} value={row.close_time} disabled={busy || row.is_closed} required
              onChange={e => change(row.weekday, { close_time: e.target.value })} /></td></tr>;
        })}</tbody>
      </table></div>
      <div className="detail-form">{feedback}<button className="btn primary" disabled={busy}>Save hours</button></div>
    </form>
  </section>;
}

function ClosureSettings({ initial }: { initial: ClinicSettingsResponse['closures'] }) {
  const [closures, setClosures] = useState(initial);
  const [allDay, setAllDay] = useState(true);
  const { save, busy, feedback } = useSettingsSave();
  function submit(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const fields = formValues(event);
    void save(async () => {
      const closure = await clinicSettingsApi.addClosure({
        closure_date: fields.closure_date, all_day: allDay, start_time: allDay ? null : fields.start_time,
        end_time: allDay ? null : fields.end_time, reason: fields.reason,
      });
      setClosures(rows => [...rows, closure].sort((a, b) => a.closure_date.localeCompare(b.closure_date) ||
        (a.start_time ?? '').localeCompare(b.start_time ?? '')));
      form.reset(); setAllDay(true);
      const flagged = closure.flagged_appointments.length;
      return flagged ? `Closure added. ${flagged} appointment${flagged === 1 ? '' : 's'} flagged for review.` : 'Closure added.';
    });
  }
  return <section className="panel">
    <div className="panel-head"><div><h2>Holidays &amp; Closures</h2><p>Block a full day or part of a day. Affected appointments are flagged for review.</p></div></div>
    <form className="detail-form clinic-settings-form" onSubmit={submit}>
      <div className="form-grid">
        <label>Date<input name="closure_date" type="date" required /></label>
        <label className="workflow-checkbox"><input type="checkbox" checked={allDay} onChange={e => setAllDay(e.target.checked)} /> All day</label>
        {!allDay && <>
          <label>Start time<input name="start_time" type="time" required /></label>
          <label>End time<input name="end_time" type="time" required /></label>
        </>}
      </div>
      <label>Reason<input name="reason" required maxLength={300} /></label>
      <div><button className="btn primary" disabled={busy}>Add closure</button></div>
      {feedback}
    </form>
    {closures.length ? <div className="table-scroll"><table>
      <thead><tr><th>Date</th><th>Time</th><th>Reason</th><th>Actions</th></tr></thead>
      <tbody>{closures.map(row => <tr key={row.id}>
        <td>{formatDay(row.closure_date)}</td><td>{row.all_day ? 'All day' : `${formatTime(row.start_time ?? '')}–${formatTime(row.end_time ?? '')}`}</td><td>{row.reason}</td>
        <td><button type="button" className="btn compact" disabled={busy} aria-label={'Delete closure: ' + row.reason}
          onClick={() => void save(async () => {
            await clinicSettingsApi.deleteClosure(row.id);
            setClosures(rows => rows.filter(item => item.id !== row.id));
            return 'Closure deleted.';
          })}>Delete</button></td>
      </tr>)}</tbody>
    </table></div> : <p className="workflow-body muted">No closures configured.</p>}
  </section>;
}

function ResourceForm({ row, onSave, onCancel, busy }: {
  row: ClinicResourceInput; onSave: (fields: ClinicResourceInput) => void; onCancel?: () => void; busy: boolean;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    const fields = formValues(event);
    onSave({ name: fields.name, kind: fields.kind as ClinicResourceInput['kind'], category: fields.category,
      notes: fields.notes, active: Boolean(fields.active) });
  }
  return <form className="clinic-settings-form" onSubmit={submit}>
    <div className="form-grid">
      <label>Name<input name="name" defaultValue={row.name} required maxLength={100} /></label>
      <label>Kind<select name="kind" defaultValue={row.kind}><option value="room">Room</option><option value="equipment">Equipment</option></select></label>
      <label>Category<select name="category" defaultValue={row.category}>
        {[...new Set([...categories, row.category])].map(category => <option key={category} value={category}>{categoryName(category)}</option>)}
      </select></label>
      <label className="workflow-checkbox"><input type="checkbox" name="active" defaultChecked={row.active} /> Active</label>
    </div>
    <label>Notes<textarea name="notes" defaultValue={row.notes} maxLength={500} rows={2} /></label>
    <div className="actions">
      <button className="btn primary" disabled={busy}>{onCancel ? 'Save resource' : 'Add resource'}</button>
      {onCancel && <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>}
    </div>
  </form>;
}

function ResourceSettings({ resources, onUpdate }: { resources: ClinicResource[]; onUpdate: (resource: ClinicResource) => void }) {
  const [editing, setEditing] = useState<string>();
  const [newForm, resetNewForm] = useState(0);
  const { save, busy, feedback } = useSettingsSave();
  return <section className="panel">
    <div className="panel-head"><div><h2>Rooms &amp; Equipment</h2><p>Manage assignable spaces and equipment. Inactive resources cannot be booked.</p></div></div>
    <div className="detail-form">
      <ResourceForm key={newForm} row={emptyResource} busy={busy} onSave={fields => void save(async () => {
        onUpdate(await clinicSettingsApi.addResource(fields)); resetNewForm(key => key + 1);
        return 'Resource added.';
      })} />
      {feedback}
    </div>
    {resources.length ? <div className="table-scroll"><table>
      <thead><tr><th>Resource</th><th>Kind / category</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{resources.flatMap(row => [
        <tr key={row.id}>
          <td><strong>{row.name}</strong>{row.notes && <small>{row.notes}</small>}</td>
          <td>{categoryName(row.kind)} · {categoryName(row.category)}</td><td><span className="badge">{row.active ? 'Active' : 'Inactive'}</span></td>
          <td><div className="actions">
            <button className="btn compact" disabled={busy} aria-label={'Edit ' + row.name} onClick={() => setEditing(row.id)}>Edit</button>
            <button className="btn compact" disabled={busy} aria-label={(row.active ? 'Deactivate ' : 'Activate ') + row.name}
              onClick={() => void save(async () => {
                onUpdate(await clinicSettingsApi.updateResource(row.id, { active: !row.active }));
                if (row.id === editing) setEditing(undefined);
                return row.active ? 'Resource deactivated.' : 'Resource activated.';
              })}>{row.active ? 'Deactivate' : 'Activate'}</button>
          </div></td>
        </tr>,
        ...(editing === row.id ? [<tr key={row.id + '-editor'}><td colSpan={4}>
          <ResourceForm row={row} busy={busy} onCancel={() => setEditing(undefined)} onSave={fields => void save(async () => {
            onUpdate(await clinicSettingsApi.updateResource(row.id, fields)); setEditing(undefined);
            return 'Resource saved.';
          })} />
        </td></tr>] : []),
      ])}</tbody>
    </table></div> : <p className="workflow-body muted">No rooms or equipment configured.</p>}
  </section>;
}

export function eligibleStaffOptions(staff: ClinicSettingsResponse['online_staff'], role: ClinicAppointmentType['provider_role']) {
  return staff.filter(person => person.active && (person.role === role || person.role === 'technician'));
}

function TypeForm({ row, resources, staff, editing, busy, onSave, onCancel }: {
  row: ClinicAppointmentTypeInput; resources: ClinicResource[]; staff: ClinicSettingsResponse['online_staff']; editing?: boolean; busy: boolean;
  onSave: (type: ClinicAppointmentTypeInput) => void; onCancel?: () => void;
}) {
  const roomCategories = [...new Set([...categories, ...resources.filter(r => r.kind === 'room').map(r => r.category),
    ...(row.required_room_category ? [row.required_room_category] : [])])];
  const equipment = resources.filter(r => r.kind === 'equipment' && (r.active || row.required_equipment_ids.includes(r.id)));
  const [role, setRole] = useState(row.provider_role);
  const [providers, setProviders] = useState(row.online_provider_ids);
  const [eligibleProviders, setEligibleProviders] = useState(row.eligible_provider_ids);
  const [eligibleError, setEligibleError] = useState('');
  const eligibleStaff = eligibleStaffOptions(staff, role);
  function submit(event: FormEvent<HTMLFormElement>) {
    const ids = new FormData(event.currentTarget).getAll('required_equipment_ids').map(String);
    const fields = formValues(event);
    const requiresTechnician = Boolean(fields.requires_technician);
    const selectedStaff = eligibleStaff.filter(person => eligibleProviders.includes(person.id));
    const eligibleIds = selectedStaff.map(person => person.id);
    const eligibleChanged = eligibleIds.length !== row.eligible_provider_ids.length ||
      eligibleIds.some(id => !row.eligible_provider_ids.includes(id));
    if (eligibleIds.length && (!editing || eligibleChanged || role !== row.provider_role ||
        role === 'technician' && requiresTechnician && !row.requires_technician)) {
      const primary = selectedStaff.filter(person => person.role === role);
      if (!primary.length) {
        setEligibleError('Select at least one active eligible staff member with the required primary provider role.');
        return;
      }
      if (role === 'technician' && requiresTechnician && primary.length < 2) {
        setEligibleError('Select at least two distinct active eligible technicians for the primary and assisting roles.');
        return;
      }
    }
    setEligibleError('');
    onSave({
      id: row.id || fields.id, name: fields.name, duration_minutes: Number(fields.duration_minutes), color: fields.color,
      provider_role: role, requires_technician: requiresTechnician,
      is_procedure: Boolean(fields.is_procedure), required_room_category: fields.required_room_category || null,
      required_equipment_ids: ids, eligible_provider_ids: eligibleIds, active: Boolean(fields.active),
      is_telemedicine: Boolean(fields.is_telemedicine), online_bookable: Boolean(fields.online_bookable),
      online_allow_new_clients: Boolean(fields.online_allow_new_clients), online_provider_ids: providers,
      online_lead_time_hours: Number(fields.online_lead_time_hours), online_max_days_ahead: Number(fields.online_max_days_ahead),
      online_deposit_cents: Number(fields.online_deposit_cents),
    });
  }
  return <form className="clinic-settings-form" onSubmit={submit}>
    <div className="form-grid">
      {!editing && <label>ID (slug)<input name="id" placeholder="e.g. wellness-exam" required maxLength={40} pattern="[a-z0-9]+(?:(?:-|_)[a-z0-9]+)*" /></label>}
      <label>Name<input name="name" defaultValue={row.name} required maxLength={100} /></label>
      <label>Duration (minutes)<input name="duration_minutes" defaultValue={row.duration_minutes} type="number" min={5} max={480} required /></label>
      <label>Color<input name="color" defaultValue={row.color} type="color" /></label>
      <label>Allowed provider<select name="provider_role" value={role} onChange={event => {
        const nextRole = event.target.value === 'technician' ? 'technician' : 'veterinarian';
        setRole(nextRole);
        setEligibleProviders(ids => eligibleStaffOptions(staff, nextRole).filter(person => ids.includes(person.id)).map(person => person.id));
        setProviders([]);
      }}>
        <option value="veterinarian">Doctor (DVM)</option><option value="technician">Technician</option>
      </select></label>
      <label>Required room category<select name="required_room_category" defaultValue={row.required_room_category ?? ''}>
        <option value="">None</option>{roomCategories.map(category => <option key={category} value={category}>{categoryName(category)}</option>)}
      </select></label>
    </div>
    <div className="clinic-checks">
      <label className="workflow-checkbox"><input type="checkbox" name="requires_technician" defaultChecked={row.requires_technician} /> Requires assisting technician</label>
      <label className="workflow-checkbox"><input type="checkbox" name="is_procedure" defaultChecked={row.is_procedure} /> Procedure</label>
      <label className="workflow-checkbox"><input type="checkbox" name="is_telemedicine" defaultChecked={row.is_telemedicine} /> Video visit</label>
      <label className="workflow-checkbox"><input type="checkbox" name="active" defaultChecked={row.active} /> Active</label>
    </div>
    <fieldset className="workflow-fields"><legend>Required equipment</legend>
      {equipment.length ? <div className="clinic-checks">{equipment.map(item =>
        <label className="workflow-checkbox" key={item.id}><input type="checkbox" name="required_equipment_ids" value={item.id}
          defaultChecked={row.required_equipment_ids.includes(item.id)} /> {item.name}{!item.active ? ' (inactive)' : ''}</label>
      )}</div> : <p className="muted">No active equipment configured.</p>}
    </fieldset>
    <fieldset className="workflow-fields"><legend>Online booking rules</legend>
      <div className="clinic-checks">
        <label className="workflow-checkbox"><input type="checkbox" name="online_bookable" defaultChecked={row.online_bookable} /> Show in online booking</label>
        <label className="workflow-checkbox"><input type="checkbox" name="online_allow_new_clients"
          defaultChecked={row.online_allow_new_clients} /> Allow new clients</label>
      </div>
      <div className="form-grid">
        <label>Minimum notice (hours)<input name="online_lead_time_hours" type="number" required min={0} max={168}
          defaultValue={row.online_lead_time_hours} /></label>
        <label>Days available ahead<input name="online_max_days_ahead" type="number" required min={1} max={180}
          defaultValue={row.online_max_days_ahead} /></label>
        <label>Required deposit (cents)<input name="online_deposit_cents" type="number" required min={0} max={2147483647}
          defaultValue={row.online_deposit_cents} /></label>
      </div>
      <strong>Eligible online providers</strong>
      <p className="muted">Leave all unchecked to allow any active provider in the selected role.</p>
      <div className="clinic-checks">{staff.filter(person => (person.role === role && person.active) || providers.includes(person.id))
        .map(person => <label className="workflow-checkbox" key={person.id}>
          <input type="checkbox" checked={providers.includes(person.id)} onChange={event => setProviders(ids => event.target.checked
            ? [...ids, person.id] : ids.filter(id => id !== person.id))} />{person.name}{person.active ? '' : ' (inactive)'}
        </label>)}</div>
    </fieldset>
    <fieldset className="workflow-fields">
      <legend>Eligible Providers</legend>
      <Alert error={eligibleError} />
      <p className="muted">Leave all unchecked to allow any active staff member with the required role. If you select staff,
        include a primary provider. Assisting technicians are restricted when any technicians are selected.</p>
      <div className="clinic-checks">{eligibleStaff.map(person => <label className="workflow-checkbox" key={person.id}>
        <input type="checkbox" checked={eligibleProviders.includes(person.id)} onChange={event => setEligibleProviders(ids =>
          event.target.checked ? [...ids, person.id] : ids.filter(id => id !== person.id))} />
        {person.name} ({person.role === 'veterinarian' ? 'DVM' : 'Technician'})
      </label>)}</div>
    </fieldset>
    <div className="actions">
      <button className="btn primary" disabled={busy}>{editing ? 'Save appointment type' : 'Add appointment type'}</button>
      {onCancel && <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>}
    </div>
  </form>;
}

function TypeSettings({ initial, resources, staff }: {
  initial: ClinicAppointmentType[]; resources: ClinicResource[]; staff: ClinicSettingsResponse['online_staff'];
}) {
  const [types, setTypes] = useState(initial);
  const [editing, setEditing] = useState<ClinicAppointmentType>();
  const [newForm, resetNewForm] = useState(0);
  const { save, busy, feedback } = useSettingsSave();
  const editor = useRef<HTMLDivElement>(null);
  function submit(input: ClinicAppointmentTypeInput) {
    void save(async () => {
      if (editing) {
        const { id, required_equipment_ids, online_provider_ids, eligible_provider_ids, ...fields } = input;
        const unchanged = required_equipment_ids.length === editing.required_equipment_ids.length &&
          required_equipment_ids.every(item => editing.required_equipment_ids.includes(item));
        const providersUnchanged = online_provider_ids.length === editing.online_provider_ids.length &&
          online_provider_ids.every(id => editing.online_provider_ids.includes(id));
        const eligibleUnchanged = eligible_provider_ids.length === editing.eligible_provider_ids.length &&
          eligible_provider_ids.every(id => editing.eligible_provider_ids.includes(id));
        const updated = await clinicSettingsApi.updateAppointmentType(id, { ...fields,
          ...(unchanged ? {} : { required_equipment_ids }), ...(providersUnchanged ? {} : { online_provider_ids }),
          ...(eligibleUnchanged ? {} : { eligible_provider_ids }) });
        setTypes(rows => rows.map(type => type.id === id ? updated : type)); setEditing(undefined);
        return 'Appointment type saved.';
      }
      const created = await clinicSettingsApi.addAppointmentType(input);
      setTypes(rows => [...rows, created]); resetNewForm(key => key + 1);
      return 'Appointment type added.';
    });
  }
  return <section className="panel">
    <div className="panel-head"><div><h2>Appointment Types</h2><p>Set default duration, eligible staff, and required rooms or equipment.</p></div></div>
    <div className="detail-form" ref={editor}>
      {editing && <h3 className="clinic-editor-title">Edit {editing.name}</h3>}
      <TypeForm key={editing?.id ?? newForm} row={editing ?? emptyType} resources={resources} staff={staff} busy={busy}
        editing={Boolean(editing)} onSave={submit} onCancel={editing ? () => setEditing(undefined) : undefined} />
      {feedback}
    </div>
    {types.length ? <div className="table-scroll"><table>
      <thead><tr><th>Appointment type</th><th>Duration / provider</th><th>Requirements</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{types.map(row => <tr key={row.id}>
        <td><strong className="type-title"><i className="type-dot" style={{ background: row.color }} />{row.name}</strong><small>{row.id}</small></td>
        <td>{row.duration_minutes} min · {row.provider_role === 'veterinarian' ? 'DVM' : 'Technician'}
          <small>{row.eligible_provider_ids.length ? `${row.eligible_provider_ids.length} eligible: ${row.eligible_provider_ids
            .map(id => staff.find(person => person.id === id)?.name ?? 'Unknown staff').join(', ')}` : 'Any staff in the required role'}</small>
        </td>
        <td>{[row.required_room_category && categoryName(row.required_room_category) + ' room',
          row.requires_technician && 'Assisting technician', ...row.required_equipment_ids.map(id => resources.find(r => r.id === id)?.name)]
          .filter(Boolean).join(', ') || 'None'}</td>
        <td><span className="badge">{row.active ? 'Active' : 'Inactive'}</span>
          {row.online_bookable && <span className="badge">Online</span>}{row.is_telemedicine && <span className="badge">Video</span>}</td>
        <td><button className="btn compact" disabled={busy} aria-label={'Edit ' + row.name} onClick={() => {
          setEditing(row);
          editor.current?.scrollIntoView({ block: 'nearest' });
        }}>Edit</button></td>
      </tr>)}</tbody>
    </table></div> : <p className="workflow-body muted">No appointment types configured.</p>}
  </section>;
}

export function ClinicSettingsScreen({ manageSpecies }: { manageSpecies: boolean }) {
  const [settings, setSettings] = useState<ClinicSettingsResponse>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    clinicSettingsApi.get().then(data => { if (current) setSettings(data); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, []);
  function updateResource(resource: ClinicResource) {
    setSettings(previous => previous && { ...previous, resources: [...previous.resources.filter(r => r.id !== resource.id), resource]
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)) });
  }
  return <>
    <header className="page-head"><div><div className="eyebrow">ADMINISTRATION</div><h1>Clinic settings</h1>
      <p>Manage when the clinic is open and what appointments need to run.</p></div></header>
    <Alert error={error} />
    {!settings && !error && <p role="status">Loading clinic settings…</p>}
    {settings && <div className="workflow-stack">
      <HoursSettings initial={settings.hours} />
      <ClosureSettings initial={settings.closures} />
      <ResourceSettings resources={settings.resources} onUpdate={updateResource} />
      <TypeSettings initial={settings.appointment_types} resources={settings.resources} staff={settings.online_staff} />
      {manageSpecies && <SpeciesSettings />}
    </div>}
  </>;
}
