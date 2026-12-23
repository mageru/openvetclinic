import type { PoolClient } from 'pg';
import { scope } from './db.js';
import type { ReminderChannel, ReminderProviders } from './reminder-worker.js';

export type WaitlistSlot = {
  type_id: string; provider_id: string; technician_id: string | null; starts_at: Date; ends_at: Date;
};

type OfferCandidate = {
  id: string; channel: ReminderChannel; recipient: string; message_body: string;
  current_appointment_id: string | null; room_id: string | null; ends_at: Date;
};

export async function expireWaitlist(db: PoolClient, entryId: string | null = null) {
  await db.query(`WITH expired_entries AS (
    SELECT e.id FROM scheduling.waitlist_entry e
    JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
    WHERE (e.tenant_id,e.location_id)=($1,$2) AND ($3::uuid IS NULL OR e.id=$3)
      AND e.status IN ('waiting','offered') AND (e.latest_date < (now() AT TIME ZONE l.time_zone)::date OR EXISTS (
        SELECT FROM scheduling.waitlist_offer o WHERE (o.tenant_id,o.location_id,o.waitlist_entry_id)=(e.tenant_id,e.location_id,e.id)
        AND o.status IN ('queued','sent') AND o.expires_at<=now()))
    ORDER BY e.id FOR UPDATE OF e SKIP LOCKED
  ), expired_offers AS (
    UPDATE scheduling.waitlist_offer o SET status='expired',responded_at=now()
    FROM expired_entries x
    WHERE (o.tenant_id,o.location_id,o.waitlist_entry_id)=($1,$2,x.id) AND o.status IN ('queued','sent')
  )
  UPDATE scheduling.waitlist_entry e SET updated_at=now(),
    status=CASE WHEN e.latest_date < (now() AT TIME ZONE l.time_zone)::date THEN 'expired' ELSE 'waiting' END
  FROM expired_entries x, identity.location l
  WHERE (e.tenant_id,e.location_id,e.id)=($1,$2,x.id) AND (l.tenant_id,l.id)=($1,$2)`, [...scope, entryId]);
}

const contactEligibility = `
  CROSS JOIN LATERAL (SELECT c.reminder_email AND c.email<>'' AS email_ok,
    c.reminder_sms AND c.phone ~ '^[+][1-9][0-9]{7,14}$' AND NOT EXISTS (
      SELECT FROM scheduling.sms_opt_out WHERE (tenant_id,phone)=(c.tenant_id,c.phone)) AS sms_ok) consent
  CROSS JOIN LATERAL (SELECT email_ok AND (c.appointment_contact<>'sms' OR NOT sms_ok) AS email_allowed,
    sms_ok AND (c.appointment_contact<>'email' OR NOT email_ok) AS sms_allowed) allowed`;

