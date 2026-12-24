import { randomBytes } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, Post, Req, Res,
  StreamableFile, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { loadBranding } from './admin.js';
import { publicMessageOrigin } from './appointment-message-links.js';
import { attachmentInput, attachmentMetadata, decodePayload } from './attachments.js';
import { hashToken, Public } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { certificatePdf } from './pdf.js';
import { portalMessages, portalPet, sendPortalMessage } from './portal-messages.js';
import { approvedRefills, lockRefillPrescription, refillCounts } from './refills.js';
import { clinicalEmailProvider } from './reminder-providers.js';
import { appointmentPatients } from './scheduling.js';
import { date, found, id, parse, required, text } from './validation.js';

const cookieName = 'ovc_portal_session';
const sessionSeconds = 8 * 60 * 60;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString('base64url');
const sessionFields = 'id,client_id,household_member_id,email,display_name,expires_at';
type PortalSession = { id: string; client_id: string; household_member_id: string | null;
  email: string; display_name: string; expires_at: Date };
const emailSchema = z.object({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) });
const verifySchema = z.object({ token: z.string().regex(tokenPattern) });
const appointmentSchema = z.object({
  patient_id: id, appointment_type: required(80), preferred_date: date,
  preferred_window: z.enum(['morning', 'afternoon', 'any']).default('any'),
  reason: required(500), notes: text(1000).default(''),
});
const refillSchema = z.object({ prescription_id: id, notes: text(1000).default('') });

const activeClient = `NOT EXISTS (SELECT 1 FROM registry.record_merge m
  WHERE (m.tenant_id,m.kind,m.source_id)=(c.tenant_id,'client',c.id))`;
const clientEmail = (address: string) => `(lower(c.email)=${address}
  OR EXISTS (SELECT 1 FROM unnest(c.additional_emails) AS e WHERE lower(e)=${address}))`;
const validContact = (alias: string) => `SELECT COALESCE(h.name,c.name) AS display_name,
    CASE WHEN ${clientEmail(alias + '.email')} THEN NULL ELSE h.id END AS household_member_id
  FROM registry.client c LEFT JOIN LATERAL (
    SELECT m.id,m.name FROM registry.household_member m
    WHERE (m.tenant_id,m.client_id)=(c.tenant_id,c.id) AND lower(m.email)=${alias}.email AND 'primary'=ANY(m.roles)
    ORDER BY (m.id IS NOT DISTINCT FROM ${alias}.household_member_id) DESC,m.id LIMIT 1
  ) h ON NOT ${clientEmail(alias + '.email')}
  WHERE (c.tenant_id,c.id)=(${alias}.tenant_id,${alias}.client_id) AND ${activeClient}
    AND (${clientEmail(alias + '.email')} OR h.id IS NOT NULL)`;

function readPortalToken(req: Request) {
  const parts = (req.headers.cookie ?? '').split(';').map(part => part.trim());
  const token = parts.find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return token && tokenPattern.test(token) ? token : undefined;
}

function setPortalCookie(req: Request, res: Response, token: string, path: string) {
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  res.cookie(cookieName, token, { httpOnly: true, sameSite: 'lax', secure, path,
    maxAge: token ? sessionSeconds * 1000 : 0 });
}

export function devLinks(req: Request, hasEmail: boolean) {
  if (process.env.NODE_ENV === 'production' || process.env.PORTAL_DEV_LINKS === 'false') return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
    !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(header => header in req.headers) &&
    (process.env.PORTAL_DEV_LINKS === 'true' || !hasEmail);
}

