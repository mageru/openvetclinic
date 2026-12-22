import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { messageTokenId, publicMessageOrigin, validMessageToken } from './appointment-message-links.js';
import { Public } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { suppressReminders } from './reminders.js';
import { recordTransition } from './scheduling.js';
import { id, parse } from './validation.js';

const phone = /^\+[1-9][0-9]{7,14}$/;
const smsSid = /^(?:SM|MM)[0-9a-fA-F]{32}$/;

function page(res: Response, status: number, title: string, buttons = '') {
  res.set({
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
  });
  res.status(status).type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<main><h1>${title}</h1>${buttons ? '<form method="post">' + buttons + '</form>' : ''}</main></html>`);
}

function twilioForm(req: Request, raw: unknown): Record<string, string> {
  const origin = publicMessageOrigin();
  const key = process.env.TWILIO_AUTH_TOKEN;
  const signature = req.get('X-Twilio-Signature') ?? '';
  if (!origin || !key || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ForbiddenException();
  const entries = Object.entries(raw);
  if (entries.some(([, value]) => typeof value !== 'string')) throw new ForbiddenException();
  const form = Object.fromEntries(entries) as Record<string, string>;
  const payload = origin + req.originalUrl + Object.keys(form).sort().map(k => k + form[k]).join('');
  const expected = createHmac('sha1', key).update(payload).digest('base64');
  if (signature.length !== expected.length || Buffer.byteLength(signature) !== expected.length ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ||
      form.AccountSid !== process.env.TWILIO_ACCOUNT_SID) throw new ForbiddenException();
  return form;
}

async function suppressClientChannel(db: PoolClient, clientId: string, channel: 'email' | 'sms', reason: string) {
  await db.query(`UPDATE scheduling.reminder r SET status='suppressed',last_error=$5
    FROM scheduling.appointment a WHERE (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
    AND (a.tenant_id,a.location_id,a.client_id)=($1,$2,$3) AND r.channel=$4 AND r.status IN ('queued','sending')`,
  [...scope, clientId, channel, reason]);
}

async function eligibleAppointment(db: Pick<PoolClient, 'query'>, token: string, lock = false) {
  const messageId = messageTokenId(token);
  if (!messageId) return;
  const { rows: [row] } = await db.query(`
    SELECT a.id,a.status,a.version,
      CASE WHEN r.channel='email' THEN c.reminder_email_changed_at ELSE c.reminder_sms_changed_at END::text AS revision
    FROM scheduling.reminder r
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
    WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) AND r.sent_at IS NOT NULL
      AND a.message_revision=r.message_revision AND a.starts_at>clock_timestamp()
      AND a.status IN ('booked','confirmed') AND NOT p.deceased
    ${lock ? 'FOR UPDATE OF a FOR SHARE OF c,p' : ''}`, [...scope, messageId]);
  if (row && validMessageToken(token, 'manage', row.revision)) return row;
}

@Public()
@Controller('appointment-messages')
export class AppointmentMessagesController {
  @Get('manage/:token')
  async managePage(@Param('token') token: string, @Res() res: Response) {
    if (!await eligibleAppointment(pool, token)) return page(res, 410, 'This appointment link is no longer available.');
    page(res, 200, 'Manage your appointment',
      '<button name="action" value="confirm">Confirm appointment</button> ' +
      '<button name="action" value="cancel">Cancel appointment</button>');
  }

  @Post('manage/:token')
  async manage(@Param('token') token: string, @Body('action') action: unknown, @Res() res: Response) {
    if (action !== 'confirm' && action !== 'cancel') return page(res, 400, 'Choose an appointment action.');
    const applied = await transaction(async db => {
      const a = await eligibleAppointment(db, token, true);
      if (!a) return false;
      if (action === 'confirm' && a.status === 'confirmed') return true;
      const status = action === 'confirm' ? 'confirmed' : 'cancelled';
      const { rows: [updated] } = await db.query(`
        UPDATE scheduling.appointment SET status=$4,status_at=now(),version=version+1
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING version`, [...scope, a.id, status]);
      if (status === 'cancelled') await suppressReminders(db, a.id, 'Cancelled by client');
      await recordTransition(db, null, a.id, updated.version, status, status === 'cancelled' ? 'Cancelled by client' : undefined);
      return true;
    });
    if (!applied) return page(res, 410, 'This appointment link is no longer available.');
    page(res, 200, action === 'confirm' ? 'Appointment confirmed.' : 'Appointment cancelled.');
  }

  @Get('unsubscribe/:token')
  unsubscribePage(@Param('token') token: string, @Res() res: Response) {
    if (!messageTokenId(token)) return page(res, 410, 'This unsubscribe link is no longer available.');
    page(res, 200, 'Unsubscribe from appointment emails', '<button>Unsubscribe</button>');
  }

  @Post('unsubscribe/:token')
  async unsubscribe(@Param('token') token: string, @Res() res: Response) {
    const messageId = messageTokenId(token);
    const applied = messageId && await transaction(async db => {
      const { rows: [client] } = await db.query(`
        SELECT c.id,c.reminder_email_changed_at::text AS revision
        FROM scheduling.reminder r
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
        WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) AND r.channel='email' AND r.sent_at IS NOT NULL
        FOR UPDATE OF c`, [...scope, messageId]);
      if (!client || !validMessageToken(token, 'unsubscribe', client.revision)) return false;
      await db.query('UPDATE registry.client SET reminder_email=false,reminder_email_changed_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenant, client.id]);
      await suppressClientChannel(db, client.id, 'email', 'Client unsubscribed from appointment emails');
      await audit(db, null, 'client.reminder_email.opt_out.email_link', client.id);
      return true;
    });
    if (!applied) return page(res, 410, 'This unsubscribe link is no longer available.');
    page(res, 200, 'You are unsubscribed from appointment emails.');
  }

  @Post('twilio/inbound')
  @HttpCode(200)
  async inbound(@Req() req: Request, @Body() body: unknown, @Res() res: Response) {
    const form = twilioForm(req, body);
    if (form.To !== process.env.TWILIO_FROM_NUMBER || !phone.test(form.From) || !smsSid.test(form.MessageSid)) {
      throw new ForbiddenException();
    }
    const keyword = (form.OptOutType ?? form.Body ?? '').trim().toUpperCase();
    if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'START', 'UNSTOP'].includes(keyword)) {
      await transaction(async db => {
        const { rowCount } = await db.query('INSERT INTO scheduling.sms_event VALUES ($1,$2) ON CONFLICT DO NOTHING', [tenant, form.MessageSid]);
        if (!rowCount) return;
        if (keyword === 'START' || keyword === 'UNSTOP') {
          await db.query('DELETE FROM scheduling.sms_opt_out WHERE tenant_id=$1 AND phone=$2', [tenant, form.From]);
          return;
        }
        await db.query('SELECT id FROM registry.client WHERE tenant_id=$1 AND phone=$2 ORDER BY id FOR UPDATE', [tenant, form.From]);
        const { rows } = await db.query(`UPDATE registry.client SET reminder_sms=false,reminder_sms_changed_at=now()
          WHERE tenant_id=$1 AND phone=$2 AND reminder_sms RETURNING id`, [tenant, form.From]);
        await db.query('INSERT INTO scheduling.sms_opt_out VALUES ($1,$2) ON CONFLICT DO NOTHING', [tenant, form.From]);
        for (const client of rows) {
          await suppressClientChannel(db, client.id, 'sms', 'Client opted out by SMS');
          await audit(db, null, 'client.reminder_sms.opt_out.twilio', client.id);
        }
      });
    }
    res.type('xml').send('<Response/>');
  }

  @Post('twilio/status/:messageId')
  @HttpCode(204)
  async receipt(@Param('messageId') rawId: string, @Req() req: Request, @Body() body: unknown) {
    const form = twilioForm(req, body);
    const messageId = parse(id, rawId);
    if (!smsSid.test(form.MessageSid)) throw new ForbiddenException();
    const status = form.MessageStatus === 'delivered' ? 'delivered' :
      ['failed', 'undelivered'].includes(form.MessageStatus) ? 'failed' : undefined;
    if (!status) return;
    const errorCode = /^\d{5}$/.test(form.ErrorCode) ? ' (' + form.ErrorCode + ')' : '';
    await transaction(async db => {
      await db.query('SELECT id FROM scheduling.reminder WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE', [...scope, messageId]);
      await db.query(`UPDATE scheduling.reminder SET status=$5,
        delivered_at=CASE WHEN $5='delivered' THEN clock_timestamp() END,last_error=$6
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND channel='sms' AND provider_sid=$4
          AND (status='sent' OR (status='failed' AND $5='delivered'))`,
      [...scope, messageId, form.MessageSid, status, status === 'failed' ? 'SMS delivery failed' + errorCode : null]);
    });
  }
}
