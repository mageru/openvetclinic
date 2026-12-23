import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, can, errorText, formatDay, type AuthUser, type Clinic, type RefillStatus,
  type StaffPortalAppointment, type StaffRefillRequest } from './api.js';
import { Alert, formValues } from './ui.js';

const filters = ['pending', 'all', 'approved', 'denied', 'cancelled'] as const;
const title = (text: string) => text[0].toUpperCase() + text.slice(1);
type Draft = { notes?: string; bookingId?: string };
type Drafts = Record<string, Draft>;

function retainDrafts(drafts: Drafts, requests: { id: string; status: string }[]) {
  const pending = new Set(requests.filter(row => row.status === 'pending').map(row => row.id));
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => pending.has(id)));
}

export function RefillQueueScreen({ user, clinic, revision }: { user: AuthUser; clinic: Clinic; revision: number }) {
  const canReadRefills = can(user, 'clinical.read');
  const canReadAppointments = can(user, 'appointments.read');
  const [section, setSection] = useState<'refills' | 'appointments'>(canReadRefills ? 'refills' : 'appointments');
  const page = section === 'refills' && !canReadRefills ? 'appointments'
    : section === 'appointments' && !canReadAppointments ? 'refills' : section;
  const [status, setStatus] = useState<RefillStatus | 'all'>('pending');
  const [refillResult, setRefillResult] = useState<{ status: typeof status; rows: StaffRefillRequest[] }>();
  const refills = refillResult?.status === status ? refillResult.rows : undefined;
  const [appointments, setAppointments] = useState<StaffPortalAppointment[]>();
  const [refillDrafts, setRefillDrafts] = useState<Drafts>({});
  const [appointmentDrafts, setAppointmentDrafts] = useState<Drafts>({});
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setLoading(true);
    const read = page === 'refills' && canReadRefills
      ? api<StaffRefillRequest[]>('refill-requests?status=' + status, 'GET', undefined, options).then(rows => {
        if (controller.signal.aborted) return;
        setRefillResult({ status, rows });
        if (status === 'pending' || status === 'all') setRefillDrafts(drafts => retainDrafts(drafts, rows));
      })
      : page === 'appointments' && canReadAppointments
        ? api<StaffPortalAppointment[]>('portal-requests/appointments', 'GET', undefined, options).then(rows => {
          if (controller.signal.aborted) return;
          setAppointments(rows);
          setAppointmentDrafts(drafts => retainDrafts(drafts, rows));
        })
        : Promise.resolve();
    read.catch(e => { if (!controller.signal.aborted) setError(errorText(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [page, status, canReadRefills, canReadAppointments, reload, revision]);

  async function decide(event: FormEvent<HTMLFormElement>, requestId: string) {
    const action = ((event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value;
    if (!action) { event.preventDefault(); return; }
    const fields = formValues(event);
    const refill = page === 'refills';
    if (refill && action === 'deny' && !fields.decision_notes.trim()) {
      setError('Enter a reason before denying a refill request.');
      return;
    }
    setBusy(true); setError(''); setNotice('');
    try {
      if (refill) {
        await api(`refill-requests/${requestId}/${action}`, 'POST', { decision_notes: fields.decision_notes });
        setNotice(action === 'approve' ? 'Refill approved.' : 'Refill denied.');
      } else {
        await api(`portal-requests/appointments/${requestId}/decide`, 'POST', {
          status: action, appointment_id: action === 'scheduled' ? fields.appointment_id : undefined,
          review_notes: fields.review_notes,
        });
        setNotice(action === 'scheduled' ? 'Appointment request marked scheduled.' : 'Appointment request declined.');
      }
      const setDrafts = refill ? setRefillDrafts : setAppointmentDrafts;
      setDrafts(drafts => {
        const next = { ...drafts };
        delete next[requestId];
        return next;
      });
      setReload(value => value + 1);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  const instant = (value: string) => new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: clinic.time_zone,
  }).format(new Date(value));
  return <section className="portal-section">
    <h1>{page === 'refills' ? 'DVM refill approval queue' : 'Portal appointment requests'}</h1>
    {canReadRefills && canReadAppointments && <nav className="portal-tabs" aria-label="Client request queues">
      <button className={page === 'refills' ? 'btn primary' : 'btn'} aria-pressed={page === 'refills'} disabled={busy}
        onClick={() => { setSection('refills'); setNotice(''); setError(''); }}>Refill requests</button>
      <button className={page === 'appointments' ? 'btn primary' : 'btn'} aria-pressed={page === 'appointments'} disabled={busy}
        onClick={() => { setSection('appointments'); setNotice(''); setError(''); }}>Portal appointment requests</button>
    </nav>}
    {page === 'refills' && <label className="queue-filter">Status
      <select value={status} disabled={busy} onChange={e => { setStatus(e.target.value as typeof status); setError(''); }}>
        {filters.map(value => <option key={value} value={value}>{title(value)}</option>)}
      </select></label>}
    <Alert error={error} />
    {notice && <p className="portal-notice" role="status">{notice}</p>}
    {loading && (page === 'refills' ? !refills : !appointments) && <p role="status">Loading requests…</p>}
    {!loading && !error && page === 'refills' && refills?.length === 0 && <p>No refill requests match this filter.</p>}
    {!loading && !error && page === 'appointments' && appointments?.length === 0 && <p>No pending portal appointment requests.</p>}
    {page === 'refills' && canReadRefills && <div className="portal-grid">
      {refills?.map(row => <article className="panel portal-card" key={row.id}>
        <h2>{row.patient} · {row.drug}</h2>
        <p>{Number(row.strength)} {row.strength_unit} · {row.frequency} · Quantity {Number(row.quantity)} {row.quantity_unit}</p>
        <p>{row.client} household · {row.requested_by_name} ({row.requested_by_email})</p>
        <p>{instant(row.created_at)} · <strong>{title(row.status)}</strong> · {row.remaining_refills} refills remaining</p>
        {row.notes && <p>Client note: {row.notes}</p>}
        {row.reviewed_at && <p>Reviewed by {row.reviewed_by_name} on {instant(row.reviewed_at)}
          {row.refill_number ? ` · Refill #${row.refill_number}` : ''}</p>}
        {row.decision_notes && <p>Decision note: {row.decision_notes}</p>}
        {row.status === 'pending' && can(user, 'clinical.sign') && <form className="portal-card-form"
          onSubmit={event => void decide(event, row.id)}>
          <label>Decision note (required to deny)<textarea name="decision_notes" rows={2} maxLength={1000} disabled={busy}
            value={refillDrafts[row.id]?.notes ?? ''} onChange={event => {
              const notes = event.target.value;
              setRefillDrafts(drafts => ({ ...drafts, [row.id]: { notes } }));
            }} /></label>
          {!row.eligible_patient && <p>This pet is no longer eligible for a refill from this household.</p>}
          <div className="portal-actions">
            <button className="btn primary" value="approve" disabled={busy || !row.eligible_patient || row.remaining_refills <= 0}>Approve</button>
            <button className="btn" value="deny" disabled={busy}>Deny</button>
          </div>
        </form>}
      </article>)}
    </div>}
    {page === 'appointments' && canReadAppointments && <div className="portal-grid">
      {appointments?.map(row => <article className="panel portal-card" key={row.id}>
        <h2>{row.patient} · {row.appointment_type}</h2>
        <p>{row.client} household · {formatDay(row.preferred_date)} · {row.preferred_window === 'any' ? 'Any time' : title(row.preferred_window)}</p>
        <p>{row.reason}</p>{row.notes && <p>Client note: {row.notes}</p>}
        {can(user, 'appointments.book') && <form className="portal-card-form" onSubmit={event => void decide(event, row.id)}>
          {row.bookings.length ? <label>Upcoming booking<select name="appointment_id" required disabled={busy}
            value={row.bookings.some(booking => booking.id === appointmentDrafts[row.id]?.bookingId)
              ? appointmentDrafts[row.id].bookingId : ''} onChange={event => {
              const bookingId = event.target.value;
              setAppointmentDrafts(drafts => ({ ...drafts, [row.id]: { ...drafts[row.id], bookingId } }));
            }}>
            <option value="" disabled>Choose a booking</option>
            {row.bookings.map(booking => <option key={booking.id} value={booking.id}>{instant(booking.starts_at)} — {booking.reason}</option>)}
          </select></label> : <p className="muted">Create a matching booking in the <a href="#schedule">schedule</a> before approving this request.</p>}
          <label>Note for the client (optional)<textarea name="review_notes" maxLength={1000} rows={2} disabled={busy}
            value={appointmentDrafts[row.id]?.notes ?? ''} onChange={event => {
              const notes = event.target.value;
              setAppointmentDrafts(drafts => ({ ...drafts, [row.id]: { ...drafts[row.id], notes } }));
            }} /></label>
          <div className="portal-actions">
            <button className="btn primary" value="scheduled" disabled={busy || !row.bookings.length}>Approve booking</button>
            <button className="btn" value="declined" formNoValidate disabled={busy}>Decline</button>
          </div>
        </form>}
      </article>)}
    </div>}
  </section>;
}
