import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { publicMessageOrigin } from './appointment-message-links.js';
import { escapeHtml } from './message-presentation.js';
import { id } from './validation.js';

const localKey = randomBytes(32);
const tokenPattern = /^([0-9a-f-]{36})\.([0-9]{10})\.([A-Za-z0-9_-]{43})$/;

function localMode(origin?: string) {
  return [undefined, 'development', 'test'].includes(process.env.NODE_ENV) &&
    ['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST ?? '127.0.0.1') &&
    (!origin || ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname));
}

function sign(path: string, payload: string, revision?: string | null) {
  const configured = process.env.APPOINTMENT_MESSAGE_KEY;
  const key = configured && Buffer.byteLength(configured) >= 32 ? configured
    : !configured && localMode(publicMessageOrigin()) ? localKey : undefined;
  if (!key) throw new ServiceUnavailableException('Configure a private APPOINTMENT_MESSAGE_KEY of at least 32 bytes to use public links.');
  return createHmac('sha256', key).update(JSON.stringify([path, payload, revision])).digest('base64url');
}

export function feedbackLink(path: string, recordId: string, expires: Date, revision?: string | null) {
  const origin = publicMessageOrigin() ?? (localMode() ? 'http://127.0.0.1:' + Number(process.env.PORT ?? 3000) : undefined);
  if (!origin) throw new ServiceUnavailableException('Configure APPOINTMENT_MESSAGE_ORIGIN to use public links.');
  const payload = recordId + '.' + Math.floor(expires.getTime() / 1000);
  return origin + path + '/' + payload + '.' + sign(path, payload, revision);
}

export function feedbackToken(token: string) {
  const match = tokenPattern.exec(token);
  if (match && id.safeParse(match[1]).success && Number(match[2]) * 1000 > Date.now()) {
    return { id: match[1], expires: Number(match[2]), signature: match[3] };
  }
}

export function validFeedbackToken(path: string, token: NonNullable<ReturnType<typeof feedbackToken>>, revision?: string | null) {
  return timingSafeEqual(Buffer.from(token.signature), Buffer.from(sign(path, token.id + '.' + token.expires, revision)));
}

export function feedbackPage(res: Response, title: string, content: string, status = 200) {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
  });
  return res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="/intake.css"></head><body><main>
    <header>OpenVetClinic</header><article><h1>${escapeHtml(title)}</h1>${content}</article></main></body></html>`);
}
