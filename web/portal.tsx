import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorText, formatDay, money, formatDateTime, type ClinicBranding, type PortalSummary } from './api.js';
import { PortalDocuments } from './attachments.js';
import { PortalMessages } from './portal-messages.js';
import { launchCheckout, type OnlinePayments } from './text-to-pay.js';
import { Alert, Badge, SkipLink, formValues } from './ui.js';

const tabs = ['Pets', 'Appointments', 'Vaccines', 'Discharge Instructions', 'Prescriptions & Refills', 'Invoices & Receipts',
  'Messages', 'Documents'] as const;
const displayStatus = (status: string) => status[0].toUpperCase() + status.slice(1).replaceAll('_', ' ');

type PaymentSettings = { online_payments: OnlinePayments; saved_payment_methods: {
  id: string; brand: string; last4: string; exp_month: number; exp_year: number; is_default: boolean;
}[] };
const checkoutNotices: Record<string, string> = {
  'payment-returned': 'Returned from Checkout. Your receipt will appear here once the clinic receives payment confirmation.',
  'payment-cancelled': 'Checkout was cancelled. No payment was recorded by returning here.',
  'setup-returned': 'Returned from Checkout. Your card will appear here once the clinic receives confirmation.',
  'setup-cancelled': 'Card setup was cancelled.',
};

