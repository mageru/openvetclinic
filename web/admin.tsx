import { useEffect, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  DEFAULT_BRANDING,
  MAX_LOGO_BYTES,
  THEME_PRESETS,
  type ClinicBranding,
  type ThemePresetId,
} from '../shared/branding.js';
import {
  PERMISSION_GROUPS,
  ROLES,
  ROLE_META,
  hasPermission,
  type Role,
} from '../shared/rbac.js';
import {
  api,
  applyBranding,
  can,
  errorText,
  type AuthUser,
  type StaffMember,
} from './api.js';
import { Alert, Dialog, Icon, RoleBadge, formValues } from './ui.js';

export function TeamScreen({ user, onSelfUpdated }: { user: AuthUser; onSelfUpdated?: () => void }) {
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; member: StaffMember }>();
  const [revision, setRevision] = useState(0);
  const canManage = can(user, 'staff.manage');

  useEffect(() => {
    let current = true;
    api<StaffMember[]>('staff').then(rows => {
      if (current) { setStaff(rows); setError(''); setLoading(false); }
    }).catch(e => { if (current) { setError(errorText(e)); setLoading(false); } });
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
              <tr><th>Staff member</th><th>Email</th><th>Role</th><th>Status</th>{canManage && <th>Actions</th>}</tr>
            </thead>
            <tbody>
              {staff.map(member => {
                const lockedForNonAdmin = member.role === 'admin' && user.role !== 'admin';
                return <tr key={member.id}>
                  <td><strong>{member.name}</strong>{member.id === user.id && <small>You</small>}</td>
                  <td>{member.email}</td>
                  <td><RoleBadge role={member.role} /></td>
                  <td>
                    <span className={`badge ${member.active ? 'badge-confirmed' : 'badge-cancelled'}`}>
                      <i />{member.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {canManage && <td>
                    <button className="btn compact" disabled={lockedForNonAdmin}
                      title={lockedForNonAdmin ? 'Only an Admin can edit Admin accounts.' : undefined}
                      onClick={() => setEditor({ mode: 'edit', member })}>
                      Edit<span className="sr-only"> {member.name}</span>
                    </button>
                  </td>}
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>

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
  </>;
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
  const assignableRoles = user.role === 'admin' ? ROLES : ROLES.filter(r => r !== 'admin');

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
          password: values.password,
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
          <select name="role" defaultValue={member?.role ?? 'receptionist'} required>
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
      <label>{member ? 'Reset password (optional)' : 'Initial password'}
        <input name="password" type="password" minLength={8} maxLength={200} required={!member}
          placeholder={member ? 'Leave blank to keep current password' : 'At least 8 characters'} />
      </label>
      <Alert error={error} />
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn primary" disabled={saving}>{saving ? 'Saving…' : member ? 'Save changes' : 'Create account'}</button>
      </div>
    </form>
  </Dialog>;
}

export function BrandingScreen({ branding, onUpdated }: {
  branding: ClinicBranding;
  onUpdated: (next: ClinicBranding) => void;
}) {
  const [form, setForm] = useState<ClinicBranding>(branding);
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

          <Alert error={error} />
          {message && <p className="success" role="status">{message}</p>}
          <div className="detail-actions">
            <button type="button" className="btn" onClick={resetDefaults} disabled={saving}>Reset defaults</button>
            <button className="btn primary" disabled={saving}>
              <Icon name="check" size={16} /> {saving ? 'Saving…' : 'Save branding'}
            </button>
          </div>
        </div>
      </section>
    </form>
  </>;
}

export function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    const values = formValues(e);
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
        <button className="btn primary" disabled={saving}>{saving ? 'Updating…' : 'Update password'}</button>
      </div>
    </form>
  </Dialog>;
}
