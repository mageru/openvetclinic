import type { PoolClient } from 'pg';
import { defaultConfirmation, defaultProcedureReminders, defaultReminder } from '../shared/reminders.js';
import { scope } from './db.js';

export async function queueReminders(db: PoolClient, appointmentId: string, locationId = scope[1],
  { includeConfirmation = true, includeProcedure = true }: { includeConfirmation?: boolean; includeProcedure?: boolean } = {}) {
  await db.query(`
    INSERT INTO scheduling.reminder (tenant_id, location_id, appointment_id, appointment_start,
      booking_version, message_revision, channel, kind, scheduled_at, next_attempt_at, template)
    SELECT a.tenant_id, a.location_id, a.id, a.starts_at, a.version, a.message_revision, channel, kind,
      send_at, send_at, messages.template
    FROM scheduling.appointment a
    JOIN identity.location l ON (l.tenant_id, l.id) = (a.tenant_id, a.location_id)
    JOIN registry.client c ON (c.tenant_id, c.id) = (a.tenant_id, a.client_id)
    JOIN registry.patient p ON (p.tenant_id, p.id) = (a.tenant_id, a.patient_id)
    JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
    LEFT JOIN scheduling.reminder_rule r ON (r.tenant_id, r.location_id, r.type_id) = (a.tenant_id, a.location_id, a.type_id)
    CROSS JOIN LATERAL (VALUES
      ('confirmation', COALESCE(r.confirmation_email,false), COALESCE(r.confirmation_sms,false),
        LEAST(a.starts_at - interval '1 second', now() + make_interval(mins => COALESCE(r.confirmation_lead_minutes,0))),
        COALESCE(r.confirmation_template,$6)),
      ('reminder', COALESCE(r.email,true), COALESCE(r.sms,true),
        GREATEST(now(), LEAST(a.starts_at - interval '1 second',
      ((a.starts_at AT TIME ZONE l.time_zone) - make_interval(mins => COALESCE(r.lead_minutes, $4)))
        AT TIME ZONE l.time_zone)), COALESCE(r.template,$5)),
      ('pre_op', t.is_procedure AND COALESCE(r.pre_op_email,false), t.is_procedure AND COALESCE(r.pre_op_sms,false),
        GREATEST(now(), COALESCE(a.drop_off_at,a.starts_at)-make_interval(mins => COALESCE(r.pre_op_lead_minutes,1440))),
        COALESCE(NULLIF(r.pre_op_template,''),$7)),
      ('fasting', t.is_procedure AND a.fasting_hours IS NOT NULL AND COALESCE(r.fasting_email,false),
        t.is_procedure AND a.fasting_hours IS NOT NULL AND COALESCE(r.fasting_sms,false),
        GREATEST(now(), COALESCE(a.drop_off_at,a.starts_at) -
          make_interval(mins => GREATEST(COALESCE(r.fasting_lead_minutes,720),a.fasting_hours*60+1))),
        COALESCE(NULLIF(r.fasting_template,''),$8))
    ) messages(kind, email_enabled, sms_enabled, send_at, template)
    CROSS JOIN LATERAL (SELECT
      email_enabled AND c.reminder_email AND c.email <> '' AS email_ok,
      sms_enabled AND c.reminder_sms AND c.phone ~ '^[+][1-9][0-9]{7,14}$'
        AND NOT EXISTS (SELECT FROM scheduling.sms_opt_out WHERE tenant_id=c.tenant_id AND phone=c.phone) AS sms_ok) consent
    CROSS JOIN LATERAL (VALUES
      ('email', email_ok AND (c.appointment_contact <> 'sms' OR NOT sms_ok)),
      ('sms', sms_ok AND (c.appointment_contact <> 'email' OR NOT email_ok))
    ) channels(channel, eligible)
    WHERE (a.tenant_id, a.location_id, a.id) = ($1, $2, $3)
      AND a.status IN ('booked', 'confirmed') AND a.starts_at > now() AND NOT p.deceased AND eligible
      AND ($9 OR kind<>'confirmation') AND ($10 OR kind NOT IN ('pre_op','fasting'))
      AND (kind NOT IN ('pre_op','fasting') OR COALESCE(a.drop_off_at,a.starts_at)>now())
      AND (kind<>'fasting' OR COALESCE(a.drop_off_at,a.starts_at)-make_interval(hours => a.fasting_hours)>now())
    ON CONFLICT DO NOTHING`, [scope[0], locationId, appointmentId, defaultReminder.lead_minutes, defaultReminder.template,
    defaultConfirmation.confirmation_template, defaultProcedureReminders.pre_op_template, defaultProcedureReminders.fasting_template,
    includeConfirmation, includeProcedure]);
}

export async function suppressReminders(db: PoolClient, appointmentId: string, reason: string, locationId = scope[1]) {
  await db.query(`UPDATE scheduling.reminder SET status='suppressed', last_error=$4
    WHERE (tenant_id, location_id, appointment_id)=($1,$2,$3) AND status IN ('queued', 'sending')`,
  [scope[0], locationId, appointmentId, reason]);
}
