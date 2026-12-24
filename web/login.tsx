import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorText, oidcApi, type ClinicBranding, type Role, type TokenInfo } from './api.js';
import { resumeStaffSession, type StaffSession } from './offline.js';
import { ROLE_META } from '../shared/rbac.js';
import { Alert, Icon, RoleBadge, SkipLink } from './ui.js';

const DEMO_ACCOUNTS: { email: string; name: string; role: Role }[] = [
  { email: 'admin@willowcreek.vet', name: 'Alex Rivera', role: 'admin' },
  { email: 'manager@willowcreek.vet', name: 'Jordan Kim', role: 'manager' },
  { email: 'maya@willowcreek.vet', name: 'Dr. Maya Chen', role: 'veterinarian' },
  { email: 'jamie@willowcreek.vet', name: 'Jamie Rivera', role: 'technician' },
  { email: 'avery@willowcreek.vet', name: 'Avery Brooks', role: 'receptionist' },
  { email: 'sam@willowcreek.vet', name: 'Sam Patel', role: 'kennel' },
];

export function LoginScreen({ branding, notice, ssoError, ssoMfa, onLogin }: {
  branding?: ClinicBranding;
  notice?: string;
  ssoError?: string | null;
  ssoMfa?: boolean;
  onLogin: (session: StaffSession) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<{ token?: string } | undefined>(ssoMfa ? {} : undefined);
  const [code, setCode] = useState('');
  const [providerName, setProviderName] = useState<string>();
  const [ssoNotice, setSsoNotice] = useState(ssoError === 'account'
    ? 'Your single sign-on account could not be matched to an active staff account. Contact your clinic administrator or sign in with your password.'
    : ssoError ? 'Single sign-on could not be completed. Try again or sign in with your password.' : '');

  useEffect(() => {
    const abort = new AbortController();
    oidcApi.status(abort.signal).then(status => {
      if (!abort.signal.aborted && status.enabled) setProviderName(status.provider_name || 'Single Sign-On');
    }).catch(() => {});
    return () => abort.abort();
  }, []);

  useEffect(() => {
    if (ssoError == null && !ssoMfa) return;
    const url = new URL(location.href);
    url.searchParams.delete('sso_error');
    url.searchParams.delete('sso_mfa');
    history.replaceState(history.state, '', url);
  }, [ssoError, ssoMfa]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!challenge) { await signIn(email, password); return; }
    setBusy(true);
    setError('');
    try {
      onLogin(await api<StaffSession>('auth/mfa/verify', 'POST', { challenge_token: challenge.token, code }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function signIn(nextEmail: string, nextPassword: string) {
    setError('');
    setSsoNotice('');
    setBusy(true);
    try {
      const session = await api<StaffSession | { mfa_required: true; challenge_token: string }>('auth/login', 'POST', {
        email: nextEmail,
        password: nextPassword,
      });
      if ('challenge_token' in session) {
        setPassword('');
        setChallenge({ token: session.challenge_token });
      } else onLogin(session);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
    <div className={challenge ? 'login-verification' : 'login-layout'}>
      <section className="panel login-card">
        <div className="login-brand">
          <img className="login-logo" src={branding?.logo_data_url ?? '/clinic.svg'} alt="" />
          <div>
            <h1>{branding?.clinic_name ?? 'OpenVetClinic'}</h1>
            <small>{branding?.tagline ?? 'PRACTICE WORKSPACE'}</small>
          </div>
        </div>
        {challenge ? <form onSubmit={submit} className="login-form">
          <h2>Two-factor verification</h2>
          <p className="muted">Enter a 6-digit authenticator code or one of your one-time recovery codes.</p>
          <label>Authenticator or recovery code<input autoFocus autoComplete="one-time-code" spellCheck={false} required
            value={code} onChange={e => setCode(e.target.value)} disabled={busy} maxLength={32} /></label>
          <Alert error={error} />
          <button className="btn primary login-submit" disabled={busy}>{busy ? 'Verifying…' : 'Verify and sign in'}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => { setChallenge(undefined); setCode(''); setError(''); }}>Back to sign in</button>
        </form> : <>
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
          <Alert error={error || ssoNotice || (notice?.startsWith('Your session') ? notice : '')} />
          {!error && notice && !notice.startsWith('Your session') && <p role="status">{notice}</p>}
          <button className="btn primary login-submit" disabled={busy}>
            <Icon name="lock" size={17} /> {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        {providerName && <a className="btn login-submit" href="/api/v1/auth/oidc/start" onClick={resumeStaffSession}>Sign in with {providerName}</a>}
        </>}
        <a className="btn link-btn" href="#portal">Client portal</a>
        <a className="btn link-btn" href="#book">Book an appointment online</a>
      </section>

      {!challenge && <section className="panel demo-accounts" aria-label="Demo clinic accounts">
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
      </section>}
    </div>
  </main></>;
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

  return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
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
  </main></>;
}
