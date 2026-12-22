import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { photoDataUrl } from '../shared/clinical.js';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { date, found, id, parse, required, text } from './validation.js';

const client = z.object({
  name: required(100), phone: text(40).default(''), email: z.union([z.email().max(254), z.literal('')]).default(''),
  reminder_email: z.boolean().optional(), reminder_sms: z.boolean().optional(),
}).superRefine((value, context) => {
  if (value.reminder_email && !value.email) context.addIssue({ code: 'custom', message: 'Enter an email address to enable email reminders.' });
  if (value.reminder_sms && !/^[+][1-9][0-9]{7,14}$/.test(value.phone)) {
    context.addIssue({ code: 'custom', message: 'Enter the SMS number in international format, e.g. +13125550100.' });
  }
});
const patient = z.object({
  name: required(100), species: required(50), breed: text(80).default(''), sex: text(30).default('Unknown'),
  birth_date: date.nullish(), microchip: text(50).default(''), alerts: text(500).default(''), deceased: z.boolean().optional(),
  reproductive_status: z.enum(['Unknown', 'Intact', 'Spayed', 'Neutered']).optional(),
  estimated_age_months: z.number().int().min(0).max(2400).nullish(),
  markings: text(160).optional(), rabies_tag: text(50).optional(),
  insurer: text(120).optional(), insurance_policy: text(100).optional(),
  photo_data_url: z.string().max(350000).regex(photoDataUrl).nullish(),
}).refine(p => !p.birth_date || p.estimated_age_months == null, { message: 'Enter a birth date or an estimated age, not both.' });
const clientFields = 'id, name, email, phone, reminder_email, reminder_sms';
const patientDemographics = `id, client_id, name, species, breed, sex, birth_date::text, microchip, alerts, deceased,
  reproductive_status, estimated_age_months, estimated_age_on::text, markings, rabies_tag`;
export const patientFields = patientDemographics + ', insurer, insurance_policy';

@Controller('clients')
export class RegistryController {
  @RequirePermission('clients.read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('q') raw?: string) {
    const query = parse(text(100).default(''), raw);
    const pattern = '%' + query.replace(/[\\%_]/g, '\\$&') + '%';
    const digits = query.replace(/\D/g, '');
    const phone = /^[\d()+ .-]+$/.test(query) ? digits : '';
    if (user.role === 'accounting' && !patientRegistryPermissions.some(permission => user.permissions.includes(permission))) {
      return (await pool.query(`SELECT id, name, email, phone, '[]'::json AS patients
        FROM registry.client WHERE tenant_id=$1 AND (
          name ILIKE $2 OR email ILIKE $2 OR ($3 <> '' AND phone_digits LIKE '%' || $3 || '%'))
        ORDER BY name, id LIMIT 100`, [tenant, pattern, phone])).rows;
    }
    return (await pool.query(`
      SELECT c.id, c.name, c.email, c.phone, c.reminder_email, c.reminder_sms,
        COALESCE((SELECT json_agg(p ORDER BY p.name, p.id) FROM
          (SELECT ${user.role === 'kennel' ? patientDemographics : patientFields}
           FROM registry.patient WHERE tenant_id=c.tenant_id AND client_id=c.id) p), '[]') AS patients
      FROM registry.client c WHERE c.tenant_id=$1 AND (
        c.name ILIKE $2 OR c.email ILIKE $2 OR ($3 <> '' AND c.phone_digits LIKE '%' || $3 || '%')
        OR EXISTS (SELECT FROM registry.patient p WHERE p.tenant_id=c.tenant_id AND p.client_id=c.id
          AND (p.name ILIKE $2 OR p.microchip ILIKE $2)))
      ORDER BY c.name, c.id LIMIT 100`, [tenant, pattern, phone])).rows;
  }

  @RequirePermission('clients.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { name, email, phone, reminder_email, reminder_sms } = parse(client, raw);
    return transaction(async (db) => {
      const { rows: [row] } = await db.query(`INSERT INTO registry.client
        (tenant_id,name,email,phone,reminder_email,reminder_sms,reminder_email_changed_at,reminder_sms_changed_at)
        VALUES ($1,$2,$3,$4,COALESCE($5,false),COALESCE($6,false),
          CASE WHEN $5 IS NOT NULL THEN now() END, CASE WHEN $6 IS NOT NULL THEN now() END)
        RETURNING ${clientFields}`, [tenant, name, email, phone, reminder_email, reminder_sms]);
      await audit(db, user.id, 'client.created', row.id);
      if (reminder_email !== undefined) await audit(db, user.id, consentAction('email', reminder_email), row.id);
      if (reminder_sms !== undefined) await audit(db, user.id, consentAction('sms', reminder_sms), row.id);
      return row;
    });
  }

