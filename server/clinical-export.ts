import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query, Res, ServiceUnavailableException, StreamableFile } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { entryKinds, type EntryKind } from '../shared/clinical.js';
import { publicMessageOrigin } from './appointment-message-links.js';
import { CurrentUser, hashToken, Public, RequirePermission, type AuthUser } from './auth.js';
import { recordCommunication } from './communications.js';
import { audit, pool, scope, transaction } from './db.js';
import { escapeHtml } from './message-presentation.js';
import { clinicalPdf } from './pdf.js';
import { clinicalEmailProvider } from './reminder-providers.js';
import { date, found, id, parse, text } from './validation.js';

const range = z.object({ from: date.optional(), to: date.optional() })
  .refine(r => !r.from || !r.to || r.from <= r.to, 'The start date must be on or before the end date.');

type Detail = { date: string; title: string; fields: Record<string, unknown> };
const fieldLabels: Record<string, string> = {
  SOAP: 'SOAP', weight_kg: 'Weight (kg)', venom: 'VeNom code', signed_at: 'Signed at (UTC)', recorded_at: 'Recorded at (UTC)',
  alerts: 'Patient alerts',
};
function detailLines(fields: Record<string, unknown>): string[] {
  return Object.entries(fields).flatMap(([key, value]) => {
    const label = fieldLabels[key] ?? key.replaceAll('_', ' ').replace(/^./, initial => initial.toUpperCase());
    if (value === null || value === '' || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap(item => [label + ':', ...detailLines(item)]);
    if (typeof value === 'object') return Object.keys(value).length ? [label + ':', ...detailLines(value as Record<string, unknown>)] : [];
    return (label + ': ' + String(value)).split(/\r?\n/);
  });
}

async function clinicalRecord(db: PoolClient, patientId: string, from: string | null, to: string | null) {
      const patient = found((await db.query(`SELECT p.name,p.species,p.breed,p.sex,p.birth_date::text,p.microchip,p.alerts,
        t.name AS clinic,l.time_zone FROM registry.patient p JOIN identity.tenant t ON t.id=p.tenant_id
        JOIN identity.location l ON (l.tenant_id,l.id)=(p.tenant_id,$2) WHERE (p.tenant_id,p.id)=($1,$3)`,
      [...scope, patientId])).rows[0], 'Patient');
      const { rows } = await db.query<Detail>(`
        WITH encounters AS (
          SELECT v.tenant_id,v.location_id,v.id,a.reason,(a.starts_at AT TIME ZONE $6)::date AS day
          FROM clinical.visit v JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
          WHERE (v.tenant_id,v.location_id,v.patient_id)=($1,$2,$3)
        ), records AS (
          SELECT e.day,'Visit: ' || e.reason AS title,e.id,
            CASE WHEN n.signed_at IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
              'SOAP',jsonb_build_object('subjective',n.subjective,'objective',n.objective,'assessment',n.assessment,'plan',n.plan,
                'weight_kg',n.weight_kg,'vitals',n.vitals,'exam',n.exam,'signed_by',n.signer_name,'signed_at',n.signed_at),
              'addendum',(SELECT jsonb_agg(jsonb_build_object('author',x.author_name,'body',x.body,'signed_at',x.signed_at) ORDER BY x.signed_at,x.id)
                FROM clinical.note_addendum x WHERE (x.tenant_id,x.location_id,x.visit_id)=(e.tenant_id,e.location_id,e.id))) END AS fields
          FROM encounters e LEFT JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(e.tenant_id,e.location_id,e.id)
          UNION ALL SELECT e.day,'Signed consent: ' || f.title,f.id,
            jsonb_build_object('body',f.body,'signed_by',f.signer_name,'capacity',f.signer_capacity,'signed_at',f.signed_at)
          FROM encounters e JOIN clinical.consent_form f ON (f.tenant_id,f.location_id,f.visit_id)=(e.tenant_id,e.location_id,e.id)
          WHERE f.signed_at IS NOT NULL
          UNION ALL SELECT e.day,'Discharge: ' || d.title,d.id,jsonb_build_object('body',d.body)
          FROM encounters e JOIN clinical.discharge_instruction d ON (d.tenant_id,d.location_id,d.visit_id)=(e.tenant_id,e.location_id,e.id)
          UNION ALL SELECT administered_on,'Vaccination: ' || vaccine_name,id,
            jsonb_build_object('antigen',antigen,'manufacturer',manufacturer,'lot_number',lot_number,'expiration_date',expiration_date,
              'dose',dose,'route',route,'site',site,'due_on',due_on,'rabies_tag',rabies_tag,'notes',notes,'signed_at',signed_at)
          FROM clinical.vaccination WHERE (tenant_id,location_id,patient_id)=($1,$2,$3)
          UNION ALL SELECT (created_at AT TIME ZONE $6)::date,'Prescription: ' || drug,id,
            jsonb_build_object('ingredients',ingredients,'strength',trim_scale(strength)::text || ' ' || strength_unit,
              'dose',trim_scale(dose)::text || ' ' || dose_unit,'route',route,'frequency',frequency,
              'duration',duration_days::text || CASE WHEN duration_days=1 THEN ' day' ELSE ' days' END,
              'quantity',trim_scale(quantity)::text || ' ' || quantity_unit,'refills',refills,'prescriber',prescriber_name)
          FROM clinical.prescription WHERE (tenant_id,location_id,patient_id)=($1,$2,$3)
          UNION ALL SELECT COALESCE(r.latest_day,(o.ordered_at AT TIME ZONE $6)::date),'Lab order: ' || o.panel_name,o.id,
            jsonb_build_object('panel_code',o.panel_code,'destination',o.destination_type,'provider',o.provider_name,
              'accession_number',o.accession_number,'specimen',o.specimen,'status',o.status,'notes',o.notes,
              'ordered_at',o.ordered_at,'collected_at',o.collected_at,'resulted_at',o.resulted_at,'reviewed_at',o.reviewed_at,
              'review_notes',o.review_notes,'results',COALESCE(r.results,'[]'::jsonb))
          FROM clinical.lab_order o
          CROSS JOIN LATERAL (
            SELECT max(d.day) AS latest_day,
              jsonb_agg(jsonb_build_object('analyte_code',x.analyte_code,'analyte',x.analyte_name,
              'value_numeric',x.value_numeric,'value_text',x.value_text,'unit',x.unit,'ref_low',x.ref_low,
              'ref_high',x.ref_high,'ref_text',x.ref_text,'flag',x.flag,'observed_at',x.observed_at)
              ORDER BY x.observed_at,x.id) AS results
            FROM clinical.lab_result x
            CROSS JOIN LATERAL (SELECT (x.observed_at AT TIME ZONE $6)::date AS day) d
            WHERE (x.tenant_id,x.location_id,x.order_id)=(o.tenant_id,o.location_id,o.id)
              AND ($4::date IS NULL OR d.day >= $4) AND ($5::date IS NULL OR d.day <= $5)
          ) r WHERE (o.tenant_id,o.location_id,o.patient_id)=($1,$2,$3)
            AND (r.latest_day IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM clinical.lab_result x WHERE (x.tenant_id,x.location_id,x.order_id)=(o.tenant_id,o.location_id,o.id)
            ))
          UNION ALL SELECT occurred_on,title,id,
            jsonb_build_object('category',kind,'detail',detail,'venom',venom_code,'resolved_at',resolved_at)
          FROM clinical.chart_entry WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND kind <> 'communication'
        ) SELECT day::text AS date,title,fields FROM records
          WHERE ($4::date IS NULL OR day >= $4) AND ($5::date IS NULL OR day <= $5)
          ORDER BY day DESC,title,id`, [...scope, patientId, from, to, patient.time_zone]);
      return { version: 1, generated_at: new Date().toISOString(), range: { from, to }, patient, records: rows };
}

function recordPdf(record: Awaited<ReturnType<typeof clinicalRecord>>) {
    const { from, to } = record.range;
    const { clinic, time_zone, ...identity } = record.patient;
    const lines = [clinic, ...detailLines(identity), 'Visit dates use ' + time_zone,
      'Date range: ' + (from ?? 'Start') + ' through ' + (to ?? 'Present'), 'Exported (UTC): ' + record.generated_at, '',
      ...(record.records.length ? record.records.flatMap(entry => [
        entry.date + ' - ' + entry.title,
        ...detailLines({ ...entry.fields, category: entryKinds[entry.fields.category as EntryKind] }), '',
      ]) : ['No clinical records in this date range.'])];
    return clinicalPdf('Clinical record export', lines);
  }

const shareInput = range.safeExtend({
  recipient_email: z.string().trim().max(254).pipe(z.email()),
  recipient_name: text(160).default(''),
  recipient_type: z.enum(['owner', 'clinic', 'other']).default('other'),
  message: text(2000).default(''),
  attachment_ids: z.array(id).max(100).default([]).transform(ids => [...new Set(ids.map(value => value.toLowerCase()))]),
  expires_in_days: z.number().int().min(1).max(30).default(7),
});
const sharePath = '/api/v1/shared-records';
const shareFields = `id,patient_id,recipient_email,recipient_name,recipient_type,message,date_from::text,date_to::text,
  expires_at,status,sent_at,created_by,created_by_name,created_at,revoked_at,revoked_by,access_count,last_accessed_at`;
type Share = { id: string; patient_id: string; expires_at: Date; message: string; date_from: string | null; date_to: string | null };

function shareSignature(token: string, share: Share) {
  return createHmac('sha256', Buffer.from(process.env.APPOINTMENT_MESSAGE_KEY || token))
    .update(JSON.stringify(['record-share', token, share.id, share.expires_at.toISOString()])).digest('base64url');
}

async function patientContact(db: PoolClient, patientId: string, lock = false) {
  return found((await db.query<{ client_id: string; clinic: string; patient: string }>(`SELECT p.client_id,p.name AS patient,t.name AS clinic
    FROM registry.patient p JOIN identity.tenant t ON t.id=p.tenant_id WHERE (p.tenant_id,p.id)=($1,$2)
    ${lock ? 'FOR SHARE OF p' : ''}`, [scope[0], patientId])).rows[0], 'Patient');
}

async function shareDeliveryContact(db: PoolClient, shareId: string) {
  return (await db.query<{ patient_id: string; client_id: string; recipient_email: string }>(`
    SELECT s.patient_id,p.client_id,s.recipient_email FROM clinical.record_share s
    JOIN registry.patient p ON (p.tenant_id,p.id)=(s.tenant_id,s.patient_id)
    WHERE (s.tenant_id,s.location_id,s.id)=($1,$2,$3)`, [...scope, shareId])).rows[0]!;
}

@Controller('patients/:patientId/record-export')
@RequirePermission('clinical.read', 'clinical.export')
export class ClinicalExportController {
  @Get('shares')
  listShares(@Param('patientId') rawPatient: string) {
    const patientId = parse(id, rawPatient);
    return transaction(async db => {
      await patientContact(db, patientId);
      return (await db.query(`SELECT ${shareFields} FROM clinical.record_share
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY created_at DESC,id LIMIT 50`, [...scope, patientId])).rows;
    });
  }

  @Post('share')
  async share(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const input = parse(shareInput, raw);
    const send = clinicalEmailProvider(process.env);
    const origin = publicMessageOrigin();
    if (send && !origin) throw new ServiceUnavailableException('Configure a public message origin to email clinical record links.');
    const token = randomBytes(32).toString('base64url');
    const { share, patient } = await transaction(async db => {
      const patient = await patientContact(db, patientId, true);
      const attachments = await db.query(`SELECT id FROM clinical.attachment
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) AND id=ANY($4::uuid[]) FOR KEY SHARE`, [...scope, patientId, input.attachment_ids]);
      if (attachments.rowCount !== input.attachment_ids.length) throw new BadRequestException('Choose only attachments belonging to this patient.');
      const summary = await recordPdf(await clinicalRecord(db, patientId, input.from ?? null, input.to ?? null));
      const { rows: [share] } = await db.query<Share>(`INSERT INTO clinical.record_share
        (tenant_id,location_id,patient_id,recipient_email,recipient_name,recipient_type,message,date_from,date_to,token_hash,expires_at,status,created_by,created_by_name,summary_pdf)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+$11::int*interval '1 day',$12,$13,$14,$15)
        RETURNING ${shareFields}`, [...scope, patientId, input.recipient_email, input.recipient_name, input.recipient_type,
        input.message, input.from, input.to, hashToken(token), input.expires_in_days, send ? 'pending' : 'link_only', user.id, user.name, summary]);
      await db.query(`INSERT INTO clinical.record_share_attachment (tenant_id,location_id,share_id,attachment_id)
        SELECT $1,$2,$3,unnest($4::uuid[])`, [...scope, share.id, input.attachment_ids]);
      await audit(db, user.id, 'clinical_record.shared', share.id, { subjectType: 'record_share', metadata: {
        patient_id: patientId, recipient_type: input.recipient_type, from: input.from, to: input.to, attachment_count: input.attachment_ids.length,
      } });
      return { share, patient };
    });
    const share_url = (origin ?? '') + sharePath + '/' + token + '.' + shareSignature(token, share);
    const subject = 'Clinical record shared by ' + patient.clinic;
    let status = 'link_only';
    if (send) {
      try {
        await send({ to: input.recipient_email, clinic: patient.clinic, subject,
          text: `The clinic has shared a clinical record with you. Open this link before ${share.expires_at.toISOString()}:\n\n${share_url}\n\nPlease do not forward this link.` });
        status = 'sent';
      } catch {
        status = 'unconfirmed';
      }
    }
    await pool.query(`UPDATE clinical.record_share SET status=$4,sent_at=CASE WHEN $4='sent' THEN now() END
      WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, share.id, status]);
    for (;;) {
      const completed = await transaction(async db => {
        const before = await shareDeliveryContact(db, share.id);
        await db.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR SHARE', [scope[0], before.client_id]);
        await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR SHARE', [scope[0], before.patient_id]);
        const contact = await shareDeliveryContact(db, share.id);
        if (contact.patient_id !== before.patient_id || contact.client_id !== before.client_id) return;
        await recordCommunication(db, user.id, {
          patient_id: contact.patient_id, client_id: contact.client_id, channel: 'email', direction: 'outbound', category: 'record_share',
          subject, body: status === 'link_only' ? 'Clinical record link created for manual sharing (no email sent).' :
            'Shared a date-filtered clinical record via an expiring link, with ' + input.attachment_ids.length + ' selected attachment(s).',
          contact_value: contact.recipient_email || null, delivery_status: status === 'unconfirmed' ? 'failed' : status === 'sent' ? 'sent' : 'logged',
          delivery_error: status === 'unconfirmed' && contact.recipient_email ? 'Email delivery could not be confirmed.' : undefined,
        });
        return (await db.query(`SELECT ${shareFields} FROM clinical.record_share
          WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, share.id])).rows[0];
      });
      if (completed) return { ...completed, share_url, email_sent: status === 'sent' };
    }
  }

  @Post('shares/:shareId/revoke')
  @HttpCode(200)
  revoke(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('shareId') rawShare: string) {
    const patientId = parse(id, rawPatient), shareId = parse(id, rawShare);
    return transaction(async db => {
      const updated = found((await db.query(`UPDATE clinical.record_share SET revoked_at=now(),revoked_by=$5
        WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4) AND revoked_at IS NULL AND expires_at > clock_timestamp()
        RETURNING ${shareFields}`, [...scope, patientId, shareId, user.id])).rows[0], 'Active share');
      await audit(db, user.id, 'clinical_record.share_revoked', shareId, { subjectType: 'record_share', metadata: { patient_id: patientId } });
      return updated;
    });
  }

  @Get(':format')
  async download(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('format') rawFormat: string,
    @Query() rawRange: unknown, @Res() res: Response) {
    const patientId = parse(id, rawPatient);
    const format = parse(z.enum(['pdf', 'json']), rawFormat);
    const { from = null, to = null } = parse(range, rawRange);
    const record = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const record = await clinicalRecord(db, patientId, from, to);
      await audit(db, user.id, 'clinical_record.exported', patientId, { subjectType: 'patient', metadata: { format, from, to } });
      return record;
    });
    if (format === 'json') {
      res.attachment('clinical-record.json').json(record);
      return;
    }
    res.attachment('clinical-record.pdf').type('application/pdf').send(await recordPdf(record));
  }
}

