import { can, formatDay, formatTime } from './api.js';
import type { AuthUser, Client, Clinic, HouseholdMember, HouseholdRole } from './api.js';
import { ClientAttendance } from './attendance.js';
import { PortalMessages } from './portal-messages.js';

const roleNames = {
  primary: 'Primary contact',
  authorized_treatment: 'Can approve treatment',
  authorized_pickup: 'Can pick up',
} satisfies Record<HouseholdRole, string>;
const roles = Object.keys(roleNames) as HouseholdRole[];
const contactNames = { none: 'No preference', phone: 'Phone call', email: 'Email', sms: 'SMS', mail: 'Postal mail' };
const extraFields = [
  ['additional_phones', 'Additional phones', 'One phone number per line'],
  ['additional_emails', 'Additional emails', 'One email address per line'],
  ['addresses', 'Addresses', 'One complete mailing address per line'],
  ['tags', 'Tags & flags', 'One tag per line, e.g. VIP or collections'],
] as const;

export function profileValues(values: Record<string, string>, household: HouseholdMember[]) {
  return {
    ...Object.fromEntries(extraFields.map(([key]) => [key, values[key].split('\n').map(value => value.trim()).filter(Boolean)])),
    marketing_consent: values.marketing_consent === 'on', household,
  };
}

export function ClientProfileFields({ client, household, setHousehold }: {
  client?: Client; household: HouseholdMember[]; setHousehold: (members: HouseholdMember[]) => void;
}) {
  function changeMember(index: number, patch: Partial<HouseholdMember>) {
    setHousehold(household.map((member, i) => i === index ? { ...member, ...patch } : member));
  }
  return <div className="registry-profile-fields">
    <fieldset><legend>Contact details, notes &amp; flags</legend>
      <div className="form-grid">
        {extraFields.map(([key, label, hint]) => <label key={key}>{label}
          <textarea name={key} rows={2} defaultValue={client?.[key]?.join('\n')} placeholder={hint} /></label>)}
        <label>Preferred contact method<select name="preferred_contact" defaultValue={client?.preferred_contact ?? 'none'}>
          {Object.entries(contactNames).map(([method, label]) => <option key={method} value={method}>{label}</option>)}
        </select></label>
        <label className="billing-check"><input name="marketing_consent" type="checkbox" defaultChecked={client?.marketing_consent} /> General marketing preference (not a campaign opt-in)</label>
        <label>Client notes<textarea name="notes" rows={2} maxLength={4000} defaultValue={client?.notes} /></label>
        <label>Client alerts<textarea name="alerts" rows={2} maxLength={1000} defaultValue={client?.alerts} /></label>
      </div>
    </fieldset>
    <fieldset><legend>Referral</legend><div className="form-grid">
      <label>Referral source<input name="referral_source" maxLength={160} defaultValue={client?.referral_source} /></label>
      <label>Referring clinic<input name="referring_clinic" maxLength={160} defaultValue={client?.referring_clinic} /></label>
      <label>Referring veterinarian<input name="referring_vet" maxLength={160} defaultValue={client?.referring_vet} /></label>
    </div></fieldset>
    <fieldset><legend>Household members</legend>
      {!household.length && <p className="muted">No additional household members on this account.</p>}
      {household.map((member, index) => <fieldset className="household-member" key={index}>
        <legend>Member {index + 1}</legend>
        <div className="form-grid">
          <label>Name<input required maxLength={100} value={member.name} onChange={e => changeMember(index, { name: e.target.value })} /></label>
          <label>Phone<input type="tel" maxLength={40} value={member.phone} onChange={e => changeMember(index, { phone: e.target.value })} /></label>
          <label>Email<input type="email" maxLength={254} value={member.email} onChange={e => changeMember(index, { email: e.target.value })} /></label>
        </div>
        {roles.map(role => <label key={role} className="billing-check">
          <input type="checkbox" checked={member.roles.includes(role)} onChange={e => changeMember(index, {
            roles: e.target.checked ? [...member.roles, role] : member.roles.filter(value => value !== role),
          })} /> {roleNames[role]}</label>)}
        <button className="btn compact" type="button" onClick={() => setHousehold(household.filter((_, i) => index !== i))}>Remove member</button>
      </fieldset>)}
      <button className="btn compact" type="button" disabled={household.length >= 30}
        onClick={() => setHousehold([...household, { name: '', phone: '', email: '', roles: [] }])}>Add household member</button>
    </fieldset>
  </div>;
}

export function MarketingConsentFields({ email, sms, setEmail, setSms }: {
  email: boolean; sms: boolean; setEmail: (value: boolean) => void; setSms: (value: boolean) => void;
}) {
  return <fieldset className="reminder-options"><legend>Marketing messages</legend>
    <p className="muted">Record the client’s explicit permission for each channel. This does not change their appointment reminders.</p>
    <label><input type="checkbox" checked={email} onChange={e => setEmail(e.target.checked)} /> Marketing email opt-in</label>
    <label><input type="checkbox" checked={sms} onChange={e => setSms(e.target.checked)} /> Marketing SMS opt-in</label>
  </fieldset>;
}

export function ClientProfileDetails({ client, clinic, user }: { client: Client; clinic: Clinic; user?: AuthUser }) {
  const phones = [client.phone, ...client.additional_phones].filter(Boolean);
  const emails = [client.email, ...client.additional_emails].filter(Boolean);
  const referral = [client.referral_source, client.referring_clinic, client.referring_vet].filter(Boolean);
  return <div className="registry-history">
    <section><h3>Contact &amp; preferences</h3>
      {phones.length > 0 && <p><strong>Phones:</strong> {phones.join(' · ')}</p>}
      {emails.length > 0 && <p><strong>Emails:</strong> {emails.join(' · ')}</p>}
      {client.addresses.map(address => <p key={address}>{address}</p>)}
      <p><strong>Preferred contact:</strong> {contactNames[client.preferred_contact]}</p>
      <p><strong>Appointment reminders:</strong> Email {client.reminder_email ? 'opted in' : 'not opted in'} · SMS {client.reminder_sms ? 'opted in' : 'not opted in'}</p>
      <p><strong>Marketing:</strong> Email {client.marketing_email ? 'opted in' : 'not opted in'} · SMS {client.marketing_sms ? 'opted in' : 'not opted in'}</p>
      {referral.length > 0 && <p><strong>Referral:</strong> {referral.join(' · ')}</p>}
      {client.notes && <p><strong>Notes:</strong> {client.notes}</p>}
      {client.alerts && <p className="patient-alert"><strong>Alerts:</strong> {client.alerts}</p>}
    </section>
    <section><h3>Household</h3>
      {!client.household.length && <p className="muted">No additional household members.</p>}
      {client.household.map((member, i) => <p key={i}><strong>{member.name}</strong> · {member.roles.map(role => roleNames[role]).join(' · ')}
        {[member.phone, member.email].filter(Boolean).map((value, index) => <span key={index}> · {value}</span>)}</p>)}
    </section>
    {can(user, 'appointments.read') && <ClientAttendance clientId={client.id} clinic={clinic} user={user} />}
    {can(user, 'clinical.read') && <PortalMessages key={client.id} path={`clients/${client.id}/portal-messages`}
      pets={client.patients} staff write={can(user, 'clinical.write')}
      stamp={value => formatDay(value, clinic) + ' · ' + formatTime(value, clinic)} />}
  </div>;
}
