import { BadGatewayException, BadRequestException, ConflictException, Controller, Delete, Get, GoneException,
  HttpCode, NotFoundException, Param, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { loadBranding } from './admin.js';
import { publicMessageOrigin } from './appointment-message-links.js';
import { CurrentUser, Public, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { clientAccountSettings, recordPayments } from './payments.js';
import { requirePortalSession } from './portal.js';
import { found, id, parse } from './validation.js';

const amounts = 99_999_999;
const checkoutLifetime = 31 * 60;
const stripeId = (prefix: string) => z.string().regex(new RegExp('^' + prefix + '[a-zA-Z0-9_]{1,200}$'));
const sessionId = stripeId('cs_');
const customerId = stripeId('cus_');
const eventSchema = z.object({
  id: stripeId('evt_'), type: z.string().max(120), livemode: z.boolean(),
  data: z.object({ object: z.unknown() }),
});
const completionSchema = z.object({
  id: sessionId, mode: z.enum(['payment', 'setup']), customer: customerId.nullable(),
  payment_status: z.string().optional(), amount_total: z.number().int().nullish(), currency: z.string().nullish(),
  payment_intent: stripeId('pi_').nullable().optional(), setup_intent: stripeId('seti_').nullable().optional(),
});
const cardSchema = z.object({
  id: stripeId('pm_'), customer: customerId,
  card: z.object({ brand: z.string().regex(/^[a-z0-9_]{1,32}$/), last4: z.string().regex(/^\d{4}$/),
    exp_month: z.number().int().min(1).max(12), exp_year: z.number().int().min(2000).max(9999) }),
});
const linkFields = 'id,amount_minor,currency,channel,expires_at,paid_at,revoked_at,created_at';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const epoch = () => Math.floor(Date.now() / 1000);

type Invoice = { id: string; client_id: string; invoice_number: string; currency: string; balance_due_minor: string; status: string };
type Link = { id: string; invoice_id: string; client_id: string; amount_minor: string; currency: string; expires_at: Date;
  paid_at: Date | null; revoked_at: Date | null };
type Session = { id: string; invoice_id: string | null; client_id: string; payment_link_id: string | null;
  mode: 'payment' | 'setup'; provider_mode: 'live' | 'mock'; stripe_session_id: string; amount_minor: string | null;
  livemode: boolean; stripe_customer_id: string | null;
  currency: string | null; status: 'open' | 'complete' | 'expired'; checkout_url: string; expires_at: Date };

function allowTestMode() {
  return process.env.NODE_ENV !== 'production' || process.env.STRIPE_ALLOW_TEST_MODE === 'true';
}

function config() {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) return process.env.STRIPE_MOCK_MODE === 'true'
    ? { mode: 'mock' as const, origin: '', livemode: false } : { mode: 'disabled' as const };
  const livemode = !/^[sr]k_test_/.test(key);
  if (!livemode && !allowTestMode()) return { mode: 'disabled' as const };
  const origin = publicMessageOrigin({ APPOINTMENT_MESSAGE_ORIGIN: process.env.STRIPE_CHECKOUT_ORIGIN ??
    process.env.PORTAL_ORIGIN ?? process.env.APPOINTMENT_MESSAGE_ORIGIN });
  return origin && process.env.STRIPE_WEBHOOK_SECRET
    ? { mode: 'live' as const, origin, key, livemode } : { mode: 'disabled' as const };
}

function onlinePayments() {
  const { mode } = config();
  return { configured: mode !== 'disabled', mode };
}

function requireConfig() {
  const settings = config();
  if (settings.mode === 'disabled') throw new ServiceUnavailableException('Online payments are not configured for this clinic.');
  return settings;
}

function requireMock() {
  if (config().mode !== 'mock') throw new NotFoundException('Checkout not found.');
}

function stripeBase() {
  return new URL(process.env.STRIPE_API_BASE ?? 'https://api.stripe.com');
}

function loopback(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function checkoutUrl(value: string) {
  const url = new URL(value);
  return !url.username && !url.password && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && loopback(url) && url.origin === stripeBase().origin));
}

