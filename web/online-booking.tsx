import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, errorText, formatDateTime, formatTime, type DateTimePreferences } from './api.js';
import { useBookingPreflight } from './booking-preflight.js';
import type { Appointment, ClinicBranding, PortalSummary } from './api.js';
import { Alert, SkipLink } from './ui.js';

type Provider = { id: string; name: string };
type VisitType = {
  id: string; name: string; duration_minutes: number; is_telemedicine: boolean; online_allow_new_clients: boolean;
  online_lead_time_hours: number; online_max_days_ahead: number; online_deposit_cents: number; providers: Provider[];
};
type BookingConfig = DateTimePreferences & { branding: ClinicBranding; today: string; currency: string; types: VisitType[]; species: string[] };
type Slot = { time: string; providers: Provider[] };
type Pet = { key: number; name: string; species: string; breed: string };
type Verification = { verification_id: string; dev_code?: string };
type Confirmation = {
  id: string; date: string; time: string; type: string; provider: Provider; room: string | null;
} & Pick<Appointment, 'patients' | 'deposit_required_cents' | 'video_link'>;

const emptyPet = (key: number): Pet => ({ key, name: '', species: '', breed: '' });
const addDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);

export function OnlineBooking() {
  const [config, setConfig] = useState<BookingConfig>();
  const [account, setAccount] = useState<Pick<PortalSummary, 'pets' | 'session'> | null>();
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    api<BookingConfig>('online-booking/config', 'GET', undefined, options).then(setConfig)
      .catch(error => { if (!controller.signal.aborted) setLoadError(errorText(error)); });
    api<PortalSummary>('portal/summary', 'GET', undefined, options).then(setAccount).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) setAccount(null);
      else setLoadError(errorText(error));
    });
    return () => controller.abort();
  }, []);

  return <><SkipLink /><div className="online-booking">
    <header className="panel booking-header">
      <div className="login-brand"><img className="login-logo" alt="" src={config?.branding.logo_data_url ?? '/clinic.svg'} />
        <div><strong>{config?.branding.clinic_name ?? 'OpenVetClinic'}</strong>
          {config && <small>{config.branding.location_name}</small>}</div></div>
      <nav aria-label="Booking links"><a href="#portal">Client portal</a><a href="#overview">Staff sign-in</a></nav>
    </header>
    <main id="main-content" tabIndex={-1}>
      <div className="booking-heading"><div className="eyebrow">ONLINE BOOKING</div>
        <h1>Book a visit for your pet</h1><p>Pick a visit and a time that works for you.</p></div>
      <Alert error={loadError} />
      {!loadError && (config && account !== undefined
        ? <BookingForm config={config} account={account} />
        : <p role="status">Loading online booking…</p>)}
    </main>
  </div></>;
}

