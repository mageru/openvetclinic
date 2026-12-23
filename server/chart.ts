import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { entryKinds, photoDataUrl, safetyKinds } from '../shared/clinical.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { auditPermissionDenied, CurrentUser, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { recentLabOrders } from './labs.js';
import { listRecalls } from './recalls.js';
import { patientFields } from './registry.js';
import { date, found, id, parse, required, text } from './validation.js';
import { listVaccinations } from './vaccines.js';

const kinds = Object.keys(entryKinds) as (keyof typeof entryKinds)[];
const entrySchema = z.object({
  kind: z.enum(kinds), title: required(160), detail: text(6000).default(''),
  venom_code: z.string().trim().regex(/^\d{1,20}$/).nullish(),
  image_data_url: z.string().max(350000).regex(photoDataUrl).nullish(),
  occurred_on: date, appointment_id: id.nullish(),
}).refine(e => Boolean(e.venom_code) === (e.kind === 'problem' || e.kind === 'diagnosis'),
  { message: 'Enter a VeNom code for a problem or diagnosis only.' })
  .refine(e => !e.image_data_url || e.kind === 'image', { message: 'Attach images to imaging records only.' });
const timelineKinds = ['visit', 'note', 'invoice', 'recall', 'attachment', ...kinds] as const;

const entries = `id,kind,title,detail,venom_code,occurred_on::text,appointment_id,resolved_at`;
const patientQuery = `SELECT p.*, c.name AS client FROM
  (SELECT ${patientFields}, photo_data_url FROM registry.patient WHERE tenant_id=$1 AND id=$3) p
  JOIN registry.client c ON c.tenant_id=$1 AND c.id=p.client_id
  JOIN identity.location l ON l.tenant_id=$1 AND l.id=$2`;
const weights = `SELECT n.weight_kg,
    (COALESCE(n.weight_recorded_at,a.starts_at) AT TIME ZONE l.time_zone)::date::text AS date, v.appointment_id
  FROM clinical.visit v
  JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(v.tenant_id,v.location_id,v.id)
  JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
  WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.patient_id=$3 AND n.weight_kg IS NOT NULL
  ORDER BY COALESCE(n.weight_recorded_at,a.starts_at) DESC,a.id DESC`;

@Controller('patients/:patientId')
export class PatientChartController {
  @RequirePermission('clients.read')
  @Get('identity')
  async identity(@CurrentUser() user: AuthUser, @Param('patientId') raw: string, @Req() req: AuthedRequest) {
    if (user.role === 'accounting' && !patientRegistryPermissions.some(permission => user.permissions.includes(permission))) {
      await auditPermissionDenied(user, patientRegistryPermissions, req.method, req.path);
      throw new ForbiddenException('Your current permissions do not include access to patient records.');
    }
    const patientId = parse(id, raw);
    const args = [...scope, patientId];
    return transaction(async db => {
      const patient = found((await db.query(patientQuery, args)).rows[0], 'Patient');
      const weight = await db.query(weights + ' LIMIT 1', args);
      const safety = await db.query(`SELECT id,kind,title FROM clinical.chart_entry
        WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND kind=ANY($4::text[]) AND resolved_at IS NULL
        ORDER BY kind,occurred_on DESC,created_at DESC,id`, [...args, safetyKinds]);
      await audit(db, user.id, 'chart.identity.viewed', patientId);
      const { insurer: _insurer, insurance_policy: _policy, ...identity } = patient;
      return { ...identity, latest_weight: weight.rows[0] ?? null, safety: safety.rows };
    });
  }

  @RequirePermission('clinical.read')
  @Get('chart')
  async chart(@CurrentUser() user: AuthUser, @Param('patientId') raw: string) {
    const patientId = parse(id, raw);
    const args = [...scope, patientId];
    return transaction(async db => {
      const patient = found((await db.query(patientQuery, args)).rows[0], 'Patient');
      const visits = (await db.query(`SELECT a.id AS appointment_id, a.reason, a.starts_at FROM clinical.visit v
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.patient_id=$3 ORDER BY a.starts_at DESC`, args)).rows;
      const reminders = (await db.query(`SELECT r.id,r.channel,r.scheduled_at,a.starts_at,a.reason FROM scheduling.reminder r
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
        WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.patient_id=$3 AND r.status IN ('queued','sending')
        ORDER BY r.scheduled_at,r.id`, args)).rows;
      const summary = (await db.query(`SELECT ${entries} FROM clinical.chart_entry
        WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3
          AND ((resolved_at IS NULL AND kind=ANY($4::text[])) OR id IN (
            SELECT id FROM clinical.chart_entry WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND kind='lab'
            ORDER BY occurred_on DESC,created_at DESC,id LIMIT 3))
        ORDER BY occurred_on DESC,created_at DESC,id`, [...args, safetyKinds])).rows;
      const history = (await db.query(weights, args)).rows;
      const vaccinations = await listVaccinations(db, patientId);
      const recalls = await listRecalls(db, { patient_id: patientId, status: 'open' });
      const recent_labs = await recentLabOrders(db, patientId);
      const { rows: insurance_policies } = await db.query<{ id: string; insurer: string; policy_number: string }>(`
        SELECT id,insurer,policy_number FROM billing.insurance_policy
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY insurer,policy_number,id`, args);
      await audit(db, user.id, 'chart.viewed', patientId);
      const { photo_data_url: _photo, ...demographics } = patient;
      return { patient: demographics, visits, reminders, entries: summary, weights: history, vaccinations, recalls, recent_labs, insurance_policies };
    });
  }

