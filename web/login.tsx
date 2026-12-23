import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorText, type ClinicBranding, type Role, type TokenInfo } from './api.js';
import type { StaffSession } from './offline.js';
import { ROLE_META } from '../shared/rbac.js';
import { Alert, Icon, RoleBadge } from './ui.js';

const DEMO_ACCOUNTS: { email: string; name: string; role: Role }[] = [
  { email: 'admin@willowcreek.vet', name: 'Alex Rivera', role: 'admin' },
  { email: 'manager@willowcreek.vet', name: 'Jordan Kim', role: 'manager' },
  { email: 'maya@willowcreek.vet', name: 'Dr. Maya Chen', role: 'veterinarian' },
  { email: 'jamie@willowcreek.vet', name: 'Jamie Rivera', role: 'technician' },
  { email: 'avery@willowcreek.vet', name: 'Avery Brooks', role: 'receptionist' },
  { email: 'sam@willowcreek.vet', name: 'Sam Patel', role: 'kennel' },
];

export function LoginScreen({ branding, notice, onLogin }: {
  branding?: ClinicBranding;
  notice?: string;
  onLogin: (session: StaffSession) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    await signIn(email, password);
  }

  async function signIn(nextEmail: string, nextPassword: string) {
    setError('');
    setBusy(true);
    try {
      const session = await api<StaffSession>('auth/login', 'POST', {
        email: nextEmail,
        password: nextPassword,
      });
      onLogin(session);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <div className="login-shell">
    <div className="login-layout">
      <section className="panel login-card">
        <div className="login-brand">
          <img className="login-logo" src={branding?.logo_data_url ?? '/clinic.svg'} alt="" />
          <div>
            <h1>{branding?.clinic_name ?? 'OpenVetClinic'}</h1>
            <small>{branding?.tagline ?? 'PRACTICE WORKSPACE'}</small>
          </div>
        </div>
        <p className="login-intro">Sign in with your clinic staff account{branding?.location_name ? ` for ${branding.location_name}` : ''}.</p>
        <form onSubmit={submit} className="login-form">
          <label>Email
            <input name="email" type="email" autoComplete="username" required placeholder="you@clinic.vet"
              value={email} onChange={e => setEmail(e.target.value)} disabled={busy} />
          </label>
          <label>Password
            <input name="password" type="password" autoComplete="current-password" required placeholder="Enter your password"
              value={password} onChange={e => setPassword(e.target.value)} disabled={busy} />
          </label>
          <Alert error={error || (notice?.startsWith('Your session') ? notice : '')} />
          {!error && notice && !notice.startsWith('Your session') && <p role="status">{notice}</p>}
          <button className="btn primary login-submit" disabled={busy}>
            <Icon name="lock" size={17} /> {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <a className="btn link-btn" href="#portal">Client portal</a>
        <a className="btn link-btn" href="#book">Book an appointment online</a>
      </section>

      <section className="panel demo-accounts" aria-label="Demo clinic accounts">
        <div className="eyebrow">DEMO CLINIC QUICK SIGN-IN</div>
        <h2>Explore clinic roles</h2>
        <p className="muted">Choose any seeded staff account (password: <code>demo1234</code>) to preview role permissions.</p>
        <div className="demo-account-list">
          {DEMO_ACCOUNTS.map(account => (
            <button key={account.email} type="button" className="demo-account-btn" disabled={busy}
              onClick={() => { setEmail(account.email); setPassword('demo1234'); void signIn(account.email, 'demo1234'); }}>
              <div className="demo-account-top">
                <strong>{account.name}</strong>
                <RoleBadge role={account.role} />
              </div>
              <small>{account.email}</small>
              <span className="demo-account-summary">{ROLE_META[account.role].summary}</span>
            </button>
          ))}
        </div>
      </section>
    </div>
  </div>;
}

export function TokenScreen({ token, branding, onCompleted }: {
  token: string; branding?: ClinicBranding; onCompleted: () => void;
}) {
  const [info, setInfo] = useState<TokenInfo>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    api<TokenInfo>('auth/token-info?' + new URLSearchParams({ token })).then(value => {
      if (current) setInfo(value);
    }).catch(e => { if (current) setError(errorText(e)); });
    return () => { current = false; };
  }, [token]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    if (values.get('password') !== values.get('confirm')) { setError('Passwords do not match.'); return; }
    setError('');
    setBusy(true);
    try {
      await api('auth/complete-token', 'POST', { token, password: values.get('password') });
      onCompleted();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <div className="login-shell">
    <section className="panel login-card">
      <div className="login-brand">
        <img className="login-logo" src={branding?.logo_data_url ?? '/clinic.svg'} alt="" />
        <div><h1>{info?.purpose === 'invite' ? 'Accept staff invitation' : 'Reset staff password'}</h1>
          <small>{branding?.clinic_name ?? 'OpenVetClinic'}</small></div>
      </div>
      {!info && !error && <p role="status">Checking your link…</p>}
      <Alert error={error} />
      {info && <form className="login-form" onSubmit={submit}>
        <p className="muted">Choose a password of at least 8 characters.</p>
        <label>New password<input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={200} disabled={busy} /></label>
        <label>Confirm password<input name="confirm" type="password" autoComplete="new-password" required minLength={8} maxLength={200} disabled={busy} /></label>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save password'}</button>
      </form>}
      <p><a href="#overview">Back to sign in</a></p>
    </section>
  </div>;
}
