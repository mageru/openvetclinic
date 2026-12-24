import { useState } from 'react';
import { api, errorText, formatTime, type AuthUser, type ClinicStaffOption, type OnCallAssignment, type OnCallRotaResponse, type OnCallRotation } from './api.js';
import { Acknowledgement, rosterDate } from './personal-roster.js';
import { RosterDialog, StaffSelect, reviewNotice, useRosterResource, useRosterStaff } from './roster-tools.js';
import { Alert, Empty, formValues, RoleBadge } from './ui.js';
import { addDays } from './workforce.js';

type Modal = { kind: 'rotation' | 'manual' } | { kind: 'generate' | 'remove'; rotation: OnCallRotation }
  | { kind: 'handoff'; duty: OnCallAssignment };

export function OnCallRota({ today, user, canManage }: { today: string; user: AuthUser; canManage: boolean }) {
  const [range, setRange] = useState({ start: today, end: addDays(today, 14) });
  const [modal, setModal] = useState<Modal>();
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const rota = useRosterResource<OnCallRotaResponse>(`on-call-rota?start=${range.start}&end=${range.end}`);
  const { staff, error } = useRosterStaff(today);
  function close() { setModal(undefined); }
  function saved(message: string) { setNotice(message); rota.refresh(); }
  function covering(day: string) {
    if (day < range.start || day > range.end) setRange({ start: day, end: addDays(day, 14) });
  }
  async function acknowledge(id: string) {
    setBusy(true); setActionError('');
    try {
      await api(`on-call-rota/assignments/${id}/acknowledge`, 'POST');
      saved('On-call duty acknowledged.');
    } catch (err) { setActionError(errorText(err)); }
    finally { setBusy(false); }
  }
  return <div className="workflow-stack">
    <Alert error={rota.error || error || actionError} />
    {notice && <p className="settings-notice" role="status">{notice}</p>}
    <section className="panel">
      <div className="panel-head"><div><h2>Emergency and on-call rota</h2><p>Plan primary and backup duties and track acknowledgement.</p></div>
        {canManage && <button className="btn primary" type="button" onClick={() => setModal({ kind: 'rotation' })}>New on-call rotation</button>}
      </div>
      {!rota.data && !rota.error && <p className="workflow-body" role="status">Loading on-call rota…</p>}
      {rota.data?.rotations.length === 0 && <Empty>No on-call rotations configured.</Empty>}
      {Boolean(rota.data?.rotations.length) && <div className="roster-card-list">
        {rota.data?.rotations.map(rotation => <article className="roster-detail-card" key={rotation.id}>
          <div><h3>{rotation.name}{!rotation.active && ' (inactive)'}</h3>
            <p className="muted">{rotation.tier === 'primary' ? 'Primary' : 'Backup'} · {formatTime(rotation.start_time)}–{formatTime(rotation.end_time)} · Changes every {rotation.rotation_days} day{rotation.rotation_days === 1 ? '' : 's'}</p></div>
          <p>Order: {rotation.staff_ids.map(id => staff.find(member => member.id === id)?.name ?? 'Unavailable staff').join(' → ')}</p>
          {rotation.notes && <p>{rotation.notes}</p>}
          {canManage && <div className="actions">
            {rotation.active && <button type="button" className="btn primary" onClick={() => setModal({ kind: 'generate', rotation })}>Generate duties</button>}
            <button type="button" className="btn" onClick={() => setModal({ kind: 'remove', rotation })}>Delete rotation</button>
          </div>}
        </article>)}
      </div>}
    </section>
    <section className="panel">
      <div className="panel-head"><div><h2>On-call assignments</h2><p>Scheduled primary and backup coverage in clinic local time.</p></div>
        {canManage && <button className="btn primary" type="button" onClick={() => setModal({ kind: 'manual' })}>Assign on-call duty</button>}
      </div>
      <form className="workflow-body workforce-filters" key={range.start + range.end} onSubmit={event => {
        const values = formValues(event);
        setRange({ start: values.start, end: values.end });
      }}>
        <label>From<input name="start" type="date" defaultValue={range.start} required /></label>
        <label>Through<input name="end" type="date" defaultValue={range.end} required /></label>
        <button type="submit" className="btn">View range</button>
      </form>
      {rota.data?.start === range.start && rota.data.end === range.end && (rota.data.assignments.length === 0
        ? <Empty>No on-call duties scheduled in this date range.</Empty>
        : <div className="roster-card-list">{rota.data.assignments.map(duty => <article className="roster-detail-card" key={duty.id}>
          <div><h3>{rosterDate(duty.shift_date)} · {formatTime(duty.start_time)}–{formatTime(duty.end_time)}</h3><p>{duty.staff_name} <RoleBadge role={duty.staff_role} /></p></div>
          <span className="roster-kind shift-on_call">{duty.tier === 'primary' ? 'Primary' : 'Backup'}</span>
          {duty.escalation_notes && <p>{duty.escalation_notes}</p>}
          <div className="actions">
            <Acknowledgement assignment={duty} user={user} busy={busy} onAcknowledge={() => void acknowledge(duty.id)} />
            {canManage && <button type="button" className={duty.availability_warning ? 'btn primary' : 'btn'}
              onClick={() => setModal({ kind: 'handoff', duty })}>Handoff</button>}
          </div>
        </article>)}</div>)}
    </section>
    {modal?.kind === 'rotation' && <NewOnCallRotation staff={staff} onClose={close} onSaved={() => saved('On-call rotation created.')} />}
    {modal?.kind === 'remove' && <RosterDialog title={`Delete ${modal.rotation.name}?`} hint="Existing duties will remain on the rota."
      onClose={close} submitLabel="Delete rotation" onSubmit={async () => {
        await api(`on-call-rota/rotations/${modal.rotation.id}`, 'DELETE');
        saved('On-call rotation deleted.');
      }} />}
    {modal?.kind === 'generate' && <RosterDialog title={`Generate duties: ${modal.rotation.name}`} onClose={close} submitLabel="Generate duties"
      hint="The rotation starts with the first staff member on the start date. Existing duties or conflicts are skipped."
      onSubmit={async ({ start_date, end_date }) => {
        const result = await api<{ created: number; skipped: number; flagged_appointments: unknown[] }>(
          `on-call-rota/rotations/${modal.rotation.id}/generate`, 'POST', { start_date, end_date });
        setRange({ start: start_date, end: end_date });
        saved(`Duties generated: ${result.created} added, ${result.skipped} skipped.${reviewNotice(result)}`);
      }}>
      <div className="roster-editor-grid">
        <label>Start date<input name="start_date" type="date" defaultValue={range.start} required /></label>
        <label>End date<input name="end_date" type="date" defaultValue={range.end} required /></label>
      </div>
    </RosterDialog>}
    {modal?.kind === 'manual' && <RosterDialog title="Assign on-call duty" onClose={close} submitLabel="Assign duty" onSubmit={async values => {
      const result = await api<{ flagged_appointments: unknown[] }>('on-call-rota/assignments', 'POST', values);
      covering(values.shift_date);
      saved(`On-call duty assigned.${reviewNotice(result)}`);
    }}>
      <StaffSelect staff={staff} />
      <label>Date<input name="shift_date" type="date" defaultValue={range.start} required /></label>
      <OnCallWindow />
      <label>Escalation notes<textarea name="escalation_notes" maxLength={300} /></label>
    </RosterDialog>}
    {modal?.kind === 'handoff' && <RosterDialog title="Hand off on-call duty" onClose={close} submitLabel="Confirm handoff"
      hint={`${modal.duty.staff_name} · ${rosterDate(modal.duty.shift_date)} · ${formatTime(modal.duty.start_time)}–${formatTime(modal.duty.end_time)}`}
      onSubmit={async values => {
        const result = await api<{ flagged_appointments: unknown[] }>(`on-call-rota/assignments/${modal.duty.id}/reassign`, 'PATCH', values);
        saved(`On-call duty handed off.${reviewNotice(result)}`);
      }}>
      <StaffSelect staff={staff} exclude={modal.duty.staff_id} label="New assignee" />
      <label>Escalation notes<textarea name="escalation_notes" maxLength={300} defaultValue={modal.duty.escalation_notes} /></label>
    </RosterDialog>}
  </div>;
}