async function findOfferCandidate(db: PoolClient, slot: WaitlistSlot, entryId: string | null, channel: ReminderChannel | null,
  skipped: string[], useCurrentDuration: boolean) {
  const { rows: [entry] } = await db.query<OfferCandidate>(`
    SELECT e.id,e.current_appointment_id,a.room_id,slot.ends_at,
      CASE WHEN $8='sms' OR ($8 IS NULL AND sms_allowed) THEN 'sms' ELSE 'email' END AS channel,
      CASE WHEN $8='sms' OR ($8 IS NULL AND sms_allowed) THEN c.phone ELSE c.email END AS recipient,
      concat(t.name, ': An earlier appointment is available for ',p.name,' on ',
        to_char(slot.local_start,'FMMonth FMDD, YYYY "at" FMHH12:MI AM'),
        '. Call the clinic to accept or decline the offer. The slot is not reserved.') AS message_body
    FROM scheduling.waitlist_entry e
    JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
    JOIN identity.tenant t ON t.id=e.tenant_id
    JOIN registry.patient p ON (p.tenant_id,p.client_id,p.id)=(e.tenant_id,e.client_id,e.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(e.tenant_id,e.client_id)
    LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(e.tenant_id,e.location_id,e.current_appointment_id)
    CROSS JOIN LATERAL (SELECT $6::timestamptz AT TIME ZONE l.time_zone AS local_start,
      CASE WHEN $10 AND a.id IS NOT NULL THEN $6::timestamptz + (a.ends_at-a.starts_at) ELSE $7::timestamptz END AS ends_at) slot
    ${contactEligibility}
    WHERE (e.tenant_id,e.location_id)=($1,$2) AND ($3::uuid IS NULL OR e.id=$3)
      AND NOT (e.id=ANY($9::uuid[]))
      AND e.status='waiting' AND NOT p.deceased AND e.type_id=$4 AND $6>clock_timestamp()
      AND (e.preferred_provider_id IS NULL OR e.preferred_provider_id=$5)
      AND local_start::date BETWEEN e.earliest_date AND e.latest_date
      AND (e.preferred_time_window='any' OR (local_start::time<'12:00')=(e.preferred_time_window='morning'))
      AND (e.current_appointment_id IS NULL OR (a.status IN ('booked','confirmed') AND a.starts_at>$6
        AND (a.client_id,a.patient_id)=(e.client_id,e.patient_id)
        AND NOT EXISTS (SELECT FROM inpatient.admission i WHERE (i.tenant_id,i.location_id,i.appointment_id)=(a.tenant_id,a.location_id,a.id)
          AND i.status='admitted')))
      AND (NOT EXISTS (SELECT FROM scheduling.appointment b WHERE b.tenant_id=e.tenant_id AND b.patient_id=e.patient_id
        AND b.status NOT IN ('cancelled','no_show') AND (b.location_id,b.id) IS DISTINCT FROM (a.location_id,a.id)
        AND tstzrange(b.starts_at,b.ends_at) && tstzrange($6,slot.ends_at)))
      AND (($8 IS DISTINCT FROM 'email' AND sms_allowed) OR ($8 IS DISTINCT FROM 'sms' AND email_allowed))
    ORDER BY e.created_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
  [...scope, entryId, slot.type_id, slot.provider_id, slot.starts_at, slot.ends_at, channel, skipped, useCurrentDuration]);
  return entry;
}

export async function queueWaitlistOffer(db: PoolClient, slot: WaitlistSlot, entryId: string | null = null,
  channel: ReminderChannel | null = null, isAvailable?: (candidate: OfferCandidate) => Promise<boolean>) {
  const skipped: string[] = [];
  let entry: OfferCandidate | undefined;
  for (;;) {
    entry = await findOfferCandidate(db, slot, entryId, channel, skipped, Boolean(isAvailable));
    if (!entry) return;
    if (!isAvailable || await isAvailable(entry)) break;
    skipped.push(entry.id);
  }
  const { rows: [offer] } = await db.query(`INSERT INTO scheduling.waitlist_offer (tenant_id,location_id,
    waitlist_entry_id,slot_starts_at,slot_ends_at,provider_id,technician_id,channel,recipient,message_body,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,LEAST($4,now()+interval '24 hours'))
    RETURNING id,waitlist_entry_id,slot_starts_at,slot_ends_at,provider_id,technician_id,channel,status,expires_at,sent_at`,
  [...scope, entry.id, slot.starts_at, entry.ends_at, slot.provider_id, slot.technician_id, entry.channel, entry.recipient, entry.message_body]);
  await db.query(`UPDATE scheduling.waitlist_entry SET status='offered',updated_at=now()
    WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, entry.id]);
  return offer;
}

export async function deliverWaitlistOffer(db: PoolClient, providers: ReminderProviders) {
  const { rows: [job] } = await db.query<{
    id: string; entry_id: string; channel: ReminderChannel; recipient: string; message_body: string;
    eligible: boolean; clinic: string; logo: string | null; primary_color: string | null;
    sidebar_color: string | null; accent_color: string | null;
  }>(`SELECT o.id,e.id AS entry_id,o.channel,o.recipient,o.message_body,t.name AS clinic,
    b.logo_data_url AS logo,b.primary_color,b.sidebar_color,b.accent_color,
    p.client_id=e.client_id AND NOT p.deceased AND CASE o.channel
      WHEN 'email' THEN email_allowed AND c.email=o.recipient ELSE sms_allowed AND c.phone=o.recipient END AS eligible
    FROM scheduling.waitlist_offer o
    JOIN scheduling.waitlist_entry e ON (e.tenant_id,e.location_id,e.id)=(o.tenant_id,o.location_id,o.waitlist_entry_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(e.tenant_id,e.client_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(e.tenant_id,e.patient_id)
    JOIN identity.tenant t ON t.id=e.tenant_id
    LEFT JOIN identity.branding b ON b.tenant_id=t.id
    ${contactEligibility}
    WHERE (o.tenant_id,o.location_id)=($1,$2) AND o.status='queued' AND e.status='offered' AND o.expires_at>now()
    ORDER BY o.created_at,o.id LIMIT 1 FOR UPDATE OF e,o SKIP LOCKED FOR SHARE OF c,p SKIP LOCKED`, scope);
  if (!job) return false;
  let sent = false;
  if (job.eligible) {
    try {
      await providers[job.channel]({
        id: job.id, to: job.recipient, body: job.message_body, clinic: job.clinic, logo: job.logo,
        primary: job.primary_color, sidebar: job.sidebar_color, accent: job.accent_color, kind: 'waitlist',
      });
      sent = true;
    } catch {
      sent = false;
    }
  }
  await db.query(`UPDATE scheduling.waitlist_offer SET status=$4,sent_at=CASE WHEN $4='sent' THEN now() END
    WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, job.id, sent ? 'sent' : 'failed']);
  if (!sent) await db.query(`UPDATE scheduling.waitlist_entry SET status='waiting',updated_at=now()
    WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, job.entry_id]);
  return true;
}
