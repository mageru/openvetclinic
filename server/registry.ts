import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { photoDataUrl } from '../shared/clinical.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { emailField, getClientProfile, householdField, householdSelect, marketingConsentColumns, marketingConsentFields,
  profileColumns, profileFields, saveClientProfile, saveMarketingConsent } from './client-profile.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { applyBereavement, mergeRecord, patientAlertLimit, patientHistory, recordSympathyCard, transferPatient } from './registry-actions.js';
import { billingContactsOnly, clientIds, contactIds, invoiceAppointmentJoin, searchTerms } from './search.js';
import { lockSmsNumber, smsPhone } from './sms-inbox.js';
import { date, found, id, parse, required, text } from './validation.js';
import { emitWebhookEvent } from './webhooks.js';

const client = z.object({
  ...profileFields.shape,
  ...marketingConsentFields.shape,
  household: householdField.optional(),
  name: required(100), phone: text(40).default(''), email: emailField.default(''),
  reminder_email: z.boolean().optional(), reminder_sms: z.boolean().optional(),
  appointment_contact: z.enum(['any', 'email', 'sms']).optional(),
}).superRefine((value, context) => {
  if (value.reminder_email && !value.email) context.addIssue({ code: 'custom', message: 'Enter an email address to enable email reminders.' });
  if (value.marketing_email && !value.email) context.addIssue({ code: 'custom', message: 'Enter an email address to enable marketing emails.' });
  if ((value.reminder_sms || value.marketing_sms) && !smsPhone.test(value.phone)) {
    context.addIssue({ code: 'custom', message: 'Enter the SMS number in international format, e.g. +13125550100.' });
  }
});
const patient = z.object({
  name: required(100), species: required(50), breed: text(80).default(''), sex: text(30).default('Unknown'),
  birth_date: date.nullish(), microchip: text(50).default(''), alerts: text(patientAlertLimit).default(''), deceased: z.boolean().optional(),
  status: z.enum(['active', 'inactive', 'deceased', 'transferred']).optional(),
  deceased_on: date.nullish(), deceased_cause: text(500).optional(),
  reproductive_status: z.enum(['Unknown', 'Intact', 'Spayed', 'Neutered']).optional(),
  estimated_age_months: z.number().int().min(0).max(2400).nullish(),
  markings: text(160).optional(), rabies_tag: text(50).optional(),
  insurer: text(120).optional(), insurance_policy: text(100).optional(),
  photo_data_url: z.string().max(350000).regex(photoDataUrl).nullish(),
}).refine(p => !p.birth_date || p.estimated_age_months == null, { message: 'Enter a birth date or an estimated age, not both.' });
const clientUpdate = client.safeExtend({ version: z.int().min(1) });
const destination = z.object({ target_id: id, reason: required(500) });
const clientFields = 'id, name, email, phone, reminder_email, reminder_sms, appointment_contact, version';
const patientDemographics = `id, client_id, name, species, breed, sex, birth_date::text, microchip, alerts, deceased,
  status, deceased_on::text, deceased_cause, reproductive_status, estimated_age_months, estimated_age_on::text, markings, rabies_tag`;
export const patientFields = patientDemographics + ', insurer, insurance_policy';

async function ensureSmsAvailable(db: PoolClient, phone: string) {
  const { rowCount } = await db.query('SELECT 1 FROM scheduling.sms_opt_out WHERE tenant_id=$1 AND phone=$2', [tenant, phone]);
  if (rowCount) throw new ConflictException('This number opted out by SMS. Ask the client to send START before recording new consent.');
}

