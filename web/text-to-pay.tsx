import { useEffect, useState } from 'react';
import { api, errorText, formatDateTime, money, type Clinic, type ClinicBranding } from './api.js';
import { Alert, Dialog, SkipLink } from './ui.js';

export type OnlinePayments = { configured: boolean; mode: 'disabled' | 'mock' | 'live' };
type PaySummary = {
  invoice_number: string; amount_minor: string; currency: string; expires_at: string;
  status: 'paid' | 'closed' | 'changed' | 'expiring' | 'open'; online_payments: OnlinePayments;
  branding: Pick<ClinicBranding, 'clinic_name' | 'location_name' | 'logo_data_url'>;
};
type Link = { id: string; expires_at: string; paid_at: string | null; revoked_at: string | null; amount_minor: string; currency: string };
type LinkList = { links: Link[]; online_payments: OnlinePayments };

export async function launchCheckout(path: string) {
  const { checkout_url } = await api<{ checkout_url: string }>(path, 'POST');
  location.assign(checkout_url);
}

export function TextToPayScreen({ token, state }: { token: string; state?: string }) {
  const [data, setData] = useState<PaySummary>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = 'pay/' + encodeURIComponent(token);
  const mockId = state?.startsWith('mock-') ? state.slice(5) : undefined;
  useEffect(() => {
    const controller = new AbortController();
    api<PaySummary>(path, 'GET', undefined, { signal: controller.signal }).then(setData)
      .catch(e => { if (!controller.signal.aborted) setLoadError(errorText(e)); });
    return () => controller.abort();
  }, [path]);
  async function pay() {
    setBusy(true); setError('');
    try {
      if (mockId) {
        await api(path + '/mock/' + encodeURIComponent(mockId) + '/complete', 'POST');
        location.hash = '#pay/' + token + '/returned';
      } else await launchCheckout(path + '/checkout');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const unavailable = data?.status === 'changed' ? 'The invoice balance has changed. Ask the clinic for a new link.' :
    data?.status === 'closed' ? 'This invoice has been closed. Contact the clinic for details.' :
    data?.status === 'expiring' ? 'This link expires too soon to start a checkout. Ask the clinic for a new link.' : '';
  return <><SkipLink /><main id="main-content" tabIndex={-1} className="login-shell">
    <section className="panel login-card portal-sign-in">
      <div className="login-brand"><img className="login-logo" src={data?.branding.logo_data_url || '/clinic.svg'} alt="" />
        <div><h1>{data?.branding.clinic_name ?? 'Clinic payment'}</h1><small>{data?.branding.location_name}</small></div></div>
      <Alert error={loadError || error} />
      {!data && !loadError && <p role="status">Loading invoice…</p>}
      {data && <div className="billing-stack">
        <h2>Invoice #{data.invoice_number}</h2>
        {data.status === 'paid' ? <p className="portal-notice" role="status">This invoice has been paid.</p> : <>
          {state === 'returned' && <p role="status">Returned from Checkout. Refresh this page once the clinic receives payment confirmation.</p>}
          {state === 'cancelled' && <p role="status">Checkout was cancelled.</p>}
          {unavailable ? <p role="status">{unavailable}</p> : <>
            <div className="invoice-total"><span>Amount due</span><strong>{money(data.amount_minor, data.currency)}</strong></div>
            {data.online_payments.configured ? (!mockId || data.online_payments.mode === 'mock') && <>
              {mockId && <p>Demo Stripe Checkout. No real money is charged.</p>}
              <button className="btn primary" disabled={busy} onClick={() => void pay()}>
                {busy ? 'Opening checkout…' : mockId ? 'Complete demo checkout' : 'Pay now'}</button>
              {mockId && <a className="btn" href={'#pay/' + token}>Cancel</a>}
            </> : <p role="status">Online payments are not available at this clinic.</p>}
          </>}
        </>}
      </div>}
    </section>
  </main></>;
}

export function TextToPayLinkDialog({ invoiceId, clinic, onClose }: { invoiceId: string; clinic: Clinic; onClose: () => void }) {
  const path = 'payments/invoices/' + invoiceId + '/text-to-pay';
  const [data, setData] = useState<LinkList>();
  const [url, setUrl] = useState<{ id: string; href: string }>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api<LinkList>(path, 'GET', undefined, { signal: controller.signal }).then(setData)
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [path]);
  async function change(linkId?: string) {
    setBusy(true); setError(''); setNotice('');
    try {
      if (linkId) {
        await api('payments/text-to-pay/' + linkId + '/revoke', 'POST');
        if (linkId === url?.id) setUrl(undefined);
        setNotice('Payment link revoked.');
      } else {
        const link = await api<Link & { url: string }>(path, 'POST');
        setUrl({ id: link.id, href: new URL(link.url, location.origin).href });
      }
      setData(await api<LinkList>(path));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <Dialog title="Text-to-pay link" hint="Generate a secure link to share with the client by text. It expires after 24 hours."
    onClose={() => { if (!busy) onClose(); }}>
    <div className="billing-stack">
      <Alert error={error} />
      {notice && <p role="status">{notice}</p>}
      {!data && !error && <p role="status">Loading payment links…</p>}
      {data && !data.online_payments.configured && <p>Online payments are not available at this clinic.</p>}
      {data?.online_payments.configured && <div><button className="btn primary" disabled={busy}
        onClick={() => void change()}>Generate link</button></div>}
      {url && <div className="billing-inline"><label>Payment URL<input readOnly type="url" value={url.href}
        onFocus={event => event.target.select()} /></label><button className="btn" onClick={() =>
          void navigator.clipboard.writeText(url.href).then(() => setNotice('Payment link copied.'))
            .catch(() => setError('Could not copy automatically. Select and copy the payment URL.'))}>Copy link</button></div>}
      {data && !data.links.length && <p className="muted">No links have been generated for this invoice.</p>}
      {data?.links.map(link => {
        const expired = Date.parse(link.expires_at) < Date.now();
        return <div className="billing-inline" key={link.id}>
          <span>{money(link.amount_minor, link.currency)} · {link.revoked_at ? 'Revoked' : link.paid_at ? 'Paid' :
            expired ? 'Expired' : <>Expires <time dateTime={link.expires_at}>{formatDateTime(link.expires_at, clinic)}</time></>}</span>
          {!expired && !link.revoked_at && !link.paid_at && <button className="btn" disabled={busy}
            onClick={() => void change(link.id)}>Revoke link</button>}
        </div>;
      })}
    </div>
  </Dialog>;
}
