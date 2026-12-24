import { useEffect, useState, type FormEvent } from 'react';
import {
  AI_SCRIBE_PROVIDER_META,
  AI_SCRIBE_PROVIDERS,
  type AiScribeConfigSummary,
  type AiScribeProvider,
} from '../shared/ai-scribe.js';
import { api, errorText, formatDateTime } from './api.js';
import { PacsPanel } from './imaging.js';
import { Alert, Dialog, Empty, Icon } from './ui.js';

type Metadata = { scopes: string[]; events: string[] };
type ApiKey = { id: string; name: string; description: string; key_prefix: string; scopes: string[];
  expires_at: string | null; last_used_at: string | null; revoked_at: string | null };
type Webhook = { id: string; name: string; target_url: string; events: string[]; max_retries: number; active: boolean };
type Delivery = { id: string; subscription_id: string; event_type: string; status: 'pending' | 'retrying' | 'delivered' | 'failed';
  attempt_count: number; max_attempts: number; last_http_status: number | null; last_error: string | null; next_attempt_at: string | null };
type Editor = { kind: 'key' } | { kind: 'webhook'; webhook?: Webhook };
type Secret = { label: string; value: string };
type Action = { label: string; hint: string; run: () => Promise<Secret | void> };

const root = 'integrations/';
const dateTime = (value: string | null) => value ? formatDateTime(value) : '—';
const deliveryBadge = { pending: 'booked', retrying: 'checked_in', delivered: 'confirmed', failed: 'cancelled' };

function Choices({ label, values, selected = [] }: { label: string; values: string[]; selected?: string[] }) {
  return <fieldset>
    <legend>{label}</legend>
    <div className="form-grid">{values.map(value => <label key={value} className="checkbox-label">
      <input type="checkbox" name="choice" value={value} defaultChecked={selected.includes(value)} /> {value}
    </label>)}</div>
  </fieldset>;
}

function IntegrationEditor({ editor, meta, busy, error, onClose, onSave }: {
  editor: Editor; meta: Metadata; busy: boolean; error: string; onClose: () => void;
  onSave: (action: () => Promise<Secret | void>) => void;
}) {
  const webhook = editor.kind === 'webhook' ? editor.webhook : undefined;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = form.get('name');
    const choices = form.getAll('choice');
    if (editor.kind === 'key') {
      const expiry = form.get('expires_at');
      onSave(async () => {
        const result = await api<{ key: string }>(root + 'api-keys', 'POST', {
          name, description: form.get('description'), scopes: choices,
          expires_at: typeof expiry === 'string' && expiry ? new Date(expiry).toISOString() : null,
        });
        return { label: 'API key', value: result.key };
      });
    } else {
      const body = { name, target_url: form.get('target_url'), events: choices, max_retries: Number(form.get('max_retries')),
        active: form.has('active') };
      onSave(async () => {
        if (webhook) await api(root + 'webhooks/' + webhook.id, 'PATCH', body);
        else {
          const result = await api<{ signing_secret: string }>(root + 'webhooks', 'POST', body);
          return { label: 'Webhook signing secret', value: result.signing_secret };
        }
      });
    }
  }

  return <Dialog title={editor.kind === 'key' ? 'Create API key' : webhook ? 'Edit webhook' : 'Create webhook'} onClose={onClose}>
    <form onSubmit={submit}>
      <div className="form-grid">
        <label>Name<input name="name" defaultValue={webhook?.name} maxLength={100} required /></label>
        {editor.kind === 'key' ? <>
          <label>Description<input name="description" maxLength={500} /></label>
          <label>Expiry (optional)<input name="expires_at" type="datetime-local" /></label>
        </> : <>
          <label>Target URL<input name="target_url" type="url" defaultValue={webhook?.target_url}
            placeholder="https://example.com/webhooks" maxLength={2000} required /></label>
          <label>Maximum retries<input name="max_retries" type="number" min={0} max={10} defaultValue={webhook?.max_retries ?? 3} required /></label>
          <label className="checkbox-label"><input name="active" type="checkbox" defaultChecked={webhook?.active ?? true} /> Active</label>
        </>}
      </div>
      {editor.kind === 'key' ? <Choices label="Scopes" values={meta.scopes} /> :
        <Choices label="Events" values={meta.events} selected={webhook?.events} />}
      <Alert error={error} />
      <div className="dialog-actions">
        <button className="btn" type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : webhook ? 'Save webhook' : editor.kind === 'key' ? 'Create API key' : 'Create webhook'}</button>
      </div>
    </form>
  </Dialog>;
}