@Controller('clients')
export class RegistryController {
  @RequirePermission('clients.read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('q') raw?: string, @Query('tag') rawTag?: string, @Query('client') rawClient?: string) {
    const { pattern, phone, invoice } = searchTerms(raw);
    const tag = parse(text(40).default(''), rawTag).toLowerCase();
    const clientId = parse(id.optional(), rawClient) ?? null;
    const invoiceMatch = `LEFT JOIN (SELECT a.client_id ${invoiceAppointmentJoin}
      WHERE i.tenant_id=$1 AND i.location_id=$6 AND i.invoice_number=$5::bigint
    ) matched_invoice ON matched_invoice.client_id=c.id`;
    const params = [tenant, pattern, phone, clientId, user.permissions.includes('billing.read') ? invoice : null, scope[1]];
    const invoiceClientIds = `SELECT a.client_id ${invoiceAppointmentJoin}
      WHERE i.tenant_id=$1 AND i.location_id=$6 AND i.invoice_number=$5::bigint`;
    if (billingContactsOnly(user)) {
      return (await pool.query(`SELECT c.id, c.name, c.email, c.phone, '[]'::json AS patients
        FROM registry.client c ${invoiceMatch} WHERE c.tenant_id=$1 AND ($4::uuid IS NULL OR c.id=$4)
        AND ($2='%%' OR c.id IN (${contactIds} UNION ${invoiceClientIds}))
        ORDER BY (matched_invoice.client_id IS NOT NULL) DESC, c.name, c.id LIMIT 100`, params)).rows;
    }
    return (await pool.query(`
      SELECT c.id, c.name, c.email, c.phone, c.reminder_email, c.reminder_sms, c.appointment_contact, c.version,
        ${[...profileColumns, ...marketingConsentColumns].map(key => 'c.' + key).join(',')}, ${householdSelect('c')},
        COALESCE((SELECT json_agg(p ORDER BY p.name, p.id) FROM
          (SELECT ${user.role === 'kennel' ? patientDemographics : patientFields}
           FROM registry.patient WHERE tenant_id=c.tenant_id AND client_id=c.id) p), '[]') AS patients
      FROM registry.client c ${invoiceMatch}
      WHERE c.tenant_id=$1 AND ($4::uuid IS NULL OR c.id=$4) AND ($7='' OR $7=ANY(c.tags))
        AND ($2='%%' OR c.id IN (${clientIds} UNION ${invoiceClientIds}
          UNION SELECT client_id FROM registry.patient WHERE tenant_id=$1 AND (name ILIKE $2 OR microchip ILIKE $2)))
      ORDER BY (matched_invoice.client_id IS NOT NULL) DESC, c.name, c.id LIMIT 100`, [...params, tag])).rows;
  }

  @RequirePermission('clients.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { name, email, phone, reminder_email, reminder_sms, marketing_email, marketing_sms, appointment_contact, ...profile } = parse(client, raw);
    return transaction(async (db) => {
      if (reminder_sms || marketing_sms) await lockSmsNumber(db, phone);
      const { rows: [row] } = await db.query(`INSERT INTO registry.client
        (tenant_id,name,email,phone,reminder_email,reminder_sms,reminder_email_changed_at,reminder_sms_changed_at,appointment_contact)
        VALUES ($1,$2,$3,$4,COALESCE($5,false),COALESCE($6,false),
          CASE WHEN $5 IS NOT NULL THEN now() END, CASE WHEN $6 IS NOT NULL THEN now() END,COALESCE($7,'any'))
        RETURNING ${clientFields}`, [tenant, name, email, phone, reminder_email, reminder_sms, appointment_contact]);
      if (row.reminder_sms || marketing_sms) await ensureSmsAvailable(db, row.phone);
      await audit(db, user.id, 'client.created', row.id);
      if (reminder_email !== undefined) await audit(db, user.id, consentAction('email', reminder_email), row.id);
      if (reminder_sms !== undefined) await audit(db, user.id, consentAction('sms', reminder_sms), row.id);
      if (appointment_contact) await audit(db, user.id, 'client.appointment_contact.' + appointment_contact, row.id);
      await saveClientProfile(db, user.id, row.id, profile);
      await saveMarketingConsent(db, user.id, row.id, { marketing_email, marketing_sms }, { email: false, sms: false });
      await emitWebhookEvent('client.created', { id: row.id }, db);
      return { ...row, ...await getClientProfile(db, row.id) };
    });
  }

