import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { publicMessageOrigin } from './appointment-message-links.js';
import { CurrentUser, Public, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { deliveryChannel, ownerBlock, ownerContact, recordCommunication, sendOwnerMessage } from './communications.js';
import { audit, scope, transaction } from './db.js';
import { escapeHtml } from './message-presentation.js';
import { id, parse, required, text } from './validation.js';

export const intakePath = '/api/v1/intake';
const localKey = randomBytes(32);
const tokenPattern = /^([0-9a-f-]{36})\.([0-9]{10})\.([A-Za-z0-9_-]{43})$/;
const titles = { new_client: 'New client form', history_questionnaire: 'History questionnaire' };
const forms = {
  new_client: [
    { key: 'submitted_by_name', label: 'Your full name', max: 160, required: true },
    { key: 'phone', label: 'Phone number', max: 80, required: true },
    { key: 'email', label: 'Email address', max: 254 },
    { key: 'address', label: 'Mailing address', max: 500, multiline: true },
    { key: 'emergency_contact', label: 'Emergency contact and phone', max: 250 },
    { key: 'visit_reason', label: 'Reason for this visit', max: 1500, multiline: true },
  ],
  history_questionnaire: [
    { key: 'submitted_by_name', label: 'Your full name', max: 160, required: true },
    { key: 'concerns', label: 'What concerns are bringing your pet in?', max: 1500, required: true, multiline: true },
    { key: 'medications', label: 'Current medications or supplements', max: 800, multiline: true },
    { key: 'allergies', label: 'Known allergies or reactions', max: 800, multiline: true },
    { key: 'history', label: 'Previous illnesses, surgeries, or other history', max: 1500, multiline: true },
  ],
} as const satisfies Record<string, readonly { key: string; label: string; max: number; required?: boolean; multiline?: boolean }[]>;
type FormType = keyof typeof forms;
type IntakeRequest = { id: string; form_type: FormType; title: string; appointment_id: string; visit_id: string | null; expires_at: Date };
type ActiveForm = IntakeRequest & { patient_name: string; starts_at: Date; time_zone: string };
type Filter = { appointmentId?: string; patientId?: string; visitId?: string };
const createRequest = z.object({
  form_type: z.enum(['new_client', 'history_questionnaire']),
  channel: z.union([deliveryChannel, z.literal('link')]).default('link'),
  expires_hours: z.number().int().min(1).max(168).default(48),
});
const filters = z.object({ appointmentId: id.optional(), patientId: id.optional(), visitId: id.optional() });

function localMode(origin?: string) {
  return [undefined, 'development', 'test'].includes(process.env.NODE_ENV) &&
    ['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST ?? '127.0.0.1') &&
    (!origin || ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname));
}

function signingKey() {
  const key = process.env.APPOINTMENT_MESSAGE_KEY;
  if (key && Buffer.byteLength(key) >= 32) return key;
  if (!key && localMode(publicMessageOrigin())) return localKey;
  throw new ServiceUnavailableException('Configure a private APPOINTMENT_MESSAGE_KEY of at least 32 bytes to use intake links.');
}

function sign(payload: string) {
  return createHmac('sha256', signingKey()).update('intake:' + payload).digest('base64url');
}

function linkOrigin() {
  const configured = publicMessageOrigin();
  if (configured) return configured;
  if (localMode()) return 'http://127.0.0.1:' + Number(process.env.PORT ?? 3000);
  throw new ServiceUnavailableException('Configure APPOINTMENT_MESSAGE_ORIGIN to use intake links.');
}

function tokenRequest(token: string) {
  const match = tokenPattern.exec(token);
  if (match && id.safeParse(match[1]).success && Number(match[2]) * 1000 > Date.now() &&
    timingSafeEqual(Buffer.from(match[3]), Buffer.from(sign(match[1] + '.' + match[2])))) {
    return { requestId: match[1], expires: Number(match[2]) };
  }
  throw new NotFoundException('This intake link is unavailable or expired.');
}

export async function listIntakeForms(db: PoolClient, filter: Filter, submittedOnly = false, includeResponses = true) {
  const { rows } = await db.query(`
    SELECT f.id,f.appointment_id,COALESCE(f.visit_id,v.id) AS visit_id,f.patient_id,f.form_type,f.title,
      CASE WHEN f.status='sent' AND f.expires_at<=clock_timestamp() THEN 'expired' ELSE f.status END AS status,
      f.expires_at,f.sent_channel,f.sent_at,f.submitted_at
      ${includeResponses ? ',f.submitted_by_name,f.responses,f.summary' : ''}
    FROM clinical.intake_form_requests f
    LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(f.tenant_id,f.location_id,f.appointment_id)
    WHERE (f.tenant_id,f.location_id)=($1,$2)
      AND ($3::uuid IS NULL OR f.appointment_id=$3) AND ($4::uuid IS NULL OR f.patient_id=$4)
      AND ($5::uuid IS NULL OR f.visit_id=$5 OR v.id=$5) AND (NOT $6::boolean OR f.status='submitted')
    ORDER BY f.sent_at DESC,f.id`, [...scope, filter.appointmentId, filter.patientId, filter.visitId, submittedOnly]);
  return rows;
}

async function activeForm(db: PoolClient, token: string, lock = false) {
  const { requestId, expires } = tokenRequest(token);
  if (lock) await db.query(`SELECT a.id FROM scheduling.appointment a JOIN clinical.intake_form_requests f
    ON (a.tenant_id,a.location_id,a.id)=(f.tenant_id,f.location_id,f.appointment_id)
    WHERE (f.tenant_id,f.location_id,f.id)=($1,$2,$3) FOR SHARE OF a`, [...scope, requestId]);
  const { rows: [form] } = await db.query<ActiveForm>(`
    SELECT f.id,f.form_type,f.title,f.appointment_id,v.id AS visit_id,f.expires_at,p.name AS patient_name,a.starts_at,l.time_zone
    FROM clinical.intake_form_requests f
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id,a.client_id,a.patient_id)=
      (f.tenant_id,f.location_id,f.appointment_id,f.client_id,f.patient_id)
    JOIN registry.patient p ON (p.tenant_id,p.id,p.client_id)=(f.tenant_id,f.patient_id,f.client_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(f.tenant_id,f.location_id)
    LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(f.tenant_id,f.location_id,f.appointment_id)
    WHERE (f.tenant_id,f.location_id,f.id)=($1,$2,$3) AND f.status='sent' AND NOT p.deceased
      AND a.status NOT IN ('cancelled','no_show')
      AND f.expires_at>clock_timestamp() AND date_trunc('second',f.expires_at)=to_timestamp($4)
    ${lock ? 'FOR UPDATE OF f FOR SHARE OF p' : ''}`, [...scope, requestId, expires]);
  if (!form) throw new NotFoundException('This intake link is unavailable or expired.');
  return form;
}

function render(res: Response, title: string, content: string, status = 200) {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
  });
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="/intake.css"></head><body><main>
    <header>OpenVetClinic <span>Patient intake</span></header>
    <article><h1>${escapeHtml(title)}</h1>${content}</article></main></body></html>`);
}

function renderForm(res: Response, form: ActiveForm, values: Record<string, unknown> = {}, error?: string) {
  const appointment = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'long', timeStyle: 'short', timeZone: form.time_zone,
  }).format(form.starts_at);
  const fields: readonly { key: string; label: string; max: number; required?: boolean; multiline?: boolean }[] = forms[form.form_type];
  const inputs = fields.map(field => {
    const attrs = `name="${field.key}" maxlength="${field.max}"${field.required ? ' required' : ''}`;
    const raw = values[field.key];
    const value = typeof raw === 'string' ? escapeHtml(raw.slice(0, field.max)) : '';
    return `<label>${field.label}${field.required ? ' <span>(required)</span>' : ''}
      ${field.multiline ? `<textarea ${attrs} rows="3">${value}</textarea>` : `<input ${attrs} value="${value}">`}</label>`;
  }).join('');
  render(res, form.title, `<p>For <strong>${escapeHtml(form.patient_name)}</strong> · Appointment: <time datetime="${form.starts_at.toISOString()}">${escapeHtml(appointment)}</time> (clinic time)</p>
    <p>Complete this form before your appointment. Your answers go to your clinic’s care team.</p>
    ${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}<form method="post">${inputs}
    <button type="submit">Submit intake form</button></form>`, error ? 400 : 200);
}

@Controller()
export class IntakeFormsController {
  @RequireAnyPermission('clinical.read', 'appointments.book')
  @Get('intake-forms')
  list(@CurrentUser() user: AuthUser, @Query() raw: unknown) {
    const filter = parse(filters, raw);
    const clinical = user.permissions.includes('clinical.read');
    if (!clinical && !filter.appointmentId) throw new BadRequestException('Select an appointment to view its intake requests.');
    return transaction(async db => {
      const rows = await listIntakeForms(db, filter, false, clinical);
      await audit(db, user.id, 'intake.viewed', filter.appointmentId ?? filter.patientId ?? filter.visitId ?? user.id);
      return rows;
    });
  }

  @RequirePermission('appointments.book')
  @Post('appointments/:appointmentId/intake-forms')
  create(@CurrentUser() user: AuthUser, @Param('appointmentId') raw: string, @Body() body: unknown) {
    const appointmentId = parse(id, raw);
    const request = parse(createRequest, body);
    return transaction(async db => {
      const contact = await ownerContact(db, 'appointment', appointmentId, true);
      if (['cancelled', 'no_show'].includes(contact.appointment_status)) {
        throw new ConflictException('This appointment cannot accept intake forms.');
      }
      const blocked = ownerBlock(contact, request.channel === 'link' ? undefined : request.channel);
      if (blocked) throw new ConflictException(blocked);
      const to = request.channel === 'email' ? contact.email : request.channel === 'sms' ? contact.phone : null;
      const { rows: [form] } = await db.query<IntakeRequest>(`
        INSERT INTO clinical.intake_form_requests (tenant_id,location_id,appointment_id,visit_id,patient_id,
          client_id,form_type,title,expires_at,sent_channel,sent_to,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+make_interval(hours => $9),$10,$11,$12)
        RETURNING id,form_type,title,expires_at,appointment_id,visit_id`, [...scope, appointmentId, contact.visit_id,
        contact.patient_id, contact.client_id, request.form_type, titles[request.form_type], request.expires_hours, request.channel, to, user.id]);
      const payload = form.id + '.' + Math.floor(form.expires_at.getTime() / 1000);
      const link = linkOrigin() + intakePath + '/' + payload + '.' + sign(payload);
      const message = `Please complete the ${form.title.toLowerCase()} before your appointment with ${contact.clinic}.`;
      const delivery = request.channel === 'link' ? await recordCommunication(db, user.id, {
        ...contact, channel: 'in_person', direction: 'note', category: 'intake_invite', subject: form.title,
        body: 'Created a link for the ' + form.title.toLowerCase() + '.', delivery_status: 'logged',
      }) : await sendOwnerMessage(db, user.id, contact, request.channel, 'intake_invite', message, link);
      await audit(db, user.id, 'intake.created', form.id, {
        subjectType: 'intake_form', metadata: { appointment_id: appointmentId, channel: request.channel },
      });
      return { ...form, status: 'sent', link, delivery_status: delivery.delivery_status, delivery_error: delivery.delivery_error };
    });
  }

  @RequirePermission('appointments.book')
  @Post('intake-forms/:id/revoke')
  revoke(@CurrentUser() user: AuthUser, @Param('id') raw: string) {
    const requestId = parse(id, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`UPDATE clinical.intake_form_requests SET status='revoked'
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='sent' AND expires_at>clock_timestamp()
        RETURNING id,status`, [...scope, requestId]);
      if (!row) throw new ConflictException('Only an active intake link can be revoked.');
      await audit(db, user.id, 'intake.revoked', requestId, { subjectType: 'intake_form' });
      return row;
    });
  }

  @Public()
  @Get('intake/:token')
  async get(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    const json = req.accepts(['html', 'json']) === 'json';
    try {
      const form = await transaction(db => activeForm(db, token));
      if (json) res.json({ title: form.title, form_type: form.form_type, expires_at: form.expires_at, fields: forms[form.form_type] });
      else renderForm(res, form);
    } catch (error) {
      if (json || !(error instanceof NotFoundException)) throw error;
      render(res, 'Intake link unavailable', '<p>This link may be expired, revoked, or already used. Contact your clinic if you need another link.</p>', 404);
    }
  }

  @Public()
  @Post('intake/:token')
  async submit(@Param('token') token: string, @Body() body: Record<string, unknown>, @Req() req: Request, @Res() res: Response) {
    const json = req.is('application/json') || req.accepts(['html', 'json']) === 'json';
    let editing: ActiveForm | undefined;
    try {
      await transaction(async db => {
        const form = editing = await activeForm(db, token, true);
        const fields: readonly { key: string; label: string; max: number; required?: boolean }[] = forms[form.form_type];
        const response = parse(z.object(Object.fromEntries(fields.map(field => [field.key,
          field.required ? required(field.max).prefault('') : text(field.max).default('')]))), body);
        const { submitted_by_name, ...responses } = response;
        const summary = fields.filter(field => responses[field.key]).map(field => field.label + ': ' + responses[field.key]).join('\n');
        const { rowCount } = await db.query(`UPDATE clinical.intake_form_requests SET status='submitted',visit_id=$4,
          submitted_at=clock_timestamp(),submitted_by_name=$5,responses=$6,summary=$7
          WHERE (tenant_id,location_id,id)=($1,$2,$3) AND expires_at>clock_timestamp()`,
        [...scope, form.id, form.visit_id, submitted_by_name, responses, summary]);
        if (!rowCount) throw new NotFoundException('This intake link is unavailable or expired.');
        await audit(db, null, 'intake.submitted', form.id, {
          subjectType: 'intake_form', metadata: { appointment_id: form.appointment_id },
        });
      });
    } catch (error) {
      if (!json && editing && error instanceof BadRequestException) {
        return renderForm(res, editing, body ?? {}, error.message);
      }
      if (!json && error instanceof NotFoundException) {
        return render(res, 'Intake link unavailable', '<p>This link may be expired, revoked, or already used. Contact your clinic if you need another link.</p>', 404);
      }
      throw error;
    }
    if (json) res.status(201).json({ status: 'submitted' });
    else render(res, 'Intake form submitted', '<p>Thank you. Your answers have been sent to your clinic’s care team. You can close this page.</p>');
  }
}