export async function requirePortalSession(db: PoolClient, req: Request, touch = false) {
  const token = readPortalToken(req);
  if (!token) throw new UnauthorizedException('Sign in to the client portal to continue.');
  const { rows: [session] } = await db.query<PortalSession>(`
    SELECT s.id,s.client_id,contact.household_member_id,s.email,contact.display_name,s.expires_at
    FROM portal.session s CROSS JOIN LATERAL (${validContact('s')}) contact
    WHERE (s.tenant_id,s.location_id,s.token_hash)=($1,$2,$3) AND s.revoked_at IS NULL AND s.expires_at>now()
    ${touch ? 'FOR NO KEY UPDATE OF s' : ''}`, [...scope, hashToken(token)]);
  if (!session) throw new UnauthorizedException('Your portal sign-in has expired. Request a new link.');
  if (touch) await db.query('UPDATE portal.session SET last_activity_at=clock_timestamp() WHERE id=$1', [session.id]);
  return session;
}

@Public()
@Controller('portal')
export class PortalController {
  @Post('magic-link')
  @HttpCode(200)
  async magicLink(@Req() req: Request, @Body() raw: unknown) {
    const { email } = parse(emailSchema, raw);
    const success = { ok: true };
    const send = clinicalEmailProvider(process.env);
    const origin = send && publicMessageOrigin({ APPOINTMENT_MESSAGE_ORIGIN:
      process.env.PORTAL_ORIGIN ?? process.env.APPOINTMENT_MESSAGE_ORIGIN });
    const demo = devLinks(req, Boolean(send));
    if (!demo && !origin) return success;
    const token = newToken();
    const created = await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['portal:' + email]);
      const { rows } = await db.query<{ id: string; household_member_id: string | null }>(`
        SELECT c.id,CASE WHEN ${clientEmail('$2')} THEN NULL ELSE h.id END AS household_member_id
        FROM registry.client c
        LEFT JOIN LATERAL (
          SELECT id FROM registry.household_member m
          WHERE (m.tenant_id,m.client_id)=(c.tenant_id,c.id) AND lower(m.email)=$2 AND 'primary'=ANY(m.roles)
          ORDER BY m.id LIMIT 1
        ) h ON true
        WHERE c.tenant_id=$1 AND ${activeClient} AND (${clientEmail('$2')} OR h.id IS NOT NULL)
        LIMIT 2`, [tenant, email]);
      if (rows.length !== 1) return false;
      const { rowCount } = await db.query(`INSERT INTO portal.magic_link
        (tenant_id,location_id,client_id,household_member_id,email,token_hash,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,now()+interval '30 minutes' WHERE (
          SELECT count(*) FROM portal.magic_link WHERE (tenant_id,location_id,client_id,email)=($1,$2,$3,$5)
            AND created_at>now()-interval '30 minutes') < 5`,
      [...scope, rows[0].id, rows[0].household_member_id, email, hashToken(token)]);
      return rowCount === 1;
    });
    if (!created) return success;
    const link = '/#portal/verify/' + token;
    if (send && origin) {
      const { clinic_name } = await loadBranding();
      void send({ to: email, clinic: clinic_name, subject: 'Sign in to your client portal',
        text: `Use this link to sign in to your client portal. The link works once and expires in 30 minutes.\n\n${origin + link}\n\nIf you did not ask for this link, you can ignore this email.` })
        .catch(() => console.error('Client portal sign-in email could not be sent.'));
    }
    return demo ? { ...success, dev_token: token, dev_url: link } : success;
  }

  @Post('verify')
  @HttpCode(200)
  async verify(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() raw: unknown) {
    const { token } = parse(verifySchema, raw);
    const sessionToken = newToken();
    const session = await transaction(async db => {
      const { rows: [link] } = await db.query<Pick<PortalSession, 'client_id' | 'household_member_id' | 'email'>>(`
        UPDATE portal.magic_link l SET used_at=clock_timestamp()
        WHERE (l.tenant_id,l.location_id,l.token_hash)=($1,$2,$3) AND l.used_at IS NULL AND l.expires_at>now()
          AND EXISTS (${validContact('l')})
        RETURNING client_id,household_member_id,email`, [...scope, hashToken(token)]);
      if (!link) throw new UnauthorizedException('This sign-in link has expired or has already been used.');
      const { rows: [current] } = await db.query<PortalSession>(`
        INSERT INTO portal.session (tenant_id,location_id,client_id,household_member_id,email,display_name,token_hash,expires_at)
        SELECT $1,$2,l.client_id,contact.household_member_id,l.email,contact.display_name,$4,now()+make_interval(secs=>$5)
        FROM portal.magic_link l CROSS JOIN LATERAL (${validContact('l')}) contact
        WHERE (l.tenant_id,l.location_id,l.token_hash)=($1,$2,$3)
        RETURNING ${sessionFields}`, [...scope, hashToken(token), hashToken(sessionToken), sessionSeconds]);
      if (!current) throw new UnauthorizedException('This sign-in link is no longer valid.');
      await audit(db, null, 'portal.session.started', current.client_id, { subjectType: 'client' });
      return current;
    });
    setPortalCookie(req, res, sessionToken, '/api/v1/portal');
    setPortalCookie(req, res, sessionToken, '/api/v1/online-booking');
    return session;
  }

  @Get('me')
  me(@Req() req: Request) {
    return transaction(db => requirePortalSession(db, req, true));
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = readPortalToken(req);
    if (token) await pool.query(`UPDATE portal.session SET revoked_at=clock_timestamp()
      WHERE (tenant_id,location_id,token_hash)=($1,$2,$3) AND revoked_at IS NULL`, [...scope, hashToken(token)]);
    setPortalCookie(req, res, '', '/api/v1/portal');
    setPortalCookie(req, res, '', '/api/v1/online-booking');
    return { ok: true };
  }

  @Get('summary')
  async summary(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const branding = await loadBranding();
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const session = await requirePortalSession(db, req);
      setPortalCookie(req, res, readPortalToken(req)!, '/api/v1/online-booking');
      const args = [...scope, session.client_id];
      const { rows: [client] } = await db.query(`SELECT id,name FROM registry.client WHERE (tenant_id,id)=($1,$2)`,
        [tenant, session.client_id]);
      const { rows: [clinic] } = await db.query(`SELECT currency,time_zone,locale,date_format,time_format,
        (now() AT TIME ZONE time_zone)::date::text AS today
        FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
      const { rows: pets } = await db.query(`SELECT p.id,p.name,p.species,p.breed,p.sex,p.birth_date::text,p.status,p.deceased
        FROM registry.patient p WHERE (p.tenant_id,p.client_id)=($1,$2) AND NOT EXISTS (
          SELECT 1 FROM registry.record_merge m WHERE (m.tenant_id,m.kind,m.source_id)=(p.tenant_id,'patient',p.id))
        ORDER BY p.name,p.id`, [tenant, session.client_id]);
      const { rows: appointment_types } = await db.query(`SELECT id,name FROM scheduling.appointment_type
        WHERE tenant_id=$1 AND active ORDER BY name,id`, [tenant]);
      const { rows: appointments } = await db.query(`SELECT a.id,a.patient_id,p.name AS patient,t.name AS appointment_type,
          a.starts_at,a.ends_at,a.reason,a.status,a.video_link,t.is_telemedicine,${appointmentPatients} AS patients
        FROM scheduling.appointment a JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
        JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
        WHERE (a.tenant_id,a.location_id,a.client_id)=($1,$2,$3) AND p.client_id=$3
          AND a.status NOT IN ('cancelled','checked_out','no_show') AND a.ends_at>=now()
        ORDER BY a.starts_at,a.id`, args);
      const { rows: vaccinations } = await db.query(`SELECT v.id,v.patient_id,p.name AS patient,v.vaccine_name,v.antigen,
          v.administered_on::text,v.due_on::text,CASE WHEN ${shareableCertificate} THEN v.signed_at END AS signed_at
        FROM clinical.vaccination v JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
        WHERE (v.tenant_id,v.location_id,p.client_id)=($1,$2,$3) ORDER BY v.administered_on DESC,v.id`, args);
      const { rows: invoices } = await db.query<{ id: string; balance_due_minor: string }>(`
        SELECT i.id,i.invoice_number,i.currency,i.total_minor,i.paid_minor,i.refunded_minor,i.credit_note_minor,
          i.balance_due_minor,i.status,i.posted_at,COALESCE(lines.items,'[]') AS lines
        FROM billing.invoice_account i LEFT JOIN LATERAL (
          SELECT json_agg(json_build_object('position',l.position,'description',l.description,'quantity',l.quantity,
            'total_minor',l.total_minor::text) ORDER BY l.position) AS items
          FROM billing.invoice_line l WHERE (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)
        ) lines ON true
        WHERE (i.tenant_id,i.location_id,i.client_id)=($1,$2,$3) ORDER BY i.posted_at DESC,i.invoice_number DESC`, args);
      const { rows: receipts } = await db.query(`SELECT p.id,p.invoice_id,i.invoice_number,i.currency,p.method,p.amount_minor,p.recorded_at
        FROM billing.invoice_account i JOIN billing.payment p ON (p.tenant_id,p.location_id,p.invoice_id)=(i.tenant_id,i.location_id,i.id)
        WHERE (i.tenant_id,i.location_id,i.client_id)=($1,$2,$3) ORDER BY p.recorded_at DESC,p.id`, args);
      const { rows: prescriptions } = await db.query(`SELECT rx.id,rx.patient_id,p.name AS patient,p.deceased,
          rx.drug,rx.strength::text,rx.strength_unit,rx.frequency,rx.route,rx.refills,rx.created_at,
          refills.approved_refills,rx.refills-refills.approved_refills AS remaining_refills,
          CASE WHEN pending.client_id=$3 THEN pending.id END AS pending_request_id,
          (NOT p.deceased AND (pending.id IS NULL OR pending.client_id=$3)) AS eligible_patient
        FROM clinical.prescription rx JOIN registry.patient p ON (p.tenant_id,p.id)=(rx.tenant_id,rx.patient_id)
        ${refillCounts}
        LEFT JOIN clinical.prescription_refill_request pending ON pending.id=refills.pending_request_id
        WHERE (rx.tenant_id,rx.location_id,p.client_id)=($1,$2,$3) ORDER BY rx.created_at DESC,rx.id`, args);
      const { rows: refill_requests } = await db.query(`SELECT r.id,r.prescription_id,r.patient_id,p.name AS patient,
          rx.drug,r.status,r.notes,r.refill_number,r.decision_notes,r.created_at,r.reviewed_at
        FROM clinical.prescription_refill_request r
        JOIN clinical.prescription rx ON (rx.tenant_id,rx.location_id,rx.id)=(r.tenant_id,r.location_id,r.prescription_id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
        WHERE (r.tenant_id,r.location_id,r.client_id)=($1,$2,$3) AND p.client_id=$3 ORDER BY r.created_at DESC,r.id`, args);
      const { rows: appointment_requests } = await db.query(`SELECT r.id,r.patient_id,p.name AS patient,t.name AS appointment_type,
          r.preferred_date::text,r.preferred_window,r.reason,r.notes,r.status,r.appointment_id,r.review_notes,r.created_at
        FROM portal.appointment_request r JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
        JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(r.tenant_id,r.appointment_type)
        WHERE (r.tenant_id,r.location_id,r.client_id)=($1,$2,$3) AND p.client_id=$3 ORDER BY r.created_at DESC,r.id`, args);
      const { rows: discharge_instructions } = await db.query(`
        SELECT d.id,p.id AS patient_id,p.name AS patient_name,d.title,d.body,d.created_at,
          (a.starts_at AT TIME ZONE l.time_zone)::date::text AS visit_date
        FROM clinical.discharge_instruction d
        JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(d.tenant_id,d.location_id,d.visit_id)
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
        WHERE (d.tenant_id,d.location_id,a.client_id)=($1,$2,$3) AND p.client_id=$3 AND p.status='active'
          AND NOT p.deceased AND NOT EXISTS (
            SELECT 1 FROM registry.record_merge m WHERE (m.tenant_id,m.kind,m.source_id)=(p.tenant_id,'patient',p.id))
        ORDER BY d.created_at DESC,d.id`, args);
      const balance_due_minor = invoices.reduce((sum, i) => sum + BigInt(i.balance_due_minor), 0n).toString();
      return { session, client, branding, ...clinic, pets, appointment_types, appointments, vaccinations,
        invoices, receipts, balance_due_minor, prescriptions, refill_requests, appointment_requests, discharge_instructions };
    });
  }

  @Get('patients/:patientId/vaccines/:vaccineId/certificate.pdf')
  certificate(@Req() req: Request, @Param('patientId') patient: string, @Param('vaccineId') vaccine: string) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req);
      const { certificate_lines: [title, ...lines] } = found((await db.query<{ certificate_lines: string[] }>(`
        SELECT v.certificate_lines FROM clinical.vaccination v
        JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
        WHERE (v.tenant_id,v.location_id,v.patient_id,v.id,p.client_id)=($1,$2,$3,$4,$5)
          AND ${shareableCertificate}`, [...scope, parse(id, patient), parse(id, vaccine), session.client_id])).rows[0], 'Certificate');
      await audit(db, null, 'portal.vaccination.certificate.exported', vaccine, {
        subjectType: 'vaccination', metadata: { client_id: session.client_id },
      });
      return new StreamableFile(certificatePdf(title, lines), { type: 'application/pdf',
        disposition: 'attachment; filename="vaccination-certificate.pdf"' });
    });
  }

  @Get('messages')
  messages(@Req() req: Request) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req);
      return portalMessages(db, session.client_id);
    });
  }

  @Post('messages')
  sendMessage(@Req() req: Request, @Body() raw: unknown) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req, true);
      return sendPortalMessage(db, session.client_id, { id: null, name: session.display_name }, raw);
    });
  }

  @Get('patients/:patientId/attachments')
  attachments(@Req() req: Request, @Param('patientId') rawPatient: string) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req);
      const patientId = parse(id, rawPatient);
      await portalPet(db, session.client_id, patientId);
      return (await db.query(`SELECT ${attachmentMetadata} FROM clinical.attachment
        WHERE (tenant_id,location_id,patient_id,portal_client_id)=($1,$2,$3,$4)
        ORDER BY created_at DESC,id`, [...scope, patientId, session.client_id])).rows;
    });
  }

  @Post('patients/:patientId/attachments')
  uploadAttachment(@Req() req: Request, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req, true);
      const patientId = parse(id, rawPatient);
      await portalPet(db, session.client_id, patientId);
      const a = parse(attachmentInput, raw);
      const bytes = decodePayload(a.content_base64, a.mime_type);
      const { rows: [attachment] } = await db.query(`INSERT INTO clinical.attachment
        (tenant_id,location_id,patient_id,portal_client_id,category,title,file_name,mime_type,
          size_bytes,content_base64,notes,uploaded_by_name)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${attachmentMetadata}`,
      [...scope, patientId, session.client_id, a.category, a.title, a.file_name, a.mime_type,
        bytes.length, a.content_base64, a.notes, session.display_name]);
      await audit(db, null, 'portal.attachment.created', attachment.id, {
        subjectType: 'attachment', metadata: { client_id: session.client_id, patient_id: patientId },
      });
      return attachment;
    });
  }

  @Post('appointment-requests')
  requestAppointment(@Req() req: Request, @Body() raw: unknown) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req);
      const input = parse(appointmentSchema, raw);
      const pet = found((await db.query<{ deceased: boolean; today: string }>(`
        SELECT p.deceased,(now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM registry.patient p JOIN identity.location l ON (l.tenant_id,l.id)=(p.tenant_id,$2)
        WHERE (p.tenant_id,p.client_id,p.id)=($1,$3,$4)
          AND NOT EXISTS (SELECT 1 FROM registry.record_merge m
            WHERE (m.tenant_id,m.kind,m.source_id)=(p.tenant_id,'patient',p.id)) FOR NO KEY UPDATE OF p`,
      [...scope, session.client_id, input.patient_id])).rows[0], 'Pet');
      if (pet.deceased) throw new ConflictException('Appointments cannot be requested for a deceased pet.');
      if (input.preferred_date < pet.today) throw new BadRequestException('Choose today or a future date.');
      const { rows: [request] } = await db.query(`INSERT INTO portal.appointment_request
        (tenant_id,location_id,client_id,patient_id,appointment_type,preferred_date,preferred_window,reason,notes)
        SELECT $1,$2,$3,$4,t.id,$6,$7,$8,$9 FROM scheduling.appointment_type t
        WHERE (t.tenant_id,t.id)=($1,$5) AND t.active RETURNING id,status`,
      [...scope, session.client_id, input.patient_id, input.appointment_type, input.preferred_date,
        input.preferred_window, input.reason, input.notes]);
      if (!request) throw new BadRequestException('Choose an available appointment type.');
      await audit(db, null, 'portal.appointment.requested', request.id, {
        subjectType: 'appointment_request', metadata: { client_id: session.client_id },
      });
      return request;
    });
  }

  @Post('refill-requests')
  requestRefill(@Req() req: Request, @Body() raw: unknown) {
    return transaction(async db => {
      const session = await requirePortalSession(db, req);
      const { prescription_id, notes } = parse(refillSchema, raw);
      const rx = await lockRefillPrescription(db, prescription_id, session.client_id);
      if (rx.deceased) throw new ConflictException('This pet is not eligible for a refill.');
      if (await approvedRefills(db, rx.id) >= rx.refills) throw new ConflictException('No refills remain on this prescription.');
      const { rows: [request] } = await db.query(`INSERT INTO clinical.prescription_refill_request
        (tenant_id,location_id,client_id,patient_id,prescription_id,requested_by_name,requested_by_email,notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (tenant_id,location_id,prescription_id) WHERE status='pending' DO NOTHING RETURNING id,status`,
      [...scope, session.client_id, rx.patient_id, rx.id, session.display_name, session.email, notes]);
      if (!request) throw new ConflictException('A refill request is already pending for this prescription.');
      await audit(db, null, 'portal.refill.requested', request.id, {
        subjectType: 'prescription_refill_request', metadata: { client_id: session.client_id, prescription_id: rx.id },
      });
      return request;
    });
  }

  @Post('appointment-requests/:id/cancel')
  cancelAppointment(@Req() req: Request, @Param('id') raw: string) {
    return cancelRequest(req, parse(id, raw), 'appointment');
  }

  @Post('refill-requests/:id/cancel')
  cancelRefill(@Req() req: Request, @Param('id') raw: string) {
    return cancelRequest(req, parse(id, raw), 'refill');
  }
}

const shareableCertificate = `v.signed_at IS NOT NULL AND v.certificate_lines IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM registry.ownership_event o JOIN audit.event e ON e.id=o.audit_id
  WHERE (o.tenant_id,o.patient_id)=(p.tenant_id,p.id) AND e.action='patient.transferred' AND e.occurred_at>=v.signed_at)`;

async function cancelRequest(req: Request, requestId: string, kind: 'appointment' | 'refill') {
  return transaction(async db => {
    const session = await requirePortalSession(db, req);
    const table = kind === 'appointment' ? 'portal.appointment_request' : 'clinical.prescription_refill_request';
    const args = [...scope, session.client_id, requestId];
    const request = found((await db.query<{ status: string }>(`SELECT status FROM ${table}
      WHERE (tenant_id,location_id,client_id,id)=($1,$2,$3,$4) FOR UPDATE`, args)).rows[0], 'Request');
    if (request.status !== 'pending') throw new ConflictException('Only pending requests can be cancelled.');
    const { rows: [updated] } = await db.query(`UPDATE ${table} SET status='cancelled'
      WHERE (tenant_id,location_id,client_id,id)=($1,$2,$3,$4) RETURNING id,status`, args);
    await audit(db, null, 'portal.' + kind + '.cancelled', requestId, {
      subjectType: kind === 'appointment' ? 'appointment_request' : 'prescription_refill_request',
      metadata: { client_id: session.client_id },
    });
    return updated;
  });
}