function OneTimeSecret({ secret, onDismiss }: { secret: Secret; onDismiss: () => void }) {
  const [copyStatus, setCopyStatus] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret.value);
      setCopyStatus('Copied.');
    } catch {
      setCopyStatus('Could not copy automatically. Select and copy the value manually.');
    }
  }

  return <section className="panel" style={{ marginBottom: 14 }}>
    <div className="panel-head"><div>
      <h2>{secret.label}</h2><p>Copy this value now. It won’t be shown again.</p>
    </div></div>
    <div className="detail-form billing-stack">
      <label>One-time credential<input readOnly value={secret.value} onFocus={event => event.currentTarget.select()} /></label>
      <div className="billing-inline">
        <button className="btn compact" onClick={() => void copy()}>Copy</button>
        <button className="btn compact" onClick={onDismiss}>Dismiss</button>
        <span role="status">{copyStatus}</span>
      </div>
    </div>
  </section>;
}

function AiScribePanel() {
  const [config, setConfig] = useState<AiScribeConfigSummary>();
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<AiScribeProvider>('openai');
  const [baseUrl, setBaseUrl] = useState(AI_SCRIBE_PROVIDER_META.openai.defaultBaseUrl);
  const [model, setModel] = useState(AI_SCRIBE_PROVIDER_META.openai.defaultModel);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  function applySummary(summary: AiScribeConfigSummary) {
    setConfig(summary);
    setEnabled(summary.enabled);
    setProvider(summary.provider);
    setBaseUrl(summary.base_url);
    setModel(summary.model);
    setApiKey('');
  }

  useEffect(() => {
    let active = true;
    api<AiScribeConfigSummary>(root + 'ai-scribe')
      .then(summary => { if (active) applySummary(summary); })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, []);

  function onProviderChange(next: AiScribeProvider) {
    const prevMeta = AI_SCRIBE_PROVIDER_META[provider];
    const nextMeta = AI_SCRIBE_PROVIDER_META[next];
    setProvider(next);
    setBaseUrl(current => !current || current === prevMeta.defaultBaseUrl ? nextMeta.defaultBaseUrl : current);
    setModel(current => !current || current === prevMeta.defaultModel ? nextMeta.defaultModel : current);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const updated = await api<AiScribeConfigSummary>(root + 'ai-scribe', 'PUT', {
        enabled,
        provider,
        base_url: baseUrl,
        model,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      });
      applySummary(updated);
      setMessage(updated.enabled
        ? 'AI SOAP Scribe settings saved and enabled. Clinicians must still review every draft before saving or signing.'
        : 'AI SOAP Scribe settings saved.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function clearKey() {
    if (!window.confirm('Remove the saved BYO LLM API key and disable AI SOAP drafting?')) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const updated = await api<AiScribeConfigSummary>(root + 'ai-scribe', 'PUT', {
        enabled: false,
        provider,
        base_url: baseUrl,
        model,
        clear_api_key: true,
      });
      applySummary(updated);
      setMessage('Saved AI API key removed. Browser dictation remains available without an AI key.');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    setTesting(true);
    setError('');
    setMessage('');
    try {
      const result = await api<{ ok: boolean; provider: string; model: string; latency_ms: number }>(root + 'ai-scribe/test', 'POST');
      setMessage(`Connected to ${result.provider} (${result.model}) in ${result.latency_ms} ms.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setTesting(false);
    }
  }

  const providerMeta = AI_SCRIBE_PROVIDER_META[provider];
  const badgeClass = config?.enabled ? 'badge-confirmed' : config?.has_api_key ? 'badge-checked_in' : 'badge-booked';
  const badgeLabel = config?.enabled ? 'Enabled' : config?.has_api_key ? 'Key saved · Disabled' : 'Not configured';

  return <section className="panel" style={{ marginBottom: 14 }}>
    <div className="panel-head">
      <div>
        <h2>AI SOAP Scribe (BYO LLM)</h2>
        <p>Optional clinic-supplied LLM key for generating clinician-reviewed SOAP note drafts from dictation. Browser dictation works without any AI key.</p>
      </div>
      <span className={`badge ${badgeClass}`}><i />{badgeLabel}</span>
    </div>
    <form className="detail-form billing-stack" onSubmit={save}>
      <div className="form-grid">
        <label>Provider
          <select value={provider} disabled={busy || testing} onChange={e => onProviderChange(e.target.value as AiScribeProvider)}>
            {AI_SCRIBE_PROVIDERS.map(item => <option key={item} value={item}>{AI_SCRIBE_PROVIDER_META[item].label}</option>)}
          </select>
        </label>
        <label>Model
          <input value={model} maxLength={120} required disabled={busy || testing}
            onChange={e => setModel(e.target.value)} placeholder={providerMeta.defaultModel} />
        </label>
        <label>Base URL
          <input type="url" value={baseUrl} maxLength={500} required disabled={busy || testing || !providerMeta.customUrlEditable}
            onChange={e => setBaseUrl(e.target.value)} placeholder={providerMeta.defaultBaseUrl} />
          <small>{providerMeta.customUrlEditable ? 'HTTPS endpoint supporting /chat/completions.' : 'Canonical provider endpoint.'}</small>
        </label>
        <label>API key {config?.api_key_hint && <small>Saved: {config.api_key_hint}</small>}
          <input type="password" value={apiKey} maxLength={500} autoComplete="off" disabled={busy || testing}
            onChange={e => setApiKey(e.target.value)}
            placeholder={config?.has_api_key ? 'Leave blank to keep saved key' : 'Enter your clinic LLM API key'} />
        </label>
      </div>
      <label className="checkbox-label">
        <input type="checkbox" checked={enabled} disabled={busy || testing} onChange={e => setEnabled(e.target.checked)} />
        Enable AI SOAP draft generation for clinicians (drafts are always visually marked and require review before signing)
      </label>
      <p className="muted">Keys are encrypted at rest and never returned after saving. Every draft generation, acceptance, and discard is written to the clinic audit log.</p>
      <Alert error={error} />
      {message && <p className="success" role="status">{message}</p>}
      <div className="billing-inline">
        <button className="btn primary" disabled={busy || testing}>{busy ? 'Saving…' : 'Save AI settings'}</button>
        {config?.has_api_key && <>
          <button type="button" className="btn" disabled={busy || testing} onClick={() => void testConnection()}>
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button type="button" className="btn" disabled={busy || testing} onClick={() => void clearKey()}>
            Remove saved key
          </button>
        </>}
      </div>
    </form>
  </section>;
}

export function IntegrationsScreen() {
  const [meta, setMeta] = useState<Metadata>();
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [editor, setEditor] = useState<Editor>();
  const [action, setAction] = useState<Action>();
  const [secret, setSecret] = useState<Secret>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.all([api<Metadata>(root + 'meta'), api<ApiKey[]>(root + 'api-keys'), api<Webhook[]>(root + 'webhooks')])
      .then(([newMeta, newKeys, newWebhooks]) => {
        if (active) { setMeta(newMeta); setKeys(newKeys); setWebhooks(newWebhooks); }
      }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const rows = await api<Delivery[]>(root + 'webhooks/deliveries', 'GET', undefined, { passive: true, signal: controller.signal });
        if (!controller.signal.aborted) setDeliveries(rows);
      } catch (e) {
        if (!controller.signal.aborted) setError(errorText(e));
      } finally {
        pending = false;
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 3_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [revision]);

  function close() {
    if (!busy) { setEditor(undefined); setAction(undefined); setModalError(''); }
  }

  async function run(operation: () => Promise<Secret | void>, inModal = false) {
    if (busy) return;
    setBusy(true);
    const reportError = inModal ? setModalError : setError;
    reportError('');
    try {
      const shown = await operation();
      if (shown) setSecret(shown);
      setEditor(undefined);
      setAction(undefined);
      setRevision(value => value + 1);
    } catch (e) {
      reportError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function keyAction(key: ApiKey, kind: 'rotate' | 'revoke') {
    setAction({
      label: kind === 'rotate' ? 'Rotate API key' : 'Revoke API key',
      hint: `${key.name}: the current key will stop working immediately.`,
      run: async () => {
        const result = await api<{ key?: string }>(root + 'api-keys/' + key.id + '/' + kind, 'POST');
        if (result.key) return { label: 'API key', value: result.key };
      },
    });
  }

  return <>
    <header className="page-head"><div>
      <div className="eyebrow">ADMINISTRATION</div>
      <h1>Integrations</h1><p>Manage public API access, webhook subscriptions, and delivery logs.</p>
    </div></header>
    <Alert error={error} />
    {!meta && !error && <p role="status">Loading integrations…</p>}
    {secret && <OneTimeSecret key={secret.value} secret={secret} onDismiss={() => setSecret(undefined)} />}
    <AiScribePanel />
    <PacsPanel />
    <section className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-head"><div><h2>API keys</h2><p>Grant only the scopes each integration needs.</p></div>
        <button className="btn primary" disabled={!meta || busy} onClick={() => setEditor({ kind: 'key' })}><Icon name="plus" /> Create API key</button>
      </div>
      {meta && (keys.length ? <div className="table-scroll"><table>
        <thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>Status</th><th>Expires</th><th>Last used</th><th>Actions</th></tr></thead>
        <tbody>{keys.map(key => {
          const expired = key.expires_at !== null && Date.parse(key.expires_at) <= Date.now();
          return <tr key={key.id}>
            <td><strong>{key.name}</strong>{key.description && <small>{key.description}</small>}</td>
            <td><code>{key.key_prefix}…</code></td><td>{key.scopes.join(', ')}</td>
            <td><span className={`badge badge-${key.revoked_at || expired ? 'cancelled' : 'confirmed'}`}><i />
              {key.revoked_at ? 'Revoked' : expired ? 'Expired' : 'Active'}</span></td>
            <td>{dateTime(key.expires_at)}</td><td>{dateTime(key.last_used_at)}</td>
            <td><div className="billing-inline">
              <button className="btn compact" disabled={busy || Boolean(key.revoked_at) || expired} onClick={() => keyAction(key, 'rotate')}>Rotate<span className="sr-only"> {key.name}</span></button>
              <button className="btn compact" disabled={busy || Boolean(key.revoked_at)} onClick={() => keyAction(key, 'revoke')}>Revoke<span className="sr-only"> {key.name}</span></button>
            </div></td>
          </tr>;
        })}</tbody>
      </table></div> : <Empty>No API keys yet.</Empty>)}
    </section>
    <section className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-head"><div><h2>Webhooks</h2><p>Send signed event notifications to an external receiver.</p></div>
        <button className="btn primary" disabled={!meta || busy} onClick={() => setEditor({ kind: 'webhook' })}><Icon name="plus" /> Create webhook</button>
      </div>
      {meta && (webhooks.length ? <div className="table-scroll"><table>
        <thead><tr><th>Name and target</th><th>Events</th><th>Status</th><th>Maximum retries</th><th>Actions</th></tr></thead>
        <tbody>{webhooks.map(webhook => {
          const path = root + 'webhooks/' + webhook.id;
          return <tr key={webhook.id}>
            <td><strong>{webhook.name}</strong><small>{webhook.target_url}</small></td><td>{webhook.events.join(', ')}</td>
            <td><span className={`badge badge-${webhook.active ? 'confirmed' : 'cancelled'}`}><i />{webhook.active ? 'Active' : 'Inactive'}</span></td>
            <td>{webhook.max_retries}</td>
            <td><div className="billing-inline">
              <button className="btn compact" disabled={busy} onClick={() => setEditor({ kind: 'webhook', webhook })}>Edit<span className="sr-only"> {webhook.name}</span></button>
              <button className="btn compact" disabled={busy} onClick={() => void run(async () => { await api(path + '/test', 'POST'); })}>Test<span className="sr-only"> {webhook.name}</span></button>
              <button className="btn compact" disabled={busy} onClick={() => setAction({
                label: 'Rotate signing secret', hint: `Update the receiver for ${webhook.name} after rotating.`,
                run: async () => ({ label: 'Webhook signing secret', value: (await api<{ signing_secret: string }>(path + '/rotate-secret', 'POST')).signing_secret }),
              })}>Rotate secret<span className="sr-only"> for {webhook.name}</span></button>
              <button className="btn compact" disabled={busy} onClick={() => setAction({
                label: 'Delete webhook', hint: `Delete ${webhook.name} and its delivery logs?`,
                run: async () => { await api(path, 'DELETE'); },
              })}>Delete<span className="sr-only"> {webhook.name}</span></button>
            </div></td>
          </tr>;
        })}</tbody>
      </table></div> : <Empty>No webhooks yet.</Empty>)}
    </section>
    <section className="panel">
      <div className="panel-head"><div><h2>Delivery logs</h2><p>Recent webhook events, responses, and retries.</p></div></div>
      {meta && (deliveries.length ? <div className="table-scroll"><table>
        <thead><tr><th>Event</th><th>Webhook</th><th>Status</th><th>HTTP status</th><th>Attempts</th><th>Next attempt</th><th>Actions</th></tr></thead>
        <tbody>{deliveries.map(delivery => <tr key={delivery.id}>
          <td>{delivery.event_type}</td><td>{webhooks.find(webhook => webhook.id === delivery.subscription_id)?.name ?? 'Webhook'}</td>
          <td><span className={`badge badge-${deliveryBadge[delivery.status]}`}><i />{delivery.status}</span>
            {delivery.last_error && <small>{delivery.last_error}</small>}</td>
          <td>{delivery.last_http_status ?? '—'}</td><td>{delivery.attempt_count} / {delivery.max_attempts}</td>
          <td>{dateTime(delivery.next_attempt_at)}</td>
          <td>{['failed', 'retrying'].includes(delivery.status) && <button className="btn compact" disabled={busy}
            onClick={() => void run(async () => { await api(root + 'webhooks/deliveries/' + delivery.id + '/retry', 'POST'); })}>
            Retry<span className="sr-only"> {delivery.event_type}</span></button>}</td>
        </tr>)}</tbody>
      </table></div> : <Empty>No webhook deliveries yet.</Empty>)}
    </section>
    {editor && meta && <IntegrationEditor editor={editor} meta={meta} busy={busy} error={modalError} onClose={close}
      onSave={operation => void run(operation, true)} />}
    {action && <Dialog title={action.label} hint={action.hint} onClose={close}>
      <Alert error={modalError} />
      <div className="dialog-actions">
        <button className="btn" onClick={close} disabled={busy}>Cancel</button>
        <button className="btn primary" onClick={() => void run(action.run, true)} disabled={busy}>{action.label}</button>
      </div>
    </Dialog>}
  </>;
}
