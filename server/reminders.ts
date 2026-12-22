import type { PoolClient } from 'pg';
import { defaultReminder } from '../shared/reminders.js';
import { scope } from './db.js';

export async function queueReminders(db: PoolClient, appointmentId: string) {
  await db.query(`
    INSERT INTO scheduling.reminder (tenant_id, location_id, appointment_id, appointment_start,
      booking_version, channel, scheduled_at, next_attempt_at, template)
    SELECT a.tenant_id, a.location_id, a.id, a.starts_at, a.version, channel, send_at, send_at,
      COALESCE(r.template, $5)
    FROM scheduling.appointment a
    JOIN identity.location l ON (l.tenant_id, l.id) = (a.tenant_id, a.location_id)
    JOIN registry.client c ON (c.tenant_id, c.id) = (a.tenant_id, a.client_id)
    JOIN registry.patient p ON (p.tenant_id, p.id) = (a.tenant_id, a.patient_id)
    LEFT JOIN scheduling.reminder_rule r ON (r.tenant_id, r.location_id, r.type_id) = (a.tenant_id, a.location_id, a.type_id)
    CROSS JOIN LATERAL (SELECT GREATEST(now(), LEAST(a.starts_at - interval '1 second',
      ((a.starts_at AT TIME ZONE l.time_zone) - make_interval(mins => COALESCE(r.lead_minutes, $4)))
        AT TIME ZONE l.time_zone)) AS send_at) schedule
    CROSS JOIN LATERAL (VALUES
      ('email', COALESCE(r.email, true) AND c.reminder_email AND c.email <> ''),
      ('sms', COALESCE(r.sms, true) AND c.reminder_sms AND c.phone ~ '^[+][1-9][0-9]{7,14}$')
    ) channels(channel, eligible)
    WHERE (a.tenant_id, a.location_id, a.id) = ($1, $2, $3)
      AND a.status IN ('booked', 'confirmed') AND a.starts_at > now() AND NOT p.deceased AND eligible
    ON CONFLICT DO NOTHING`, [...scope, appointmentId, defaultReminder.lead_minutes, defaultReminder.template]);
}

export async function suppressReminders(db: PoolClient, appointmentId: string, reason: string) {
  await db.query(`UPDATE scheduling.reminder SET status='suppressed', last_error=$4
    WHERE (tenant_id, location_id, appointment_id)=($1,$2,$3) AND status IN ('queued', 'sending')`,
  [...scope, appointmentId, reason]);
}