  @RequirePermission('clients.write')
  @Put(':clientId')
  update(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const { name, email, phone, reminder_email, reminder_sms, marketing_email, marketing_sms, appointment_contact, version, ...profile } = parse(clientUpdate, raw);
    const clientId = parse(id, rawId);
    return transaction(async (db) => {
      if (reminder_sms || marketing_sms) await lockSmsNumber(db, phone);
      const { rows: [current] } = await db.query<{ version: number }>(
        'SELECT version FROM registry.client WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, clientId]);
      if (found(current, 'Client').version !== version) {
        throw new ConflictException('This client record changed. Reload the page and reopen the client before saving.');
      }
      const { rows: [result] } = await db.query(`
        WITH next AS (SELECT id, appointment_contact, COALESCE($6, reminder_email AND email=$4) AS email_ok,
          COALESCE($7, reminder_sms AND phone=$5) AS sms_ok,
          email<>$4 AS email_moved, phone<>$5 AS sms_moved,
          $6 IS NOT NULL AND (reminder_email_changed_at IS NULL OR reminder_email<>$6 OR email<>$4) AS email_changed,
          $7 IS NOT NULL AND (reminder_sms_changed_at IS NULL OR reminder_sms<>$7 OR phone<>$5) AS sms_changed
          FROM registry.client WHERE tenant_id=$1 AND id=$2)
        UPDATE registry.client c SET name=$3,email=$4,phone=$5,reminder_email=next.email_ok,reminder_sms=next.sms_ok,
          version=c.version+1,
          appointment_contact=COALESCE($8,c.appointment_contact),
          reminder_email_changed_at=CASE WHEN next.email_changed THEN now() WHEN next.email_moved THEN NULL
            ELSE c.reminder_email_changed_at END,
          reminder_sms_changed_at=CASE WHEN next.sms_changed THEN now() WHEN next.sms_moved THEN NULL
            ELSE c.reminder_sms_changed_at END
        FROM next WHERE c.tenant_id=$1 AND c.id=next.id
        RETURNING c.id,c.name,c.email,c.phone,c.reminder_email,c.reminder_sms,c.appointment_contact,c.version,
          next.email_changed,next.sms_changed,next.email_moved,next.sms_moved,
          c.appointment_contact<>next.appointment_contact AS preference_changed`,
      [tenant, clientId, name, email, phone, reminder_email, reminder_sms, appointment_contact]);
      const { email_changed, sms_changed, email_moved, sms_moved, preference_changed, ...row } = found(result, 'Client');
      if ((reminder_sms && row.reminder_sms) || marketing_sms) await ensureSmsAvailable(db, row.phone);
      if (email_changed) await audit(db, user.id, consentAction('email', row.reminder_email), row.id);
      if (sms_changed) await audit(db, user.id, consentAction('sms', row.reminder_sms), row.id);
      if (preference_changed) await audit(db, user.id, 'client.appointment_contact.' + row.appointment_contact, row.id);
      const suppressEmail = !row.reminder_email && (email_changed || email_moved);
      const suppressSms = !row.reminder_sms && (sms_changed || sms_moved);
      if (suppressEmail || suppressSms) {
        await db.query(`UPDATE scheduling.reminder r SET status='suppressed', last_error='Client has not opted in'
          FROM scheduling.appointment a WHERE (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
            AND a.tenant_id=$1 AND a.client_id=$2 AND r.status IN ('queued','sending')
            AND ((r.channel='email' AND $3) OR (r.channel='sms' AND $4))`,
        [tenant, row.id, suppressEmail, suppressSms]);
      }
      await audit(db, user.id, 'client.updated', row.id);
      await saveClientProfile(db, user.id, row.id, profile);
      await saveMarketingConsent(db, user.id, row.id, { marketing_email, marketing_sms }, { email: email_moved, sms: sms_moved });
      return { ...row, ...await getClientProfile(db, row.id) };
    });
  }

  @RequirePermission('clients.write', 'billing.override')
  @Post(':clientId/merge')
  mergeClient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const { target_id, reason } = parse(destination, raw);
    return mergeRecord(user.id, 'client', parse(id, rawId).toLowerCase(), target_id.toLowerCase(), reason);
  }

