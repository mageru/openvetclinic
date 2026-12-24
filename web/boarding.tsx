import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, can, errorText, money, formatDate, formatDateTime, formatWeekday } from './api.js';
import type {
  AuthUser,
  BlockType,
  BoardingCalendarResponse,
  BoardingCareLog,
  BoardingReservation,
  BoardingStatus,
  CareCategory,
  Client,
  Clinic,
  Kennel,
  KennelBlock,
  KennelSize,
  SpeciesAllowed,
} from './api.js';
import { Alert, Dialog, Empty, Icon, PatientBanner, PetIcon, formValues } from './ui.js';

const SIZE_LABELS: Record<KennelSize, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large run',
  cat_condo: 'Cat condo',
  isolation: 'Isolation',
};

const SPECIES_LABELS: Record<SpeciesAllowed, string> = {
  any: 'Any species',
  dog: 'Dogs only',
  cat: 'Cats only',
  exotic: 'Exotics only',
};

const BOARDING_STATUS_LABELS: Record<BoardingStatus, string> = {
  reserved: 'Reserved',
  checked_in: 'Checked in',
  checked_out: 'Checked out',
  cancelled: 'Cancelled',
};

const BLOCK_LABELS: Record<BlockType, string> = {
  cleaning: 'Cleaning',
  maintenance: 'Maintenance',
  inpatient: 'Inpatient hold',
};

const CARE_LABELS: Record<CareCategory, string> = {
  feeding: 'Feeding',
  medication: 'Medication',
  walk: 'Walk / Yard',
  observation: 'Observation',
};

function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function shortDay(isoDate: string): { weekday: string; label: string } {
  return { weekday: formatWeekday(isoDate), label: formatDate(isoDate) };
}

