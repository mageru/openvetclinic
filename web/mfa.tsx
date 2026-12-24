import { useEffect, useMemo, useState } from 'react';
import { api, errorText } from './api.js';
import { qrSvgPath } from './qr.js';
import { Alert, Dialog, formValues } from './ui.js';

type Status = { enabled: boolean; required: boolean; enrolled_at: string | null; recovery_codes_remaining: number };
type Setup = { secret: string; otpauth_uri: string; issuer: string; account: string };

export function MfaSettings({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [setup, setSetup] = useState<Setup>();
  const [codes, setCodes] = useState<string[]>();
  const [action, setAction] = useState<'regenerate' | 'disable'>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const qr = useMemo(() => setup ? qrSvgPath(setup.otpauth_uri) : null, [setup]);

  useEffect(() => {
    const abort = new AbortController();
    api<Status>('auth/mfa/status', 'GET', undefined, { signal: abort.signal }).then(setStatus)
      .catch(e => { if (!abort.signal.aborted) setError(errorText(e)); });
    return () => abort.abort();
  }, []);

  async function run(op: () => Promise<void>) {
    setBusy(true); setError(''); setCopied(false);
    try { await op(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  async function finish(recoveryCodes?: string[]) {
    setCodes(recoveryCodes);
    setSetup(undefined);
    setAction(undefined);
    setStatus(await api<Status>('auth/mfa/status'));
    if (!recoveryCodes) onChanged();
  }

  return <section aria-label="Two-Factor Authentication (TOTP)">
    <Alert error={error} />
    {codes ? <div>
      <h2>Save your recovery codes</h2>
      <p>Keep these in a safe place. Each code can be used once and this is the only time they are shown.</p>
      <pre aria-label="Recovery codes">{codes.join('\n')}</pre>
      <div className="dialog-actions">
        <button className="btn" type="button" onClick={() => void run(async () => {
          await navigator.clipboard.writeText(codes.join('\n')); setCopied(true);
        })}>{copied ? 'Copied' : 'Copy recovery codes'}</button>
        <button className="btn primary" type="button" onClick={() => { setCodes(undefined); onChanged(); }}>Done</button>
      </div>
    </div> : setup ? <form onSubmit={event => {
      const { code } = formValues(event);
      void run(async () => finish((await api<{ recovery_codes: string[] }>('auth/mfa/enroll/confirm', 'POST', { code })).recovery_codes));
    }}>
      <p>Scan this QR code in your authenticator app, or add a time-based entry using the setup key below.</p>
      {qr && <svg viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="Authenticator setup QR code"
        width="240" height="240" shapeRendering="crispEdges"><rect width={qr.size} height={qr.size} fill="white" /><path d={qr.path} fill="black" /></svg>}
      <label>Manual setup key<input readOnly value={setup.secret} onFocus={event => event.target.select()} /></label>
      <label>Authenticator URI<input readOnly value={setup.otpauth_uri} onFocus={event => event.target.select()} /></label>
      <label>6-digit code<input name="code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>
      <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => { setSetup(undefined); setError(''); }}>Cancel setup</button>
        <button className="btn primary" disabled={busy}>Enable two-factor authentication</button></div>
    </form> : action ? <form key={action} onSubmit={event => {
      const { password, code } = formValues(event);
      void run(async () => {
        if (action === 'disable') {
          await api('auth/mfa/disable', 'POST', { password, code }); await finish();
        } else {
          await finish((await api<{ recovery_codes: string[] }>('auth/mfa/recovery-codes/regenerate', 'POST', { password })).recovery_codes);
        }
      });
    }}>
      <p>{action === 'disable' ? 'Confirm your password and a fresh authenticator code to turn off MFA.' : 'New recovery codes replace all previous codes.'}</p>
      <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      {action === 'disable' && <label>6-digit code<input name="code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <div className="dialog-actions"><button type="button" className="btn" disabled={busy} onClick={() => { setAction(undefined); setError(''); }}>Cancel</button>
        <button className="btn primary" disabled={busy}>{action === 'disable' ? 'Disable MFA' : 'Regenerate codes'}</button></div>
    </form> : status ? <>
      <p>{status.enabled ? `Enabled · ${status.recovery_codes_remaining} recovery codes remaining` : 'Not enabled'}
        {status.required && ' · Required by your clinic'}</p>
      <div className="dialog-actions">{status.enabled ? <>
        <button className="btn" type="button" onClick={() => setAction('regenerate')}>Regenerate recovery codes</button>
        {!status.required && <button className="btn" type="button" onClick={() => setAction('disable')}>Disable MFA</button>}
      </> : <button className="btn primary" type="button" disabled={busy} onClick={() => void run(async () =>
        setSetup(await api<Setup>('auth/mfa/enroll/start', 'POST')))}>Set up authenticator</button>}</div>
    </> : !error && <p role="status">Loading account security…</p>}
  </section>;
}

export function MfaDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  return <Dialog title="Two-Factor Authentication (TOTP)" hint="Manage your authenticator app and recovery codes." onClose={onClose}>
    <MfaSettings onChanged={onChanged} />
  </Dialog>;
}
