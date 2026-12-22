import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { api, can, errorText } from './api.js';
import type { AuthUser, Client, Patient } from './api.js';
import { photoTypes, readPhoto } from './photo.js';
import { Alert, Dialog, Empty, Icon, PatientBanner, PetIcon, formValues } from './ui.js';

type Editor = { kind: 'client'; client?: Client } | { kind: 'patient'; owner: Client; patient?: Patient };

type ConsentEdits = { reminder_email?: boolean; reminder_sms?: boolean };

export function clientEditorPayload(values: ReturnType<typeof formValues>, client: Client | undefined, edits: ConsentEdits) {
  return { ...values, version: client?.version, ...edits };
}

export function Registry({ book, user }: { book: (patient: Patient) => void; user?: AuthUser }) {
  const [query, setQuery] = useState('');
  const [clients, setClients] = useState<Client[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const [revision, setRevision] = useState(0);
  const canWrite = can(user, 'clients.write');
  const canBook = can(user, 'appointments.book');
  const contactsOnly = user?.role === 'accounting' && !patientRegistryPermissions.some(permission => can(user, permission));
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(query)).then(rows => {
        if (current) { setClients(rows); setError(''); setLoading(false); }
      }).catch(e => { if (current) { setError(errorText(e)); setLoading(false); } });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [query, revision, contactsOnly]);
  return <>
    <header className="page-head"><div><div className="eyebrow">PATIENT REGISTRY</div><h1>Clients &amp; pets</h1>
      <p>{contactsOnly ? 'Look up client billing contacts.' : 'Find a client, manage their contact information, or add a patient.'}</p></div>
      {canWrite && <button className="btn primary" onClick={() => setEditor({ kind: 'client' })}><Icon name="plus" /> New client</button>}</header>
    <label className="search"><Icon name="search" />
      <input aria-label={contactsOnly ? 'Search client contacts' : 'Search clients and pets'}
        placeholder={contactsOnly ? 'Search by name, email or phone…' : 'Search by name, phone or microchip…'} value={query}
        onChange={e => { setQuery(e.target.value); setLoading(true); }} /></label>
    <Alert error={error} />
    {loading && <p className="muted" role="status">Searching…</p>}
    {!loading && !clients.length && !error && <Empty>No clients found. Try another search or add a new client.</Empty>}
    {!loading && <div className="registry-grid">{clients.map(client => <article className="panel client-card" key={client.id}>
      <div className="client-head"><div className="avatar">{client.name.split(/\s+/).slice(0, 2).map(n => n[0]).join('')}</div>
        <div><h2>{client.name}</h2><p>{[client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details yet'}</p></div>
        {canWrite && <button className="btn compact" onClick={() => setEditor({ kind: 'client', client })}>Edit client<span className="sr-only"> {client.name}</span></button>}
      </div>
      {!contactsOnly && <div className="client-pets"><div className="eyebrow">PATIENTS</div>
        {!client.patients.length && <p className="muted">No patients yet.</p>}
        {client.patients.map(p => <div className="pet-row" key={p.id}><PetIcon species={p.species} />
          <div><strong>{p.name}</strong><small>{p.species}{p.breed && ' · ' + p.breed}</small>
            {p.alerts && <small className="patient-alert">{p.alerts}</small>}</div>
          <div className="actions">
            {can(user, 'clinical.read') && <a className="btn compact" href={'#chart/' + p.id}>Chart<span className="sr-only"> for {p.name}</span></a>}
            {canWrite && <button className="btn compact" onClick={() => setEditor({ kind: 'patient', owner: client, patient: p })}>Edit<span className="sr-only"> {p.name}</span></button>}
            {canBook && <button className="btn compact soft" onClick={() => book(p)}>Book<span className="sr-only"> {p.name}</span></button>}
          </div>
        </div>)}
        {canWrite && <button className="btn link-btn" onClick={() => setEditor({ kind: 'patient', owner: client })}><Icon name="plus" size={16} /> Add pet<span className="sr-only"> for {client.name}</span></button>}
      </div>}
    </article>)}</div>}
    {editor && <RegistryEditor editor={editor} onClose={() => setEditor(undefined)} onSaved={() => {
      if (editor.kind === 'client' && !editor.client) setQuery('');
      setEditor(undefined); setRevision(v => v + 1);
    }} />}
  </>;
}

function RegistryEditor({ editor, onClose, onSaved }: { editor: Editor; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const client = editor.kind === 'client' ? editor.client : undefined;
  const patient = editor.kind === 'patient' ? editor.patient : undefined;
  const [email, setEmail] = useState(client?.email ?? '');
  const [phone, setPhone] = useState(client?.phone ?? '');
  const [emailEdit, setEmailEdit] = useState<boolean>();
  const [smsEdit, setSmsEdit] = useState<boolean>();
  const emailOptIn = emailEdit ?? (email.trim() === client?.email && client.reminder_email);
  const smsOptIn = smsEdit ?? (phone.trim() === client?.phone && client.reminder_sms);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    const values = formValues(event);
    setError(''); setSaving(true);
    try {
      if (editor.kind === 'client') {
        await api(client ? 'clients/' + client.id : 'clients', client ? 'PUT' : 'POST',
          clientEditorPayload(values, client, { reminder_email: emailEdit, reminder_sms: smsEdit }));
      } else {
        const photo = data.get('photo');
        const photo_data_url = photo instanceof File && photo.size ? await readPhoto(photo)
          : values.remove_photo === 'on' ? null : undefined;
        await api('clients/' + editor.owner.id + '/patients' + (patient ? '/' + patient.id : ''),
          patient ? 'PUT' : 'POST', { ...values, birth_date: values.birth_date || null, deceased: values.deceased === 'on',
            estimated_age_months: values.estimated_age_months ? Number(values.estimated_age_months) : null, photo_data_url });
      }
      onSaved();
    } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  }
  return <Dialog title={editor.kind === 'client' ? (client ? 'Edit client' : 'New client') : (patient ? 'Edit pet' : 'Add pet')}
    hint={editor.kind === 'patient' ? 'Client: ' + editor.owner.name : 'Enter the client’s contact information.'} onClose={onClose}>
    {patient && <PatientBanner id={patient.id} name={patient.name} species={patient.species} />}
    <form onSubmit={submit}>
      <label>{editor.kind === 'client' ? 'Full name' : 'Patient name'}<input name="name" required maxLength={100} defaultValue={client?.name ?? patient?.name} /></label>
      {editor.kind === 'client' ? <>
        <div className="form-grid">
          <label>Phone<input name="phone" type="tel" maxLength={40} value={phone} onChange={e => {
            if (e.target.value.trim() !== phone.trim()) setSmsEdit(undefined);
            setPhone(e.target.value);
          }} /></label>
          <label>Email<input name="email" type="email" maxLength={254} value={email} onChange={e => {
            if (e.target.value.trim() !== email.trim()) setEmailEdit(undefined);
            setEmail(e.target.value);
          }} required={emailOptIn} /></label>
        </div>
        <fieldset className="reminder-options"><legend>Appointment messages</legend>
          <p className="muted">Enable only channels the client has agreed to use. SMS numbers must include the country code (e.g. +13125550100).</p>
          <label><input type="checkbox" checked={emailOptIn} onChange={e => setEmailEdit(e.target.checked)} /> Email confirmations and reminders</label>
          <label><input type="checkbox" checked={smsOptIn} onChange={e => setSmsEdit(e.target.checked)} /> SMS confirmations and reminders</label>
          <label>Preferred channel for new bookings<select name="appointment_contact" defaultValue={client?.appointment_contact ?? 'any'}>
            <option value="any">Any opted-in channel</option><option value="email">Prefer email</option><option value="sms">Prefer SMS</option>
          </select></label>
        </fieldset>
      </> : <>
        <div className="form-grid">
          <label>Species<input name="species" list="species" required maxLength={50} defaultValue={patient?.species} />
            <datalist id="species">{['Dog', 'Cat', 'Rabbit', 'Bird', 'Reptile', 'Other'].map(s => <option key={s} value={s} />)}</datalist></label>
          <label>Breed<input name="breed" maxLength={80} defaultValue={patient?.breed} /></label>
          <label>Sex<select name="sex" defaultValue={patient?.sex ?? 'Unknown'}>
            {[...new Set(['Unknown', 'Female', 'Male', ...(patient ? [patient.sex] : [])])].map(s => <option key={s}>{s}</option>)}</select></label>
          <label>Birth date<input name="birth_date" type="date" defaultValue={patient?.birth_date ?? ''} /></label>
          <label>Estimated age (months, if birth date unknown)<input name="estimated_age_months" type="number" min="0" max="2400"
            defaultValue={patient?.estimated_age_months ?? ''} /></label>
          <label>Reproductive status<select name="reproductive_status" defaultValue={patient?.reproductive_status ?? 'Unknown'}>
            {['Unknown', 'Intact', 'Spayed', 'Neutered'].map(s => <option key={s}>{s}</option>)}</select></label>
          <label>Color / markings<input name="markings" maxLength={160} defaultValue={patient?.markings} /></label>
          <label>Rabies tag<input name="rabies_tag" maxLength={50} defaultValue={patient?.rabies_tag} /></label>
          <label>Microchip<input name="microchip" maxLength={50} defaultValue={patient?.microchip} /></label>
          <label>Insurer<input name="insurer" maxLength={120} defaultValue={patient?.insurer} /></label>
          <label>Insurance policy number<input name="insurance_policy" maxLength={100} defaultValue={patient?.insurance_policy} /></label>
          <label>Patient photo (up to 250 KB)<input name="photo" type="file" accept={photoTypes} /></label>
        </div>
        {patient && <label className="billing-check"><input name="remove_photo" type="checkbox" /> Remove existing photo</label>}
        <label>Patient alerts<textarea name="alerts" rows={2} maxLength={500} defaultValue={patient?.alerts} /></label>
        {patient && <fieldset className="reminder-options"><legend>Patient status</legend>
          <label><input name="deceased" type="checkbox" defaultChecked={patient.deceased} /> Patient is deceased (suppress appointment reminders)</label>
        </fieldset>}
      </>}
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={saving}>{saving ? 'Saving…' : editor.kind === 'patient' ? 'Save pet' : 'Save client'}</button></div>
    </form>
  </Dialog>;
}