  @RequirePermission('clients.write')
  @Put(':clientId')
  update(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const { name, email, phone, reminder_email, reminder_sms } = parse(client, raw);
    return transaction(async (db) => {
      const { rows: [result] } = await db.query(`
        WITH next AS (SELECT id, COALESCE($6, reminder_email AND email=$4) AS email_ok,
          COALESCE($7, reminder_sms AND phone=$5) AS sms_ok,
          ($6 IS NOT NULL AND reminder_email_changed_at IS NULL) OR reminder_email<>COALESCE($6, reminder_email AND email=$4)
            OR (COALESCE($6,false) AND email<>$4) AS email_changed,
          ($7 IS NOT NULL AND reminder_sms_changed_at IS NULL) OR reminder_sms<>COALESCE($7, reminder_sms AND phone=$5)
            OR (COALESCE($7,false) AND phone<>$5) AS sms_changed
          FROM registry.client WHERE tenant_id=$1 AND id=$2 FOR UPDATE)
        UPDATE registry.client c SET name=$3,email=$4,phone=$5,reminder_email=next.email_ok,reminder_sms=next.sms_ok,
          reminder_email_changed_at=CASE WHEN next.email_changed THEN now() ELSE c.reminder_email_changed_at END,
          reminder_sms_changed_at=CASE WHEN next.sms_changed THEN now() ELSE c.reminder_sms_changed_at END
        FROM next WHERE c.tenant_id=$1 AND c.id=next.id
        RETURNING c.id,c.name,c.email,c.phone,c.reminder_email,c.reminder_sms,next.email_changed,next.sms_changed`,
      [tenant, parse(id, rawId), name, email, phone, reminder_email, reminder_sms]);
      const { email_changed, sms_changed, ...row } = found(result, 'Client');
      if (email_changed) await audit(db, user.id, consentAction('email', row.reminder_email), row.id);
      if (sms_changed) await audit(db, user.id, consentAction('sms', row.reminder_sms), row.id);
      if (!row.reminder_email || !row.reminder_sms) {
        await db.query(`UPDATE scheduling.reminder r SET status='suppressed', last_error='Client has not opted in'
          FROM scheduling.appointment a WHERE (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
            AND a.tenant_id=$1 AND a.client_id=$2 AND r.status IN ('queued','sending')
            AND ((r.channel='email' AND NOT $3) OR (r.channel='sms' AND NOT $4))`,
        [tenant, row.id, row.reminder_email, row.reminder_sms]);
      }
      await audit(db, user.id, 'client.updated', row.id);
      return row;
    });
  }

  @RequirePermission('clients.write')
  @Post(':clientId/patients')
  addPatient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    return this.writePatient(user.id, rawId, raw);
  }

  @RequirePermission('clients.write')
  @Put(':clientId/patients/:patientId')
  editPatient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Param('patientId') patientId: string, @Body() raw: unknown) {
    return this.writePatient(user.id, rawId, raw, parse(id, patientId));
  }

  private writePatient(actorId: string, rawId: string, raw: unknown, patientId?: string) {
    const p = parse(patient, raw);
    const values = [tenant, parse(id, rawId), p.name, p.species, p.breed, p.sex, p.birth_date, p.microchip, p.alerts, p.deceased,
      p.reproductive_status, p.estimated_age_months, p.markings, p.rabies_tag, p.insurer, p.insurance_policy, p.photo_data_url];
    return transaction(async (db) => {
      const { rows: [location] } = await db.query<{ today: string }>(
        'SELECT (now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location WHERE tenant_id=$1 AND id=$2', scope,
      );
      const { today } = found(location, 'Clinic location');
      if (p.birth_date && p.birth_date > today) throw new BadRequestException('Birth date must not be in the future.');
      const { rows: [result] } = patientId
        ? await db.query(`UPDATE registry.patient SET name=$3,species=$4,breed=$5,sex=$6,birth_date=$7::date,microchip=$8,alerts=$9,
              deceased=COALESCE($10,deceased),reproductive_status=COALESCE($11,reproductive_status),
              estimated_age_months=CASE WHEN $7 IS NOT NULL OR $18 THEN $12::integer ELSE estimated_age_months END,
              estimated_age_on=CASE WHEN $7 IS NOT NULL OR ($18 AND $12 IS NULL) THEN NULL
                WHEN $18 AND $12 IS DISTINCT FROM estimated_age_months THEN $21::date ELSE estimated_age_on END,
              markings=COALESCE($13,markings),rabies_tag=COALESCE($14,rabies_tag),insurer=COALESCE($15,insurer),
              insurance_policy=COALESCE($16,insurance_policy),photo_data_url=CASE WHEN $19 THEN $17 ELSE photo_data_url END
            WHERE tenant_id=$1 AND client_id=$2 AND id=$20 RETURNING ${patientFields}`,
          [...values, p.estimated_age_months !== undefined, p.photo_data_url !== undefined, patientId, today])
        : await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species,breed,sex,birth_date,microchip,alerts,deceased,
              reproductive_status,estimated_age_months,estimated_age_on,markings,rabies_tag,insurer,insurance_policy,photo_data_url)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10,false),COALESCE($11,'Unknown'),$12::integer,
              CASE WHEN $12 IS NOT NULL THEN $18::date END,COALESCE($13,''),COALESCE($14,''),COALESCE($15,''),COALESCE($16,''),$17
            FROM registry.client WHERE tenant_id=$1 AND id=$2
            RETURNING ${patientFields}`, [...values, today]);
      const row = found(result, patientId ? 'Patient' : 'Client');
      if (row.deceased && patientId) {
        await db.query(`UPDATE scheduling.reminder r SET status='suppressed', last_error='Patient marked deceased'
          FROM scheduling.appointment a WHERE (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
            AND a.tenant_id=$1 AND a.patient_id=$2 AND r.status IN ('queued','sending')`, [tenant, patientId]);
      }
      await audit(db, actorId, patientId ? 'patient.updated' : 'patient.created', row.id);
      return row;
    }).catch((error: { constraint?: string }) => {
      if (error.constraint === 'unique_patient_microchip') {
        throw new ConflictException('This microchip is already registered to another patient. Verify the number before saving.');
      }
      throw error;
    });
  }
}

function consentAction(channel: 'email' | 'sms', optedIn: boolean) {
  return 'client.reminder.' + channel + (optedIn ? '.opted_in' : '.opted_out');
}