async function stripe<T>(settings: { key: string }, path: string, schema: z.ZodType<T>,
  fields?: Record<string, string>, idempotencyKey?: string): Promise<T> {
  try {
    const base = stripeBase();
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback(base))) throw new Error();
    const response = await fetch(new URL('/v1/' + path, base), {
      method: fields ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + settings.key, 'Stripe-Version': '2024-06-20',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      body: fields && new URLSearchParams(fields), signal: AbortSignal.timeout(8_000), redirect: 'error',
    });
    if (response.ok) return schema.parse(await response.json());
  } catch {
    // Do not log or return Stripe responses, which may contain personal or payment data.
  }
  throw new BadGatewayException('Stripe could not complete the request. Please try again shortly.');
}

async function invoiceFor(db: PoolClient, invoiceId: string, clientId?: string) {
  return found((await db.query<Invoice>(`SELECT id,client_id,invoice_number,currency,balance_due_minor,status
    FROM billing.invoice_account WHERE (tenant_id,location_id,id)=($1,$2,$3) AND ($4::uuid IS NULL OR client_id=$4)`,
  [...scope, invoiceId, clientId ?? null])).rows[0], 'Invoice');
}

function payable(invoice: Invoice) {
  if (invoice.status === 'voided' || Number(invoice.balance_due_minor) <= 0) {
    throw new ConflictException('This invoice no longer has an open balance.');
  }
  if (Number(invoice.balance_due_minor) > amounts) throw new ConflictException('The invoice exceeds the online payment limit.');
  return invoice;
}

async function linkFor(db: PoolClient, token: string) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) throw new NotFoundException('Payment link not found.');
  return found((await db.query<Link>(`SELECT id,invoice_id,client_id,amount_minor,currency,expires_at,paid_at,revoked_at
    FROM billing.payment_link WHERE (tenant_id,location_id,token_hash)=($1,$2,$3)`,
  [...scope, hashToken(token)])).rows[0], 'Payment link');
}

function availableLink(link: Link) {
  if (link.revoked_at) throw new GoneException('This payment link was revoked.');
  if (!link.paid_at && link.expires_at.getTime() <= Date.now()) throw new GoneException('This payment link has expired.');
  return link;
}

async function stripeCustomer(db: PoolClient, clientId: string, settings: ReturnType<typeof requireConfig>) {
  if (settings.mode === 'mock') return 'cus_ovc_mock_' + clientId.replaceAll('-', '');
  const { rows: [customer] } = await db.query<{ stripe_customer_id: string }>(
    'SELECT stripe_customer_id FROM billing.stripe_customer WHERE (tenant_id,location_id,client_id,livemode)=($1,$2,$3,$4)',
    [...scope, clientId, settings.livemode]);
  if (customer) return customer.stripe_customer_id;
  const customerRef = (await stripe(settings, 'customers', z.object({ id: customerId }), {},
    'customer:' + scope.join(':') + ':' + clientId)).id;
  await db.query('INSERT INTO billing.stripe_customer (tenant_id,location_id,client_id,livemode,stripe_customer_id) VALUES ($1,$2,$3,$4,$5)',
    [...scope, clientId, settings.livemode, customerRef]);
  return customerRef;
}