export function BoardingScreen({ clinic, user }: { clinic: Clinic; user: AuthUser }) {
  const [startDate, setStartDate] = useState(clinic.today);
  const [data, setData] = useState<BoardingCalendarResponse>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [bookingInit, setBookingInit] = useState<{ kennelId?: string; checkIn?: string }>();
  const [selectedReservation, setSelectedReservation] = useState<BoardingReservation>();
  const [selectedBlock, setSelectedBlock] = useState<KennelBlock>();
  const [showBlockModal, setShowBlockModal] = useState(false);
  const [showKennelModal, setShowKennelModal] = useState(false);

  const canManageBoarding = can(user, 'boarding.manage');
  const canManageKennels = can(user, 'schedules.manage');
  const endDate = addDays(startDate, 7);
  const days = Array.from({ length: 7 }, (_, i) => addDays(startDate, i));

  useEffect(() => {
    let active = true;
    api<BoardingCalendarResponse>(`boarding/calendar?start=${startDate}&end=${endDate}`).then(res => {
      if (active) { setData(res); setError(''); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [startDate, endDate, revision]);

  const refresh = () => setRevision(v => v + 1);
  const activeReservations = data?.reservations.filter(r => r.status !== 'cancelled') ?? [];
  const staffOptions = [...clinic.kennel_staff, ...clinic.technicians, ...clinic.doctors];

  return <>
    <header className="page-head">
      <div>
        <div className="eyebrow">BOARDING & KENNELS</div>
        <h1>Boarding schedule</h1>
        <p>Manage kennel occupancy, boarding stays, cleaning/inpatient blocks, and daily care logs.</p>
      </div>
      <div className="actions">
        {canManageKennels && (
          <button type="button" className="btn" onClick={() => setShowKennelModal(true)}>
            <Icon name="kennel" size={16} /> Manage kennels
          </button>
        )}
        {canManageBoarding && <>
          <button type="button" className="btn" onClick={() => setShowBlockModal(true)}>
            Block kennel
          </button>
          <button type="button" className="btn primary" onClick={() => setBookingInit({ checkIn: startDate })}>
            <Icon name="plus" size={16} /> Book boarding
          </button>
        </>}
      </div>
    </header>

    <Alert error={error} />

    {data && (
      <section aria-label="Boarding summary" className="metrics">
        <div className="panel metric">
          <div><span className="metric-icon tone-blue"><Icon name="paw" /></span></div>
          <strong>{data.summary.checked_in}</strong>
          <span>Boarders checked in</span>
        </div>
        <div className="panel metric">
          <div><span className="metric-icon tone-neutral"><Icon name="calendar" /></span></div>
          <strong>{data.summary.arriving_today}</strong>
          <span>Arriving today</span>
        </div>
        <div className="panel metric">
          <div><span className="metric-icon tone-violet"><Icon name="arrow" /></span></div>
          <strong>{data.summary.departing_today}</strong>
          <span>Departing today</span>
        </div>
        <div className="panel metric">
          <div><span className="metric-icon tone-green"><Icon name="kennel" /></span></div>
          <strong>{data.summary.available_today} / {data.summary.active_kennels}</strong>
          <span>Kennels available today</span>
        </div>
      </section>
    )}

    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Kennel & run calendar</h2>
          <p>Click a stay to manage check-in/out and care logs, or click an open date to reserve.</p>
        </div>
        <div className="date-controls">
          <button type="button" className="btn icon-btn" aria-label="Previous week" onClick={() => setStartDate(addDays(startDate, -7))}>
            <Icon name="back" />
          </button>
          <input aria-label="Boarding calendar start date" type="date" value={startDate} onChange={e => { if (e.target.value) setStartDate(e.target.value); }} />
          <button type="button" className="btn icon-btn" aria-label="Next week" onClick={() => setStartDate(addDays(startDate, 7))}>
            <Icon name="arrow" />
          </button>
          <button type="button" className="btn" onClick={() => setStartDate(clinic.today)}>Today</button>
        </div>
      </div>

      {!data && !error && <p className="muted" style={{ padding: '18px 20px' }}>Loading boarding calendar…</p>}
      {data && !data.kennels.length && <Empty>No kennels configured yet.</Empty>}
      {data && data.kennels.length > 0 && (
        <div className="table-scroll">
          <table className="roster-table boarding-table">
            <thead>
              <tr>
                <th className="roster-staff-col">Kennel / Run</th>
                {days.map(day => {
                  const { weekday, label } = shortDay(day);
                  return <th key={day} className={day === clinic.today ? 'roster-today-col' : ''}>
                    <div className="roster-day-head">
                      <strong>{weekday}</strong>
                      <span>{label}</span>
                    </div>
                  </th>;
                })}
              </tr>
            </thead>
            <tbody>
              {data.kennels.filter(k => k.active).map(kennel => (
                <tr key={kennel.id}>
                  <td className="roster-staff-col">
                    <strong>{kennel.code} · {kennel.name}</strong>
                    <small>{SIZE_LABELS[kennel.size]} · {SPECIES_LABELS[kennel.species_allowed]} · {money(kennel.daily_rate_minor, clinic.currency)}/night</small>
                  </td>
                  {days.map(day => {
                    const res = activeReservations.find(r => r.kennel_id === kennel.id && r.check_in_date <= day && r.check_out_date > day);
                    const blk = data.blocks.find(b => b.kennel_id === kennel.id && b.starts_on <= day && b.ends_on > day);
                    return <td key={day} className={'boarding-cell' + (day === clinic.today ? ' roster-today-col' : '')}>
                      {res ? (
                        <button type="button" className={`boarding-chip boarding-${res.status}`} onClick={() => setSelectedReservation(res)}>
                          <strong>{res.patient}</strong>
                          <span>{BOARDING_STATUS_LABELS[res.status]}</span>
                        </button>
                      ) : blk ? (
                        <button type="button" className={`boarding-chip block-${blk.block_type}`} onClick={() => setSelectedBlock(blk)}>
                          <strong>{BLOCK_LABELS[blk.block_type]}</strong>
                          <span>{blk.reason || 'Blocked'}</span>
                        </button>
                      ) : canManageBoarding ? (
                        <button type="button" className="shift-add-btn" onClick={() => setBookingInit({ kennelId: kennel.id, checkIn: day })}>
                          Open
                        </button>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>

    {data && (
      <section className="panel" style={{ marginTop: 18 }}>
        <div className="panel-head">
          <div>
            <h2>Stays in this window</h2>
            <p>{data.reservations.length} reservation{data.reservations.length === 1 ? '' : 's'} overlapping {startDate} to {endDate}.</p>
          </div>
        </div>
        {!data.reservations.length ? (
          <Empty>No boarding reservations in this date range.</Empty>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Patient / Client</th>
                  <th>Kennel</th>
                  <th>Dates</th>
                  <th>Care & Vaccines</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.reservations.map(r => (
                  <tr key={r.id}>
                    <td>
                      <div className="table-patient">
                        <PetIcon species={r.species} />
                        <div>
                          <strong>{r.patient}</strong>
                          <small>{r.client}</small>
                          {r.alerts && <small className="patient-alert">Alert: {r.alerts}</small>}
                        </div>
                      </div>
                    </td>
                    <td><strong>{r.kennel_code}</strong><small>{r.kennel_name}</small></td>
                    <td className="time">{formatDate(r.check_in_date, clinic)} → {formatDate(r.check_out_date, clinic)}</td>
                    <td>
                      <span className={'badge ' + (r.vaccines_verified ? 'badge-confirmed' : 'badge-checked_in')}>
                        <i />{r.vaccines_verified ? 'Vaccines verified' : 'Verify vaccines'}
                      </span>
                      {r.assigned_staff && <small>Staff: {r.assigned_staff}</small>}
                    </td>
                    <td><span className={`badge boarding-badge-${r.status}`}><i />{BOARDING_STATUS_LABELS[r.status]}</span></td>
                    <td>
                      <button type="button" className="btn compact" onClick={() => setSelectedReservation(r)}>
                        Details & care
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    )}

    {bookingInit && data && (
      <BookBoardingDialog
        staff={staffOptions}
        defaultKennelId={bookingInit.kennelId}
        defaultCheckIn={bookingInit.checkIn ?? startDate}
        onClose={() => setBookingInit(undefined)}
        onSaved={() => { setBookingInit(undefined); refresh(); }}
      />
    )}

    {selectedReservation && data && (
      <ReservationDetailDialog
        reservation={selectedReservation}
        clinic={clinic}
        staff={staffOptions}
        canManage={canManageBoarding}
        onClose={() => setSelectedReservation(undefined)}
        onChanged={() => { setSelectedReservation(undefined); refresh(); }}
      />
    )}

    {selectedBlock && (
      <BlockDetailDialog
        block={selectedBlock}
        canManage={canManageBoarding}
        onClose={() => setSelectedBlock(undefined)}
        onDeleted={() => { setSelectedBlock(undefined); refresh(); }}
      />
    )}

    {showBlockModal && data && (
      <CreateBlockDialog
        kennels={data.kennels.filter(k => k.active)}
        defaultStart={startDate}
        onClose={() => setShowBlockModal(false)}
        onSaved={() => { setShowBlockModal(false); refresh(); }}
      />
    )}

    {showKennelModal && data && (
      <KennelManagerDialog
        kennels={data.kennels}
        currency={clinic.currency}
        onClose={() => setShowKennelModal(false)}
        onSaved={refresh}
      />
    )}
  </>;
}

type KennelMatches = { species: string; weight_kg: number | null; size_tier: KennelSize | null;
  kennels: Pick<Kennel, 'id' | 'name' | 'code' | 'size' | 'species_allowed' | 'active'>[] };

function useKennelMatches(patient: string, checkIn: string, checkOut: string, preferred?: string, reservation?: string) {
  const params = patient && checkIn && checkOut > checkIn ? new URLSearchParams({
    patient_id: patient, check_in_date: checkIn, check_out_date: checkOut, ...(reservation ? { reservation_id: reservation } : {}),
  }).toString() : '';
  const [result, setResult] = useState<{ params: string; matches?: KennelMatches; error?: string }>();
  const [selection, select] = useState(preferred ?? '');
  useEffect(() => {
    if (!params) return;
    const controller = new AbortController();
    api<KennelMatches>('boarding/kennels/match?' + params, 'GET', undefined, { signal: controller.signal })
      .then(matches => {
        if (controller.signal.aborted) return;
        select(current => matches.kennels.some(k => k.id === current) ? current : reservation ? '' : matches.kennels[0]?.id ?? '');
        setResult({ params, matches });
      })
      .catch(e => { if (!controller.signal.aborted) setResult({ params, error: errorText(e) }); });
    return () => controller.abort();
  }, [params, reservation]);
  const current = result?.params === params ? result : undefined;
  const matches = current?.matches;
  const kennel = matches?.kennels.find(k => k.id === selection)?.id ?? '';
  return { matches, kennel, selectKennel: select,
    reset: () => { select(preferred ?? ''); setResult(undefined); },
    loading: !!params && !current, error: current?.error ?? '' };
}

function KennelMatchField({ matches, kennel, selectKennel, loading, error }: ReturnType<typeof useKennelMatches>) {
  return <label>Kennel / Run
    <select name="kennel_id" required value={kennel} disabled={!matches?.kennels.length} onChange={e => selectKennel(e.target.value)}>
      <option value="">{loading ? 'Finding available kennels…' : 'Select kennel'}</option>
      {matches?.kennels.map((k, i) => <option key={k.id} value={k.id}>
        {k.code}{i === 0 ? ' (best match)' : ''} · {k.name} · {SIZE_LABELS[k.size]}{k.active ? '' : ' (inactive)'}
      </option>)}
    </select>
    {matches && <small role="status">{matches.species} · {matches.weight_kg === null ? 'No weight recorded' : matches.weight_kg + ' kg'} ·
      {' '}{matches.size_tier ? 'Recommended: ' + SIZE_LABELS[matches.size_tier] : 'Verify fit before booking'}
      {!matches.kennels.length && ' · No compatible kennel is available for these dates.'}</small>}
    {error && <small role="alert">{error}</small>}
  </label>;
}

function BookBoardingDialog({ staff, defaultKennelId, defaultCheckIn, onClose, onSaved }: {
  staff: { id: string; name: string }[];
  defaultKennelId?: string;
  defaultCheckIn: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [clients, setClients] = useState<Client[]>([]);
  const [search, setSearch] = useState('');
  const [clientId, setClientId] = useState('');
  const [patientId, setPatientId] = useState('');
  const [checkIn, setCheckIn] = useState(defaultCheckIn);
  const [checkOut, setCheckOut] = useState(addDays(defaultCheckIn, 2));
  const match = useKennelMatches(patientId, checkIn, checkOut, defaultKennelId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const t = window.setTimeout(() => {
      api<Client[]>('clients?q=' + encodeURIComponent(search)).then(items => { if (active) setClients(items); })
        .catch(e => { if (active) setError(errorText(e)); });
    }, 150);
    return () => { active = false; window.clearTimeout(t); };
  }, [search]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    setBusy(true); setError('');
    try {
      await api('boarding/reservations', 'POST', {
        patient_id: patientId,
        kennel_id: v.kennel_id,
        assigned_staff_id: v.assigned_staff_id || null,
        check_in_date: v.check_in_date,
        check_out_date: v.check_out_date,
        feeding_instructions: v.feeding_instructions,
        medication_instructions: v.medication_instructions,
        belongings: v.belongings,
        emergency_contact: v.emergency_contact,
        vaccines_verified: v.vaccines_verified === 'on',
        notes: v.notes,
      });
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Book boarding stay" hint="Assign a compatible kennel and record care instructions." onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <label>Find client or pet
          <input value={search} onChange={e => { setSearch(e.target.value); setClientId(''); setPatientId(''); }} placeholder="Name, phone or microchip" />
        </label>
        <div className="form-grid">
          <label>Client
            <select required value={clientId} onChange={e => { setClientId(e.target.value); setPatientId(''); }}>
              <option value="">Select client</option>
              {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label>Patient
            <select required value={patientId} onChange={e => setPatientId(e.target.value)}>
              <option value="">Select patient</option>
              {clients.find(c => c.id === clientId)?.patients.filter(p => !p.deceased).map(p => <option key={p.id} value={p.id}>{p.name} ({p.species})</option>)}
            </select>
          </label>
          <label>Check-in date<input name="check_in_date" type="date" required value={checkIn} onChange={e => setCheckIn(e.target.value)} /></label>
          <label>Check-out date<input name="check_out_date" type="date" required value={checkOut} onChange={e => setCheckOut(e.target.value)} /></label>
          <KennelMatchField {...match} />
          <label>Assigned staff
            <select name="assigned_staff_id" defaultValue="">
              <option value="">Unassigned</option>
              {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
        </div>
        <label>Feeding instructions<input name="feeding_instructions" maxLength={500} placeholder="e.g. 1 cup kibble AM & PM" /></label>
        <label>Medication instructions<input name="medication_instructions" maxLength={500} placeholder="e.g. 10mg tablet with evening meal" /></label>
        <div className="form-grid">
          <label>Belongings<input name="belongings" maxLength={500} placeholder="Leash, blanket, toys" /></label>
          <label>Emergency contact<input name="emergency_contact" maxLength={200} placeholder="Name & phone" /></label>
        </div>
        <label className="checkbox-label">
          <input type="checkbox" name="vaccines_verified" /> Boarding vaccines verified
        </label>
        <label>Notes<textarea name="notes" rows={2} maxLength={500} /></label>
        <Alert error={error} />
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy || !match.kennel}>{busy ? 'Booking…' : 'Book boarding'}</button>
        </div>
      </form>
    </Dialog>
  );
}

function ReservationDetailDialog({ reservation: r, clinic, staff, canManage, onClose, onChanged }: {
  reservation: BoardingReservation;
  clinic: Clinic;
  staff: { id: string; name: string }[];
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [logs, setLogs] = useState<BoardingCareLog[]>([]);
  const [editing, setEditing] = useState(false);
  const [checkIn, setCheckIn] = useState(r.check_in_date);
  const [checkOut, setCheckOut] = useState(r.check_out_date);
  const match = useKennelMatches(editing ? r.patient_id : '', checkIn, checkOut, r.kennel_id, r.id);
  const [cancelling, setCancelling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    api<BoardingCareLog[]>(`boarding/reservations/${r.id}/care-logs`).then(rows => {
      if (active) setLogs(rows);
    }).catch(() => {});
    return () => { active = false; };
  }, [r.id]);

  async function transition(status: 'checked_in' | 'checked_out' | 'cancelled', cancelReason?: string) {
    setBusy(true); setError('');
    try {
      await api(`boarding/reservations/${r.id}/status`, 'POST', {
        version: r.version,
        status,
        cancel_reason: cancelReason,
      });
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit(e: FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    setBusy(true); setError('');
    try {
      await api(`boarding/reservations/${r.id}`, 'PATCH', {
        kennel_id: v.kennel_id,
        assigned_staff_id: v.assigned_staff_id || null,
        check_in_date: v.check_in_date,
        check_out_date: v.check_out_date,
        feeding_instructions: v.feeding_instructions,
        medication_instructions: v.medication_instructions,
        belongings: v.belongings,
        emergency_contact: v.emergency_contact,
        vaccines_verified: v.vaccines_verified === 'on',
        notes: v.notes,
        version: r.version,
      });
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function addLog(e: FormEvent<HTMLFormElement>) {
    const form = e.currentTarget;
    const v = formValues(e);
    setBusy(true); setError('');
    try {
      const created = await api<BoardingCareLog>(`boarding/reservations/${r.id}/care-logs`, 'POST', {
        category: v.category,
        status: v.status,
        notes: v.notes,
      });
      setLogs(prev => [created, ...prev]);
      form.reset();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={`${r.patient} · ${r.kennel_code}`}
      hint={`${r.client} · ${formatDate(r.check_in_date, clinic)} to ${formatDate(r.check_out_date, clinic)} · ${BOARDING_STATUS_LABELS[r.status]}`}
      onClose={() => { if (!busy) onClose(); }}>
      <PatientBanner id={r.patient_id} name={r.patient} species={r.species} />
      <Alert error={error} />

      {editing ? (
        <form onSubmit={saveEdit}>
          <div className="form-grid">
            <label>Check-in date<input name="check_in_date" type="date" required value={checkIn} onChange={e => setCheckIn(e.target.value)} /></label>
            <label>Check-out date<input name="check_out_date" type="date" required value={checkOut} onChange={e => setCheckOut(e.target.value)} /></label>
            <KennelMatchField {...match} />
            <label>Assigned staff
              <select name="assigned_staff_id" defaultValue={r.assigned_staff_id ?? ''}>
                <option value="">Unassigned</option>
                {staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
          </div>
          <label>Feeding instructions<input name="feeding_instructions" maxLength={500} defaultValue={r.feeding_instructions} /></label>
          <label>Medication instructions<input name="medication_instructions" maxLength={500} defaultValue={r.medication_instructions} /></label>
          <div className="form-grid">
            <label>Belongings<input name="belongings" maxLength={500} defaultValue={r.belongings} /></label>
            <label>Emergency contact<input name="emergency_contact" maxLength={200} defaultValue={r.emergency_contact} /></label>
          </div>
          <label className="checkbox-label">
            <input type="checkbox" name="vaccines_verified" defaultChecked={r.vaccines_verified} /> Boarding vaccines verified
          </label>
          <label>Notes<textarea name="notes" rows={2} maxLength={500} defaultValue={r.notes} /></label>
          <div className="dialog-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => {
              setEditing(false); setCheckIn(r.check_in_date); setCheckOut(r.check_out_date); match.reset();
            }}>Back</button>
            <button className="btn primary" disabled={busy || !match.kennel}>{busy ? 'Saving…' : 'Save changes'}</button>
          </div>
        </form>
      ) : cancelling ? (
        <form onSubmit={e => { const v = formValues(e); void transition('cancelled', v.cancel_reason); }}>
          <label>Cancellation reason<textarea name="cancel_reason" rows={3} required maxLength={500} /></label>
          <div className="dialog-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => setCancelling(false)}>Keep reservation</button>
            <button className="btn primary" disabled={busy}>Confirm cancel</button>
          </div>
        </form>
      ) : <>
        <div className="boarding-meta">
          <p><strong>Feeding:</strong> {r.feeding_instructions || 'None specified'}</p>
          <p><strong>Medications:</strong> {r.medication_instructions || 'None specified'}</p>
          <p><strong>Belongings:</strong> {r.belongings || 'None logged'}</p>
          <p><strong>Emergency contact:</strong> {r.emergency_contact || r.client_phone || 'On file'}</p>
          <p><strong>Vaccines:</strong> {r.vaccines_verified ? 'Verified' : 'Not yet verified'}{r.assigned_staff ? ` · Assigned: ${r.assigned_staff}` : ''}</p>
          {r.notes && <p><strong>Notes:</strong> {r.notes}</p>}
        </div>

        {canManage && (r.status === 'reserved' || r.status === 'checked_in') && (
          <div className="actions" style={{ margin: '12px 0' }}>
            {r.status === 'reserved' && (
              <button type="button" className="btn primary compact" disabled={busy} onClick={() => void transition('checked_in')}>
                Check in boarder
              </button>
            )}
            {r.status === 'checked_in' && (
              <button type="button" className="btn primary compact" disabled={busy} onClick={() => void transition('checked_out')}>
                Check out boarder
              </button>
            )}
            <button type="button" className="btn compact" disabled={busy} onClick={() => setEditing(true)}>Edit stay</button>
            <button type="button" className="btn compact" disabled={busy} onClick={() => setCancelling(true)}>Cancel stay</button>
          </div>
        )}

        <div className="care-log-section">
          <h3>Daily care log</h3>
          {canManage && r.status !== 'cancelled' && (
            <form onSubmit={addLog} className="care-log-form">
              <div className="form-grid">
                <label>Category
                  <select name="category" defaultValue="feeding">
                    <option value="feeding">Feeding</option>
                    <option value="medication">Medication</option>
                    <option value="walk">Walk / Yard</option>
                    <option value="observation">Observation</option>
                  </select>
                </label>
                <label>Outcome
                  <select name="status" defaultValue="completed">
                    <option value="completed">Completed</option>
                    <option value="skipped">Skipped</option>
                  </select>
                </label>
              </div>
              <label>Notes<input name="notes" maxLength={500} placeholder="e.g. Ate full meal, normal appetite" /></label>
              <div className="dialog-actions" style={{ marginTop: 8 }}>
                <button className="btn soft compact" disabled={busy}>Log care</button>
              </div>
            </form>
          )}
          {!logs.length ? (
            <p className="muted" style={{ marginTop: 8 }}>No care entries logged yet.</p>
          ) : (
            <ul className="care-log-list">
              {logs.map(l => (
                <li key={l.id}>
                  <div>
                    <strong>{CARE_LABELS[l.category]}</strong> · <span className={l.status === 'skipped' ? 'patient-alert' : ''}>{l.status}</span>
                    {l.notes && <p>{l.notes}</p>}
                  </div>
                  <small>{l.recorded_by} · {formatDateTime(l.recorded_at, clinic)}</small>
                </li>
              ))}
            </ul>
          )}
        </div>
      </>}
    </Dialog>
  );
}

function CreateBlockDialog({ kennels, defaultStart, onClose, onSaved }: {
  kennels: Kennel[];
  defaultStart: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    const v = formValues(e);
    setBusy(true); setError('');
    try {
      await api('boarding/blocks', 'POST', {
        kennel_id: v.kennel_id,
        starts_on: v.starts_on,
        ends_on: v.ends_on,
        block_type: v.block_type,
        reason: v.reason,
      });
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Block kennel or run" hint="Hold a kennel for cleaning, maintenance, or inpatient use." onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <label>Kennel / Run
            <select name="kennel_id" required defaultValue="">
              <option value="">Select kennel</option>
              {kennels.map(k => <option key={k.id} value={k.id}>{k.code} · {k.name}</option>)}
            </select>
          </label>
          <label>Block type
            <select name="block_type" defaultValue="cleaning">
              <option value="cleaning">Cleaning</option>
              <option value="maintenance">Maintenance</option>
              <option value="inpatient">Inpatient hold</option>
            </select>
          </label>
          <label>Start date<input name="starts_on" type="date" required defaultValue={defaultStart} /></label>
          <label>End date (exclusive)<input name="ends_on" type="date" required defaultValue={addDays(defaultStart, 1)} /></label>
        </div>
        <label>Reason<input name="reason" maxLength={300} placeholder="e.g. Deep sanitization, door latch repair" /></label>
        <Alert error={error} />
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Blocking…' : 'Create block'}</button>
        </div>
      </form>
    </Dialog>
  );
}

function BlockDetailDialog({ block, canManage, onClose, onDeleted }: {
  block: KennelBlock;
  canManage: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setBusy(true); setError('');
    try {
      await api('boarding/blocks/' + block.id, 'DELETE');
      onDeleted();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={`${block.kennel_code} · ${BLOCK_LABELS[block.block_type]}`}
      hint={`${formatDate(block.starts_on)} to ${formatDate(block.ends_on)}`}
      onClose={() => { if (!busy) onClose(); }}>
      <p>{block.reason || 'No reason recorded.'}</p>
      <p className="muted" style={{ marginTop: 6 }}>Created by {block.created_by_name}</p>
      <Alert error={error} />
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Close</button>
        {canManage && <button type="button" className="btn primary" disabled={busy} onClick={() => void remove()}>Remove block</button>}
      </div>
    </Dialog>
  );
}

function KennelManagerDialog({ kennels, currency, onClose, onSaved }: {
  kennels: Kennel[];
  currency: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function addKennel(e: FormEvent<HTMLFormElement>) {
    const form = e.currentTarget;
    const v = formValues(e);
    setBusy(true); setError('');
    try {
      const rateMinor = Math.round((Number(v.daily_rate) || 0) * 100);
      await api('boarding/kennels', 'POST', {
        code: v.code,
        name: v.name,
        size: v.size,
        species_allowed: v.species_allowed,
        daily_rate_minor: rateMinor,
        active: true,
        notes: v.notes,
      });
      form.reset();
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(k: Kennel) {
    setBusy(true); setError('');
    try {
      await api('boarding/kennels/' + k.id, 'PATCH', {
        code: k.code,
        name: k.name,
        size: k.size,
        species_allowed: k.species_allowed,
        daily_rate_minor: Number(k.daily_rate_minor),
        active: !k.active,
        notes: k.notes,
      });
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Manage kennels & runs" hint="Configure kennel sizes, species restrictions, and nightly rates." onClose={() => { if (!busy) onClose(); }}>
      <Alert error={error} />
      <form onSubmit={addKennel} style={{ marginBottom: 16 }}>
        <div className="form-grid">
          <label>Code<input name="code" required maxLength={20} placeholder="e.g. R-3" /></label>
          <label>Name<input name="name" required maxLength={100} placeholder="e.g. Large Run 3" /></label>
          <label>Size
            <select name="size" defaultValue="medium">
              <option value="small">Small</option>
              <option value="medium">Medium</option>
              <option value="large">Large run</option>
              <option value="cat_condo">Cat condo</option>
              <option value="isolation">Isolation</option>
            </select>
          </label>
          <label>Species allowed
            <select name="species_allowed" defaultValue="any">
              <option value="any">Any species</option>
              <option value="dog">Dogs only</option>
              <option value="cat">Cats only</option>
              <option value="exotic">Exotics only</option>
            </select>
          </label>
          <label>Nightly rate ({currency})<input name="daily_rate" type="number" step="0.01" min="0" defaultValue="55.00" /></label>
          <label>Notes<input name="notes" maxLength={300} placeholder="Optional notes" /></label>
        </div>
        <div className="dialog-actions" style={{ marginTop: 8 }}>
          <button className="btn primary compact" disabled={busy}>Add kennel</button>
        </div>
      </form>

      <div className="care-log-section">
        <h3>Configured kennels ({kennels.length})</h3>
        <ul className="care-log-list">
          {kennels.map(k => (
            <li key={k.id}>
              <div>
                <strong>{k.code} · {k.name}</strong> {!k.active && <span className="muted">(Inactive)</span>}
                <p>{SIZE_LABELS[k.size]} · {SPECIES_LABELS[k.species_allowed]} · {money(k.daily_rate_minor, currency)}/night</p>
              </div>
              <button type="button" className="btn compact" disabled={busy} onClick={() => void toggleActive(k)}>
                {k.active ? 'Deactivate' : 'Activate'}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
