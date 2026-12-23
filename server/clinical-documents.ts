import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, Post, Put, Res, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { publicMessageOrigin } from './appointment-message-links.js';
import { CurrentUser, Public, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { escapeHtml } from './message-presentation.js';
import { clinicalPdf } from './pdf.js';
import { clinicalEmailProvider, clinicalSmsProvider } from './reminder-providers.js';
import { found, id, parse, required } from './validation.js';

const consentKinds = z.enum(['anesthesia', 'surgery', 'euthanasia']);
const documentKinds = z.enum([...consentKinds.options, 'discharge']);
const documentInput = z.object({ title: required(100), body: required(12000) });
const defaults: Record<z.infer<typeof documentKinds>, z.infer<typeof documentInput>> = {
  anesthesia: { title: 'Anesthesia consent', body: 'I authorize the anesthesia plan discussed with the veterinary team. I have had the opportunity to ask questions about the proposed plan, alternatives, and risks, including serious complications. I understand that no outcome is guaranteed.' },
  surgery: { title: 'Surgery consent', body: 'I authorize the procedure described below. The veterinary team has discussed its purpose, expected benefits, risks, and alternatives with me, and I have had the opportunity to ask questions. I understand that no outcome is guaranteed.' },
  euthanasia: { title: 'Euthanasia consent', body: 'I authorize humane euthanasia for the patient identified on this form. The veterinary team has explained the process to me and given me the opportunity to ask questions. I understand this decision is irreversible.' },
  discharge: { title: 'Home care instructions', body: 'Home care and activity:\n\nMedications (dose, timing and duration):\n\nWhat to watch for and when to call:\n\nFollow-up:' },
};
const consentFields = 'id,kind,title,body,created_at,signer_name,signer_capacity,signed_at';
const dischargeFields = `d.id,d.title,d.body,d.created_at,m.status AS delivery_status,m.recipient,m.sent_at,
  s.status AS sms_delivery_status,s.recipient AS sms_recipient,s.sent_at AS sms_sent_at`;
const smsPhone = /^\+[1-9][0-9]{7,14}$/;

export async function documentVisit(db: PoolClient, appointmentId: string) {
  return found((await db.query<{ id: string; patient: string; patient_id: string; client: string; email: string; phone: string;
    clinic: string; sms_blocked: boolean }>(`
    SELECT v.id,p.name AS patient,p.id AS patient_id,c.name AS client,c.email,c.phone,t.name AS clinic,
      EXISTS (SELECT FROM scheduling.sms_opt_out WHERE tenant_id=c.tenant_id AND phone=c.phone) AS sms_blocked
    FROM clinical.visit v JOIN scheduling.appointment a
      ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
    JOIN identity.tenant t ON t.id=v.tenant_id
    WHERE (v.tenant_id,v.location_id,v.appointment_id)=($1,$2,$3)`, [...scope, appointmentId])).rows[0],
  'Visit (check in the patient first)');
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

@Controller('clinical-document-templates')
export class DocumentTemplatesController {
  @RequireAnyPermission('clinical.read', 'clinical.templates.manage')
  @Get()
  async list() {
    return transaction(async db => {
      const { rows } = await db.query(`SELECT kind,title,body FROM clinical.document_template
        WHERE (tenant_id,location_id)=($1,$2)`, scope);
      return documentKinds.options.map(kind => rows.find(row => row.kind === kind) ?? { kind, ...defaults[kind] });
    });
  }

  @RequirePermission('clinical.templates.manage')
  @Put(':kind')
  save(@CurrentUser() user: AuthUser, @Param('kind') rawKind: string, @Body() raw: unknown) {
    const kind = parse(documentKinds, rawKind);
    const { title, body } = parse(documentInput, raw);
    return transaction(async db => {
      await db.query(`INSERT INTO clinical.document_template (tenant_id,location_id,kind,title,body) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (tenant_id,location_id,kind) DO UPDATE SET title=excluded.title,body=excluded.body`,
      [...scope, kind, title, body]);
      await audit(db, user.id, 'clinical_document_template.saved', scope[1], { subjectType: 'location', metadata: { kind } });
      return { kind, title, body };
    });
  }
}

@Controller('appointments/:appointmentId/clinical-documents')
export class ClinicalDocumentsController {
  @RequirePermission('clinical.read')
  @Get()
  list(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string) {
    const appointment = parse(id, rawAppointment);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      const args = [...scope, visit.id];
      const consent = await db.query(`SELECT ${consentFields} FROM clinical.consent_form
        WHERE (tenant_id,location_id,visit_id)=($1,$2,$3) ORDER BY created_at DESC,id`, args);
      const discharge = await db.query(`SELECT ${dischargeFields} FROM clinical.discharge_instruction d
        LEFT JOIN clinical.discharge_delivery m ON (m.tenant_id,m.location_id,m.instruction_id,m.channel)=(d.tenant_id,d.location_id,d.id,'email')
        LEFT JOIN clinical.discharge_delivery s ON (s.tenant_id,s.location_id,s.instruction_id,s.channel)=(d.tenant_id,d.location_id,d.id,'sms')
        WHERE (d.tenant_id,d.location_id,d.visit_id)=($1,$2,$3) ORDER BY d.created_at DESC,d.id`, args);
      await audit(db, user.id, 'clinical_documents.viewed', visit.id, { subjectType: 'visit' });
      return { consent: consent.rows, discharge: discharge.rows, email: visit.email, phone: visit.phone,
        sms_available: smsPhone.test(visit.phone) && !visit.sms_blocked };
    });
  }

  @RequirePermission('clinical.write')
  @Post('consent')
  issueConsent(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string, @Body() raw: unknown) {
    const appointment = parse(id, rawAppointment);
    const { kind, title, body } = parse(documentInput.extend({ kind: consentKinds }), raw);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      const { rows: [form] } = await db.query(`INSERT INTO clinical.consent_form
        (tenant_id,location_id,visit_id,kind,title,body,issued_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
        RETURNING ${consentFields}`, [...scope, visit.id, kind, title, body, user.id]);
      await audit(db, user.id, 'consent.issued', form.id, { subjectType: 'consent_form' });
      return form;
    });
  }

  @RequirePermission('clinical.write')
  @Post('consent/:formId/sign')
  sign(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string,
    @Param('formId') rawId: string, @Body() raw: unknown) {
    const appointment = parse(id, rawAppointment);
    const formId = parse(id, rawId);
    const input = parse(z.object({
      signer_name: required(120), signer_capacity: z.enum(['Owner', 'Authorized representative']), accepted: z.literal(true),
    }), raw);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      const args = [...scope, visit.id, formId];
      const { title, body, signed_at } = found((await db.query(`SELECT title,body,signed_at FROM clinical.consent_form
        WHERE (tenant_id,location_id,visit_id,id)=($1,$2,$3,$4) FOR UPDATE`, args)).rows[0], 'Consent form');
      if (signed_at) throw new ConflictException('This consent form is already signed.');
      const { rows: [{ signedAt }] } = await db.query<{ signedAt: Date }>('SELECT clock_timestamp() AS "signedAt"');
      const pdf = await clinicalPdf('Signed clinical consent', [
        title, visit.clinic, 'Patient: ' + visit.patient, 'Client: ' + visit.client, 'Consent ID: ' + formId, '',
        ...body.split(/\r?\n/), '', 'I agree to the consent above and intend my typed name to serve as my electronic signature.',
        'Signed by: ' + input.signer_name, 'Capacity: ' + input.signer_capacity, 'Signed at (UTC): ' + signedAt.toISOString(),
        'Witnessed in clinic by: ' + user.name,
      ]);
      const { rows: [form] } = await db.query(`UPDATE clinical.consent_form SET signer_name=$5,signer_capacity=$6,
        witnessed_by=$7,signed_at=$8,pdf=$9 WHERE (tenant_id,location_id,visit_id,id)=($1,$2,$3,$4)
        RETURNING ${consentFields}`, [...args, input.signer_name, input.signer_capacity, user.id, signedAt, pdf]);
      await audit(db, user.id, 'consent.signed', formId, { subjectType: 'consent_form' });
      return form;
    });
  }

  @RequirePermission('clinical.read')
  @Get('consent/:formId/archive.pdf')
  async archive(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string,
    @Param('formId') rawId: string, @Res() res: Response) {
    const appointment = parse(id, rawAppointment);
    const formId = parse(id, rawId);
    const { pdf } = await transaction(async db => {
      const visit = await documentVisit(db, appointment);
      const form = found((await db.query<{ pdf: Buffer | null }>(`SELECT pdf FROM clinical.consent_form
        WHERE (tenant_id,location_id,visit_id,id)=($1,$2,$3,$4)`, [...scope, visit.id, formId])).rows[0], 'Consent form');
      if (!form.pdf) throw new ConflictException('Sign the consent form before downloading its archive.');
      await audit(db, user.id, 'consent.archive.downloaded', formId, { subjectType: 'consent_form' });
      return form;
    });
    res.attachment('signed-consent.pdf').type('application/pdf').send(pdf);
  }

  @RequirePermission('clinical.write')
  @Post('discharge')
  saveDischarge(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string, @Body() raw: unknown) {
    const appointment = parse(id, rawAppointment);
    const { title, body } = parse(documentInput, raw);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      const { rows: [instruction] } = await db.query(`INSERT INTO clinical.discharge_instruction
        (tenant_id,location_id,visit_id,title,body,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,title,body,created_at`,
      [...scope, visit.id, title, body, user.id]);
      await audit(db, user.id, 'discharge.saved', instruction.id, { subjectType: 'discharge_instruction' });
      return instruction;
    });
  }

  @RequirePermission('clinical.write')
  @Post('discharge/:instructionId/email')
  email(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string,
    @Param('instructionId') rawId: string, @Body() raw: unknown) {
    return this.deliver(user, rawAppointment, rawId, raw, 'email');
  }

  @RequirePermission('clinical.write')
  @Post('discharge/:instructionId/sms')
  sms(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string,
    @Param('instructionId') rawId: string, @Body() raw: unknown) {
    return this.deliver(user, rawAppointment, rawId, raw, 'sms');
  }

  private async deliver(user: AuthUser, rawAppointment: string, rawId: string, raw: unknown, channel: 'email' | 'sms') {
    const appointment = parse(id, rawAppointment);
    const instructionId = parse(id, rawId);
    const { recipient } = parse(z.object({ recipient: channel === 'email' ? z.email().max(254) : z.string().regex(smsPhone) }), raw);
    const sendEmail = channel === 'email' ? clinicalEmailProvider(process.env) : undefined;
    const sendSms = channel === 'sms' ? clinicalSmsProvider(process.env) : undefined;
    const label = channel === 'email' ? 'Email' : 'SMS';
    if (!sendEmail && !sendSms) throw new ServiceUnavailableException(`Clinical ${label} is not configured for this clinic.`);
    const origin = publicMessageOrigin();
    if (!origin && channel === 'sms') throw new ServiceUnavailableException('A public message origin is required for discharge SMS links.');
    const token = origin ? randomBytes(32).toString('base64url') : null;
    const { visit, instruction } = await transaction(async db => {
      const visit = await documentVisit(db, appointment);
      if ((channel === 'email' ? visit.email : visit.phone) !== recipient) {
        throw new ConflictException(`The client ${channel === 'email' ? 'email' : 'phone number'} changed. Reload the instructions before sending.`);
      }
      if (channel === 'sms' && visit.sms_blocked) throw new ConflictException('This phone number has opted out of SMS.');
      const instruction = found((await db.query<{ title: string; body: string }>(`SELECT title,body FROM clinical.discharge_instruction
        WHERE (tenant_id,location_id,visit_id,id)=($1,$2,$3,$4)`, [...scope, visit.id, instructionId])).rows[0], 'Discharge instructions');
      const { rowCount } = await db.query(`INSERT INTO clinical.discharge_delivery
        (tenant_id,location_id,instruction_id,recipient,token_hash,expires_at,requested_by,channel)
        VALUES ($1,$2,$3,$4,$5,now()+interval '30 days',$6,$7) ON CONFLICT DO NOTHING`,
      [...scope, instructionId, recipient, token && tokenHash(token), user.id, channel]);
      if (!rowCount) throw new ConflictException(`These instructions already have a delivery attempt by ${label}.`);
      await audit(db, user.id, `discharge.${channel}.requested`, instructionId, { subjectType: 'discharge_instruction' });
      return { visit, instruction };
    });
    let sent = false;
    try {
      if (sendEmail) await sendEmail({ to: recipient, clinic: visit.clinic, subject: 'Discharge instructions from ' + visit.clinic,
        text: [instruction.title, 'Patient: ' + visit.patient, instruction.body,
          ...(token ? [`View your instructions online (valid for 30 days): ${origin}/api/v1/client-discharge/${token}`] : [])].join('\n\n') });
      if (sendSms) {
        if ((await transaction(db => db.query('SELECT FROM scheduling.sms_opt_out WHERE (tenant_id,phone)=($1,$2)', [tenant, recipient]))).rowCount) {
          throw new ConflictException('This phone number has opted out of SMS.');
        }
        await sendSms({ id: instructionId, to: recipient, clinic: visit.clinic, kind: 'discharge',
          logo: null, primary: null, sidebar: null, accent: null,
          body: `Discharge instructions from ${visit.clinic} (valid for 30 days): ${origin}/api/v1/client-discharge/${token}` });
      }
      sent = true;
    } finally {
      await transaction(async db => {
        await db.query(`UPDATE clinical.discharge_delivery SET status=$4,sent_at=CASE WHEN $4='sent' THEN now() END
          WHERE (tenant_id,location_id,instruction_id,channel)=($1,$2,$3,$5)`, [...scope, instructionId, sent ? 'sent' : 'unconfirmed', channel]);
        await audit(db, user.id, `discharge.${channel}.${sent ? 'sent' : 'unconfirmed'}`, instructionId,
          { subjectType: 'discharge_instruction', outcome: sent ? 'success' : 'failure' });
      });
      if (!sent) throw new ServiceUnavailableException(`${label} delivery could not be confirmed. Verify with the client before re-sending.`);
    }
    return { status: 'sent' };
  }
}