async function activeShare(db: PoolClient, raw: string, countAccess = false) {
  const [token, signature] = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(raw) ? raw.split('.') : [];
  if (!token || !signature) throw new NotFoundException('Share not found.');
  const share = (await db.query<Share>(`SELECT id,patient_id,expires_at,message,date_from::text,date_to::text FROM clinical.record_share
    WHERE (tenant_id,location_id,token_hash)=($1,$2,$3) AND revoked_at IS NULL AND expires_at > clock_timestamp()
    ${countAccess ? 'FOR NO KEY UPDATE' : 'FOR SHARE'}`, [...scope, hashToken(token)])).rows[0];
  if (!share || !timingSafeEqual(Buffer.from(signature), Buffer.from(shareSignature(token, share)))) throw new NotFoundException('Share not found.');
  return share;
}

function privateShareHeaders(res: Response) {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; sandbox allow-downloads");
}

@Controller('shared-records')
@Public()
export class SharedRecordController {
  @Get(':token')
  async page(@Param('token') rawToken: string, @Res() res: Response) {
    privateShareHeaders(res);
    const { share, patient, files } = await transaction(async db => {
      const share = await activeShare(db, rawToken, true);
      const patient = await patientContact(db, share.patient_id);
      const { rows: files } = await db.query<{ id: string; title: string }>(`SELECT a.id,a.title FROM clinical.record_share_attachment sa
        JOIN clinical.attachment a ON (a.tenant_id,a.location_id,a.id)=(sa.tenant_id,sa.location_id,sa.attachment_id)
        WHERE (sa.tenant_id,sa.location_id,sa.share_id,a.patient_id)=($1,$2,$3,$4) ORDER BY a.title,a.id`, [...scope, share.id, share.patient_id]);
      await db.query(`UPDATE clinical.record_share SET access_count=access_count+1,last_accessed_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, share.id]);
      return { share, patient, files };
    });
    const path = sharePath + '/' + rawToken;
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Shared clinical record</title><style>body{margin:0;padding:2rem 1rem;background:#f1f5f9;color:#142433;font:1rem/1.6 system-ui,sans-serif}
      main{max-width:38rem;margin:auto;background:white;padding:clamp(1rem,5vw,3rem);border-radius:1rem}h1{line-height:1.15}a{color:#075e59}p{white-space:pre-wrap}</style>
      <main><header>${escapeHtml(patient.clinic)}</header><h1>Clinical record for ${escapeHtml(patient.patient)}</h1>
      <p>Date range: ${share.date_from ?? 'Start'} through ${share.date_to ?? 'Present'}</p>
      ${share.message ? '<p>' + escapeHtml(share.message) + '</p>' : ''}
      <h2>Downloads</h2><ul><li><a href="${path}/summary.pdf">Clinical record summary (PDF)</a></li>
      ${files.map(file => `<li><a href="${path}/attachments/${file.id}">${escapeHtml(file.title)}</a></li>`).join('')}</ul>
      <p>This link expires ${share.expires_at.toISOString().slice(0, 10)} at ${share.expires_at.toISOString().slice(11, 16)} UTC. Please do not forward it.</p></main></html>`);
  }

  @Get(':token/summary.pdf')
  async summary(@Param('token') rawToken: string, @Res({ passthrough: true }) res: Response) {
    privateShareHeaders(res);
    const pdf = await transaction(async db => {
      const share = await activeShare(db, rawToken);
      const { rows: [snapshot] } = await db.query<{ summary_pdf: Buffer }>(
        'SELECT summary_pdf FROM clinical.record_share WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, share.id]);
      return snapshot!.summary_pdf;
    });
    return new StreamableFile(pdf, { type: 'application/pdf', disposition: 'attachment; filename="clinical-record.pdf"' });
  }

  @Get(':token/attachments/:attachmentId')
  async attachment(@Param('token') rawToken: string, @Param('attachmentId') rawId: string, @Res({ passthrough: true }) res: Response) {
    privateShareHeaders(res);
    if (!id.safeParse(rawId).success) throw new NotFoundException('Attachment not found.');
    const file = await transaction(async db => {
      const share = await activeShare(db, rawToken);
      return found((await db.query<{ file_name: string; mime_type: string; content_base64: string }>(`
        SELECT a.file_name,a.mime_type,a.content_base64 FROM clinical.record_share_attachment sa
        JOIN clinical.attachment a ON (a.tenant_id,a.location_id,a.id)=(sa.tenant_id,sa.location_id,sa.attachment_id)
        WHERE (sa.tenant_id,sa.location_id,sa.share_id,a.patient_id,a.id)=($1,$2,$3,$4,$5)`, [...scope, share.id, share.patient_id, rawId])).rows[0], 'Attachment');
    });
    res.attachment(file.file_name);
    return new StreamableFile(Buffer.from(file.content_base64, 'base64'), { type: file.mime_type });
  }
}
