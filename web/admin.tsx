import { useEffect, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  AA_TEXT_CONTRAST,
  DEFAULT_BRANDING,
  MAX_LOGO_BYTES,
  THEME_PRESETS,
  validateBrandingContrast,
  type ClinicBranding,
  type ThemePresetId,
} from '../shared/branding.js';
import { dateFormats, supportedCurrency, supportedLocale, supportedTimeZone, timeFormats, weightUnits, type ClinicLocale } from '../shared/localization.js';
import { formatWeight } from '../shared/weight.js';
import {
  PERMISSION_GROUPS,
  ROLES,
  ROLE_META,
  canManageStaffRole,
  hasPermission,
  type PermissionGrant,
  type Role,
} from '../shared/rbac.js';
import {
  api,
  applyBranding,
  can,
  errorText,
  formatDateTime,
  formatDay,
  formatRelativeTime,
  formatTime,
  money,
  oidcApi,
  type AuthUser,
  type OidcConfig,
  type OidcProviderInput,
  type StaffCredentials,
  type StaffMember,
  type StaffSession,
  type TokenInfo,
} from './api.js';
import { Alert, Dialog, Icon, RoleBadge, formValues } from './ui.js';
import { CredentialAlerts, StaffCredentialsDialog } from './staff-credentials.js';

