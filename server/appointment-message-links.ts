import { createHmac, timingSafeEqual } from 'node:crypto';

export const messagePath = '/api/v1/appointment-messages';
export const estimateLinkPath = '/api/v1/client-estimates';
type Purpose = 'manage' | 'unsubscribe' | 'estimate';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const tokenPattern = new RegExp('^(' + uuid + ')\\.([0-9]{10})\\.([A-Za-z0-9_-]{43})$');

export function publicMessageOrigin(env = process.env) {
  if (!env.APPOINTMENT_MESSAGE_ORIGIN) return;
  const url = new URL(env.APPOINTMENT_MESSAGE_ORIGIN);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('APPOINTMENT_MESSAGE_ORIGIN must be an HTTPS origin (HTTP is allowed on loopback for demos).');
  }
  return url.origin;
}

function linkKey(env: NodeJS.ProcessEnv) {
  const key = env.APPOINTMENT_MESSAGE_KEY;
  if (key && Buffer.byteLength(key) < 32) throw new Error('APPOINTMENT_MESSAGE_KEY must be at least 32 bytes.');
  return key;
}

function signature(key: string, purpose: Purpose, payload: string, consentRevision: string | null) {
  return createHmac('sha256', key).update(JSON.stringify([purpose, payload, consentRevision])).digest('base64url');
}

export function appointmentMessageLinks(env = process.env) {
  const origin = publicMessageOrigin(env);
  const key = linkKey(env);
  if (!origin || !key) return;
  return (purpose: Purpose, id: string, expires: number, consentRevision: string | null) => {
    const payload = id + '.' + Math.floor(expires / 1000);
    const path = purpose === 'estimate' ? estimateLinkPath : messagePath + '/' + purpose;
    return origin + path + '/' + payload + '.' + signature(key, purpose, payload, consentRevision);
  };
}

export function messageTokenId(token: string) {
  const match = tokenPattern.exec(token);
  if (match && Number(match[2]) * 1000 > Date.now()) return match[1];
}

export function validMessageToken(token: string, purpose: Purpose, consentRevision: string | null) {
  const match = tokenPattern.exec(token);
  const key = linkKey(process.env);
  return !!(match && key && messageTokenId(token) &&
    timingSafeEqual(Buffer.from(match[3]), Buffer.from(signature(key, purpose, match[1] + '.' + match[2], consentRevision))));
}