  @RequirePermission('clinical.read')
  @Get('chart/images/:entryId')
  async image(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('entryId') rawEntry: string) {
    const patientId = parse(id, rawPatient);
    const entryId = parse(id, rawEntry);
    return transaction(async db => {
      const row = found((await db.query(`SELECT image_data_url FROM clinical.chart_entry
        WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4 AND kind='image'`,
      [...scope, patientId, entryId])).rows[0], 'Imaging record');
      await audit(db, user.id, 'chart.image.viewed', entryId);
      return row;
    });
  }

  @RequirePermission('clinical.read')
  @Get('chart/timeline')
  async timeline(@CurrentUser() user: AuthUser, @Param('patientId') raw: string, @Query('kind') rawKind?: string) {
    const kind = parse(z.enum(timelineKinds).optional(), rawKind);
    const patientId = parse(id, raw);
    const args = [...scope, patientId];
    const billing = user.permissions.includes('billing.read');
    return transaction(async db => {
      found((await db.query('SELECT id FROM registry.patient WHERE tenant_id=$1 AND id=$2', [args[0], patientId])).rows[0], 'Patient');
      const { rows } = await db.query(`
      WITH encounters AS (
        SELECT v.id, a.id AS appointment_id, a.reason,
          (a.starts_at AT TIME ZONE l.time_zone)::date AS occurred_on, a.starts_at
        FROM clinical.visit v
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
        WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.patient_id=$3
      ), timeline AS (
        SELECT id, kind, title, detail, venom_code, occurred_on, appointment_id, resolved_at, created_at
        FROM clinical.chart_entry WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3
        UNION ALL SELECT id,'vaccine',vaccine_name,CASE WHEN signed_at IS NULL THEN 'Unsigned vaccination' ELSE 'Signed vaccination' END,
          NULL,administered_on,appointment_id,NULL,created_at
          FROM clinical.vaccination WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3
        UNION ALL SELECT r.id,'prescription',r.drug,'Issued prescription',NULL,
          (r.created_at AT TIME ZONE l.time_zone)::date,NULL,NULL,r.created_at FROM clinical.prescription r
          JOIN identity.location l ON (l.tenant_id,l.id)=(r.tenant_id,r.location_id)
          WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.patient_id=$3
        UNION ALL SELECT id,'recall',title,'Preventive care due',NULL,due_on,NULL,NULL,created_at
          FROM scheduling.patient_recall WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND status='open'
        UNION ALL SELECT id,'visit',reason,'',NULL,occurred_on,appointment_id,NULL,starts_at FROM encounters
        UNION ALL SELECT o.id,'lab',o.panel_name,concat(o.provider_name,' · ',replace(o.status,'_',' ')),NULL,
          (COALESCE(o.resulted_at,o.ordered_at) AT TIME ZONE l.time_zone)::date,o.appointment_id,NULL,COALESCE(o.resulted_at,o.ordered_at)
          FROM clinical.lab_order o JOIN identity.location l ON (l.tenant_id,l.id)=(o.tenant_id,o.location_id)
          WHERE o.tenant_id=$1 AND o.location_id=$2 AND o.patient_id=$3
        UNION ALL SELECT a.id,'attachment',a.title,a.notes,NULL,(a.created_at AT TIME ZONE l.time_zone)::date,
          a.appointment_id,NULL,a.created_at
          FROM clinical.attachment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
          WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.patient_id=$3
        UNION ALL SELECT f.id,'communication','Lab client follow-up: ' || o.panel_name,
          concat(replace(f.channel,'_',' '),' · ',s.name,' — ',f.summary),NULL,
          (f.logged_at AT TIME ZONE l.time_zone)::date,o.appointment_id,NULL,f.logged_at
          FROM clinical.lab_followup f
          JOIN clinical.lab_order o ON (o.tenant_id,o.location_id,o.id)=(f.tenant_id,f.location_id,f.order_id)
          JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(f.tenant_id,f.location_id,f.staff_id)
          JOIN identity.location l ON (l.tenant_id,l.id)=(f.tenant_id,f.location_id)
          WHERE o.tenant_id=$1 AND o.location_id=$2 AND o.patient_id=$3 AND f.communication_id IS NULL
        UNION ALL SELECT e.id,'note',CASE WHEN n.signed_at IS NULL THEN 'SOAP draft' ELSE 'Signed SOAP note' END,
          '',NULL,e.occurred_on,e.appointment_id,NULL,n.updated_at FROM encounters e
          JOIN clinical.note n ON n.tenant_id=$1 AND n.location_id=$2 AND n.visit_id=e.id
        UNION ALL SELECT c.id,'communication',COALESCE(NULLIF(c.subject,''),replace(c.channel,'_',' ')),
          CASE WHEN c.delivery_status='failed' THEN concat('Delivery failed · ',c.body) ELSE c.body END,NULL,
          (c.occurred_at AT TIME ZONE l.time_zone)::date,c.appointment_id,NULL,c.occurred_at
          FROM clinical.patient_communications c JOIN identity.location l ON (l.tenant_id,l.id)=(c.tenant_id,c.location_id)
          WHERE (c.tenant_id,c.location_id,c.patient_id)=($1,$2,$3)
        UNION ALL SELECT f.id,'note',f.title,f.summary,NULL,
          (f.submitted_at AT TIME ZONE l.time_zone)::date,CASE WHEN f.visit_id IS NOT NULL THEN f.appointment_id END,NULL,f.submitted_at
          FROM clinical.intake_form_requests f JOIN identity.location l ON (l.tenant_id,l.id)=(f.tenant_id,f.location_id)
          WHERE (f.tenant_id,f.location_id,f.patient_id)=($1,$2,$3) AND f.status='submitted'
        ${billing ? `UNION ALL SELECT i.id,'invoice','Invoice #' || i.invoice_number,'',NULL,
          (i.posted_at AT TIME ZONE l.time_zone)::date,e.appointment_id,NULL,i.posted_at FROM encounters e
          JOIN billing.invoice i ON i.tenant_id=$1 AND i.location_id=$2 AND i.visit_id=e.id
          JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)` : ''}
        UNION ALL SELECT r.id,'communication',CASE
          WHEN r.status='failed' THEN 'SMS delivery failed'
          WHEN r.channel='email' THEN 'Email reminder sent' ELSE 'SMS reminder sent' END,
          a.reason,NULL,(r.sent_at AT TIME ZONE l.time_zone)::date,a.id,NULL,r.sent_at
          FROM scheduling.reminder r JOIN scheduling.appointment a
            ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
          JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
          WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.patient_id=$3
            AND r.status IN ('sent','delivered','failed') AND r.sent_at IS NOT NULL
      )
      SELECT ${entries} FROM timeline WHERE ($4::text IS NULL OR kind=$4)
      ORDER BY occurred_on DESC,created_at DESC,id`, [...args, kind ?? null]);
      await audit(db, user.id, 'chart.timeline.viewed', patientId);
      return rows;
    });
  }

  @RequirePermission('clinical.write')
  @Post('chart/entries')
  async create(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    const patientId = parse(id, rawPatient);
    const entry = parse(entrySchema, raw);
    if (['prescription', 'diagnosis'].includes(entry.kind) && !user.permissions.includes('clinical.sign')) {
      await auditPermissionDenied(user, 'clinical.sign', req.method, req.path);
      throw new ForbiddenException('You do not have permission to record prescriptions and diagnoses.');
    }
    return transaction(async db => {
      const args = [...scope, patientId];
      found((await db.query('SELECT id FROM registry.patient WHERE tenant_id=$1 AND id=$2'
        + (entry.kind === 'allergy' ? ' FOR UPDATE' : ''), [args[0], patientId])).rows[0], 'Patient');
      if (entry.appointment_id) {
        found((await db.query(`SELECT id FROM clinical.visit
          WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND appointment_id=$4`, [...args, entry.appointment_id])).rows[0], 'Patient visit');
      }
      const { rows: [row] } = await db.query(`INSERT INTO clinical.chart_entry
        (tenant_id,location_id,patient_id,kind,title,detail,venom_code,occurred_on,appointment_id,author_id,image_data_url)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${entries}`, [
        ...args, entry.kind, entry.title, entry.detail, entry.venom_code, entry.occurred_on, entry.appointment_id, user.id, entry.image_data_url,
      ]);
      await audit(db, user.id, 'chart.entry.created', row.id);
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Patch('chart/entries/:entryId/resolve')
  resolve(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('entryId') rawEntry: string) {
    return transaction(async db => {
      const row = found((await db.query(`UPDATE clinical.chart_entry SET resolved_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4 AND kind=ANY($5::text[]) AND resolved_at IS NULL
        RETURNING ${entries}`, [...scope, parse(id, rawPatient), parse(id, rawEntry), safetyKinds])).rows[0], 'Active chart entry');
      await audit(db, user.id, 'chart.entry.resolved', row.id);
      return row;
    });
  }
}