@Controller('client-discharge')
export class ClientDischargeController {
  @Public()
  @Get(':token')
  async show(@Param('token') token: string, @Res() res: Response) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new NotFoundException('Instructions not found or link expired.');
    const instruction = await transaction(async db => {
      const { rows: [row] } = await db.query<{ title: string; body: string; patient: string; clinic: string }>(`
        SELECT d.title,d.body,p.name AS patient,t.name AS clinic FROM clinical.discharge_delivery m
        JOIN clinical.discharge_instruction d ON (d.tenant_id,d.location_id,d.id)=(m.tenant_id,m.location_id,m.instruction_id)
        JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(d.tenant_id,d.location_id,d.visit_id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
        JOIN identity.tenant t ON t.id=v.tenant_id
        WHERE (m.tenant_id,m.location_id,m.token_hash)=($1,$2,$3) AND m.expires_at > now()
          AND m.status IN ('sent','unconfirmed')`, [...scope, tokenHash(token)]);
      return row;
    });
    if (!instruction) throw new NotFoundException('Instructions not found or link expired.');
    res.set({ 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" })
      .type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Discharge instructions</title><style>body{background:#f6f7f3;color:#192b23;font:1.1rem/1.6 system-ui;margin:2rem auto;max-width:42rem;padding:0 1rem}
      main{background:white;padding:clamp(1rem,5vw,2rem);border-radius:1rem}p{white-space:pre-wrap;overflow-wrap:anywhere}</style>
      <main><header>${escapeHtml(instruction.clinic)}</header><h1>${escapeHtml(instruction.title)}</h1>
      <h2>Home care for ${escapeHtml(instruction.patient)}</h2><p>${escapeHtml(instruction.body)}</p></main></html>`);
  }
}