function OnCallWindow() {
  return <div className="roster-editor-grid">
    <label>Coverage tier<select name="tier"><option value="primary">Primary</option><option value="backup">Backup</option></select></label>
    <label>Start time<input name="start_time" type="time" defaultValue="17:00" required /></label>
    <label>End time<input name="end_time" type="time" defaultValue="23:59" required /></label>
  </div>;
}

function NewOnCallRotation({ staff, onClose, onSaved }: { staff: ClinicStaffOption[]; onClose: () => void; onSaved: () => void }) {
  const [members, setMembers] = useState(['']);
  return <RosterDialog title="New on-call rotation" onClose={onClose} submitLabel="Save on-call rotation"
    onSubmit={async ({ name, tier, start_time, end_time, rotation_days, notes }) => {
      await api('on-call-rota/rotations', 'POST', {
        name, tier, start_time, end_time, rotation_days: Number(rotation_days), notes, staff_ids: members,
      });
      onSaved();
    }}>
    <label>Rotation name<input name="name" maxLength={100} required /></label>
    <OnCallWindow />
    <label>Days per staff member<input name="rotation_days" type="number" min={1} max={14} defaultValue={1} required /></label>
    <fieldset className="roster-subfields"><legend>Staff rotation order</legend>
      {members.map((id, index) => <div key={index} className="roster-editor-grid">
        <StaffSelect label={`Staff position ${index + 1}`} value={id}
          staff={staff.filter(member => member.id === id || !members.includes(member.id))}
          onChange={value => setMembers(members.map((current, i) => i === index ? value : current))} />
        {members.length > 1 && <button type="button" className="btn"
          onClick={() => setMembers(members.filter((_, i) => i !== index))}>Remove position {index + 1}</button>}
      </div>)}
      <div><button className="btn" type="button" disabled={members.length >= staff.length}
        onClick={() => setMembers([...members, ''])}>Add staff position</button></div>
    </fieldset>
    <label>Escalation notes<textarea name="notes" maxLength={300} /></label>
  </RosterDialog>;
}
