import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { depositMethods } from '../shared/billing.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { api, can, errorText, ledgerLabels, methods, money, positiveMinor, formatDate, formatDateTime } from './api.js';
import type { AuthUser, Client, ClientAccount, Clinic, Patient, PatientStatus } from './api.js';
import { ClientProfileDetails, ClientProfileFields, MarketingConsentFields, profileValues } from './client-profile.js';
import { InsurancePoliciesDialog } from './insurance.js';
import { photoTypes, readPhoto } from './photo.js';
import { RegistryActionDialog, type RegistryAction } from './registry-actions.js';
import type { Species } from './species.js';
import { Alert, Dialog, Empty, Icon, PatientBanner, PetIcon, formValues } from './ui.js';
import { WellnessEnrollmentDialog } from './wellness.js';

type Editor = { kind: 'client'; client?: Client } | { kind: 'patient'; owner: Client; patient?: Patient };

type ConsentEdits = { reminder_email?: boolean; reminder_sms?: boolean; marketing_email?: boolean; marketing_sms?: boolean };

export function clientEditorPayload(values: ReturnType<typeof formValues>, client: Client | undefined, edits: ConsentEdits) {
  return { ...values, version: client?.version, ...edits };
}

export function Registry({ book, clinic, user, clientId }: { book: (patient: Patient) => void; clinic: Clinic; user?: AuthUser; clientId?: string }) {
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [clients, setClients] = useState<Client[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const [account, setAccount] = useState<Client>();
  const [details, setDetails] = useState<Client>();
  const [insurance, setInsurance] = useState<Patient>();
  const [wellness, setWellness] = useState<{ patient: Patient; owner: Client }>();
  const [action, setAction] = useState<RegistryAction>();
  const [revision, setRevision] = useState(0);
  const canWrite = can(user, 'clients.write');
  const canBook = can(user, 'appointments.book');
  const canViewPatientBilling = can(user, 'billing.read') || can(user, 'billing.write');
  const contactsOnly = user?.role === 'accounting' && !patientRegistryPermissions.some(permission => can(user, permission));
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      api<Client[]>('clients?' + new URLSearchParams({ q: query, tag, ...(clientId ? { client: clientId } : {}) })).then(rows => {
        if (current) { setClients(rows); setError(''); setLoading(false); }
      }).catch(e => { if (current) { setError(errorText(e)); setLoading(false); } });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [query, tag, revision, contactsOnly, clientId]);
  return <>
    <header className="page-head"><div><div className="eyebrow">PATIENT REGISTRY</div><h1>Clients &amp; pets</h1>
      <p>{contactsOnly ? 'Look up client billing contacts.' : 'Find a client, manage their contact information, or add a patient.'}</p></div>
      {canWrite && <button className="btn primary" onClick={() => setEditor({ kind: 'client' })}><Icon name="plus" /> New client</button>}</header>
    {clientId ? <a className="btn" href="#clients">All clients &amp; pets</a> : <div className="registry-filters"><label className="search"><Icon name="search" />
      <input aria-label={contactsOnly ? 'Search client contacts' : 'Search clients and pets'}
        placeholder={'Search by ' + (contactsOnly ? 'name, email, phone' : 'name, phone, microchip') +
          (can(user, 'billing.read') ? ' or invoice number…' : '…')} value={query}
        maxLength={100} onChange={e => { setQuery(e.target.value); setLoading(true); }} /></label>
      {!contactsOnly && <label><input aria-label="Filter by client tag" placeholder="Filter by tag…" value={tag} maxLength={40}
        onChange={e => { setTag(e.target.value); setLoading(true); }} /></label>}
    </div>}
    <Alert error={error} />
    {loading && <p className="muted" role="status">Searching…</p>}
    {!loading && !clients.length && !error && <Empty>No clients found. Try another search or add a new client.</Empty>}
    {!loading && <div className="registry-grid">{clients.map(client => <article className="panel client-card" key={client.id}>
      <div className="client-head"><div className="avatar">{client.name.split(/\s+/).slice(0, 2).map(n => n[0]).join('')}</div>
        <div><h2>{client.name}</h2><p>{[client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details yet'}</p></div>
        {canWrite && <button className="btn compact" onClick={() => setEditor({ kind: 'client', client })}>Edit client<span className="sr-only"> {client.name}</span></button>}
      </div>
      {!contactsOnly && <div className="registry-client-profile">
        {!!client.tags.length && <div className="registry-tags">{client.tags.map(value => <button className="badge" type="button" key={value}
          onClick={() => setTag(tag === value ? '' : value)} aria-pressed={tag === value}>{value}</button>)}</div>}
        {client.alerts && <p className="patient-alert">{client.alerts}</p>}
        <div className="actions">
          <button className="btn compact" onClick={() => setDetails(client)}>Client details<span className="sr-only"> for {client.name}</span></button>
          {canWrite && can(user, 'billing.override') && <button className="btn compact" onClick={() => setAction({ kind: 'client-merge', owner: client })}>Merge client
            <span className="sr-only"> {client.name}</span></button>}
        </div>
      </div>}
      {!contactsOnly && <div className="client-pets"><div className="eyebrow">PATIENTS</div>
        {!client.patients.length && <p className="muted">No patients yet.</p>}
        {client.patients.map(p => <div className="pet-row" key={p.id}><PetIcon species={p.species} />
          <div><strong>{p.name}</strong><small>{p.species}{p.breed && ' · ' + p.breed}</small>
            {p.status !== 'active' && <small className={p.deceased ? 'patient-alert' : 'muted'}>{patientStatuses[p.status]}
              {p.deceased_on && ' · ' + formatDate(p.deceased_on)}</small>}
            {p.alerts && <small className="patient-alert">{p.alerts}</small>}</div>
          <div className="actions">
            {can(user, 'clinical.read') && <a className="btn compact" href={'#chart/' + p.id}>Chart<span className="sr-only"> for {p.name}</span></a>}
            {canWrite && <button className="btn compact" onClick={() => setEditor({ kind: 'patient', owner: client, patient: p })}>Edit<span className="sr-only"> {p.name}</span></button>}
            {canBook && !p.deceased && <button className="btn compact soft" onClick={() => book(p)}>Book<span className="sr-only"> {p.name}</span></button>}
            {(canWrite || canViewPatientBilling) && <select className="action-select" aria-label={'More actions for ' + p.name} value=""
              onChange={e => {
                const kind = e.target.value;
                if (kind === 'insurance') setInsurance(p);
                else if (kind === 'wellness') setWellness({ patient: p, owner: client });
                else if (kind === 'history' || kind === 'transfer' || kind === 'patient-merge') setAction({ kind, owner: client, patient: p });
              }}>
              <option value="">More…</option>
              {canWrite && <>
                <option value="history">Ownership &amp; bereavement</option>
                {!p.deceased && <option value="transfer">Transfer ownership</option>}
                <option value="patient-merge">Merge patient</option>
              </>}
              {canViewPatientBilling && <>
                <option value="wellness">Wellness plan</option>
                <option value="insurance">Pet insurance policies</option>
              </>}
            </select>}
          </div>
        </div>)}
        {canWrite && <button className="btn link-btn" onClick={() => setEditor({ kind: 'patient', owner: client })}><Icon name="plus" size={16} /> Add pet<span className="sr-only"> for {client.name}</span></button>}
      </div>}
      {can(user, 'billing.read') && <button className="btn link-btn" onClick={() => setAccount(client)}>
        <Icon name="receipt" size={16} /> Account &amp; Ledger<span className="sr-only"> for {client.name}</span></button>}
    </article>)}</div>}
    {editor && <RegistryEditor editor={editor} onClose={() => setEditor(undefined)} onSaved={() => {
      if (editor.kind === 'client' && !editor.client) setQuery('');
      setEditor(undefined); setRevision(v => v + 1);
    }} />}
    {account && <AccountLedger key={account.id} client={account} user={user} onClose={() => setAccount(undefined)} />}
    {insurance && <InsurancePoliciesDialog key={insurance.id} patient={insurance} user={user} close={() => setInsurance(undefined)} />}
    {wellness && <WellnessEnrollmentDialog key={wellness.patient.id} {...wellness} clinic={clinic} user={user} close={() => setWellness(undefined)} />}
    {details && <Dialog title="Client details" hint={details.name} onClose={() => setDetails(undefined)}>
      <ClientProfileDetails client={details} clinic={clinic} user={user} />
    </Dialog>}
    {action && <RegistryActionDialog action={action} close={() => setAction(undefined)} saved={(name, destinationId) => {
      setAction(undefined);
      if (action.kind === 'client-merge' && clientId === action.owner.id && location.hash === '#clients/' + clientId) {
        location.hash = 'clients/' + destinationId;
        return;
      }
      if (!clientId) setQuery(name);
      setTag(''); setLoading(true); setRevision(v => v + 1);
    }} />}
  </>;
}

function AccountLedger({ client, user, onClose }: { client: Client; user?: AuthUser; onClose: () => void }) {
  const [account, setAccount] = useState<ClientAccount>();
  const [editor, setEditor] = useState<'deposit' | 'tax'>();
  const [exempt, setExempt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const path = 'clients/' + client.id;
  useEffect(() => {
    let current = true;
    api<ClientAccount>(path + '/account').then(next => { if (current) setAccount(next); })
      .catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [path]);
  function openEditor(next: typeof editor) {
    setError(''); setNotice(''); setEditor(next);
    setExempt(account?.tax_exempt ?? false);
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    const amount = editor === 'deposit' ? positiveMinor(values.amount) : null;
    if (editor === 'deposit' && amount === null) { setError('Enter a positive amount with up to two decimal places.'); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      if (editor === 'deposit') {
        await api(path + '/deposits', 'POST', {
          amount_minor: amount, method: values.method, payer_name: values.payer || undefined,
          processor_ref: values.reference || undefined, note: values.note || undefined,
        });
        setNotice('Deposit recorded.');
      } else {
        await api(path + '/tax-exemption', 'PUT', { tax_exempt: exempt, reason: values.reason });
        setNotice('Tax exemption updated.');
      }
      setEditor(undefined);
      setAccount(await api<ClientAccount>(path + '/account'));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Account & Ledger" hint={client.name} onClose={() => { if (!busy) onClose(); }}>
    <div className="billing-stack client-account">
      <Alert error={error} />{notice && <p className="reconnecting" role="status">{notice}</p>}
      {!account && !error && <p role="status">Loading client account…</p>}
      {account && <>
        <div className="billing-fields">
          <div><div className="eyebrow">BALANCE DUE</div><strong>{money(account.balance_due_minor, account.currency)}</strong></div>
          <div><div className="eyebrow">AVAILABLE CREDIT</div><strong>{money(account.available_credit_minor, account.currency)}</strong></div>
          <div><div className="eyebrow">RECORDED DEPOSITS</div><strong>{money(account.total_deposits_minor, account.currency)}</strong></div>
        </div>
        <p>Tax status: {account.tax_exempt ? 'Exempt · ' + account.tax_exempt_reason : 'Taxable'}</p>
        <div className="billing-inline">
          {can(user, 'billing.write') && <button type="button" className="btn primary" disabled={busy} onClick={() => openEditor('deposit')}>Record deposit</button>}
          {can(user, 'billing.override') && <button type="button" className="btn" disabled={busy} onClick={() => openEditor('tax')}>Edit tax exemption</button>}
        </div>
        {editor && <form key={editor} className="billing-stack variance-review" onSubmit={save}>
          <h3>{editor === 'deposit' ? 'Record client deposit' : 'Update tax exemption'}</h3>
          <fieldset disabled={busy} className="billing-fields">
            {editor === 'deposit' ? <>
              <label>Amount ({account.currency})<input name="amount" inputMode="decimal" placeholder="0.00" required /></label>
              <label>Payment method<select name="method">{depositMethods.map(method => <option key={method} value={method}>{methods[method]}</option>)}</select></label>
              <label>Payer name (optional)<input name="payer" maxLength={120} /></label>
              <label>Processor reference (optional)<input name="reference" placeholder="Token only; no card data" /></label>
              <label>Note (optional)<input name="note" maxLength={500} /></label>
            </> : <>
              <label className="billing-check"><input type="checkbox" checked={exempt} onChange={e => setExempt(e.target.checked)} /> Tax-exempt client</label>
              <label>Reason<input name="reason" maxLength={500} required={exempt} defaultValue={account.tax_exempt_reason ?? ''} /></label>
            </>}
          </fieldset>
          <div className="detail-actions"><button className="btn" type="button" disabled={busy} onClick={() => openEditor(undefined)}>Cancel</button>
            <button className="btn primary" disabled={busy}>{editor === 'deposit' ? 'Save deposit' : 'Save tax exemption'}</button></div>
        </form>}
        <h3>Invoices</h3>
        {!account.invoices.length ? <p className="muted">No posted invoices yet.</p> :
          <div className="table-scroll"><table><thead><tr><th>Invoice</th><th>Status</th><th>Total</th><th>Balance due</th></tr></thead>
            <tbody>{account.invoices.map(invoice => <tr key={invoice.id}>
              <td><a href={'#checkout/' + invoice.appointment_id} onClick={onClose}>#{invoice.invoice_number}</a></td><td>{invoice.status}</td>
              <td>{money(invoice.total_minor, account.currency)}</td><td>{money(invoice.balance_due_minor, account.currency)}</td>
            </tr>)}</tbody></table></div>}
        <h3>Payment history</h3>
        {!account.ledger.length ? <p className="muted">No ledger entries yet.</p> :
          <div className="table-scroll"><table><thead><tr><th>When</th><th>Entry</th><th>Amount</th><th>Details</th></tr></thead>
            <tbody>{account.ledger.map(entry => <tr key={entry.kind + entry.id}>
              <td><time dateTime={entry.recorded_at}>{formatDateTime(entry.recorded_at)}</time></td>
              <td>{ledgerLabels[entry.kind]}{entry.invoice_number && <small className="price-source">Invoice #{entry.invoice_number}</small>}</td>
              <td>{money(entry.amount_minor, account.currency)}</td>
              <td>{[entry.method && methods[entry.method], entry.payer_name, entry.processor_ref, entry.reason].filter(Boolean).join(' · ') || '—'}</td>
            </tr>)}</tbody></table></div>}
      </>}
    </div>
  </Dialog>;
}

const patientStatuses = { active: 'Active', inactive: 'Inactive', deceased: 'Deceased', transferred: 'Transferred' } satisfies Record<PatientStatus, string>;

function RegistryEditor({ editor, onClose, onSaved }: { editor: Editor; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const client = editor.kind === 'client' ? editor.client : undefined;
  const patient = editor.kind === 'patient' ? editor.patient : undefined;
  const [species, setSpecies] = useState(patient?.species ?? '');
  const [speciesList, setSpeciesList] = useState<Species[]>([]);
  const [speciesError, setSpeciesError] = useState('');
  const patientEditor = editor.kind === 'patient';
  useEffect(() => {
    if (!patientEditor) return;
    const controller = new AbortController();
    api<Species[]>('species', 'GET', undefined, { signal: controller.signal }).then(setSpeciesList)
      .catch(e => { if (!controller.signal.aborted) setSpeciesError(errorText(e)); });
    return () => controller.abort();
  }, [patientEditor]);
  const breeds = speciesList.find(row => row.name.toLowerCase() === species.trim().toLowerCase())?.breeds ?? [];
  const [household, setHousehold] = useState(client?.household ?? []);
  const [status, setStatus] = useState<PatientStatus>(patient?.status ?? 'active');
  const [email, setEmail] = useState(client?.email ?? '');
  const [phone, setPhone] = useState(client?.phone ?? '');
  const [emailEdit, setEmailEdit] = useState<boolean>();
  const [smsEdit, setSmsEdit] = useState<boolean>();
  const [marketingEmail, setMarketingEmail] = useState<boolean>();
  const [marketingSms, setMarketingSms] = useState<boolean>();
  const emailOptIn = emailEdit ?? (email.trim() === client?.email && client.reminder_email);
  const smsOptIn = smsEdit ?? (phone.trim() === client?.phone && client.reminder_sms);
  async function submit(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    const values = formValues(event);
    if (editor.kind === 'patient' && status === 'deceased' && !patient?.deceased &&
      !window.confirm(`Mark ${patient?.name || values.name.trim()} as deceased? This cancels upcoming appointments and stops reminders.`)) return;
    setError(''); setSaving(true);
    try {
      if (editor.kind === 'client') {
        await api(client ? 'clients/' + client.id : 'clients', client ? 'PUT' : 'POST',
          { ...clientEditorPayload(values, client, { reminder_email: emailEdit, reminder_sms: smsEdit,
            marketing_email: marketingEmail, marketing_sms: marketingSms }), ...profileValues(values, household) });
      } else {
        const photo = data.get('photo');
        const photo_data_url = photo instanceof File && photo.size ? await readPhoto(photo)
          : values.remove_photo === 'on' ? null : undefined;
        await api('clients/' + editor.owner.id + '/patients' + (patient ? '/' + patient.id : ''),
          patient ? 'PUT' : 'POST', { ...values, birth_date: values.birth_date || null, status, deceased_on: values.deceased_on || null,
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
            if (e.target.value.trim() !== phone.trim()) { setSmsEdit(undefined); setMarketingSms(undefined); }
            setPhone(e.target.value);
          }} /></label>
          <label>Email<input name="email" type="email" maxLength={254} value={email} onChange={e => {
            if (e.target.value.trim() !== email.trim()) { setEmailEdit(undefined); setMarketingEmail(undefined); }
            setEmail(e.target.value);
          }} required={emailOptIn || marketingEmail} /></label>
        </div>
        <fieldset className="reminder-options"><legend>Appointment and preventive care messages</legend>
          <p className="muted">Enable only channels the client has agreed to use. SMS numbers must include the country code (e.g. +13125550100).</p>
          <label><input type="checkbox" checked={emailOptIn} onChange={e => setEmailEdit(e.target.checked)} /> Email confirmations and reminders</label>
          <label><input type="checkbox" checked={smsOptIn} onChange={e => setSmsEdit(e.target.checked)} /> SMS confirmations and reminders</label>
          <label>Preferred channel for new bookings<select name="appointment_contact" defaultValue={client?.appointment_contact ?? 'any'}>
            <option value="any">Any opted-in channel</option><option value="email">Prefer email</option><option value="sms">Prefer SMS</option>
          </select></label>
        </fieldset>
        <MarketingConsentFields email={marketingEmail ?? (email.trim() === client?.email && client.marketing_email)}
          sms={marketingSms ?? (phone.trim() === client?.phone && client.marketing_sms)}
          setEmail={setMarketingEmail} setSms={setMarketingSms} />
        <ClientProfileFields client={client} household={household} setHousehold={setHousehold} />
      </> : <>
        <div className="form-grid">
          <label>Species<input name="species" list="patient-species" required maxLength={50} value={species} onChange={e => setSpecies(e.target.value)} />
            <datalist id="patient-species">{speciesList.map(s => <option key={s.id} value={s.name} />)}</datalist></label>
          <label>Breed<input name="breed" list="patient-breeds" maxLength={80} defaultValue={patient?.breed} />
            <datalist id="patient-breeds">{breeds.map(b => <option key={b.id} value={b.name} />)}</datalist></label>
          <Alert error={speciesError && 'Species suggestions could not be loaded. You can still enter species and breed manually.'} />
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
          <label>Patient photo (up to 250 KB)<input name="photo" type="file" accept={photoTypes} /></label>
        </div>
        {patient && <label className="billing-check"><input name="remove_photo" type="checkbox" /> Remove existing photo</label>}
        <label>Patient alerts<textarea name="alerts" rows={2} maxLength={500} defaultValue={patient?.alerts} /></label>
        <fieldset className="registry-status"><legend>Patient lifecycle</legend>
          <label>Status<select value={status} onChange={e => setStatus(e.target.value as PatientStatus)}>
            {Object.entries(patientStatuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {status === 'deceased' && <>
            <p className="muted">Saving suppresses reminders and recalls and cancels upcoming appointments. You can log or email a sympathy card afterwards.</p>
            <label>Date of death<input name="deceased_on" type="date" defaultValue={patient?.deceased_on ?? ''} /></label>
            <label>Cause of death<input name="deceased_cause" maxLength={500} defaultValue={patient?.deceased_cause} /></label>
          </>}
        </fieldset>
      </>}
      <Alert error={error} /><div className="dialog-actions"><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={saving}>{saving ? 'Saving…' : editor.kind === 'patient' ? 'Save pet' : 'Save client'}</button></div>
    </form>
  </Dialog>;
}
