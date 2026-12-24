import { createHmac, randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList } from 'node:net';
import type { PoolClient } from 'pg';
import { pool, scope } from './db.js';

export const WEBHOOK_EVENTS = ['client.created', 'patient.created', 'appointment.booked', 'appointment.status_changed',
  'invoice.created', 'payment.recorded', 'webhook.test'] as const;
type EventType = (typeof WEBHOOK_EVENTS)[number];

export function signWebhookPayload(secret: string, timestamp: number, rawBody: string) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

const blocked = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function localReceiver(url: URL) {
  return process.env.OVC_WEBHOOK_ALLOW_LOOPBACK === '1' && ['127.0.0.1', '[::1]'].includes(url.hostname);
}

export function webhookUrl(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && localReceiver(url)))) {
    throw new Error('Use an HTTPS webhook URL without credentials or a fragment.');
  }
  return url;
}

export async function resolvePublicDestination(url: URL, signal: AbortSignal, allowLoopback: boolean) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  signal.throwIfAborted();
  let onAbort: () => void;
  const destinations = await new Promise<LookupAddress[]>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void lookup(host, { all: true }).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', onAbort));
  if (!destinations.length || destinations.some(({ address, family }) => {
    if (allowLoopback && (address === '127.0.0.1' || address === '::1')) return false;
    return family === 4 ? blocked.check(address, 'ipv4') :
      family !== 6 || blocked.check(address, 'ipv6') || !globalV6.check(address, 'ipv6');
  })) {
    throw new Error('Destination must resolve to a public IP address.');
  }
  return destinations;
}

export async function sendWebhook(target: string, secret: string, eventId: string, eventType: string, body: string) {
  const url = webhookUrl(target);
  const timeout = 8_000;
  const deadline = performance.now() + timeout;
  const signal = AbortSignal.timeout(timeout);
  const destinations = await resolvePublicDestination(url, signal, localReceiver(url));

  const headers = {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    'X-OVC-Event': eventType, 'X-OVC-Event-Id': eventId,
    'X-OVC-Signature': signWebhookPayload(secret, Math.floor(Date.now() / 1000), body),
  };
  for (const [index, destination] of destinations.entries()) {
    signal.throwIfAborted();
    const connectTimeout = Math.max(1, Math.floor((deadline - performance.now()) / (destinations.length - index)));
    const result = await requestAtAddress(url, destination, headers, body, signal, connectTimeout);
    if (result) return result;
  }
  throw new Error('Could not connect to the webhook destination.');
}

function requestAtAddress(url: URL, destination: LookupAddress, headers: Record<string, string | number>,
  body: string, signal: AbortSignal, connectTimeout: number) {
  const secure = url.protocol === 'https:';
  const request = secure ? httpsRequest : httpRequest;
  return new Promise<{ status: number; body: string } | undefined>((resolve, reject) => {
    let connected = false;
    const req = request(url, {
      method: 'POST', agent: false, family: destination.family,
      lookup: (_hostname, _options, callback) => callback(null, destination.address, destination.family),
      signal, headers,
    }, response => {
      connected = true;
      clearTimeout(timer);
      let excerpt = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        excerpt = (excerpt + chunk).slice(0, 1000);
        if (excerpt.length === 1000) {
          resolve({ status: response.statusCode!, body: excerpt });
          response.destroy();
        }
      });
      response.on('end', () => resolve({ status: response.statusCode!, body: excerpt }));
      response.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('Webhook connection timed out.')), connectTimeout);
    req.on('socket', socket => socket.once(secure ? 'secureConnect' : 'connect', () => {
      connected = true;
      clearTimeout(timer);
    }));
    req.on('error', error => {
      clearTimeout(timer);
      if (connected || signal.aborted) reject(error);
      else resolve(undefined);
    });
    req.end(body);
  });
}