async function expireSession(db: PoolClient, session: Session, settings: ReturnType<typeof requireConfig>) {
  if (session.provider_mode !== settings.mode || session.livemode !== settings.livemode) {
    throw new ConflictException('The checkout belongs to another processor mode.');
  }
  if (settings.mode === 'live') {
    const state = z.object({ status: z.enum(['open', 'expired', 'complete']) });
    const path = 'checkout/sessions/' + session.stripe_session_id;
    const remote = await stripe(settings, path, state);
    if (remote.status === 'complete') throw new ConflictException('A Stripe payment is awaiting reconciliation.');
    if (remote.status === 'open') {
      await stripe(settings, path + '/expire', z.object({ status: z.literal('expired') }), {}, 'expire:' + session.id);
    }
  }
  await db.query(`UPDATE billing.stripe_checkout_session SET status='expired'
    WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, session.id]);
}

async function createCheckout(db: PoolClient, clientId: string, invoice?: Invoice, link?: Link, token?: string) {
  const settings = requireConfig();
  const expires = epoch() + checkoutLifetime;
  const mode = invoice ? 'payment' : 'setup';
  const returnRoute = token ? '/#pay/' + token : '/#portal';
  const mockUrl = (session: string) => token ? returnRoute + '/mock-' + session : '/#portal/mock/' + session;
  if (link && expires * 1000 > link.expires_at.getTime()) {
    throw new GoneException('This payment link expires too soon. Ask the clinic for a new link.');
  }
  if (invoice) {
    const { rows: [open] } = await db.query<Session>(`SELECT * FROM billing.stripe_checkout_session
      WHERE (tenant_id,location_id,invoice_id,provider_mode,livemode)=($1,$2,$3,$4,$5) AND status='open' AND mode='payment'`,
    [...scope, invoice.id, settings.mode, settings.livemode]);
    if (open) {
      if (open.expires_at.getTime() <= Date.now()) await expireSession(db, open, settings);
      else if (open.client_id === clientId && open.payment_link_id === (link?.id ?? null) &&
        open.amount_minor === invoice.balance_due_minor && open.currency === invoice.currency) {
        return { checkout_url: settings.mode === 'mock' ? mockUrl(open.id) : open.checkout_url };
      } else throw new ConflictException('A checkout is already in progress for this invoice.');
    }
  }
  const customer = link ? null : await stripeCustomer(db, clientId, settings);
  const session = randomUUID();
  const response = settings.mode === 'mock' ? { id: 'cs_test_mock_' + session.replaceAll('-', ''), url: '' } :
    await stripe(settings, 'checkout/sessions', z.object({ id: sessionId,
      url: z.url().refine(checkoutUrl) }), {
      mode, ...(customer ? { customer } : {}), 'payment_method_types[0]': 'card', expires_at: String(expires),
      success_url: settings.origin + returnRoute + (token ? '/returned' : '/' + mode + '-returned'),
      cancel_url: settings.origin + returnRoute + (token ? '/cancelled' : '/' + mode + '-cancelled'),
      ...(invoice ? {
        'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': invoice.currency.toLowerCase(),
        'line_items[0][price_data][unit_amount]': invoice.balance_due_minor,
        'line_items[0][price_data][product_data][name]': 'Invoice #' + invoice.invoice_number,
        ...(link ? {} : { 'saved_payment_method_options[allow_redisplay_filters][0]': 'always',
          'saved_payment_method_options[allow_redisplay_filters][1]': 'limited',
          'saved_payment_method_options[allow_redisplay_filters][2]': 'unspecified' }),
      } : { currency: (await db.query<{ currency: string }>(
        'SELECT currency FROM identity.location WHERE (tenant_id,id)=($1,$2)', scope)).rows[0].currency.toLowerCase() }),
    }, session);
  await db.query(`INSERT INTO billing.stripe_checkout_session
    (tenant_id,location_id,id,invoice_id,client_id,payment_link_id,mode,provider_mode,livemode,stripe_customer_id,
      stripe_session_id,amount_minor,currency,checkout_url,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,to_timestamp($15))`,
  [...scope, session, invoice?.id ?? null, clientId, link?.id ?? null, mode, settings.mode, settings.livemode, customer, response.id,
    invoice?.balance_due_minor ?? null, invoice?.currency ?? null, response.url, expires]);
  return { checkout_url: settings.mode === 'mock' ? mockUrl(session) : response.url };
}

async function completeCheckout(db: PoolClient, session: Session, object: z.infer<typeof completionSchema>) {
  if (session.status === 'complete') return;
  const customer = session.stripe_customer_id;
  if (object.mode !== session.mode || object.customer !== customer) {
    throw new ConflictException('Stripe checkout details do not match.');
  }
  let paymentId = null;
  if (session.mode === 'payment' && session.invoice_id) {
    if (object.payment_status !== 'paid') return;
    const amount = Number(session.amount_minor);
    if (!object.payment_intent || object.amount_total !== amount || object.currency !== session.currency?.toLowerCase()) {
      throw new ConflictException('Stripe payment amount or currency does not match the checkout.');
    }
    const invoice = await invoiceFor(db, session.invoice_id, session.client_id);
    const remaining = Number(invoice.balance_due_minor);
    const applied = invoice.status === 'voided' ? 0 : Math.min(amount, Math.max(0, remaining));
    if (applied) {
      const [entry] = await recordPayments(db, null, invoice.id, session.client_id, remaining,
        [{ amount_minor: applied, method: 'card_not_present', processor_ref: object.payment_intent }]);
      paymentId = entry.id;
    }
    const excess = amount - applied;
    if (excess) {
      const note = invoice.status === 'voided' ? 'Stripe payment on voided invoice credited to account' : 'Stripe overpayment credited to account';
      const { rows: [deposit] } = await db.query<{ id: string }>(`INSERT INTO billing.deposit
        (tenant_id,location_id,client_id,amount_minor,method,processor_ref,note) VALUES ($1,$2,$3,$4,'card_not_present',$5,$6)
        RETURNING id`, [...scope, session.client_id, excess, object.payment_intent, note]);
      await audit(db, null, 'deposit.recorded', deposit.id, { subjectType: 'deposit',
        metadata: { invoice_id: invoice.id, amount_minor: excess } });
    }
    if (session.payment_link_id) await db.query(`UPDATE billing.payment_link SET paid_at=now()
      WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, session.payment_link_id]);
  } else {
    if (!object.setup_intent || !customer) throw new ConflictException('Stripe setup did not return a payment method.');
    const settings = requireConfig();
    const method = session.provider_mode === 'mock' ? cardSchema.parse({
      id: 'pm_mock_' + session.id.replaceAll('-', ''), customer, card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2040 },
    }) : settings.mode === 'live' && settings.livemode === session.livemode
      ? (await stripe(settings, 'setup_intents/' + object.setup_intent + '?expand[]=payment_method',
      z.object({ status: z.literal('succeeded'), payment_method: cardSchema }))).payment_method : null;
    if (!method || method.customer !== customer) throw new ConflictException('The payment method does not belong to this household.');
    const { rows: [saved] } = await db.query(`INSERT INTO billing.saved_payment_method
      (tenant_id,location_id,client_id,livemode,provider_mode,stripe_customer_id,stripe_payment_method_id,brand,last4,exp_month,exp_year,is_default)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOT EXISTS (SELECT 1 FROM billing.saved_payment_method
        WHERE (tenant_id,location_id,client_id,livemode,provider_mode)=($1,$2,$3,$4,$5) AND status='active'))
      ON CONFLICT (stripe_payment_method_id) DO NOTHING RETURNING id`,
    [...scope, session.client_id, session.livemode, session.provider_mode, customer, method.id,
      method.card.brand, method.card.last4, method.card.exp_month, method.card.exp_year]);
    if (saved) await audit(db, null, 'stripe.payment_method_saved', saved.id, { subjectType: 'saved_payment_method' });
  }
  await db.query(`UPDATE billing.stripe_checkout_session SET status='complete', completed_at=now(), payment_id=$4,
    stripe_payment_intent_id=$5, stripe_setup_intent_id=$6 WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
  [...scope, session.id, paymentId, object.payment_intent ?? null, object.setup_intent ?? null]);
}

async function completeMock(db: PoolClient, sessionId: string, clientId: string, linkId: string | null) {
  requireMock();
  await clientAccountSettings(db, clientId, true);
  const session = found((await db.query<Session>(`SELECT * FROM billing.stripe_checkout_session
    WHERE (tenant_id,location_id,id,client_id)=($1,$2,$3,$4) AND payment_link_id IS NOT DISTINCT FROM $5::uuid AND provider_mode='mock'`,
  [...scope, sessionId, clientId, linkId])).rows[0], 'Checkout');
  if (session.status === 'complete') return { mode: session.mode };
  if (session.status === 'expired' || session.expires_at.getTime() <= Date.now()) throw new GoneException('Checkout has expired.');
  const suffix = session.id.replaceAll('-', '');
  await completeCheckout(db, session, { id: session.stripe_session_id, mode: session.mode,
    customer: session.stripe_customer_id, payment_status: 'paid',
    amount_total: Number(session.amount_minor), currency: session.currency?.toLowerCase(),
    ...(session.mode === 'payment' ? { payment_intent: 'pi_mock_' + suffix } : { setup_intent: 'seti_mock_' + suffix }) });
  return { mode: session.mode };
}

function requireSignature(req: Request & { rawBody?: Buffer }) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new ServiceUnavailableException('Stripe webhooks are not configured.');
  const header = req.get('stripe-signature')?.split(',') ?? [];
  const times = header.filter(field => field.startsWith('t=')).map(field => field.slice(2));
  if (!req.rawBody || times.length !== 1 || !/^\d{1,12}$/.test(times[0]) || Math.abs(epoch() - Number(times[0])) > 300) {
    throw new BadRequestException('Invalid or stale Stripe signature.');
  }
  const digest = createHmac('sha256', secret).update(times[0] + '.').update(req.rawBody).digest();
  if (!header.some(field => /^v1=[a-f0-9]{64}$/i.test(field) && timingSafeEqual(digest, Buffer.from(field.slice(3), 'hex')))) {
    throw new BadRequestException('Invalid or stale Stripe signature.');
  }
}

@Public()
@Controller('portal')
export class PortalStripeController {
  @Get('payment-methods')
  settings(@Req() req: Request) {
    return transaction(async db => {
      const { client_id } = await requirePortalSession(db, req);
      const settings = config();
      const { rows } = settings.mode === 'disabled' ? { rows: [] } : await db.query(`SELECT m.id,m.brand,m.last4,m.exp_month,m.exp_year,m.is_default
        FROM billing.saved_payment_method m WHERE (m.tenant_id,m.location_id,m.client_id,m.livemode,m.provider_mode)=($1,$2,$3,$4,$5)
        AND m.status='active' ORDER BY m.is_default DESC,m.created_at,m.id`, [...scope, client_id, settings.livemode, settings.mode]);
      return { online_payments: onlinePayments(), saved_payment_methods: rows };
    });
  }

  @Post('invoices/:invoiceId/checkout')
  checkout(@Req() req: Request, @Param('invoiceId') rawId: string) {
    return transaction(async db => {
      const { client_id } = await requirePortalSession(db, req);
      requireConfig();
      await clientAccountSettings(db, client_id, true);
      return createCheckout(db, client_id, payable(await invoiceFor(db, parse(id, rawId), client_id)));
    });
  }

  @Post('payment-methods/setup')
  setup(@Req() req: Request) {
    return transaction(async db => {
      const { client_id } = await requirePortalSession(db, req);
      requireConfig();
      await clientAccountSettings(db, client_id, true);
      return createCheckout(db, client_id);
    });
  }

  @Delete('payment-methods/:id')
  detach(@Req() req: Request, @Param('id') rawId: string) {
    return transaction(async db => {
      const { client_id } = await requirePortalSession(db, req);
      const settings = requireConfig();
      await clientAccountSettings(db, client_id, true);
      const methodId = parse(id, rawId);
      const method = found((await db.query<{ stripe_payment_method_id: string; status: string; is_default: boolean }>(
        `SELECT stripe_payment_method_id,status,is_default FROM billing.saved_payment_method
         WHERE (tenant_id,location_id,id,client_id,livemode,provider_mode)=($1,$2,$3,$4,$5,$6)`,
      [...scope, methodId, client_id, settings.livemode, settings.mode])).rows[0], 'Payment method');
      if (method.status === 'detached') return { removed: true };
      if (settings.mode === 'live') {
        await stripe(settings, 'payment_methods/' + method.stripe_payment_method_id + '/detach',
          z.object({ id: stripeId('pm_'), customer: z.null() }), {}, 'detach:' + methodId);
      }
      await db.query(`UPDATE billing.saved_payment_method SET status='detached',detached_at=now(),is_default=false
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, methodId]);
      if (method.is_default) await db.query(`UPDATE billing.saved_payment_method SET is_default=true
        WHERE (tenant_id,location_id,id)=($1,$2,(SELECT id FROM billing.saved_payment_method
          WHERE (tenant_id,location_id,client_id,livemode,provider_mode)=($1,$2,$3,$4,$5)
          AND status='active' ORDER BY created_at,id LIMIT 1))`, [...scope, client_id, settings.livemode, settings.mode]);
      await audit(db, null, 'stripe.payment_method_detached', methodId, { subjectType: 'saved_payment_method' });
      return { removed: true };
    });
  }

  @Post('stripe/mock/:id/complete')
  @HttpCode(200)
  mock(@Req() req: Request, @Param('id') rawId: string) {
    requireMock();
    return transaction(async db => completeMock(db, parse(id, rawId), (await requirePortalSession(db, req)).client_id, null));
  }
}