  @RequirePermission('clients.write')
  @Post(':clientId/patients/:patientId/merge')
  mergePatient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Param('patientId') patientId: string, @Body() raw: unknown) {
    const { target_id, reason } = parse(destination, raw);
    return mergeRecord(user.id, 'patient', parse(id, patientId).toLowerCase(), target_id.toLowerCase(), reason, parse(id, rawId).toLowerCase());
  }

  @RequirePermission('clients.write')
  @Post(':clientId/patients/:patientId/transfer')
  transfer(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Param('patientId') patientId: string, @Body() raw: unknown) {
    const { target_id, reason } = parse(destination, raw);
    return transferPatient(user.id, parse(id, rawId).toLowerCase(), parse(id, patientId), target_id.toLowerCase(), reason);
  }

  @RequirePermission('clients.write')
  @Get(':clientId/patients/:patientId/history')
  history(@Param('clientId') rawId: string, @Param('patientId') patientId: string) {
    return transaction(db => patientHistory(db, parse(id, rawId), parse(id, patientId)));
  }

  @RequirePermission('clients.write')
  @Post(':clientId/patients/:patientId/sympathy-cards')
  sympathyCard(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Param('patientId') patientId: string, @Body() raw: unknown) {
    const { method, message } = parse(z.object({ method: z.enum(['logged', 'email']), message: required(1500) }), raw);
    return recordSympathyCard(user.id, parse(id, rawId), parse(id, patientId), method, message);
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
    const ownerId = parse(id, rawId);
    return transaction(async (db) => {
      const { rows: [location] } = await db.query<{ today: string }>(
        'SELECT (now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location WHERE tenant_id=$1 AND id=$2', scope,
      );
      const { today } = found(location, 'Clinic location');
      if (p.birth_date && p.birth_date > today) throw new BadRequestException('Birth date must not be in the future.');
      if (p.deceased_on && p.deceased_on > today) throw new BadRequestException('Date of death must not be in the future.');
      const current = patientId ? found((await db.query<{ status: string; deceased_on: string | null; deceased_cause: string }>(`
        SELECT status,deceased_on::text,deceased_cause FROM registry.patient WHERE (tenant_id,client_id,id)=($1,$2,$3) FOR UPDATE`,
      [tenant, ownerId, patientId])).rows[0], 'Patient') : undefined;
      const status = p.deceased === true ? 'deceased' : p.status ??
        (p.deceased === false && current?.status === 'deceased' ? 'active' : current?.status ?? 'active');
      if (status !== 'deceased' && (p.deceased_on || p.deceased_cause)) {
        throw new BadRequestException('Record a date and cause of death only for a deceased patient.');
      }
      const deathDate = status === 'deceased'
        ? (p.deceased_on ?? (current?.status === 'deceased' ? current.deceased_on : today)) : null;
      const deathCause = status === 'deceased' ? (p.deceased_cause ?? current?.deceased_cause ?? '') : '';
      if (deathDate && p.birth_date && deathDate < p.birth_date) throw new BadRequestException('Date of death must not precede the birth date.');
      const values = [tenant, ownerId, p.name, p.species, p.breed, p.sex, p.birth_date, p.microchip, p.alerts, status,
        p.reproductive_status, p.estimated_age_months, p.markings, p.rabies_tag, p.insurer, p.insurance_policy, p.photo_data_url,
        deathDate, deathCause, today];
      const { rows: [result] } = patientId
        ? await db.query(`UPDATE registry.patient SET name=$3,species=$4,breed=$5,sex=$6,birth_date=$7::date,microchip=$8,alerts=$9,
              status=$10,deceased=($10='deceased'),deceased_on=$18,deceased_cause=$19,
              reproductive_status=COALESCE($11,reproductive_status),
              estimated_age_months=CASE WHEN $7 IS NOT NULL OR $21 THEN $12::integer ELSE estimated_age_months END,
              estimated_age_on=CASE WHEN $7 IS NOT NULL OR ($21 AND $12 IS NULL) THEN NULL
                WHEN $21 AND $12 IS DISTINCT FROM estimated_age_months THEN $20::date ELSE estimated_age_on END,
              markings=COALESCE($13,markings),rabies_tag=COALESCE($14,rabies_tag),insurer=COALESCE($15,insurer),
              insurance_policy=COALESCE($16,insurance_policy),photo_data_url=CASE WHEN $22 THEN $17 ELSE photo_data_url END
            WHERE tenant_id=$1 AND client_id=$2 AND id=$23 RETURNING ${patientFields}`,
          [...values, p.estimated_age_months !== undefined, p.photo_data_url !== undefined, patientId])
        : await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species,breed,sex,birth_date,microchip,alerts,deceased,
              reproductive_status,estimated_age_months,estimated_age_on,markings,rabies_tag,insurer,insurance_policy,photo_data_url,
              status,deceased_on,deceased_cause)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,($10='deceased'),COALESCE($11,'Unknown'),$12::integer,
              CASE WHEN $12 IS NOT NULL THEN $20::date END,COALESCE($13,''),COALESCE($14,''),COALESCE($15,''),COALESCE($16,''),$17,
              $10,$18,$19
            FROM registry.client WHERE tenant_id=$1 AND id=$2
            RETURNING ${patientFields}`, values);
      const row = found(result, patientId ? 'Patient' : 'Client');
      if (row.deceased && current?.status !== 'deceased') await applyBereavement(db, actorId, row.id);
      if (status !== (current?.status ?? 'active')) await audit(db, actorId, 'patient.status.' + status, row.id);
      await audit(db, actorId, patientId ? 'patient.updated' : 'patient.created', row.id);
      if (!patientId) await emitWebhookEvent('patient.created', { id: row.id, client_id: row.client_id }, db);
      return row;
    }).catch((error: { constraint?: string; code?: string }) => {
      if (error.constraint === 'unique_patient_microchip') {
        throw new ConflictException('This microchip is already registered to another patient. Verify the number before saving.');
      }
      if (error.code === '40P01') throw new ConflictException('Patient activity changed during the update. Refresh and try again.');
      throw error;
    });
  }
}

function consentAction(channel: 'email' | 'sms', optedIn: boolean) {
  return 'client.reminder.' + channel + (optedIn ? '.opted_in' : '.opted_out');
}