function BookingForm({ config, account }: { config: BookingConfig; account: Pick<PortalSummary, 'pets' | 'session'> | null }) {
  const [typeId, setTypeId] = useState('');
  const [day, setDay] = useState(config.today);
  const [provider, setProvider] = useState('');
  const [time, setTime] = useState('');
  const [slots, setSlots] = useState<Slot[]>();
  const [slotsError, setSlotsError] = useState('');
  const [slotRevision, refreshSlots] = useState(0);
  const [reason, setReason] = useState('');
  const [patientIds, setPatientIds] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [pets, setPets] = useState<Pet[]>([emptyPet(1)]);
  const [channel, setChannel] = useState<'email' | 'sms'>('email');
  const [contact, setContact] = useState('');
  const [verification, setVerification] = useState<Verification>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const type = config.types.find(item => item.id === typeId);
  const maxDay = type ? addDays(config.today, type.online_max_days_ahead) : config.today;
  const money = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: config.currency }).format(cents / 100);
  const availablePets = account?.pets.filter(pet => !pet.deceased) ?? [];
  const petCheck = useBookingPreflight<{ overlap: boolean }>('online-booking/check-pet-overlap',
    account && type && time && patientIds.length
      ? JSON.stringify({ type_id: type.id, date: day, time, provider_id: provider || undefined, patient_ids: patientIds })
      : undefined);
  const depositDetails = (amount: number) => <p><strong>{money(amount)} deposit required.</strong> The clinic will tell you how to pay.</p>;

  useEffect(() => {
    if (!typeId || !day || day > maxDay || day < config.today) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ type_id: typeId, date: day, ...(provider ? { provider_id: provider } : {}) });
    api<{ slots: Slot[] }>('online-booking/slots?' + query, 'GET', undefined, { signal: controller.signal })
      .then(result => setSlots(result.slots)).catch(error => {
        if (!controller.signal.aborted) setSlotsError(errorText(error));
      });
    return () => controller.abort();
  }, [typeId, day, provider, maxDay, config.today, slotRevision]);

  useEffect(() => {
    if (confirmation) confirmationHeading.current?.focus();
  }, [confirmation]);

  function clearSlot() { setSlots(undefined); setSlotsError(''); setTime(''); }
  function clearCode() { setVerification(undefined); setCode(''); setError(''); }
  function updatePet(key: number, field: 'name' | 'species' | 'breed', value: string) {
    setPets(rows => rows.map(pet => pet.key === key ? { ...pet, [field]: value } : pet));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!type || !time) return;
    if (petCheck.pending || petCheck.data?.overlap) return;
    if (account && !patientIds.length) { setError('Pick at least one pet.'); return; }
    setBusy(true); setError('');
    try {
      if (!account && !verification) {
        setVerification(await api<Verification>('online-booking/request-code', 'POST', { channel, contact }));
        return;
      }
      const result = await api<Confirmation>('online-booking/book', 'POST', {
        type_id: type.id, date: day, time, provider_id: provider || undefined, reason,
        ...(account ? { patient_ids: patientIds } : {
          client_name: name, [channel === 'email' ? 'email' : 'phone']: contact, code,
          verification_id: verification?.verification_id, pets: pets.map(({ name, species, breed }) => ({ name, species, breed })),
        }),
      });
      setConfirmation(result);
    } catch (error) {
      setError(errorText(error));
      if (error instanceof ApiError && error.status === 409 && /time is no longer open|already booked|room is available/.test(error.message)) {
        clearSlot(); refreshSlots(value => value + 1);
      }
    } finally { setBusy(false); }
  }

  if (confirmation) return <><p className="sr-only" role="status">Booking confirmed.</p><section className="panel booking-step">
    <div className="eyebrow">VISIT CONFIRMED</div><h2 ref={confirmationHeading} tabIndex={-1}>Your visit is booked</h2>
    <p>{confirmation.type} for {confirmation.patients?.map(pet => pet.name).join(', ')}</p>
    <dl className="booking-summary">
      <div><dt>When</dt><dd>{formatDateTime(confirmation.date + 'T' + confirmation.time, config)}</dd></div>
      <div><dt>Provider</dt><dd>{confirmation.provider.name}</dd></div>
      {confirmation.room && <div><dt>Room</dt><dd>{confirmation.room}</dd></div>}
      <div><dt>Booking ID</dt><dd>{confirmation.id}</dd></div>
    </dl>
    {confirmation.deposit_required_cents > 0 && depositDetails(confirmation.deposit_required_cents)}
    {confirmation.video_link && <><p>Save this link and open it at your visit time.</p>
      <a className="btn primary" href={confirmation.video_link} target="_blank" rel="noreferrer">Join video visit</a></>}
  </section></>;
  if (!config.types.length) return <section className="panel booking-step"><h2>No visits are open for online booking</h2>
    <p>Please call the clinic to book a visit.</p></section>;

  return <><p className="sr-only" role="status" /><form className="booking-form" onSubmit={submit}>
    <fieldset className="panel booking-step" disabled={busy}>
      <legend>1. Pick a visit</legend>
      <label>Visit type<select required value={typeId} onChange={event => {
        setTypeId(event.target.value); setProvider(''); setDay(config.today); clearSlot(); setError('');
      }}><option value="">Choose a visit type</option>
        {config.types.map(type => <option key={type.id} value={type.id}>{type.name} · {type.duration_minutes} min</option>)}
      </select></label>
      {type?.is_telemedicine && <span className="badge">Video visit</span>}
      {type && !type.online_allow_new_clients && <p>This visit is for current clients only.</p>}
      {type && type.online_deposit_cents > 0 && depositDetails(type.online_deposit_cents)}
    </fieldset>
    {type && <fieldset className="panel booking-step" disabled={busy}>
      <legend>2. Pick a time</legend>
      <div className="booking-fields">
        <label>Date<input required type="date" value={day} min={config.today} max={maxDay} onChange={event => {
          setDay(event.target.value); clearSlot();
        }} /></label>
        <label>Provider<select value={provider} onChange={event => { setProvider(event.target.value); clearSlot(); }}>
          <option value="">First available</option>{type.providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
      </div>
      <p className="muted">Times are shown in the clinic’s time zone.</p>
      <Alert error={slotsError || (!time ? error : '')} />
      {slots?.length ? <div className="booking-slots" role="group" aria-label="Available times">
        {slots.map(slot => <button type="button" className={slot.time === time ? 'btn primary' : 'btn'}
          aria-pressed={slot.time === time} key={slot.time} onClick={() => { setTime(slot.time); setError(''); }}>
          {formatTime(slot.time, config)}</button>)}
      </div> : !slotsError && day && day >= config.today && day <= maxDay &&
        <p role="status">{slots ? 'No times are open on this day. Try another date or provider.' : 'Finding open times…'}</p>}
    </fieldset>}
    {type && time && <fieldset className="panel booking-step" disabled={busy}>
      <legend>3. Tell us who is coming</legend>
      {account ? <>
        <p>You’re signed in as {account.session.display_name}.</p>
        <fieldset className="workflow-fields"><legend>Choose your pets</legend>
          {availablePets.length ? availablePets.map(pet => <label className="workflow-checkbox" key={pet.id}>
            <input type="checkbox" checked={patientIds.includes(pet.id)} disabled={!patientIds.includes(pet.id) && patientIds.length >= 10}
              onChange={event => setPatientIds(ids => event.target.checked ? [...ids, pet.id] : ids.filter(id => id !== pet.id))} />
            {pet.name} · {pet.species}</label>) : <p>No pets are listed. Call the clinic to book.</p>}
        </fieldset>
      </> : <>
        <p>Already use the <a href="#portal">client portal</a>? Sign in to pick from your pets. You can also book as a guest.</p>
        <label>Your name<input required autoComplete="name" maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
        {pets.map((pet, index) => <fieldset className="workflow-fields" key={pet.key}>
          <legend>Pet {index + 1}</legend><div className="booking-fields">
            <label>Pet name<input required maxLength={100} value={pet.name} onChange={event => updatePet(pet.key, 'name', event.target.value)} /></label>
            <label>Pet type<select required value={pet.species} onChange={event => updatePet(pet.key, 'species', event.target.value)}>
              <option value="">Choose a pet type</option>{config.species.map(value => <option key={value}>{value}</option>)}
            </select></label>
          </div>
          <label>Breed (optional)<input maxLength={100} value={pet.breed} onChange={event => updatePet(pet.key, 'breed', event.target.value)} /></label>
          {index > 0 && <button type="button" className="btn" onClick={() => setPets(rows => rows.filter(row => row.key !== pet.key))}>
            Remove pet {index + 1}</button>}
        </fieldset>)}
        {pets.length < 10 && <button type="button" className="btn" onClick={() => setPets(rows => [...rows, emptyPet(rows.at(-1)!.key + 1)])}>+ Add another pet</button>}
      </>}
      <label>Why are you booking?<textarea required rows={2} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
    </fieldset>}
    {type && time && <fieldset className="panel booking-step" disabled={busy}>
      <legend>{account ? '4. Confirm your visit' : '4. Get a code and confirm'}</legend>
      <p><strong>{type.name}</strong> · {formatDateTime(day + 'T' + time, config)}</p>
      {petCheck.pending && <p role="status">Checking your pets’ appointments…</p>}
      {petCheck.data?.overlap && <Alert error="One of the selected pets already has an appointment at this time. Choose another time or update your pet selection." />}
      {petCheck.error && <Alert error="Could not check your pets’ appointments in advance. We’ll check again when you confirm." />}
      {!account && <>
        <div className="booking-fields">
          <label>Send my code by<select value={channel} onChange={event => {
            setChannel(event.target.value === 'sms' ? 'sms' : 'email'); setContact(''); clearCode();
          }}><option value="email">Email</option><option value="sms">Text message (SMS)</option></select></label>
          <label>{channel === 'email' ? 'Email address' : 'Mobile number'}
            <input required type={channel === 'email' ? 'email' : 'tel'} autoComplete={channel === 'email' ? 'email' : 'tel'}
              maxLength={channel === 'email' ? 254 : 40} value={contact} placeholder={channel === 'sms' ? '+1 555 123 4567' : undefined}
              onChange={event => { setContact(event.target.value); clearCode(); }} /></label>
        </div>
        {channel === 'sms' && <p className="muted">Include your country code (for example, +1).</p>}
        {verification && <>
          <p role="status">Enter the six-digit code we sent. It lasts 15 minutes.</p>
          {verification.dev_code && <p className="portal-notice">Demo code: <strong>{verification.dev_code}</strong></p>}
          <label>Six-digit code<input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}"
            maxLength={6} value={code} onChange={event => setCode(event.target.value)} /></label>
          <button type="button" className="btn link-btn" onClick={clearCode}>Ask for a new code</button>
        </>}
      </>}
      <Alert error={error} />
      <button className="btn primary" disabled={Boolean(account && (!availablePets.length || petCheck.pending || petCheck.data?.overlap))}>
        {busy ? 'Please wait…' : account || verification ? 'Confirm booking' : 'Send my code'}</button>
    </fieldset>}
  </form></>;
}
