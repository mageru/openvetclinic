import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { renderReminder } from '../shared/reminders.js';
import { api, errorText, formatDate, formatDateTime, formatTime } from './api.js';
import type { DateTimePreferences, ReminderRule } from './api.js';
import { RecallQueue, RecallRules } from './recalls.js';
import { Alert, Dialog } from './ui.js';

type ProcedureReminderKind = 'pre_op' | 'fasting';
const procedureReminderNames: Record<ProcedureReminderKind, string> = { pre_op: 'Pre-op instructions', fasting: 'Fasting reminder' };

const sections = ['Appointment reminders', 'Recall rules', 'Due recalls & delivery'] as const;

export function ReminderSettings({ clinicName }: { clinicName: string }) {
  const [section, setSection] = useState<typeof sections[number]>(sections[0]);
  return <>
    <header className="page-head"><div><div className="eyebrow">CLINIC SETTINGS</div><h1>Reminders &amp; Recalls</h1>
      <p>Manage appointment messages and follow-up for preventive care.</p></div></header>
    <nav className="chart-sections" aria-label="Reminder sections">{sections.map(label =>
      <button className="btn" type="button" key={label} aria-current={section === label ? 'page' : undefined}
        onClick={() => setSection(label)}>{label}</button>)}</nav>
    {section === 'Appointment reminders' && <AppointmentReminderSettings clinicName={clinicName} />}
    {section === 'Recall rules' && <RecallRules />}
    {section === 'Due recalls & delivery' && <RecallQueue />}
  </>;
}