@Controller('payments')
export class TextToPayController {
  @Post('invoices/:invoiceId/text-to-pay')
  @RequirePermission('billing.write')
  create(@CurrentUser() user: AuthUser, @Param('invoiceId') rawId: string) {
    const settings = requireConfig();
    return transaction(async db => {
      const invoiceId = parse(id, rawId);
      const { client_id } = await invoiceFor(db, invoiceId);
      await clientAccountSettings(db, client_id, true);
      const invoice = payable(await invoiceFor(db, invoiceId, client_id));
      const token = randomBytes(32).toString('base64url');
      const { rows: [link] } = await db.query(`INSERT INTO billing.payment_link
        (tenant_id,location_id,invoice_id,client_id,token_hash,amount_minor,currency,expires_at,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '24 hours',$8) RETURNING ${linkFields}`,
      [...scope, invoiceId, client_id, hashToken(token), invoice.balance_due_minor, invoice.currency, user.id]);
      await audit(db, user.id, 'stripe.payment_link_created', link.id, { subjectType: 'payment_link', metadata: { invoice_id: invoiceId } });
      return { ...link, url: settings.origin + '/#pay/' + token };
    });
  }

  @Get('invoices/:invoiceId/text-to-pay')
  @RequireAnyPermission('billing.read', 'billing.write')
  async list(@Param('invoiceId') rawId: string) {
    const invoiceId = parse(id, rawId);
    return transaction(async db => {
      await invoiceFor(db, invoiceId);
      const { rows } = await db.query(`SELECT ${linkFields} FROM billing.payment_link
        WHERE (tenant_id,location_id,invoice_id)=($1,$2,$3) ORDER BY created_at DESC,id`, [...scope, invoiceId]);
      return { online_payments: onlinePayments(), links: rows };
    });
  }