export async function emitWebhookEvent(eventType: EventType, data: Record<string, unknown>, connection?: PoolClient) {
  const db = connection ?? pool;
  const eventId = randomUUID();
  try {
    if (connection) await connection.query('SAVEPOINT webhook_enqueue');
    const { rows } = await db.query<{ id: string }>(`INSERT INTO integrations.webhook_delivery
      (tenant_id,location_id,subscription_id,event_id,event_type,payload,max_attempts)
      SELECT $1,$2,id,$3,$4,$5,max_retries+1 FROM integrations.webhook_subscription
      WHERE (tenant_id,location_id)=($1,$2) AND active AND $4=ANY(events)
      FOR KEY SHARE SKIP LOCKED RETURNING id`,
    [...scope, eventId, eventType, { id: eventId, type: eventType, occurred_at: new Date().toISOString(), data }]);
    if (connection) {
      if (rows.length) await connection.query("SELECT pg_notify('ovc_webhooks', '')");
      await connection.query('RELEASE SAVEPOINT webhook_enqueue');
    } else for (const { id } of rows) void deliverWebhookById(id).catch(reportDeliveryError);
  } catch {
    if (connection) {
      await connection.query('ROLLBACK TO SAVEPOINT webhook_enqueue').catch(reportDeliveryError);
      await connection.query('RELEASE SAVEPOINT webhook_enqueue').catch(reportDeliveryError);
    }
    console.error('Could not enqueue webhook event:', eventType);
  }
}

export function reportDeliveryError() {
  console.error('Could not process webhook deliveries.');
}

export async function deliverWebhookById(deliveryId: string) {
  const { rows: [delivery] } = await pool.query(`UPDATE integrations.webhook_delivery d
    SET attempt_count=d.attempt_count+1, claim_until=date_trunc('milliseconds',now())+interval '1 minute', updated_at=now()
    FROM integrations.webhook_subscription s
    WHERE (d.tenant_id,d.location_id,d.id)=($1,$2,$3)
      AND (s.tenant_id,s.location_id,s.id)=(d.tenant_id,d.location_id,d.subscription_id)
      AND (s.active OR d.event_type='webhook.test') AND d.status IN ('pending','retrying')
      AND d.next_attempt_at<=now() AND (d.claim_until IS NULL OR d.claim_until<=now())
      AND d.attempt_count<d.max_attempts
    RETURNING d.*,s.target_url,s.signing_secret`, [...scope, deliveryId]);
  if (!delivery) return false;

  let httpStatus: number | null = null, responseBody: string | null = null, error: string | null = null;
  try {
    const result = await sendWebhook(delivery.target_url, delivery.signing_secret, delivery.event_id,
      delivery.event_type, JSON.stringify(delivery.payload));
    httpStatus = result.status;
    responseBody = result.body.replaceAll('\u0000', '');
    if (result.status < 200 || result.status >= 300) error = `HTTP ${result.status}`;
  } catch {
    error = 'Could not reach the webhook destination.';
  }
  const status = error ? delivery.attempt_count < delivery.max_attempts ? 'retrying' : 'failed' : 'delivered';
  const delay = status === 'retrying' ? 30 * 2 ** (delivery.attempt_count - 1) : null;
  await pool.query(`UPDATE integrations.webhook_delivery SET status=$4::text, next_attempt_at=now()+$5::int*interval '1 second',
    last_http_status=$6,last_response_body=$7,last_error=$8,delivered_at=CASE WHEN $4='delivered' THEN now() END,
    claim_until=NULL,updated_at=now()
    WHERE (tenant_id,location_id,id)=($1,$2,$3) AND claim_until=$9`,
  [...scope, deliveryId, status, delay, httpStatus, responseBody, error, delivery.claim_until]);
  return true;
}

let processing = false;
export async function processDueWebhookDeliveries() {
  if (processing) return 0;
  processing = true;
  try {
    await pool.query(`UPDATE integrations.webhook_delivery SET status='failed',last_error='Delivery attempt interrupted.',
      claim_until=NULL,next_attempt_at=NULL,updated_at=now() WHERE (tenant_id,location_id)=($1,$2)
      AND status IN ('pending','retrying') AND attempt_count>=max_attempts AND claim_until<=now()`, scope);
    const { rows } = await pool.query<{ id: string }>(`SELECT d.id FROM integrations.webhook_delivery d
      JOIN integrations.webhook_subscription s ON (s.tenant_id,s.location_id,s.id)=(d.tenant_id,d.location_id,d.subscription_id)
      WHERE (d.tenant_id,d.location_id)=($1,$2) AND (s.active OR d.event_type='webhook.test')
        AND d.status IN ('pending','retrying') AND d.next_attempt_at<=now()
        AND (d.claim_until IS NULL OR d.claim_until<=now())
      ORDER BY d.next_attempt_at LIMIT 10`, scope);
    return (await Promise.all(rows.map(({ id }) => deliverWebhookById(id)))).filter(Boolean).length;
  } finally {
    processing = false;
  }
}
