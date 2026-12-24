import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorText, formatDate, type CredentialAlert, type CredentialType, type StaffCredential, type StaffMember } from './api.js';
import { Alert, Dialog, formValues } from './ui.js';

const credentialLabels: Record<CredentialType, string> = {
  license: 'License', dea: 'DEA registration', ce: 'Continuing education', certification: 'Certification',
};

export function CredentialAlerts({ revision = 0 }: { revision?: number }) {
  const [alerts, setAlerts] = useState<CredentialAlert[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    api<{ alerts: CredentialAlert[] }>('staff-credentials/alerts').then(result => {
      if (current) { setAlerts(result.alerts); setError(''); }
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [revision]);

  return <>
    <Alert error={error} />
    {alerts.length > 0 && <section className="reconnecting workflow-banner" aria-label="Credential expiry alerts">
      <strong>Credential expiry alerts</strong>
      <ul>
        {alerts.map(alert => <li key={alert.id}>
          {alert.staff_name} · {alert.title} — {alert.alert_status === 'expired' ? 'Expired' : 'Expires'} {alert.expires_on && formatDate(alert.expires_on)}
        </li>)}
      </ul>
    </section>}
  </>;
}

export function StaffCredentialsDialog({ member, canManage, credentials, skills, onClose, onSaved }: {
  member: StaffMember; canManage: boolean; credentials: StaffCredential[]; skills: string[];
  onClose: () => void; onSaved: () => void;
}) {
  const [editing, setEditing] = useState<StaffCredential | 'new'>();
  const [removing, setRemoving] = useState<StaffCredential>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const current = editing === 'new' ? undefined : editing;

  async function save(action: () => Promise<unknown>, message: string) {
    setBusy(true); setError(''); setNotice('');
    try {
      await action();
      setEditing(undefined); setRemoving(undefined); setNotice(message);
      onSaved();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  function saveCredential(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event);
    const payload = { ...values, issued_on: values.issued_on || null, expires_on: values.expires_on || null };
    void save(() => current
      ? api('staff-credentials/' + current.id, 'PATCH', payload)
      : api('staff-credentials', 'POST', { ...payload, staff_id: member.id }),
    current ? 'Credential updated.' : 'Credential added.');
  }

  return <Dialog title={member.name + ' · Credentials & skills'} onClose={() => { if (!busy) onClose(); }}>
    <div className="workflow-stack">
      <Alert error={error} />
      {notice && <p className="success" role="status">{notice}</p>}
      {!!credentials.length ? credentials.map(credential => <fieldset className="workflow-fields" key={credential.id}>
        <legend>{credential.title}</legend>
        <div className="muted">{credentialLabels[credential.credential_type]}
          {credential.credential_number && ' · ' + credential.credential_number}
          {credential.issuing_authority && ' · ' + credential.issuing_authority}
        </div>
        <div>{credential.issued_on && 'Issued ' + formatDate(credential.issued_on) + ' · '}
          {credential.expires_on ? 'Expires ' + formatDate(credential.expires_on) : 'No expiration date'}
        </div>
        {credential.notes && <div>{credential.notes}</div>}
        {canManage && <div className="actions">
          <button className="btn compact" disabled={busy} onClick={() => { setRemoving(undefined); setEditing(credential); }}>Edit<span className="sr-only"> {credential.title}</span></button>
          <button className="btn compact" disabled={busy} onClick={() => { setEditing(undefined); setRemoving(credential); }}>Remove<span className="sr-only"> {credential.title}</span></button>
        </div>}
      </fieldset>) : <p className="muted">No credentials recorded.</p>}
      {removing && <div className="workflow-fields">
        <strong>Remove {removing.title}?</strong>
        <div className="actions">
          <button className="btn" onClick={() => setRemoving(undefined)} disabled={busy}>Cancel</button>
          <button className="btn primary" disabled={busy}
            onClick={() => void save(() => api('staff-credentials/' + removing.id, 'DELETE'), 'Credential removed.')}>Confirm removal</button>
        </div>
      </div>}
      {editing && <form key={current?.id ?? 'new'} onSubmit={saveCredential}>
        <fieldset className="workflow-fields" disabled={busy}>
          <legend>{current ? 'Edit credential' : 'New credential'}</legend>
          <label>Credential type<select name="credential_type" defaultValue={current?.credential_type ?? 'license'}>
            {Object.entries(credentialLabels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </select></label>
          <label>Title<input name="title" required maxLength={120} defaultValue={current?.title} /></label>
          <div className="form-grid">
            <label>Credential number<input name="credential_number" maxLength={100} defaultValue={current?.credential_number} /></label>
            <label>Issuing authority<input name="issuing_authority" maxLength={120} defaultValue={current?.issuing_authority} /></label>
            <label>Issue date<input name="issued_on" type="date" defaultValue={current?.issued_on ?? ''} /></label>
            <label>Expiry date<input name="expires_on" type="date" defaultValue={current?.expires_on ?? ''} /></label>
          </div>
          <label>Notes<textarea name="notes" maxLength={500} defaultValue={current?.notes} /></label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setEditing(undefined)}>Cancel</button>
            <button className="btn primary">Save credential</button>
          </div>
        </fieldset>
      </form>}
      {canManage && !editing && !removing && <div>
        <button className="btn" disabled={busy} onClick={() => setEditing('new')}>Add credential</button>
      </div>}
      {canManage ? <form onSubmit={event => {
        const values = formValues(event);
        void save(() => api('staff-credentials/skills/' + member.id, 'PUT', {
          skills: values.skills.split(',').map(s => s.trim()).filter(Boolean),
        }), 'Skills updated.');
      }}>
        <fieldset className="workflow-fields" disabled={busy || !!editing || !!removing}>
          <legend>Skills</legend>
          <label>Skill tags (comma-separated)<input name="skills" defaultValue={skills.join(', ')} key={skills.join(', ')} /></label>
          <div><button className="btn primary">Save skills</button></div>
        </fieldset>
      </form> : <p><strong>Skills:</strong> {skills.join(', ') || 'None listed'}</p>}
    </div>
  </Dialog>;
}