  @Post('text-to-pay/:linkId/revoke')
  @HttpCode(200)
  @RequirePermission('billing.write')
  revoke(@CurrentUser() user: AuthUser, @Param('linkId') rawId: string) {
    return transaction(async db => {
      const linkId = parse(id, rawId);
      const lookup = async () => found((await db.query<Link>(
        'SELECT * FROM billing.payment_link WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, linkId])).rows[0], 'Payment link');
      await clientAccountSettings(db, (await lookup()).client_id, true);
      const link = await lookup();
      if (link.revoked_at) return { revoked: true };
      if (link.paid_at) throw new ConflictException('This payment link has already been paid.');
      const { rows: open } = await db.query<Session>(`SELECT * FROM billing.stripe_checkout_session
        WHERE (tenant_id,location_id,payment_link_id)=($1,$2,$3) AND status='open'`, [...scope, linkId]);
      if (open.length) {
        const settings = requireConfig();
        for (const session of open) await expireSession(db, session, settings);
      }
      await db.query('UPDATE billing.payment_link SET revoked_at=now() WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, linkId]);
      await audit(db, user.id, 'stripe.payment_link_revoked', linkId, { subjectType: 'payment_link' });
      return { revoked: true };
    });
  }
}

@Public()
@Controller()
export class StripePublicController {
  @Get('pay/:token')
  async payLink(@Param('token') token: string) {
    const view = await transaction(async db => {
      const link = availableLink(await linkFor(db, token));
      const invoice = await invoiceFor(db, link.invoice_id, link.client_id);
      const status = link.paid_at || invoice.status === 'paid' ? 'paid' : invoice.status === 'voided' ? 'closed' :
        invoice.balance_due_minor !== link.amount_minor || invoice.currency !== link.currency ? 'changed' :
        link.expires_at.getTime() < Date.now() + checkoutLifetime * 1000 ? 'expiring' : 'open';
      return { invoice_number: invoice.invoice_number, amount_minor: link.amount_minor, currency: link.currency,
        expires_at: link.expires_at, status, online_payments: onlinePayments() };
    });
    const { clinic_name, location_name, logo_data_url } = await loadBranding();
    return { ...view, branding: { clinic_name, location_name, logo_data_url } };
  }

  @Post('pay/:token/checkout')
  checkout(@Param('token') token: string) {
    return transaction(async db => {
      const { client_id } = await linkFor(db, token);
      await clientAccountSettings(db, client_id, true);
      const link = availableLink(await linkFor(db, token));
      if (link.paid_at) throw new ConflictException('This payment link has already been paid.');
      const invoice = payable(await invoiceFor(db, link.invoice_id, client_id));
      if (invoice.balance_due_minor !== link.amount_minor || invoice.currency !== link.currency) {
        throw new ConflictException('The invoice balance has changed. Ask the clinic for a new link.');
      }
      return createCheckout(db, client_id, invoice, link, token);
    });
  }

  @Post('pay/:token/mock/:id/complete')
  @HttpCode(200)
  mock(@Param('token') token: string, @Param('id') rawId: string) {
    requireMock();
    return transaction(async db => {
      const link = availableLink(await linkFor(db, token));
      return completeMock(db, parse(id, rawId), link.client_id, link.id);
    });
  }

  @Post('webhooks/stripe')
  @HttpCode(200)
  webhook(@Req() req: Request & { rawBody?: Buffer }) {
    requireSignature(req);
    const event = parse(eventSchema, req.body);
    if (!['checkout.session.completed', 'checkout.session.expired'].includes(event.type)) return { received: true };
    if (!event.livemode && !allowTestMode()) return { received: true };
    const ref = parse(z.object({ id: sessionId }), event.data.object).id;
    return transaction(async db => {
      const { rowCount } = await db.query(`INSERT INTO billing.stripe_webhook_event (event_id,event_type)
        VALUES ($1,$2) ON CONFLICT DO NOTHING`, [event.id, event.type]);
      if (!rowCount) return { received: true };
      const lookup = async () => (await db.query<Session>(`SELECT * FROM billing.stripe_checkout_session
        WHERE (tenant_id,location_id,stripe_session_id)=($1,$2,$3)`, [...scope, ref])).rows[0];
      const existing = await lookup();
      if (existing) {
        await clientAccountSettings(db, existing.client_id, true);
        const session = await lookup();
        if (session.provider_mode !== 'live' || session.livemode !== event.livemode) {
          throw new ConflictException('Stripe webhook mode does not match the checkout.');
        }
        if (event.type === 'checkout.session.completed') {
          await completeCheckout(db, session, parse(completionSchema, event.data.object));
        } else if (session.status === 'open') {
          await db.query(`UPDATE billing.stripe_checkout_session SET status='expired'
            WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, session.id]);
        }
      }
      return { received: true };
    });
  }
}
