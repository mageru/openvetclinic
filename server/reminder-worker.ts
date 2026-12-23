import { renderReminder } from '../shared/reminders.js';
import { appointmentMessageLinks } from './appointment-message-links.js';
import { transaction } from './db.js';
import { deliverWaitlistOffer, expireWaitlist } from './waitlist-offers.js';

export type ReminderChannel = 'email' | 'sms';
export type DeliveryMessage = {
  id: string; to: string; body: string; clinic: string; logo: string | null;
  primary: string | null; sidebar: string | null; accent: string | null;
  kind: 'confirmation' | 'reminder' | 'recall' | 'pre_op' | 'fasting' | 'waitlist' | 'status_update' | 'intake_invite' | 'visit_survey' | 'marketing' | 'booking_code' | 'discharge' | 'lab_followup';
  manage?: string; unsubscribe?: string; subject?: string;
};
export type ReminderProviders = Record<ReminderChannel, (message: DeliveryMessage) => Promise<string | void>>;

export class DeliveryFailure extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

interface Job {
  id: string;
  tenant_id: string;
  location_id: string;
  appointment_id: string;
  channel: ReminderChannel;
  attempts: number;
}

export async function deliverNext(providers: ReminderProviders): Promise<boolean> {
  const messageLink = appointmentMessageLinks();
  const job = await transaction(async db => {
    await db.query(`
      UPDATE scheduling.reminder SET status='failed', last_error='Delivery outcome unknown after an interrupted attempt'
      WHERE id IN (SELECT id FROM scheduling.reminder
        WHERE status='sending' AND claimed_at < clock_timestamp() - interval '2 minutes'
        FOR UPDATE SKIP LOCKED)`);
    const { rows: [claimed] } = await db.query<Job>(`
      WITH due AS (
        SELECT r.id FROM scheduling.reminder r
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
        WHERE r.status='queued' AND r.next_attempt_at <= now() ORDER BY r.next_attempt_at,r.id
        LIMIT 1 FOR UPDATE OF a,r SKIP LOCKED
      )
      UPDATE scheduling.reminder r SET status='sending', claimed_at=clock_timestamp(), attempts=attempts+1
      FROM due WHERE r.id=due.id RETURNING r.id,r.tenant_id,r.location_id,r.appointment_id,r.channel,r.attempts`);
    return claimed;
  });
  if (!job) return transaction(async db => {
    await expireWaitlist(db);
    return deliverWaitlistOffer(db, providers);
  });

  await transaction(async db => {
    await db.query(`SELECT id FROM scheduling.appointment WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`,
      [job.tenant_id, job.location_id, job.appointment_id]);
    const { rows: [appointment] } = await db.query(`
      SELECT r.template, r.kind, a.starts_at, a.starts_at > clock_timestamp() AND a.starts_at=r.appointment_start
          AND a.message_revision=r.message_revision
          AND a.status IN ('booked','confirmed')
          AND (r.kind NOT IN ('pre_op','fasting') OR COALESCE(a.drop_off_at,a.starts_at)>clock_timestamp())
          AND (r.kind<>'fasting' OR COALESCE(a.drop_off_at,a.starts_at)-make_interval(hours => a.fasting_hours)>clock_timestamp()) AS upcoming,
        p.deceased,p.name AS patient,a.fasting_hours,a.pre_op_instructions,
        c.reminder_email, c.reminder_sms, c.email, c.phone, t.name AS clinic, b.logo_data_url AS logo,
        b.primary_color,b.sidebar_color,b.accent_color,
        c.reminder_email_changed_at::text AS email_revision, c.reminder_sms_changed_at::text AS sms_revision,
        EXISTS (SELECT FROM scheduling.sms_opt_out WHERE tenant_id=c.tenant_id AND phone=c.phone) AS sms_blocked,
        to_char(a.starts_at AT TIME ZONE l.time_zone, 'FMMonth FMDD, YYYY') AS date,
        to_char(a.starts_at AT TIME ZONE l.time_zone, 'FMHH12:MI AM') AS time,
        to_char(COALESCE(a.drop_off_at,a.starts_at) AT TIME ZONE l.time_zone, 'FMHH12:MI AM') AS drop_off,
        COALESCE(to_char(a.pick_up_at AT TIME ZONE l.time_zone, CASE
          WHEN (a.pick_up_at AT TIME ZONE l.time_zone)::date <> (a.starts_at AT TIME ZONE l.time_zone)::date
          THEN 'FMMonth FMDD, YYYY "at" FMHH12:MI AM' ELSE 'FMHH12:MI AM' END), 'contact the clinic') AS pick_up
      FROM scheduling.reminder r
      JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
      JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
      JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
      JOIN identity.tenant t ON t.id=l.tenant_id
      LEFT JOIN identity.branding b ON b.tenant_id=t.id
      WHERE r.id=$1 FOR SHARE OF c,p`, [job.id]);
    const { rows: [claim] } = await db.query(`
      SELECT status FROM scheduling.reminder WHERE id=$1 FOR UPDATE`, [job.id]);
    if (claim.status !== 'sending') return;
    const to = job.channel === 'email'
      ? (appointment.reminder_email && appointment.email)
      : (appointment.reminder_sms && !appointment.sms_blocked && /^[+][1-9][0-9]{7,14}$/.test(appointment.phone) && appointment.phone);
    const reason = !appointment.upcoming ? 'Appointment is no longer upcoming'
      : appointment.deceased ? 'Patient marked deceased' : !to ? 'Contact or consent is no longer eligible' : null;
    if (reason) {
      await db.query(`UPDATE scheduling.reminder SET status='suppressed', last_error=$2 WHERE id=$1`, [job.id, reason]);
      return;
    }
    const consentRevision = job.channel === 'email' ? appointment.email_revision : appointment.sms_revision;
    const manage = messageLink?.('manage', job.id, appointment.starts_at.getTime(), consentRevision);
    const unsubscribe = job.channel === 'email' ? messageLink?.('unsubscribe', job.id, Date.now() + 30 * 86400000, consentRevision) : undefined;
    let sid: string | void;
    try {
      sid = await providers[job.channel]({ id: job.id, to, body: renderReminder(appointment.template, appointment),
        clinic: appointment.clinic, logo: appointment.logo, kind: appointment.kind, manage, unsubscribe,
        primary: appointment.primary_color, sidebar: appointment.sidebar_color, accent: appointment.accent_color });
    } catch (error) {
      const failure = error instanceof DeliveryFailure ? error : new DeliveryFailure('Delivery outcome unknown');
      const retry = failure.retryable && job.attempts < 4;
      await db.query(`
        UPDATE scheduling.reminder SET status=$2,last_error=$3,
          next_attempt_at=clock_timestamp()+make_interval(secs => $4) WHERE id=$1`,
      [job.id, retry ? 'queued' : 'failed', failure.message, 30 * 2 ** (job.attempts - 1)]);
      return;
    }
    await db.query(`UPDATE scheduling.reminder SET status='sent',sent_at=clock_timestamp(),last_error=NULL,provider_sid=$2 WHERE id=$1`,
      [job.id, sid ?? null]);
  });
  return true;
}