export function PortalScreen({ token, branding, checkoutState, mockId }: {
  token?: string; branding?: ClinicBranding; checkoutState?: string; mockId?: string;
}) {
  const checkoutNotice = checkoutState && checkoutNotices[checkoutState];
  const [data, setData] = useState<PortalSummary>();
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<(typeof tabs)[number]>(checkoutNotice || mockId ? 'Invoices & Receipts' : 'Pets');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [demoUrl, setDemoUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmToken, setConfirmToken] = useState(token);
  const [paymentSettings, setPaymentSettings] = useState<PaymentSettings>();
  const [paymentError, setPaymentError] = useState('');

  useEffect(() => {
    if (tab !== 'Invoices & Receipts' || !data) return;
    const controller = new AbortController();
    api<PaymentSettings>('portal/payment-methods', 'GET', undefined, { signal: controller.signal })
      .then(setPaymentSettings)
      .catch(e => { if (!controller.signal.aborted) setPaymentError(errorText(e)); });
    return () => controller.abort();
  }, [tab, data]);

  async function paymentAction(action: () => Promise<unknown>) {
    setBusy(true); setPaymentError('');
    try { await action(); } catch (e) { setPaymentError(errorText(e)); } finally { setBusy(false); }
  }

  useEffect(() => {
    if (confirmToken) { setLoading(false); return; }
    const controller = new AbortController();
    api<PortalSummary>('portal/summary', 'GET', undefined, { signal: controller.signal })
      .then(setData)
      .catch(e => { if (!controller.signal.aborted && !(e instanceof ApiError && e.status === 401)) setError(errorText(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [confirmToken]);

  async function loadLink(event: FormEvent<HTMLFormElement>) {
    const { email } = formValues(event);
    setBusy(true); setError(''); setNotice(''); setDemoUrl('');
    try {
      const result = await api<{ dev_url?: string }>('portal/magic-link', 'POST', { email });
      setNotice('If that email is on your clinic account, we’ll send a sign-in link. It expires in 30 minutes.');
      setDemoUrl(result.dev_url ?? '');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  async function verify() {
    setBusy(true); setError('');
    try {
      await api('portal/verify', 'POST', { token: confirmToken });
      history.replaceState(history.state, '', '#portal');
      setLoading(true);
      setConfirmToken(undefined);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  async function change(path: string, message: string, body?: unknown) {
    setBusy(true); setError(''); setNotice('');
    try {
      await api('portal/' + path, 'POST', body);
      setData(await api<PortalSummary>('portal/summary'));
      setNotice(message);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setData(undefined);
      setError(errorText(e));
      return false;
    } finally { setBusy(false); }
  }

  async function requestAppointment(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    if (await change('appointment-requests', 'Appointment request sent.', formValues(event))) form.reset();
  }

  async function signOut() {
    setBusy(true); setError('');
    try {
      await api('portal/logout', 'POST');
      setData(undefined); setNotice('You’re signed out.'); setTab('Pets');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  const brand = data?.branding ?? branding;
  const title = brand?.clinic_name ?? 'OpenVetClinic';
  const logo = brand?.logo_data_url ?? '/clinic.svg';
  if (!data) return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
    <section className="panel login-card portal-sign-in">
      <div className="login-brand"><img className="login-logo" src={logo} alt="" /><div><h1>{title}</h1><small>CLIENT PORTAL</small></div></div>
      <Alert error={error} />
      {loading ? <p role="status">Loading client portal…</p> : confirmToken ? <>
        <p className="login-intro">Use this one-time link to open your household’s client portal.</p>
        <button className="btn primary" disabled={busy} onClick={() => void verify()}>{busy ? 'Signing in…' : 'Continue to portal'}</button>
        <a className="btn link-btn" href="#portal">Request a new link</a>
      </> : <form onSubmit={loadLink} className="login-form">
        <p>See your pets’ records and send requests to your clinic. Enter the email address on your clinic account.</p>
        <label>Email address<input name="email" type="email" autoComplete="email" maxLength={254} required disabled={busy} /></label>
        <button className="btn primary" disabled={busy}>{busy ? 'Sending…' : 'Send sign-in link'}</button>
        {notice && <p role="status">{notice}</p>}
        {demoUrl && <a className="btn" href={demoUrl}>Open demo sign-in link</a>}
      </form>}
      <a className="btn link-btn" href="#overview">Staff workspace</a>
      <a className="btn link-btn" href="#book">Book a visit online</a>
    </section>
  </main></>;

  const alive = data.pets.filter(pet => !pet.deceased);
  const instant = (value: string) => formatDateTime(value, data);
  return <><SkipLink /><div className="portal-workspace">
    <header className="panel portal-header">
      <div className="login-brand"><img className="login-logo" src={logo} alt="" /><div><h1>{title}</h1><small>CLIENT PORTAL</small></div></div>
      <div className="actions"><a className="btn primary" href="#book">Book a visit online</a>
        <button className="btn" disabled={busy} onClick={() => void signOut()}>Sign out</button></div>
    </header>
    <div className="portal-welcome"><h2>Welcome, {data.session.display_name}</h2><p>{data.client.name} household · {brand?.location_name}</p></div>
    <nav className="portal-tabs" aria-label="Client portal">
      {tabs.map(label => <button key={label} className={tab === label ? 'btn primary' : 'btn'}
        aria-pressed={tab === label} onClick={() => setTab(label)}>{label}</button>)}
    </nav>
    <main id="main-content" tabIndex={-1} className="portal-content">
    <Alert error={error} />
    {notice && <p className="portal-notice" role="status">{notice}</p>}

    {tab === 'Messages' && <PortalMessages path="portal/messages" pets={data.pets} write stamp={instant} />}
    {tab === 'Documents' && <PortalDocuments pets={data.pets} stamp={instant} />}

    {tab === 'Pets' && <section className="portal-section" aria-label="Pets">
      <h2>Your pets</h2>
      {!data.pets.length && <p className="muted">No pets are listed on this account.</p>}
      <div className="portal-grid">{data.pets.map(pet => <article className="panel portal-card" key={pet.id}>
        <h3>{pet.name}</h3><p>{[pet.species, pet.breed, pet.sex].filter(Boolean).join(' · ')}</p>
        {pet.birth_date && <p>Born {formatDay(pet.birth_date, data)}</p>}
        {pet.deceased && <p className="muted">In memory</p>}
      </article>)}</div>
    </section>}

    {tab === 'Appointments' && <section className="portal-section" aria-label="Appointments">
      <h2>Upcoming appointments</h2>
      {!data.appointments.length && <p className="muted">No upcoming appointments.</p>}
      <div className="portal-grid">{data.appointments.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.patients?.map(pet => pet.name).join(', ') || row.patient} · {row.appointment_type}</h3>
        <p>{instant(row.starts_at)} · <Badge status={row.status} /></p><p>{row.reason}</p>
        {(row.is_telemedicine || row.video_link) && <p><span className="badge">Video visit</span></p>}
        {row.video_link && <a className="btn" href={row.video_link} target="_blank" rel="noreferrer">Join video visit</a>}
      </article>)}</div>
      <form className="panel portal-card" onSubmit={requestAppointment}>
        <h2>Request an appointment</h2>
        <p className="muted">The clinic will review your request before booking a time.</p>
        {alive.length > 0 && data.appointment_types.length > 0 ? <fieldset disabled={busy} className="portal-fields">
          <label>Pet<select name="patient_id" required defaultValue=""><option value="" disabled>Choose a pet</option>
            {alive.map(pet => <option key={pet.id} value={pet.id}>{pet.name}</option>)}</select></label>
          <label>Visit type<select name="appointment_type" required defaultValue=""><option value="" disabled>Choose a visit type</option>
            {data.appointment_types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}</select></label>
          <label>Preferred date<input type="date" name="preferred_date" min={data.today} required /></label>
          <label>Preferred time<select name="preferred_window"><option value="any">Any time</option>
            <option value="morning">Morning</option><option value="afternoon">Afternoon</option></select></label>
          <label className="portal-wide">Reason for visit<input name="reason" maxLength={500} required /></label>
          <label className="portal-wide">Anything else? (optional)<textarea name="notes" maxLength={1000} rows={2} /></label>
          <button className="btn primary">Send appointment request</button>
        </fieldset> : <p>No pets or visit types are available for online requests. Please contact the clinic.</p>}
      </form>
      <h2>Appointment requests</h2>
      {!data.appointment_requests.length && <p className="muted">No appointment requests yet.</p>}
      <div className="portal-grid">{data.appointment_requests.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.patient} · {row.appointment_type}</h3><p>{row.reason}</p>
        <p>{formatDay(row.preferred_date, data)} · {displayStatus(row.preferred_window)} · <strong>{displayStatus(row.status)}</strong></p>
        {row.review_notes && <p>Clinic note: {row.review_notes}</p>}
        {row.status === 'pending' && <button className="btn" disabled={busy}
          onClick={() => void change('appointment-requests/' + row.id + '/cancel', 'Appointment request cancelled.')}>Cancel request</button>}
      </article>)}</div>
    </section>}

    {tab === 'Discharge Instructions' && <section className="portal-section" aria-label="Discharge instructions">
      <h2>Discharge instructions</h2>
      {!data.discharge_instructions.length && <p className="muted">No discharge instructions on file.</p>}
      <div className="portal-grid">{data.discharge_instructions.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.title}</h3><p>{row.patient_name} · Visit on {formatDay(row.visit_date, data)}</p>
        <p className="clinical-body">{row.body}</p>
      </article>)}</div>
    </section>}

    {tab === 'Vaccines' && <section className="portal-section" aria-label="Vaccines">
      <h2>Vaccines</h2>
      {!data.vaccinations.length && <p className="muted">No vaccinations on file.</p>}
      <div className="portal-grid">{data.vaccinations.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.vaccine_name}</h3><p>{row.patient} · Given {formatDay(row.administered_on, data)}</p>
        {row.due_on && <p>Next due {formatDay(row.due_on, data)}</p>}
        {row.signed_at ? <a className="btn" href={`/api/v1/portal/patients/${row.patient_id}/vaccines/${row.id}/certificate.pdf`}
          download>Download certificate PDF</a> : <p className="muted">Certificate not available online.</p>}
      </article>)}</div>
    </section>}

    {tab === 'Prescriptions & Refills' && <section className="portal-section" aria-label="Prescriptions and refills">
      <h2>Prescriptions &amp; Refills</h2>
      <p className="muted">The vet reviews refill requests. Approval does not mean the medicine is ready for pickup.</p>
      {!data.prescriptions.length && <p className="muted">No prescriptions on file.</p>}
      <div className="portal-grid">{data.prescriptions.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.drug} · {Number(row.strength)} {row.strength_unit}</h3>
        <p>{row.patient} · {row.frequency}</p><p><strong>{row.remaining_refills}</strong> refills remaining</p>
        {row.pending_request_id ? <p>Refill request pending</p> : row.remaining_refills > 0 && row.eligible_patient &&
          <form className="portal-card-form" onSubmit={event => {
            const { notes } = formValues(event);
            void change('refill-requests', 'Refill request sent.', { prescription_id: row.id, notes });
          }}>
            <label>Note for the vet (optional)<textarea name="notes" maxLength={1000} rows={2} disabled={busy} /></label>
            <button className="btn primary" disabled={busy}>Request refill</button>
          </form>}
      </article>)}</div>
      <h2>Refill requests</h2>
      {!data.refill_requests.length && <p className="muted">No refill requests yet.</p>}
      <div className="portal-grid">{data.refill_requests.map(row => <article className="panel portal-card" key={row.id}>
        <h3>{row.patient} · {row.drug}</h3><p>{displayStatus(row.status)}{row.refill_number && ` · Refill #${row.refill_number}`}</p>
        {row.decision_notes && <p>Clinic note: {row.decision_notes}</p>}
        {row.status === 'pending' && <button className="btn" disabled={busy}
          onClick={() => void change('refill-requests/' + row.id + '/cancel', 'Refill request cancelled.')}>Cancel refill request</button>}
      </article>)}</div>
    </section>}

    {tab === 'Invoices & Receipts' && <section className="portal-section" aria-label="Invoices and receipts">
      <h2>Invoices &amp; Receipts</h2>
      {checkoutNotice && <p role="status">{checkoutNotice}</p>}
      <Alert error={paymentError} />
      {mockId && paymentSettings?.online_payments.mode === 'mock' && <article className="panel portal-card">
        <h3>Demo Stripe Checkout</h3><p>No cards are collected and no real money is charged.</p>
        <div className="actions"><button className="btn primary" disabled={busy} onClick={() => void paymentAction(async () => {
          const result = await api<{ mode: 'payment' | 'setup' }>('portal/stripe/mock/' + encodeURIComponent(mockId) + '/complete', 'POST');
          location.hash = '#portal/' + result.mode + '-returned';
        })}>Complete demo checkout</button><a className="btn" href="#portal">Cancel</a></div>
      </article>}
      <div className="panel portal-card"><h3>Balance due</h3><p className="portal-balance">{money(data.balance_due_minor, data.currency)}</p></div>
      <h2>Invoices</h2>
      {!data.invoices.length && <p className="muted">No invoices on this account.</p>}
      <div className="portal-grid">{data.invoices.map(row => <article className="panel portal-card" key={row.id}>
        <h3>Invoice #{row.invoice_number}</h3><p>{instant(row.posted_at)} · {displayStatus(row.status)}</p>
        <p>Total {money(row.total_minor, row.currency)} · Due {money(row.balance_due_minor, row.currency)}</p>
        {row.lines.length > 0 && <details><summary>Invoice items</summary><ul>
          {row.lines.map(line => <li key={line.position}>{line.quantity} × {line.description} — {money(line.total_minor, row.currency)}</li>)}
        </ul></details>}
        {paymentSettings?.online_payments.configured && Number(row.balance_due_minor) > 0 &&
          <button className="btn primary" disabled={busy} onClick={() => void paymentAction(
            () => launchCheckout('portal/invoices/' + row.id + '/checkout'))}>Pay online</button>}
      </article>)}</div>
      <h2>Saved payment methods</h2>
      {paymentSettings ? <>
        {!paymentSettings.online_payments.configured && <p className="muted">Online payments are not available at this clinic.</p>}
        {!paymentSettings.saved_payment_methods.length && <p className="muted">No cards on file.</p>}
        <div className="portal-grid">{paymentSettings.saved_payment_methods.map(method => <article className="panel portal-card" key={method.id}>
          <h3>{displayStatus(method.brand)} ending in {method.last4}</h3>
          <p>Expires {method.exp_month}/{method.exp_year}{method.is_default && ' · Default'}</p>
          {paymentSettings.online_payments.configured && <button className="btn" disabled={busy} onClick={() => void paymentAction(async () => {
            await api('portal/payment-methods/' + method.id, 'DELETE');
            setPaymentSettings(await api<PaymentSettings>('portal/payment-methods'));
          })}>Remove</button>}
        </article>)}</div>
        {paymentSettings.online_payments.configured && <div><button className="btn" disabled={busy} onClick={() =>
          void paymentAction(() => launchCheckout('portal/payment-methods/setup'))}>Add card</button></div>}
      </> : !paymentError && <p role="status">Loading payment methods…</p>}
      <h2>Payment receipts</h2>
      {!data.receipts.length && <p className="muted">No payments on file.</p>}
      <div className="portal-grid">{data.receipts.map(row => <article className="panel portal-card" key={row.id}>
        <h3>Payment for invoice #{row.invoice_number}</h3><p>{instant(row.recorded_at)}</p>
        <p>{money(row.amount_minor, row.currency)} · {displayStatus(row.method)}</p>
      </article>)}</div>
    </section>}
    </main>
  </div></>;
}