function AppointmentReminderSettings({ clinicName }: { clinicName: string }) {
  const [rules, setRules] = useState<ReminderRule[]>();
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<ReminderRule[]>('reminder-settings').then(rows => {
      if (current) { setRules(rows); setType(rows[0]?.type_id ?? ''); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, []);
  const selected = rules?.find(row => row.type_id === type);
  return <>
    <Alert error={error} />
    <section className="panel reminder-settings">
      <h2>Appointment reminders</h2>
      <p>Choose when and how to send confirmations and reminders for each appointment type.</p>
      {!!rules?.length && <label>Appointment type<select value={type} onChange={e => setType(e.target.value)}>
        {rules.map(row => <option key={row.type_id} value={row.type_id}>{row.name}</option>)}
      </select></label>}
      {selected && <RuleEditor key={selected.type_id} rule={selected} clinicName={clinicName} onSaved={updated =>
        setRules(rows => rows?.map(row => row.type_id === updated.type_id ? updated : row))} />}
      {!rules && !error && <p role="status">Loading reminder rules…</p>}
      {rules?.length === 0 && <p>No appointment types are configured.</p>}
    </section>
  </>;
}

function RuleEditor({ rule, clinicName, onSaved }: { rule: ReminderRule; clinicName: string; onSaved: (rule: ReminderRule) => void }) {
  const [draft, setDraft] = useState(rule);
  const [lead, setLead] = useState(String(rule.lead_minutes));
  const [confirmationLead, setConfirmationLead] = useState(String(rule.confirmation_lead_minutes));
  const [procedureLead, setProcedureLead] = useState({ pre_op: String(rule.pre_op_lead_minutes), fasting: String(rule.fasting_lead_minutes) });
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setStatus(''); setError(''); setSaving(true);
    try {
      const updated = await api<Omit<ReminderRule, 'name' | 'is_procedure'>>('reminder-settings/' + encodeURIComponent(rule.type_id), 'PUT',
        { ...draft, lead_minutes: Number(lead), confirmation_lead_minutes: Number(confirmationLead),
          pre_op_lead_minutes: Number(procedureLead.pre_op), fasting_lead_minutes: Number(procedureLead.fasting) });
      onSaved({ ...updated, name: rule.name, is_procedure: rule.is_procedure }); setStatus('Reminder rule saved.');
    } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  }
  return <form onSubmit={submit}>
    <fieldset className="reminder-options"><legend>Confirmation channels</legend>
      <label><input type="checkbox" checked={draft.confirmation_email}
        onChange={e => setDraft({ ...draft, confirmation_email: e.target.checked })} /> Email</label>
      <label><input type="checkbox" checked={draft.confirmation_sms}
        onChange={e => setDraft({ ...draft, confirmation_sms: e.target.checked })} /> SMS</label>
    </fieldset>
    <label>Minutes after booking (0 sends immediately)
      <input type="number" required min={0} max={60} value={confirmationLead} onChange={e => setConfirmationLead(e.target.value)} /></label>
    <label>Confirmation template
      <textarea rows={3} maxLength={320} required value={draft.confirmation_template}
        onChange={e => setDraft({ ...draft, confirmation_template: e.target.value })} /></label>
    <p><strong>Confirmation preview:</strong> {renderReminder(draft.confirmation_template, { clinic: clinicName, date: formatDate('2027-01-15'), time: formatTime('14:30') })}</p>
    <fieldset className="reminder-options"><legend>Reminder channels</legend>
      <label><input type="checkbox" checked={draft.email} onChange={e => setDraft({ ...draft, email: e.target.checked })} /> Email</label>
      <label><input type="checkbox" checked={draft.sms} onChange={e => setDraft({ ...draft, sms: e.target.checked })} /> SMS</label>
    </fieldset>
    <label>Minutes before appointment (clinic local time)
      <input type="number" required min={1} max={10080} value={lead} onChange={e => setLead(e.target.value)} /></label>
    <label>Reminder template
      <textarea rows={3} maxLength={320} required value={draft.template}
        onChange={e => setDraft({ ...draft, template: e.target.value })} /></label>
    <p className="muted">Use {'{clinic}'}, {'{date}'} and {'{time}'}. Avoid clinical details. Changes apply to new and rescheduled bookings.</p>
    <p><strong>Reminder preview:</strong> {renderReminder(draft.template, { clinic: clinicName, date: formatDate('2027-01-15'), time: formatTime('14:30') })}</p>
    <>
      {!rule.is_procedure && <p className="muted">Pre-op and fasting messages are only sent for procedure appointment types.</p>}
      {(['pre_op', 'fasting'] as const).map(kind => {
        const title = procedureReminderNames[kind];
        return <fieldset key={kind} className="workflow-fields" disabled={!rule.is_procedure}>
          <legend>{title}</legend>
          <div className="actions">
            <label className="workflow-checkbox"><input type="checkbox" checked={draft[`${kind}_email`]}
              onChange={e => setDraft({ ...draft, [`${kind}_email`]: e.target.checked })} /> Email</label>
            <label className="workflow-checkbox"><input type="checkbox" checked={draft[`${kind}_sms`]}
              onChange={e => setDraft({ ...draft, [`${kind}_sms`]: e.target.checked })} /> SMS</label>
          </div>
          <label>{title} lead time (minutes before drop-off)
            <input type="number" required min={1} max={10080} value={procedureLead[kind]}
              onChange={e => setProcedureLead({ ...procedureLead, [kind]: e.target.value })} /></label>
          <label>{title} template
            <textarea rows={3} maxLength={320} required value={draft[`${kind}_template`]}
              onChange={e => setDraft({ ...draft, [`${kind}_template`]: e.target.value })} /></label>
          <p><strong>Preview:</strong> {renderReminder(draft[`${kind}_template`], {
            clinic: clinicName, date: formatDate('2027-01-15'), time: formatTime('10:00'), patient: 'Juniper',
            drop_off: '8:00 AM', pick_up: '3:00 PM', fasting_hours: 8, pre_op_instructions: 'Bring the medication list.',
          })}</p>
        </fieldset>;
      })}
      <p className="muted">Template fields: {'{clinic}, {patient}, {date}, {time}, {drop_off}, {pick_up}, {fasting_hours}, {pre_op_instructions}'}.
        Fasting messages are sent only when fasting hours are recorded.</p>
    </>
    <Alert error={error} /><p role="status">{status}</p>
    <button className="btn primary" disabled={saving}>Save rule</button>
  </form>;
}

interface Reminder {
  id: string; channel: 'email' | 'sms'; kind: 'confirmation' | 'reminder' | ProcedureReminderKind;
  status: 'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'suppressed';
  scheduled_at: string; sent_at: string | null; delivered_at: string | null; attempts: number; last_error: string | null;
}

export function ReminderHistory({ id, patient, clinic, onClose }: { id: string; patient: string; clinic: DateTimePreferences; onClose: () => void }) {
  const [rows, setRows] = useState<Reminder[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<Reminder[]>('appointments/' + id + '/reminders').then(result => {
      if (current) setRows(result);
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id]);
  return <Dialog title={'Appointment messages · ' + patient} onClose={onClose}>
    <Alert error={error} />
    {!rows && !error && <p role="status">Loading message history…</p>}
    {rows?.length === 0 && <p>No messages were queued for this appointment.</p>}
    {!!rows?.length && <div className="table-scroll"><table>
      <thead><tr><th>Message</th><th>Channel</th><th>Status</th><th>Time</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td>{row.kind === 'confirmation' ? 'Confirmation' : row.kind === 'reminder' ? 'Reminder' : procedureReminderNames[row.kind]}</td>
        <td>{row.channel === 'sms' ? 'SMS' : 'Email'}</td>
        <td><strong>{row.status[0].toUpperCase() + row.status.slice(1)}</strong>
          {row.attempts > 0 && <small>{row.attempts} {row.attempts === 1 ? 'attempt' : 'attempts'}</small>}
          {row.last_error && <small>{row.last_error}</small>}</td>
        <td>{formatDateTime(row.delivered_at ?? row.sent_at ?? row.scheduled_at, clinic)}</td>
      </tr>)}</tbody>
    </table></div>}
  </Dialog>;
}