export function TeamScreen({ user, onSelfUpdated }: { user: AuthUser; onSelfUpdated?: () => void }) {
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; member: StaffMember }>();
  const [action, setAction] = useState<{ kind: 'grants' | 'link' | 'revoke'; member: StaffMember }>();
  const [revision, setRevision] = useState(0);
  const [credentials, setCredentials] = useState<StaffCredentials>();
  const [credentialError, setCredentialError] = useState('');
  const [credentialMember, setCredentialMember] = useState<StaffMember>();
  const [mfaBusy, setMfaBusy] = useState(false);
  const canManage = can(user, 'staff.manage');

  async function changeMfa(member: StaffMember, reset: boolean) {
    if (reset && !window.confirm('Reset two-factor authentication and sign out all sessions for ' + member.name + '?')) return;
    setMfaBusy(true); setError('');
    try {
      await api('admin/staff/' + member.id + '/mfa/' + (reset ? 'reset' : 'policy'), reset ? 'POST' : 'PATCH',
        reset ? undefined : { mfa_required: !member.mfa_required });
      setRevision(v => v + 1);
      if (member.id === user.id) onSelfUpdated?.();
    } catch (e) { setError(errorText(e)); }
    finally { setMfaBusy(false); }
  }

  useEffect(() => {
    let current = true;
    api<StaffMember[]>('staff').then(rows => {
      if (current) { setStaff(rows); setError(''); setLoading(false); }
    }).catch(e => { if (current) { setError(errorText(e)); setLoading(false); } });
    return () => { current = false; };
  }, [revision]);

  useEffect(() => {
    let current = true;
    api<StaffCredentials>('staff-credentials').then(result => {
      if (current) { setCredentials(result); setCredentialError(''); }
    }).catch(e => { if (current) setCredentialError(errorText(e)); });
    return () => { current = false; };
  }, [revision]);

  return <>
    <header className="page-head">
      <div>
        <div className="eyebrow">ADMINISTRATION</div>
        <h1>Team &amp; roles</h1>
        <p>Manage clinic staff accounts, role assignments, and access permissions.</p>
      </div>
      {canManage && <button className="btn primary" onClick={() => setEditor({ mode: 'create' })}>
        <Icon name="plus" /> Add staff member
      </button>}
    </header>
    <Alert error={error} />
    <Alert error={credentialError} />
    <CredentialAlerts revision={revision} />

    <section className="panel" style={{ marginBottom: 22 }}>
      <div className="panel-head">
        <div>
          <h2>Staff directory</h2>
          <p>{staff.filter(s => s.active).length} active accounts · {staff.length} total</p>
        </div>
      </div>
      {loading ? <p className="muted" style={{ padding: '0 19px 19px' }} role="status">Loading staff…</p> : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr><th>Staff member</th><th>Email</th><th>Role</th><th>Status</th><th>MFA</th><th>Active sessions</th><th>Credentials &amp; skills</th>{canManage && <th>Actions</th>}</tr>
            </thead>
            <tbody>
              {staff.map(member => {
                const lockedForNonAdmin = !canManageStaffRole(user, member.role, member.grants);
                return <tr key={member.id}>
                  <td><strong>{member.name}</strong>{member.id === user.id && <small>You</small>}</td>
                  <td>{member.email}</td>
                  <td><RoleBadge role={member.role} /></td>
                  <td>
                    <span className={`badge ${member.active ? 'badge-confirmed' : 'badge-cancelled'}`}>
                      <i />{member.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td>{member.mfa_required ? 'Required' : member.mfa_enabled ? 'On' : 'Off'}
                    {member.mfa_required && <small>{member.mfa_enabled ? 'Enrolled' : 'Not enrolled'}</small>}</td>
                  <td>{member.active_session_count}</td>
                  <td>
                    {credentials && <>
                      <button className="btn compact" onClick={() => setCredentialMember(member)}>
                        {credentials.credentials.filter(c => c.staff_id === member.id).length} credentials<span className="sr-only"> for {member.name}</span>
                      </button>
                      <small>{credentials.skills.filter(s => s.staff_id === member.id).map(s => s.skill).join(', ') || 'No skills listed'}</small>
                    </>}
                  </td>
                  {canManage && <td>
                    <div className="billing-inline">
                      <button className="btn compact" disabled={lockedForNonAdmin}
                        onClick={() => setEditor({ mode: 'edit', member })}>
                        Edit<span className="sr-only"> {member.name}</span>
                      </button>
                      {user.role === 'admin' && member.role !== 'admin' && <button className="btn compact"
                        onClick={() => setAction({ kind: 'grants', member })}>Grants</button>}
                      <button className="btn compact" disabled={lockedForNonAdmin}
                        onClick={() => setAction({ kind: 'link', member })}>Invite / Reset link</button>
                      <button className="btn compact" disabled={lockedForNonAdmin || !member.active_session_count}
                        onClick={() => setAction({ kind: 'revoke', member })}>Revoke sessions</button>
                      <button className="btn compact" disabled={lockedForNonAdmin || mfaBusy}
                        onClick={() => void changeMfa(member, false)}>{member.mfa_required ? 'Make MFA optional' : 'Require MFA'}</button>
                      <button className="btn compact" disabled={lockedForNonAdmin || mfaBusy}
                        onClick={() => void changeMfa(member, true)}>Reset MFA</button>
                    </div>
                  </td>}
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>

    {canManage && <OidcSettings user={user} staff={staff} />}

    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Role permissions matrix</h2>
          <p>Admin has unrestricted access across every clinical, billing, staff, and branding workflow.</p>
        </div>
      </div>
      <div className="table-scroll">
        <table className="matrix-table">
          <thead>
            <tr>
              <th>Permission</th>
              {ROLES.map(role => <th key={role}>{ROLE_META[role].label}</th>)}
            </tr>
          </thead>
          <tbody>
            {PERMISSION_GROUPS.flatMap(group => [
              <tr key={group.group} className="matrix-group">
                <td colSpan={ROLES.length + 1}>{group.group}</td>
              </tr>,
              ...group.items.map(item => (
                <tr key={item.key}>
                  <td>{item.label}</td>
                  {ROLES.map(role => {
                    const allowed = hasPermission(role, item.key);
                    return <td key={role} className={allowed ? 'matrix-yes' : 'matrix-no'} aria-label={allowed ? 'Allowed' : 'Not allowed'}>
                      {allowed ? <Icon name="check" size={16} /> : '—'}
                    </td>;
                  })}
                </tr>
              )),
            ])}
          </tbody>
        </table>
      </div>
    </section>

    {editor && <StaffEditor user={user} editor={editor} onClose={() => setEditor(undefined)}
      onSaved={() => {
        const editedSelf = editor.mode === 'edit' && editor.member.id === user.id;
        setEditor(undefined);
        setRevision(v => v + 1);
        if (editedSelf) onSelfUpdated?.();
      }} />}
    {credentialMember && credentials && <StaffCredentialsDialog
      member={credentialMember} canManage={canManage}
      credentials={credentials.credentials.filter(c => c.staff_id === credentialMember.id)}
      skills={credentials.skills.filter(s => s.staff_id === credentialMember.id).map(s => s.skill)}
      onClose={() => setCredentialMember(undefined)} onSaved={() => setRevision(v => v + 1)} />}
    {action && (action.kind === 'grants'
      ? <GrantsDialog member={action.member} onClose={() => setAction(undefined)}
        onSaved={() => { setAction(undefined); setRevision(v => v + 1); }} />
      : <StaffActionDialog member={action.member} kind={action.kind} onClose={() => setAction(undefined)}
        onRevoked={() => { setAction(undefined); setRevision(v => v + 1); }} />)}
  </>;
}

function OidcSettings({ user, staff }: { user: AuthUser; staff: StaffMember[] }) {
  const [config, setConfig] = useState<OidcConfig>();
  const [form, setForm] = useState<OidcProviderInput>();
  const [staffId, setStaffId] = useState('');
  const [subject, setSubject] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const editable = user.role === 'admin';
  const eligible = staff.filter(member => canManageStaffRole(user, member.role, member.grants));
  const link = config?.links.find(row => row.staff_id === staffId);

  function applyConfig(next: OidcConfig) {
    setConfig(next);
    const { enabled, provider_name, issuer_url, client_id, scopes, auto_link_by_email } = next;
    setForm({ enabled, provider_name, issuer_url, client_id, scopes, auto_link_by_email });
  }

  useEffect(() => {
    const abort = new AbortController();
    oidcApi.config(abort.signal).then(data => {
      if (!abort.signal.aborted) applyConfig(data);
    }).catch(err => { if (!abort.signal.aborted) setError(errorText(err)); });
    return () => abort.abort();
  }, []);

  function edit<Key extends keyof OidcProviderInput>(key: Key, value: OidcProviderInput[Key]) {
    setNotice('');
    setForm(current => current && { ...current, [key]: value });
  }

  async function run(operation: () => Promise<string>) {
    setBusy(true); setError(''); setNotice('');
    try { setNotice(await operation()); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form) return;
    void run(async () => {
      const next = await oidcApi.save(form);
      if (config?.issuer_url !== next.issuer_url) { setStaffId(''); setSubject(''); }
      applyConfig(next);
      return 'Single sign-on settings saved.';
    });
  }

  function changeLink(unlink: boolean) {
    void run(async () => {
      if (!unlink) {
        const updated = await oidcApi.link(staffId, subject.trim());
        setConfig(current => current && { ...current, links: [...current.links.filter(row => row.staff_id !== staffId), updated] });
        setSubject(updated.subject);
        return 'Staff identity linked.';
      }
      await oidcApi.unlink(staffId);
      setConfig(current => current && { ...current, links: current.links.filter(row => row.staff_id !== staffId) });
      setSubject('');
      return 'Staff identity unlinked.';
    });
  }

  return <section className="panel detail-panel" style={{ marginBottom: 22 }}>
    <div className="panel-head"><div>
      <h2>OIDC Single Sign-On</h2>
      <p>Use your clinic’s identity provider for staff sign-in. Staff can still sign in with a password and local two-factor authentication.</p>
    </div></div>
    <Alert error={error} />
    {config && form ? <>
      <form className="detail-form" onSubmit={save}>
        {!editable && <p className="muted">Only clinic administrators can change the trusted sign-in provider.</p>}
        <fieldset className="workflow-fields" disabled={busy || !editable}>
          <div className="form-grid">
            <label>Provider name<input required maxLength={100} value={form.provider_name} onChange={e => edit('provider_name', e.target.value)} /></label>
            <label>Issuer URL<input type="url" maxLength={2048} placeholder="https://login.example.org" value={form.issuer_url}
              onChange={e => edit('issuer_url', e.target.value)} /></label>
            <label>Client ID<input maxLength={512} value={form.client_id} onChange={e => edit('client_id', e.target.value)} /></label>
            <label>Client secret<input type="password" autoComplete="new-password" maxLength={4096}
              placeholder={config.has_client_secret ? 'Saved; leave blank to keep' : 'Optional for public clients'}
              disabled={form.clear_client_secret} value={form.client_secret ?? ''} onChange={e => edit('client_secret', e.target.value)} /></label>
            <label>Scopes<input required maxLength={512} value={form.scopes} onChange={e => edit('scopes', e.target.value)} /></label>
          </div>
          <label className="checkbox-label"><input type="checkbox" checked={form.enabled} onChange={e => edit('enabled', e.target.checked)} /> Enable single sign-on</label>
          <label className="checkbox-label"><input type="checkbox" checked={form.auto_link_by_email}
            onChange={e => edit('auto_link_by_email', e.target.checked)} /> Auto-link by verified email</label>
          {config.has_client_secret && <label className="checkbox-label"><input type="checkbox" checked={form.clear_client_secret ?? false}
            onChange={e => edit('clear_client_secret', e.target.checked)} /> Clear saved client secret</label>}
        </fieldset>
        <label>Callback URL<input readOnly value={config.callback_url ?? 'Configure the public HTTPS callback origin on the server'} /></label>
        <p className="muted">Require MFA in your identity provider for SSO users. Use auto-linking only if your provider verifies and controls staff email addresses.</p>
        <div className="detail-actions">
          <button type="button" className="btn" disabled={busy || !form.issuer_url.trim()} onClick={() =>
            void run(async () => 'Discovery succeeded for ' + (await oidcApi.discover(form.issuer_url)).issuer)}>Test Discovery</button>
          {editable && <button className="btn primary" disabled={busy}>Save SSO settings</button>}
        </div>
      </form>
      {config.issuer_url && <form className="detail-form" onSubmit={event => { event.preventDefault(); changeLink(false); }}>
        <h3>Staff identity links</h3>
        {config.auto_link_by_email && <p className="muted">Unlinked identities can link again on sign-in while verified email auto-linking is enabled.</p>}
        <div className="form-grid">
          <label>Staff member<select value={staffId} disabled={busy} onChange={e => {
            setStaffId(e.target.value);
            setSubject(config.links.find(row => row.staff_id === e.target.value)?.subject ?? '');
            setNotice('');
          }}>
            <option value="">Select staff member</option>
            {eligible.map(member => <option key={member.id} value={member.id}>
              {member.name} — {config.links.some(row => row.staff_id === member.id) ? 'Linked' : 'Not linked'}
            </option>)}
          </select></label>
          <label>OIDC subject<input required maxLength={255} value={subject} disabled={busy || !staffId} onChange={e => setSubject(e.target.value)} /></label>
        </div>
        <div className="detail-actions">
          {link && <button type="button" className="btn" disabled={busy} onClick={() => changeLink(true)}>Unlink identity</button>}
          <button className="btn primary" disabled={busy || !staffId || !subject.trim()}>Save identity link</button>
        </div>
      </form>}
    </> : !error && <p role="status">Loading single sign-on settings…</p>}
    {notice && <p className="success" role="status">{notice}</p>}
  </section>;
}

function StaffEditor({ user, editor, onClose, onSaved }: {
  user: AuthUser;
  editor: { mode: 'create' } | { mode: 'edit'; member: StaffMember };
  onClose: () => void;
  onSaved: () => void;
}) {
  const member = editor.mode === 'edit' ? editor.member : undefined;
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const assignableRoles = ROLES.filter(role => canManageStaffRole(user, role, member?.grants));

  async function submit(e: FormEvent<HTMLFormElement>) {
    const values = formValues(e);
    setError('');
    setSaving(true);
    try {
      if (member) {
        await api('staff/' + member.id, 'PUT', {
          name: values.name,
          email: values.email,
          role: values.role as Role,
          active: member.id === user.id ? true : values.active === 'true',
          ...(values.password ? { password: values.password } : {}),
        });
      } else {
        await api('staff', 'POST', {
          name: values.name,
          email: values.email,
          role: values.role as Role,
          ...(values.password ? { password: values.password } : {}),
        });
      }
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return <Dialog title={member ? 'Edit staff member' : 'Add staff member'}
    hint={member ? 'Update role, contact email, status, or reset password.' : 'Create a new clinic login with a role.'}
    onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={submit}>
      <label>Full name<input name="name" required maxLength={100} defaultValue={member?.name} /></label>
      <label>Email<input name="email" type="email" required maxLength={254} defaultValue={member?.email} /></label>
      <div className="form-grid">
        <label>Role
          <select name="role" defaultValue={member?.role ?? (assignableRoles.includes('receptionist') ? 'receptionist' : '')} required>
            <option value="" disabled>Choose a role</option>
            {assignableRoles.map(role => <option key={role} value={role}>{ROLE_META[role].label}</option>)}
          </select>
        </label>
        {member && <label>Account status
          <select name="active" defaultValue={member.active ? 'true' : 'false'} disabled={member.id === user.id}>
            <option value="true">Active</option>
            <option value="false">Inactive</option>
          </select>
        </label>}
      </div>
      <label>{member ? 'Reset password (optional)' : 'Initial password (optional)'}
        <input name="password" type="password" minLength={8} maxLength={200} autoComplete="new-password"
          placeholder={member ? 'Leave blank to keep current password' : 'Leave blank to invite staff'} />
      </label>
      {!member && <p className="muted">Without a password, the account stays inactive until the staff member accepts an invitation.</p>}
      <Alert error={error} />
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn primary" disabled={saving}>{saving ? 'Saving…' : member ? 'Save changes' : 'Create account'}</button>
      </div>
    </form>
  </Dialog>;
}

function GrantsDialog({ member, onClose, onSaved }: { member: StaffMember; onClose: () => void; onSaved: () => void }) {
  const [grants, setGrants] = useState<PermissionGrant[]>(member.grants);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const available = PERMISSION_GROUPS.map(group => ({
    ...group, items: group.items.filter(item => !grants.some(grant => grant.permission === item.key)),
  })).filter(group => group.items.length);
  const label = (permission: PermissionGrant['permission']) =>
    PERMISSION_GROUPS.flatMap(group => group.items).find(item => item.key === permission)?.label ?? permission;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      await api('staff/' + member.id + '/grants', 'PUT', { grants });
      onSaved();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <Dialog title="Permission grants" hint={member.name + ' · clinic location overrides'} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      {!grants.length && <p className="muted">No overrides. This staff member uses the default role permissions.</p>}
      <fieldset disabled={busy}>
        {grants.map((grant, i) => <div key={grant.permission} className="billing-stack">
          <strong>{label(grant.permission)}</strong>
          <div className="form-grid">
            <label>Effect<select value={grant.effect} onChange={e => {
              const effect = e.target.value as PermissionGrant['effect'];
              setGrants(grants.map((entry, j) => j === i ? { ...entry, effect } : entry));
            }}><option value="grant">Grant</option><option value="revoke">Revoke</option></select></label>
            <label>Reason<input value={grant.reason ?? ''} maxLength={300} onChange={e => {
              setGrants(grants.map((entry, j) => j === i ? { ...entry, reason: e.target.value } : entry));
            }} /></label>
          </div>
          <div><button type="button" className="btn compact" onClick={() => setGrants(grants.filter((_, j) => j !== i))}>
            Remove<span className="sr-only"> {label(grant.permission)}</span>
          </button></div>
        </div>)}
        {available.length > 0 && <label>Add permission<select value="" onChange={e => {
          if (e.target.value) setGrants([...grants, { permission: e.target.value as PermissionGrant['permission'], effect: 'grant' }]);
        }}>
          <option value="">Choose a permission</option>
          {available.map(group => <optgroup key={group.group} label={group.group}>
            {group.items.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </optgroup>)}
        </select></label>}
      </fieldset>
      <Alert error={error} />
      <div className="dialog-actions"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save grants'}</button></div>
    </form>
  </Dialog>;
}

function StaffActionDialog({ member, kind, onClose, onRevoked }: {
  member: StaffMember; kind: 'link' | 'revoke'; onClose: () => void; onRevoked: () => void;
}) {
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const purpose = member.active ? 'recovery' : 'invite';

  async function submit() {
    setError(''); setBusy(true);
    try {
      if (kind === 'revoke') {
        await api('staff/' + member.id + '/sessions/revoke', 'POST');
        onRevoked();
      } else {
        const { path } = await api<TokenInfo & { path: string }>('staff/' + member.id + '/tokens', 'POST', { purpose });
        setLink(new URL(path, location.href).href);
      }
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <Dialog title={kind === 'revoke' ? 'Revoke sessions' : 'Invite / Reset link'} hint={member.name}
    onClose={() => { if (!busy) onClose(); }}>
    <div className="detail-form billing-stack">
      <p>{kind === 'revoke' ? 'This signs the staff member out of all sessions.' :
        'Share the one-time link securely with this staff member. It expires in 24 hours.'}</p>
      {link && <label>One-time {purpose} link<input value={link} readOnly onFocus={event => event.target.select()} /></label>}
      <Alert error={error} />
      <div className="dialog-actions">
        {link ? <button type="button" className="btn primary" onClick={async () => {
          try { await navigator.clipboard.writeText(link); setCopied(true); }
          catch { setError('Could not copy the link. Select and copy it manually.'); }
        }}>{copied ? 'Copied' : 'Copy link'}</button> :
          <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Working…' : kind === 'revoke' ? 'Revoke sessions' : `Generate ${purpose} link`}
          </button>}
      </div>
    </div>
  </Dialog>;
}

export function SessionsDialog({ offline, onClose }: { offline: boolean; onClose: () => void }) {
  const [sessions, setSessions] = useState<StaffSession[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (offline) return;
    let current = true;
    api<StaffSession[]>('auth/sessions').then(rows => { if (current) setSessions(rows); })
      .catch(err => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [offline, revision]);
  return <Dialog title="Your active sessions" hint="Signing out other sessions keeps this device signed in." onClose={onClose}>
    <div className="detail-form billing-stack">
      <Alert error={error} />
      {offline ? <p role="status">Reconnect to manage sessions.</p> : !sessions && !error && <p role="status">Loading sessions…</p>}
      {sessions?.map((session, i) => <div key={i}>
        <strong>{session.current ? 'This session' : 'Other session'}</strong>
        <p className="muted">Last active {formatDateTime(session.last_activity_at)} · {formatRelativeTime(session.last_activity_at)}</p>
      </div>)}
      {sessions?.length === 0 && <p>No active sessions.</p>}
      <div className="dialog-actions">
        <button type="button" className="btn primary" disabled={offline || busy || !sessions?.some(session => !session.current)}
          onClick={async () => {
            setBusy(true); setError('');
            try { await api('auth/sessions/revoke-others', 'POST'); setRevision(value => value + 1); }
            catch (err) { setError(errorText(err)); }
            finally { setBusy(false); }
          }}>Sign out other sessions</button>
      </div>
    </div>
  </Dialog>;
}

export function BrandingScreen({ branding, onUpdated, onLocalizationUpdated }: {
  branding: ClinicBranding;
  onUpdated: (next: ClinicBranding) => void;
  onLocalizationUpdated: () => void;
}) {
  const [form, setForm] = useState<ClinicBranding>(branding);
  const contrasts = validateBrandingContrast(form);
  const validContrast = contrasts.every(pair => pair.passes);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => { setForm(branding); }, [branding]);

  useEffect(() => {
    applyBranding(form);
    return () => { applyBranding(branding); };
  }, [form, branding]);

  function selectPreset(preset: keyof typeof THEME_PRESETS) {
    const colors = THEME_PRESETS[preset];
    setMessage('');
    setForm(prev => ({
      ...prev,
      theme_preset: preset,
      sidebar_color: colors.sidebar_color,
      primary_color: colors.primary_color,
      accent_color: colors.accent_color,
    }));
  }

  function updateColor(key: 'sidebar_color' | 'primary_color' | 'accent_color', value: string) {
    setMessage('');
    setForm(prev => ({ ...prev, [key]: value, theme_preset: 'custom' as ThemePresetId }));
  }

  function handleLogoUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      setError('Upload a PNG, JPEG, WebP, or GIF image.');
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      setError('Logo image must be 512 KB or smaller.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setError('');
        setMessage('');
        setForm(prev => ({ ...prev, logo_data_url: reader.result as string }));
      }
    };
    reader.onerror = () => setError('Could not read the selected image file.');
    reader.readAsDataURL(file);
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!validContrast) return;
    setError('');
    setMessage('');
    setSaving(true);
    try {
      const saved = await api<ClinicBranding>('branding', 'PUT', form);
      onUpdated(saved);
      setMessage('Clinic branding saved.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  function resetDefaults() {
    setMessage('');
    setError('');
    setForm(prev => ({
      ...prev,
      ...DEFAULT_BRANDING,
    }));
  }

  return <>
    <header className="page-head">
      <div>
        <div className="eyebrow">ADMINISTRATION</div>
        <h1>Clinic branding</h1>
        <p>Customize your clinic’s name, logo, and workspace color theme across login, navigation, and receipts.</p>
      </div>
    </header>

    <form onSubmit={save} className="branding-grid">
      <section className="panel detail-panel">
        <div className="panel-head">
          <div>
            <h2>Identity &amp; logo</h2>
            <p>Displayed on the login screen, workspace sidebar, and client receipts.</p>
          </div>
        </div>
        <div className="detail-form branding-fields">
          <label>Clinic name
            <input required maxLength={100} value={form.clinic_name}
              onChange={e => { setMessage(''); setForm(prev => ({ ...prev, clinic_name: e.target.value })); }} />
          </label>
          <div className="form-grid">
            <label>Location name
              <input required maxLength={100} value={form.location_name}
                onChange={e => { setMessage(''); setForm(prev => ({ ...prev, location_name: e.target.value })); }} />
            </label>
            <label>Workspace tagline
              <input required maxLength={60} value={form.tagline}
                onChange={e => { setMessage(''); setForm(prev => ({ ...prev, tagline: e.target.value })); }} />
            </label>
          </div>

          <div className="logo-uploader">
            <div className="logo-preview-box" style={{ background: form.sidebar_color }}>
              <img src={form.logo_data_url ?? '/clinic.svg'} alt="Clinic logo preview" />
            </div>
            <div>
              <strong>Clinic logo</strong>
              <p className="muted">PNG, JPEG, WebP, or GIF up to 512 KB. Square or horizontal marks work best.</p>
              <div className="actions" style={{ marginTop: 10 }}>
                <label className="btn upload-btn">
                  <Icon name="upload" size={16} /> Upload logo
                  <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={handleLogoUpload} />
                </label>
                {form.logo_data_url && (
                  <button type="button" className="btn" onClick={() => setForm(prev => ({ ...prev, logo_data_url: null }))}>
                    Remove logo
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="panel detail-panel">
        <div className="panel-head">
          <div>
            <h2>Color theme</h2>
            <p>Pick a curated clinic palette or fine-tune custom brand colors with live preview.</p>
          </div>
        </div>
        <div className="detail-form branding-fields">
          <div className="preset-grid" role="radiogroup" aria-label="Theme presets">
            {(Object.entries(THEME_PRESETS) as [keyof typeof THEME_PRESETS, (typeof THEME_PRESETS)[keyof typeof THEME_PRESETS]][]).map(([id, preset]) => (
              <button key={id} type="button"
                className={'preset-card' + (form.theme_preset === id ? ' selected' : '')}
                aria-pressed={form.theme_preset === id}
                onClick={() => selectPreset(id)}>
                <span className="preset-swatches">
                  <i style={{ background: preset.sidebar_color }} />
                  <i style={{ background: preset.primary_color }} />
                  <i style={{ background: preset.accent_color }} />
                </span>
                <strong>{preset.label}</strong>
              </button>
            ))}
          </div>

          <div className="color-pickers">
            <label>Sidebar color
              <div className="color-input-row">
                <input type="color" aria-label="Sidebar color picker" value={form.sidebar_color}
                  onChange={e => updateColor('sidebar_color', e.target.value)} />
                <code>{form.sidebar_color}</code>
              </div>
            </label>
            <label>Primary button color
              <div className="color-input-row">
                <input type="color" aria-label="Primary color picker" value={form.primary_color}
                  onChange={e => updateColor('primary_color', e.target.value)} />
                <code>{form.primary_color}</code>
              </div>
            </label>
            <label>Accent highlight
              <div className="color-input-row">
                <input type="color" aria-label="Accent color picker" value={form.accent_color}
                  onChange={e => updateColor('accent_color', e.target.value)} />
                <code>{form.accent_color}</code>
              </div>
            </label>
          </div>

          <section aria-label="WCAG AA contrast">
            <h3>WCAG AA contrast · {AA_TEXT_CONTRAST}:1 minimum</h3>
            <ul>{contrasts.map(({ label, ratio, passes }) => <li key={label} className={passes ? 'success' : 'error'}>
              <strong>{passes ? 'Pass' : 'Fail'}</strong> · {label}: {ratio.toFixed(3)}:1
            </li>)}</ul>
          </section>
          <Alert error={error} />
          {message && <p className="success" role="status">{message}</p>}
          <div className="detail-actions">
            <button type="button" className="btn" onClick={resetDefaults} disabled={saving}>Reset defaults</button>
            <button className="btn primary" disabled={saving || !validContrast}>
              <Icon name="check" size={16} /> {saving ? 'Saving…' : 'Save branding'}
            </button>
          </div>
        </div>
      </section>
    </form>
    <LocalizationSettings onUpdated={onLocalizationUpdated} />
  </>;
}

function LocalizationSettings({ onUpdated }: { onUpdated: () => void }) {
  const [form, setForm] = useState<ClinicLocale>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    api<ClinicLocale>('clinic/localization').then(value => { if (active) setForm(value); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, []);
  function edit<Key extends keyof ClinicLocale>(key: Key, value: ClinicLocale[Key]) {
    setSaved(false);
    setForm(previous => previous && { ...previous, [key]: value });
  }
  const preview = form && supportedLocale(form.locale) && supportedCurrency(form.currency) && supportedTimeZone(form.time_zone);
  const sample = '2026-07-23T18:30:00Z';
  return <section className="panel detail-panel">
    <div className="panel-head"><div><h2>Localization &amp; units</h2><p>Set display preferences for this clinic location.</p></div></div>
    {form ? <form className="detail-form" onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      setBusy(true); setError(''); setSaved(false);
      try {
        setForm(await api<ClinicLocale>('clinic/localization', 'PUT', form));
        setSaved(true);
        onUpdated();
      } catch (err) { setError(errorText(err)); }
      finally { setBusy(false); }
    }}>
      <fieldset className="form-grid" disabled={busy}>
        <label>Locale<input value={form.locale} maxLength={64} placeholder="en-US" onChange={e => edit('locale', e.target.value)} required /></label>
        <label>Currency (ISO code)<input value={form.currency} minLength={3} maxLength={3} placeholder="USD"
          onChange={e => edit('currency', e.target.value.toUpperCase())} required /></label>
        <label>Time zone<input value={form.time_zone} maxLength={100} placeholder="America/New_York"
          onChange={e => edit('time_zone', e.target.value)} required /></label>
        <label>Date format<select value={form.date_format} onChange={e => edit('date_format', e.target.value as ClinicLocale['date_format'])}>
          {dateFormats.map(value => <option key={value}>{value}</option>)}</select></label>
        <label>Time format<select value={form.time_format} onChange={e => edit('time_format', e.target.value as ClinicLocale['time_format'])}>
          {timeFormats.map(value => <option key={value}>{value}</option>)}</select></label>
        <label>Weight unit<select value={form.weight_unit} onChange={e => edit('weight_unit', e.target.value as ClinicLocale['weight_unit'])}>
          {weightUnits.map(value => <option key={value}>{value}</option>)}</select></label>
      </fieldset>
      <p><strong>Preview:</strong> {preview ? [formatDay(sample, form), formatTime(sample, form),
        money(12345, form.currency, form.locale), formatWeight(5, form.weight_unit, form.locale)].join(' · ')
        : 'Enter a supported locale, two-decimal currency and IANA time zone to see the preview.'}</p>
      {saved && <p className="success" role="status">Clinic localization saved.</p>}
      <div className="detail-actions"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save localization'}</button></div>
    </form> : !error && <p role="status">Loading localization…</p>}
    <Alert error={error} />
  </section>;
}

export function PasswordDialog({ offline, onClose }: { offline: boolean; onClose: () => void }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    const values = formValues(e);
    if (offline) return;
    if (values.new_password !== values.confirm_password) {
      setError('New password and confirmation do not match.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await api('auth/password', 'POST', {
        current_password: values.current_password,
        new_password: values.new_password,
      });
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return <Dialog title="Change password" hint="Other active sessions will be signed out."
    onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={submit}>
      <label>Current password<input name="current_password" type="password" required autoComplete="current-password" /></label>
      <label>New password<input name="new_password" type="password" required minLength={8} maxLength={200} autoComplete="new-password" /></label>
      <label>Confirm new password<input name="confirm_password" type="password" required minLength={8} maxLength={200} autoComplete="new-password" /></label>
      <Alert error={error} />
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn primary" disabled={offline || saving}>{saving ? 'Updating…' : 'Update password'}</button>
      </div>
      {offline && <p role="status">Reconnect to update your password.</p>}
    </form>
  </Dialog>;
}
