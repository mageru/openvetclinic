import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { renderReminder } from '../shared/reminders.js';
import { api, errorText } from './api.js';
import { RecallQueue, RecallRules } from './recalls.js';
import { Alert, Dialog } from './ui.js';

interface Rule {
  type_id: string; name: string; email: boolean; sms: boolean; lead_minutes: number; template: string;
  confirmation_email: boolean; confirmation_sms: boolean; confirmation_lead_minutes: number; confirmation_template: string;
}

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
  const [rules, setRules] = useState<Rule[]>();
  const [type, setType] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<Rule[]>('reminder-settings').then(rows => {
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

function RuleEditor({ rule, clinicName, onSaved }: { rule: Rule; clinicName: string; onSaved: (rule: Rule) => void }) {
  const [draft, setDraft] = useState(rule);
  const [lead, setLead] = useState(String(rule.lead_minutes));
  const [confirmationLead, setConfirmationLead] = useState(String(rule.confirmation_lead_minutes));
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setStatus(''); setError(''); setSaving(true);
    try {
      const updated = await api<Omit<Rule, 'name'>>('reminder-settings/' + encodeURIComponent(rule.type_id), 'PUT',
        { ...draft, lead_minutes: Number(lead), confirmation_lead_minutes: Number(confirmationLead) });
      onSaved({ ...updated, name: rule.name }); setStatus('Reminder rule saved.');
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
    <p><strong>Confirmation preview:</strong> {renderReminder(draft.confirmation_template, { clinic: clinicName, date: 'January 15, 2027', time: '2:30 PM' })}</p>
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
    <p><strong>Reminder preview:</strong> {renderReminder(draft.template, { clinic: clinicName, date: 'January 15, 2027', time: '2:30 PM' })}</p>
    <Alert error={error} /><p role="status">{status}</p>
    <button className="btn primary" disabled={saving}>Save rule</button>
  </form>;
}

interface Reminder {
  id: string; channel: 'email' | 'sms'; kind: 'confirmation' | 'reminder';
  status: 'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'suppressed';
  scheduled_at: string; sent_at: string | null; delivered_at: string | null; attempts: number; last_error: string | null;
}

export function ReminderHistory({ id, patient, timeZone, onClose }: { id: string; patient: string; timeZone: string; onClose: () => void }) {
  const [rows, setRows] = useState<Reminder[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<Reminder[]>('appointments/' + id + '/reminders').then(result => {
      if (current) setRows(result);
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [id]);
  const date = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'medium', timeStyle: 'short' });
  return <Dialog title={'Appointment messages · ' + patient} onClose={onClose}>
    <Alert error={error} />
    {!rows && !error && <p role="status">Loading message history…</p>}
    {rows?.length === 0 && <p>No messages were queued for this appointment.</p>}
    {!!rows?.length && <div className="table-scroll"><table>
      <thead><tr><th>Message</th><th>Channel</th><th>Status</th><th>Time</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td>{row.kind === 'confirmation' ? 'Confirmation' : 'Reminder'}</td>
        <td>{row.channel === 'sms' ? 'SMS' : 'Email'}</td>
        <td><strong>{row.status[0].toUpperCase() + row.status.slice(1)}</strong>
          {row.attempts > 0 && <small>{row.attempts} {row.attempts === 1 ? 'attempt' : 'attempts'}</small>}
          {row.last_error && <small>{row.last_error}</small>}</td>
        <td>{date.format(new Date(row.delivered_at ?? row.sent_at ?? row.scheduled_at))}</td>
      </tr>)}</tbody>
    </table></div>}
  </Dialog>;
}
