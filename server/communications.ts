import { Body, ConflictException, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { reminderProviders } from './reminder-providers.js';
import type { ReminderChannel, DeliveryMessage } from './reminder-worker.js';
import { found, id, parse, required, text } from './validation.js';

const channel = z.enum(['call', 'email', 'sms', 'in_person']);
export const deliveryChannel = z.enum(['sms', 'email']);
export const ownerDeliveryEligibility = `c.reminder_email AND c.email<>'' AS email_allowed,
  c.reminder_sms AND c.phone ~ '^[+][1-9][0-9]{7,14}$' AND NOT EXISTS (
    SELECT FROM scheduling.sms_opt_out WHERE (tenant_id,phone)=(c.tenant_id,c.phone)) AS sms_allowed`;
const statusUpdate = z.object({ channel: deliveryChannel, body: required(600) });
const logEntry = z.object({
  channel, body: required(6000), subject: text(160).default(''),
  direction: z.enum(['outbound', 'inbound', 'note']).default('note'),
  category: z.enum(['general', 'clinical_follow_up']).default('general'),
  visit_id: id.nullish(), appointment_id: id.nullish(), contact_value: text(320).nullish(),
  occurred_at: z.iso.datetime({ offset: true }).optional(),
});

type Encounter = { patient_id: string; client_id: string; appointment_id?: string | null; visit_id?: string | null;
  inpatient_admission_id?: string | null };
type Contact = Encounter & Pick<DeliveryMessage, 'clinic' | 'logo' | 'primary' | 'sidebar' | 'accent'> & {
  appointment_id: string; visit_id: string | null; patient: string; deceased: boolean; current_owner: boolean;
  appointment_status: string;
  email: string; phone: string; email_allowed: boolean; sms_allowed: boolean;
};
type Communication = Encounter & {
  channel: z.infer<typeof channel>; body: string; subject: string; category: string; direction: string;
  contact_value?: string | null; occurred_at?: string; delivery_status: string; delivery_error?: string;
};
type Target = 'appointment' | 'admission';

export async function ownerContact(db: PoolClient, target: Target, targetId: string, lock = false) {
  const admissions = target === 'admission'
    ? 'JOIN inpatient.admission i ON (i.tenant_id,i.location_id,i.appointment_id)=(a.tenant_id,a.location_id,a.id)' : '';
  const targetColumn = target === 'admission' ? 'i.id' : 'a.id';
  if (lock) await db.query(`SELECT a.id FROM scheduling.appointment a ${admissions}
    WHERE (a.tenant_id,a.location_id,${targetColumn})=($1,$2,$3) FOR UPDATE OF a`, [...scope, targetId]);
  const { rows: [contact] } = await db.query<Contact>(`
    SELECT p.id AS patient_id,c.id AS client_id,a.id AS appointment_id,v.id AS visit_id,a.status AS appointment_status,
      ${target === 'admission' ? 'i.id' : 'NULL'} AS inpatient_admission_id,p.name AS patient,p.deceased,
      p.client_id=c.id AS current_owner,c.email,c.phone,
      ${ownerDeliveryEligibility},
      t.name AS clinic,b.logo_data_url AS logo,b.primary_color AS primary,b.sidebar_color AS sidebar,b.accent_color AS accent
    FROM scheduling.appointment a ${admissions}
    JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,${target === 'admission' ? 'i.client_id' : 'a.client_id'})
    JOIN identity.tenant t ON t.id=a.tenant_id
    LEFT JOIN identity.branding b ON b.tenant_id=t.id
    LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
    WHERE (a.tenant_id,a.location_id,${targetColumn})=($1,$2,$3)
    ${lock ? 'FOR SHARE OF p,c' : ''}`, [...scope, targetId]);
  return found(contact, target === 'appointment' ? 'Appointment' : 'Admission');
}

export function ownerBlock(contact: Pick<Contact, 'deceased' | 'current_owner' | 'email_allowed' | 'sms_allowed'>, channel?: ReminderChannel) {
  if (contact.deceased) return 'Owner messages are suppressed for deceased patients.';
  if (!contact.current_owner) return 'The patient is no longer registered to this owner.';
  if (channel === 'sms' && !contact.sms_allowed) return 'SMS consent or a valid mobile number is missing, or this number opted out.';
  if (channel === 'email' && !contact.email_allowed) return 'Email consent or an email address is missing.';
}

export async function recordCommunication(db: PoolClient, actor: string, entry: Communication, entryId = randomUUID()) {
  const { rows: [row] } = await db.query(`INSERT INTO clinical.patient_communications
    (tenant_id,location_id,id,patient_id,client_id,visit_id,appointment_id,inpatient_admission_id,
      channel,direction,category,subject,body,contact_value,delivery_status,delivery_error,occurred_at,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,COALESCE($17::timestamptz,now()),$18)
    RETURNING *`, [...scope, entryId, entry.patient_id, entry.client_id, entry.visit_id, entry.appointment_id,
    entry.inpatient_admission_id, entry.channel, entry.direction, entry.category, entry.subject, entry.body,
    entry.contact_value, entry.delivery_status, entry.delivery_error, entry.occurred_at, actor]);
  await audit(db, actor, 'communication.' + entry.category, entryId, {
    subjectType: 'communication', outcome: entry.delivery_status === 'failed' ? 'failure' : 'success',
    metadata: { patient_id: entry.patient_id, channel: entry.channel, delivery_status: entry.delivery_status },
  });
  return row;
}

export async function sendOwnerMessage(db: PoolClient, actor: string, contact: Contact, channel: ReminderChannel,
  kind: 'status_update' | 'intake_invite', body: string, link?: string) {
  const blocked = ownerBlock(contact, channel);
  if (blocked) throw new ConflictException(blocked);
  const entryId = randomUUID();
  const to = channel === 'email' ? contact.email : contact.phone;
  let delivery_error: string | undefined;
  try {
    await reminderProviders(process.env)[channel]({ ...contact, id: entryId, to, body, kind, manage: link });
  } catch {
    delivery_error = 'Delivery could not be confirmed. Check with the owner before retrying.';
  }
  return recordCommunication(db, actor, {
    ...contact, channel, category: kind, direction: 'outbound', body,
    subject: kind === 'status_update' ? 'Patient status update' : 'Pre-visit intake form',
    contact_value: to, delivery_status: delivery_error ? 'failed' : 'sent', delivery_error,
  }, entryId);
}

@Controller()
export class CommunicationsController {
  @RequirePermission('clinical.read')
  @Get('patients/:patientId/communications')
  list(@CurrentUser() user: AuthUser, @Param('patientId') raw: string, @Query('visitId') rawVisit: unknown,
    @Query('channel') rawChannel: unknown, @Query('appointmentId') rawAppointment: unknown) {
    const patientId = parse(id, raw);
    const visitId = parse(id.optional(), rawVisit);
    const filter = parse(channel.optional(), rawChannel);
    const appointmentId = parse(id.optional(), rawAppointment);
    return transaction(async db => {
      found((await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2)', [scope[0], patientId])).rows[0], 'Patient');
      const { rows } = await db.query(`SELECT c.*,s.name AS author FROM clinical.patient_communications c
        JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(c.tenant_id,c.location_id,c.created_by)
        LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(c.tenant_id,c.location_id,$4)
        WHERE (c.tenant_id,c.location_id,c.patient_id)=($1,$2,$3)
          AND ($4::uuid IS NULL OR c.visit_id=$4 OR c.appointment_id=v.appointment_id)
          AND ($5::text IS NULL OR c.channel=$5)
          AND ($6::uuid IS NULL OR c.appointment_id=$6)
        ORDER BY c.occurred_at DESC,c.id`, [...scope, patientId, visitId, filter, appointmentId]);
      await audit(db, user.id, 'communication.viewed', patientId, { subjectType: 'patient' });
      return rows;
    });
  }

  @RequirePermission('clinical.write')
  @Post('patients/:patientId/communications')
  log(@CurrentUser() user: AuthUser, @Param('patientId') raw: string, @Body() body: unknown) {
    const patientId = parse(id, raw);
    const entry = parse(logEntry, body);
    return transaction(async db => {
      let appointmentId = entry.appointment_id;
      let visitId = entry.visit_id;
      let clientId: string;
      if (appointmentId || visitId) {
        const { rows: [row] } = await db.query(`SELECT a.id AS appointment_id,a.client_id,v.id AS visit_id
          FROM scheduling.appointment a
          LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
          WHERE (a.tenant_id,a.location_id,a.patient_id)=($1,$2,$3)
            AND ($4::uuid IS NULL OR v.id=$4) AND ($5::uuid IS NULL OR a.id=$5) FOR SHARE OF a`,
        [...scope, patientId, visitId, appointmentId]);
        ({ appointment_id: appointmentId, visit_id: visitId, client_id: clientId } = found(row, 'Patient encounter'));
      } else {
        clientId = found((await db.query('SELECT client_id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR SHARE',
          [scope[0], patientId])).rows[0], 'Patient').client_id;
      }
      return recordCommunication(db, user.id, {
        ...entry, patient_id: patientId, client_id: clientId, appointment_id: appointmentId, visit_id: visitId, delivery_status: 'logged',
      });
    });
  }

  @RequirePermission('appointments.status')
  @Get('appointments/:appointmentId/status-updates')
  appointmentUpdates(@CurrentUser() user: AuthUser, @Param('appointmentId') raw: string) {
    return this.updates(user, 'appointment', parse(id, raw));
  }

  @RequirePermission('clinical.read')
  @Get('inpatient/admissions/:admissionId/status-updates')
  admissionUpdates(@CurrentUser() user: AuthUser, @Param('admissionId') raw: string) {
    return this.updates(user, 'admission', parse(id, raw));
  }

  @RequirePermission('appointments.status')
  @Post('appointments/:appointmentId/status-updates')
  sendAppointmentUpdate(@CurrentUser() user: AuthUser, @Param('appointmentId') raw: string, @Body() body: unknown) {
    return this.sendUpdate(user, 'appointment', parse(id, raw), body);
  }

  @RequirePermission('clinical.write')
  @Post('inpatient/admissions/:admissionId/status-updates')
  sendAdmissionUpdate(@CurrentUser() user: AuthUser, @Param('admissionId') raw: string, @Body() body: unknown) {
    return this.sendUpdate(user, 'admission', parse(id, raw), body);
  }

  private updates(user: AuthUser, target: Target, targetId: string) {
    return transaction(async db => {
      const contact = await ownerContact(db, target, targetId);
      const { rows } = await db.query(`SELECT id,channel,body,delivery_status,delivery_error,occurred_at
        FROM clinical.patient_communications
        WHERE (tenant_id,location_id,${target === 'admission' ? 'inpatient_admission_id' : 'appointment_id'})=($1,$2,$3)
          AND category='status_update' AND client_id=$4
          ${target === 'appointment' ? 'AND inpatient_admission_id IS NULL' : ''}
        ORDER BY occurred_at DESC,id LIMIT 10`, [...scope, targetId, contact.client_id]);
      await audit(db, user.id, 'communication.status_updates.viewed', targetId, { subjectType: target });
      return { patient: contact.patient, blocked: { sms: ownerBlock(contact, 'sms'), email: ownerBlock(contact, 'email') }, updates: rows };
    });
  }

  private sendUpdate(user: AuthUser, target: Target, targetId: string, body: unknown) {
    const update = parse(statusUpdate, body);
    return transaction(async db => {
      const contact = await ownerContact(db, target, targetId, true);
      return sendOwnerMessage(db, user.id, contact, update.channel, 'status_update', update.body);
    });
  }
}
