import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { profileLimits } from './client-profile.js';
import { audit, location, tenant, transaction } from './db.js';
import { deceasedReason } from './recall-delivery.js';
import { suppressPatientRecalls } from './recalls.js';
import { clinicalEmailProvider } from './reminder-providers.js';
import { generatedVideoLink, publishBoardChange } from './scheduling.js';
import { queueReminders, suppressReminders } from './reminders.js';
import { found } from './validation.js';
import { emitWebhookEvent } from './webhooks.js';

const clientLinks = [
  'registry.patient', 'boarding.reservation', 'inpatient.admission', 'grooming.appointment',
  'billing.payment', 'billing.deposit', 'billing.refund', 'billing.credit_note', 'billing.collections_log', 'billing.statement_log',
  'billing.wellness_enrollment', 'billing.payment_plan', 'billing.ar_late_fee', 'billing.opening_balance',
  'billing.saved_payment_method', 'billing.payment_link', 'billing.stripe_checkout_session',
  'scheduling.appointment_series', 'scheduling.waitlist_entry', 'scheduling.triage_entry', 'scheduling.attendance_event',
  'clinical.patient_communications', 'clinical.intake_form_requests', 'clinical.visit_surveys', 'clinical.record_share',
  'portal.appointment_request', 'portal.message', 'clinical.prescription_refill_request',
  'compliance.legal_hold', 'compliance.privacy_request',
];
const patientLinks = [
  'scheduling.appointment', 'boarding.reservation', 'grooming.appointment', 'clinical.visit', 'clinical.chart_entry', 'clinical.vaccination',
  'inpatient.admission', 'clinical.lab_order', 'clinical.lab_result', 'clinical.attachment',
  'clinical.imaging_order', 'clinical.imaging_study',
  'scheduling.patient_recall', 'clinical.prescription', 'clinical.controlled_entry',
  'clinical.visit_action', 'clinical.alert_event', 'clinical.clinical_order',
  'registry.ownership_event', 'registry.sympathy_card',
  'billing.insurance_policy', 'billing.wellness_enrollment',
  'clinical.patient_communications', 'clinical.intake_form_requests', 'clinical.visit_surveys', 'clinical.sms_threads',
  'portal.appointment_request', 'portal.message', 'clinical.prescription_refill_request',
  'scheduling.appointment_series', 'scheduling.waitlist_entry', 'scheduling.triage_entry', 'scheduling.attendance_event',
  'compliance.legal_hold',
];
type LockedRecord = { id: string; name: string; client_id: string; status: string; deceased: boolean; microchip: string;
  phone: string; email: string; additional_phones: string[]; additional_emails: string[]; addresses: string[];
  tags: string[]; notes: string; alerts: string };
export const patientAlertLimit = 500;

function withinMergeLimit<T extends { length: number }>(value: T, field: string, limit: number, unit: string) {
  if (value.length > limit) {
    throw new ConflictException(`Combined ${field} exceed the limit of ${limit} ${unit}. Edit the records before merging.`);
  }
  return value;
}

function combinedText(target: string, source: string, field: string, limit: number) {
  return withinMergeLimit([target, source].filter(Boolean).join('\n'), field, limit, 'characters');
}

function combinedList(target: string[], source: string[], field: string, limit: number) {
  return withinMergeLimit([...new Set([...target, ...source])], field, limit, 'entries');
}

async function lockPair(db: PoolClient, kind: 'client' | 'patient', sourceId: string, targetId: string) {
  if (sourceId === targetId) throw new BadRequestException('Choose a different destination record.');
  const { rows } = await db.query<LockedRecord>(`SELECT * FROM registry.${kind}
    WHERE tenant_id=$1 AND id IN ($2,$3) ORDER BY id FOR UPDATE`, [tenant, sourceId, targetId]);
  return [found(rows.find(row => row.id === sourceId), 'Source ' + kind),
    found(rows.find(row => row.id === targetId), 'Destination ' + kind)] as const;
}

async function ownershipEvent(db: PoolClient, actor: string, patientId: string,
  from: Pick<LockedRecord, 'id' | 'name'>, to: Pick<LockedRecord, 'id' | 'name'>, reason: string, action: string) {
  const auditId = await audit(db, actor, action, patientId, {
    subjectType: 'patient', reason, metadata: { from_client_id: from.id, to_client_id: to.id },
  });
  await db.query(`INSERT INTO registry.ownership_event
    (tenant_id,patient_id,from_client_id,from_client_name,to_client_id,to_client_name,reason,audit_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [tenant, patientId, from.id, from.name, to.id, to.name, reason, auditId]);
}

async function suppressAppointmentJobs(db: PoolClient, field: 'patient_id' | 'client_id', record: string, reason: string) {
  await db.query(`UPDATE scheduling.reminder r SET status='suppressed',last_error=$3
    FROM scheduling.appointment a WHERE (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
      AND a.tenant_id=$1 AND a.${field}=$2 AND r.status IN ('queued','sending')`, [tenant, record, reason]);
}

async function detachFromSharedAppointments(db: PoolClient, patientId: string, action: 'transfer' | 'bereavement') {
  const bereavement = action === 'bereavement';
  await db.query(`SELECT a.id FROM scheduling.appointment a JOIN scheduling.appointment_patient ap
    ON (ap.tenant_id,ap.location_id,ap.appointment_id)=(a.tenant_id,a.location_id,a.id)
    WHERE (ap.tenant_id,ap.patient_id)=($1,$2) AND a.status IN ('booked','confirmed')
      AND (NOT $3::boolean OR a.starts_at>now()) ORDER BY a.location_id,a.id FOR UPDATE OF a`,
  [tenant, patientId, bereavement]);
  const detached = await db.query<{ id: string; location_id: string; promoted: boolean }>(`WITH changed AS (
    UPDATE scheduling.appointment a SET patient_id=CASE WHEN a.patient_id=$2 THEN remaining.id ELSE a.patient_id END,
      version=a.version+1
    FROM scheduling.appointment_patient ap
    JOIN scheduling.appointment visit
      ON (ap.tenant_id,ap.location_id,ap.appointment_id)=(visit.tenant_id,visit.location_id,visit.id)
    LEFT JOIN LATERAL (
      SELECT p.id FROM scheduling.appointment_patient other
      JOIN registry.patient p ON (p.tenant_id,p.id)=(other.tenant_id,other.patient_id)
      WHERE (other.tenant_id,other.location_id,other.appointment_id)=(ap.tenant_id,ap.location_id,ap.appointment_id)
        AND other.patient_id<>$2 AND p.client_id=visit.client_id AND (NOT $3::boolean OR NOT p.deceased)
      ORDER BY p.id LIMIT 1
    ) remaining ON true
    WHERE (ap.tenant_id,ap.patient_id)=($1,$2)
      AND (a.tenant_id,a.location_id,a.id)=(ap.tenant_id,ap.location_id,ap.appointment_id)
      AND a.status IN ('booked','confirmed') AND (NOT $3::boolean OR a.starts_at>now())
      AND (a.patient_id<>$2 OR remaining.id IS NOT NULL)
    RETURNING a.tenant_id,a.location_id,a.id,visit.patient_id=$2 AS promoted
  ) DELETE FROM scheduling.appointment_patient ap USING changed a
    WHERE (ap.tenant_id,ap.location_id,ap.appointment_id,ap.patient_id)=(a.tenant_id,a.location_id,a.id,$2)
    RETURNING a.id,a.location_id,a.promoted`,
  [tenant, patientId, bereavement]);
  for (const appointment of detached.rows) {
    if (!appointment.promoted) continue;
    const key = [tenant, appointment.location_id, appointment.id];
    await db.query(`UPDATE scheduling.appointment a SET pre_op_instructions='',fasting_hours=NULL,drop_off_at=NULL,pick_up_at=NULL,
      needs_scheduling_review=true,scheduling_review_note='Primary pet changed; review procedure instructions, estimates, and intake forms.',
      message_revision=message_revision+1,transferred_estimate_version=GREATEST(transferred_estimate_version,(
        SELECT max(e.version) FROM billing.estimate_revision e
        WHERE (e.tenant_id,e.location_id,e.appointment_id)=(a.tenant_id,a.location_id,a.id)
      ))
      WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)`, key);
    await suppressReminders(db, appointment.id, 'Primary pet changed', appointment.location_id);
    await queueReminders(db, appointment.id, appointment.location_id, { includeConfirmation: false, includeProcedure: false });
    await db.query(`UPDATE clinical.intake_form_requests SET appointment_id=NULL,
      status=CASE WHEN status='sent' THEN 'revoked' ELSE status END
      WHERE (tenant_id,location_id,appointment_id,patient_id)=($1,$2,$3,$4)`, [...key, patientId]);
  }
  return detached;
}

export async function applyBereavement(db: PoolClient, actor: string, patientId: string) {
  const { rows: grooming } = await db.query(`UPDATE grooming.appointment SET status='cancelled',cancel_reason=$3,version=version+1
    WHERE tenant_id=$1 AND patient_id=$2 AND status='scheduled' AND starts_at>now() RETURNING id`, [tenant, patientId, deceasedReason]);
  for (const row of grooming) await audit(db, actor, 'grooming.cancelled', row.id, {
    subjectType: 'grooming_appointment', reason: deceasedReason,
  });
  const removed = await detachFromSharedAppointments(db, patientId, 'bereavement');
  const { rows: cancelled } = await db.query<{ id: string; location_id: string; version: number }>(`
    UPDATE scheduling.appointment SET status='cancelled',status_at=now(),version=version+1,message_revision=message_revision+1
    WHERE tenant_id=$1 AND patient_id=$2 AND starts_at>now() AND status IN ('booked','confirmed')
    RETURNING id,location_id,version`, [tenant, patientId]);
  await suppressAppointmentJobs(db, 'patient_id', patientId, deceasedReason);
  await suppressPatientRecalls(db, patientId);
  for (const row of cancelled) {
    await db.query(`INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status, reason)
      VALUES ($1,$2,$3,$4,$5,'cancelled',$6)`,
    [tenant, row.location_id, row.id, row.version, row.location_id === location ? actor : null, deceasedReason]);
    await audit(db, actor, 'appointment.cancelled', row.id, { reason: deceasedReason });
    if (row.location_id === location) {
      await emitWebhookEvent('appointment.status_changed', { id: row.id, version: row.version, status: 'cancelled' }, db);
    }
  }
  if (cancelled.length || removed.rowCount) await publishBoardChange(db);
  await audit(db, actor, 'patient.bereavement', patientId, { metadata: { appointments_cancelled: cancelled.length } });
}

export function mergeRecord(actor: string, kind: 'client' | 'patient', sourceId: string, targetId: string, reason: string, ownerId?: string) {
  return transaction(async db => {
    const [source, target] = await lockPair(db, kind, sourceId, targetId);
    sourceId = source.id;
    targetId = target.id;
    if (kind === 'patient' && (source.client_id !== ownerId || source.client_id !== target.client_id)) {
      throw new ConflictException('Patient records must belong to the same client. Verify ownership before merging.');
    }
    if (kind === 'patient' && source.deceased !== target.deceased) {
      throw new ConflictException('Resolve the two patient records’ deceased status before merging.');
    }
    if (kind === 'patient' && source.microchip && target.microchip && source.microchip !== target.microchip) {
      throw new ConflictException('These patient records have different microchips. Verify the microchips before merging.');
    }
    const ids = [tenant, sourceId, targetId];
    if (kind === 'patient') {
      const { rowCount } = await db.query(`
        SELECT 1 FROM inpatient.admission a
        JOIN boarding.reservation r ON (r.tenant_id,r.location_id)=(a.tenant_id,a.location_id)
        WHERE a.tenant_id=$1 AND a.status='admitted' AND r.status='checked_in'
          AND ((a.patient_id,r.patient_id)=($2,$3) OR (a.patient_id,r.patient_id)=($3,$2))
        LIMIT 1`, ids);
      if (rowCount) {
        throw new ConflictException('One patient is hospitalized and the other is checked in to boarding. Resolve the stays before merging.');
      }
    }
    const auditId = await audit(db, actor, kind + '.merged', targetId, {
      subjectType: kind, reason, metadata: { source_id: sourceId, target_id: targetId },
    });
    await db.query(`INSERT INTO registry.record_merge (tenant_id,kind,source_id,target_id,audit_id,source_snapshot)
      SELECT $1,$4,$2,$3,$5,to_jsonb(r)${kind === 'client' ? ` || jsonb_build_object('household',
        COALESCE((SELECT jsonb_agg(m) FROM registry.household_member m WHERE (m.tenant_id,m.client_id)=($1,$2)), '[]'))` :
      ` || jsonb_build_object('microchip_review', (SELECT original_microchip FROM registry.microchip_review
        WHERE (tenant_id,patient_id)=($1,$2)))`}
      FROM registry.${kind} r WHERE (r.tenant_id,r.id)=($1,$2)`, [...ids, kind, auditId]);

    if (kind === 'client') {
      const profile = [
        combinedList(target.additional_phones, [source.phone, ...source.additional_phones].filter(v => v && v !== target.phone),
          'additional phones', profileLimits.contacts),
        combinedList(target.additional_emails, [source.email, ...source.additional_emails].filter(v => v && v.toLowerCase() !== target.email.toLowerCase()),
          'additional emails', profileLimits.contacts),
        combinedList(target.addresses, source.addresses, 'addresses', profileLimits.contacts),
        combinedList(target.tags, source.tags, 'tags', profileLimits.tags),
        combinedText(target.notes, source.notes, 'client notes', profileLimits.notes),
        combinedText(target.alerts, source.alerts, 'client alerts', profileLimits.alerts),
      ];
      const { rows: [{ count }] } = await db.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM registry.household_member WHERE tenant_id=$1 AND client_id IN ($2,$3)`, ids);
      withinMergeLimit({ length: count }, 'household members', profileLimits.household, 'entries');
      const { rows: bookings } = await db.query<{ id: string; location_id: string; upcoming: boolean }>(`
        UPDATE scheduling.appointment SET version=version+1,message_revision=message_revision+1
        WHERE (tenant_id,client_id)=($1,$2)
        RETURNING id,location_id,starts_at>now() AND status IN ('booked','confirmed') AS upcoming`, ids.slice(0, 2));
      await suppressAppointmentJobs(db, 'client_id', sourceId, 'Client record merged');
      await db.query('UPDATE scheduling.appointment SET client_id=$3 WHERE (tenant_id,client_id)=($1,$2)', ids);
      await db.query('UPDATE boarding.reservation SET version=version+1 WHERE (tenant_id,client_id)=($1,$2)', ids.slice(0, 2));
      await db.query('UPDATE grooming.appointment SET version=version+1 WHERE (tenant_id,client_id)=($1,$2)', ids.slice(0, 2));
      const { rows: patients } = await db.query<{ id: string }>(
        'SELECT id FROM registry.patient WHERE (tenant_id,client_id)=($1,$2) ORDER BY id FOR UPDATE', ids.slice(0, 2));
      await db.query(`UPDATE clinical.record_share SET revoked_at=now(),revoked_by=$3
        WHERE tenant_id=$1 AND patient_id=ANY($2::uuid[]) AND revoked_at IS NULL`, [tenant, patients.map(patient => patient.id), actor]);
      for (const patient of patients) await ownershipEvent(db, actor, patient.id, source, target, reason, 'patient.owner_merged');
      await db.query(`UPDATE registry.client t SET version=t.version+1,
        additional_phones=$4,additional_emails=$5,addresses=$6,tags=$7,notes=$8,alerts=$9,
        referral_source=COALESCE(NULLIF(t.referral_source,''),s.referral_source),
        referring_clinic=COALESCE(NULLIF(t.referring_clinic,''),s.referring_clinic),
        referring_vet=COALESCE(NULLIF(t.referring_vet,''),s.referring_vet)
        FROM registry.client s WHERE (s.tenant_id,s.id)=($1,$2) AND (t.tenant_id,t.id)=($1,$3)`, [...ids, ...profile]);
      for (const table of ['portal.magic_link', 'portal.session']) {
        await db.query(`DELETE FROM ${table} WHERE (tenant_id,client_id)=($1,$2)`, ids.slice(0, 2));
      }
      await db.query('UPDATE registry.household_member SET client_id=$3 WHERE (tenant_id,client_id)=($1,$2)', ids);
      await db.query("UPDATE clinical.intake_form_requests SET status='revoked' WHERE (tenant_id,client_id)=($1,$2) AND status='sent'",
        ids.slice(0, 2));
      await db.query(`UPDATE clinical.sms_threads SET client_id=$3,
        patient_id=CASE WHEN phone=$4 THEN patient_id END,updated_at=clock_timestamp()
        WHERE (tenant_id,client_id)=($1,$2)`, [...ids, target.phone]);
      await db.query(`UPDATE clinical.marketing_campaign_recipients r SET client_id=t.id,
        unsubscribe_current_revision=CASE WHEN r.contact_value=s.email AND s.email=t.email
          AND r.unsubscribe_current_revision=s.marketing_email_changed_at AND s.marketing_email AND t.marketing_email
          THEN t.marketing_email_changed_at END
        FROM registry.client s,registry.client t
        WHERE (s.tenant_id,s.id)=($1,$2) AND (t.tenant_id,t.id)=($1,$3) AND (r.tenant_id,r.client_id)=(s.tenant_id,s.id)`, ids);
      await db.query(`DELETE FROM billing.stripe_customer s USING billing.stripe_customer t
        WHERE (s.tenant_id,s.client_id,t.client_id)=($1,$2,$3)
          AND (s.tenant_id,s.location_id,s.livemode)=(t.tenant_id,t.location_id,t.livemode)`, ids);
      await db.query('UPDATE billing.stripe_customer SET client_id=$3 WHERE (tenant_id,client_id)=($1,$2)', ids);
      await db.query(`UPDATE billing.saved_payment_method s SET is_default=false
        WHERE (s.tenant_id,s.client_id)=($1,$2) AND s.is_default AND EXISTS (
          SELECT 1 FROM billing.saved_payment_method t WHERE t.client_id=$3 AND t.is_default AND t.status='active'
          AND (t.tenant_id,t.location_id,t.livemode,t.provider_mode)=(s.tenant_id,s.location_id,s.livemode,s.provider_mode))`, ids);
      for (const table of clientLinks) {
        await db.query(`UPDATE ${table} SET client_id=$3 WHERE (tenant_id,client_id)=($1,$2)`, ids);
      }
      await db.query('UPDATE clinical.attachment SET portal_client_id=$3 WHERE (tenant_id,portal_client_id)=($1,$2)', ids);
      await db.query(`INSERT INTO billing.collections_flag (tenant_id,location_id,client_id)
        SELECT tenant_id,location_id,$3 FROM billing.collections_flag WHERE (tenant_id,client_id)=($1,$2)
        ON CONFLICT DO NOTHING`, ids);
      await db.query('DELETE FROM billing.collections_flag WHERE (tenant_id,client_id)=($1,$2)', ids.slice(0, 2));
      for (const booking of bookings) if (booking.upcoming) await queueReminders(db, booking.id, booking.location_id);
    } else {
      const alerts = combinedText(target.alerts, source.alerts, 'patient alerts', patientAlertLimit);
      await db.query('SET CONSTRAINTS ALL DEFERRED');
      const { rowCount: overlaps } = await db.query(`SELECT 1
        FROM scheduling.appointment_patient src
        JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(src.tenant_id,src.location_id,src.appointment_id)
        JOIN scheduling.appointment_patient dst ON dst.tenant_id=src.tenant_id AND dst.patient_id=$3
        JOIN scheduling.appointment b ON (b.tenant_id,b.location_id,b.id)=(dst.tenant_id,dst.location_id,dst.appointment_id)
        WHERE (src.tenant_id,src.patient_id)=($1,$2) AND a.id<>b.id
          AND a.status NOT IN ('cancelled','no_show') AND b.status NOT IN ('cancelled','no_show')
          AND tstzrange(a.starts_at,a.ends_at) && tstzrange(b.starts_at,b.ends_at)
        LIMIT 1`, ids);
      if (overlaps) throw new ConflictException('These patients have overlapping appointments. Resolve the overlap before merging.');
      await db.query(`UPDATE scheduling.appointment a SET version=version+1 FROM scheduling.appointment_patient ap
        WHERE (ap.tenant_id,ap.location_id,ap.appointment_id)=(a.tenant_id,a.location_id,a.id)
          AND (ap.tenant_id,ap.patient_id)=($1,$2)`, ids.slice(0, 2));
      await db.query(`INSERT INTO scheduling.appointment_patient (tenant_id,location_id,appointment_id,patient_id)
        SELECT tenant_id,location_id,appointment_id,$3 FROM scheduling.appointment_patient
        WHERE (tenant_id,patient_id)=($1,$2) ON CONFLICT DO NOTHING`, ids);
      await db.query('DELETE FROM scheduling.appointment_patient WHERE (tenant_id,patient_id)=($1,$2)', ids.slice(0, 2));
      await db.query('UPDATE boarding.reservation SET version=version+1 WHERE (tenant_id,patient_id)=($1,$2)', ids.slice(0, 2));
      await db.query('UPDATE grooming.appointment SET version=version+1 WHERE (tenant_id,patient_id)=($1,$2)', ids.slice(0, 2));
      await db.query(`UPDATE clinical.record_share SET revoked_at=now(),revoked_by=$4
        WHERE tenant_id=$1 AND patient_id IN ($2,$3) AND revoked_at IS NULL`, [...ids, actor]);
      await db.query('UPDATE clinical.record_share SET patient_id=$3 WHERE (tenant_id,patient_id)=($1,$2)', ids);
      for (const table of patientLinks) {
        await db.query(`UPDATE ${table} SET patient_id=$3 WHERE (tenant_id,patient_id)=($1,$2)`, ids);
      }
      await db.query(`INSERT INTO registry.microchip_review (tenant_id,patient_id,original_microchip)
        SELECT $1,$3,original_microchip FROM registry.microchip_review WHERE (tenant_id,patient_id)=($1,$2)
        ON CONFLICT DO NOTHING`, ids);
      await db.query('DELETE FROM registry.microchip_review WHERE (tenant_id,patient_id)=($1,$2)', ids.slice(0, 2));
      if (!target.microchip && source.microchip) {
        await db.query("UPDATE registry.patient SET microchip='' WHERE (tenant_id,id)=($1,$2)", ids.slice(0, 2));
      }
      await db.query(`UPDATE registry.patient t SET microchip=COALESCE(NULLIF(t.microchip,''),$4),
        alerts=$5,
        deceased_on=COALESCE(t.deceased_on,s.deceased_on),
        deceased_cause=COALESCE(NULLIF(t.deceased_cause,''),s.deceased_cause)
        FROM registry.patient s WHERE (s.tenant_id,s.id)=($1,$2) AND (t.tenant_id,t.id)=($1,$3)`,
      [...ids, source.microchip, alerts]);
    }
    await db.query(`UPDATE registry.csv_import_record SET record_id=$3 WHERE (tenant_id,record_id,kind)=($1,$2,$4)`, [...ids, kind]);
    await db.query(`DELETE FROM registry.${kind} WHERE (tenant_id,id)=($1,$2)`, ids.slice(0, 2));
    await publishBoardChange(db);
    return { source_id: sourceId, target_id: targetId };
  }).catch((error: { code?: string; constraint?: string }) => {
    if (error.constraint === 'wellness_enrollment_overlap') throw new ConflictException('These records have overlapping wellness enrollments. Resolve the overlap before merging.');
    if (error.code === '23P01') throw new ConflictException('These records have overlapping appointments or boarding stays. Resolve the overlap before merging.');
    if (error.code === '23505' && error.constraint === 'active_inpatient_patient') {
      throw new ConflictException('Both patients have an active inpatient admission at the same clinic. Resolve the admissions before merging.');
    }
    if (error.code === '40P01') throw new ConflictException('Records changed during the merge. Refresh and try again.');
    throw error;
  });
}

export function transferPatient(actor: string, sourceId: string, patientId: string, targetId: string, reason: string) {
  return transaction(async db => {
    const [source, target] = await lockPair(db, 'client', sourceId, targetId);
    const { rows: [patient] } = await db.query<{ id: string; deceased: boolean }>(`SELECT id,deceased FROM registry.patient
      WHERE (tenant_id,client_id,id)=($1,$2,$3) FOR UPDATE`, [tenant, source.id, patientId]);
    if (found(patient, 'Patient').deceased) throw new ConflictException('A deceased patient cannot be transferred.');
    await db.query("UPDATE registry.patient SET client_id=$3,status='transferred' WHERE (tenant_id,id)=($1,$2)", [tenant, patient.id, target.id]);
    await db.query(`UPDATE clinical.record_share SET revoked_at=now(),revoked_by=$3
      WHERE (tenant_id,patient_id)=($1,$2) AND revoked_at IS NULL`, [tenant, patient.id, actor]);
    await db.query(`UPDATE clinical.sms_threads SET patient_id=NULL,updated_at=clock_timestamp()
      WHERE (tenant_id,patient_id)=($1,$2)`, [tenant, patient.id]);
    await db.query("UPDATE clinical.visit_surveys SET status='revoked' WHERE (tenant_id,patient_id)=($1,$2) AND status='sent'",
      [tenant, patient.id]);
    await detachFromSharedAppointments(db, patient.id, 'transfer');
    const { rows: bookings } = await db.query<{ id: string; location_id: string }>(`
      UPDATE scheduling.appointment SET client_id=$3,message_revision=message_revision+1,version=version+1
      WHERE tenant_id=$1 AND patient_id=$2 AND status IN ('booked','confirmed') RETURNING id,location_id`,
    [tenant, patient.id, target.id]);
    for (const booking of bookings) {
      await db.query(`UPDATE scheduling.appointment SET video_link=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND video_link IS NOT NULL AND ends_at>now()`,
      [tenant, booking.location_id, booking.id, generatedVideoLink()]);
      const invalidated = await db.query(`UPDATE scheduling.appointment a SET transferred_estimate_version=(
        SELECT max(e.version) FROM billing.estimate_revision e
        WHERE (e.tenant_id,e.location_id,e.appointment_id)=(a.tenant_id,a.location_id,a.id))
        WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)
          AND EXISTS (SELECT FROM billing.estimate_revision e
            WHERE (e.tenant_id,e.location_id,e.appointment_id)=(a.tenant_id,a.location_id,a.id)
              AND e.version>a.transferred_estimate_version)`, [tenant, booking.location_id, booking.id]);
      if (invalidated.rowCount) await audit(db, actor, 'estimate.superseded.ownership_transfer', booking.id, { reason });
    }
    await db.query(`UPDATE boarding.reservation SET client_id=$3,version=version+1 WHERE tenant_id=$1 AND patient_id=$2
      AND status='reserved' AND check_in_date>=CURRENT_DATE`, [tenant, patient.id, target.id]);
    await db.query(`UPDATE grooming.appointment SET client_id=$3,version=version+1 WHERE tenant_id=$1 AND patient_id=$2
      AND status='scheduled' AND starts_at>now()`, [tenant, patient.id, target.id]);
    const cancellation = [tenant, patient.id, 'Cancelled because the pet changed owners.'];
    await db.query(`UPDATE clinical.prescription_refill_request SET status='cancelled',decision_notes=$3
      WHERE (tenant_id,patient_id)=($1,$2) AND status='pending'`, cancellation);
    await db.query(`UPDATE portal.appointment_request SET status='cancelled',review_notes=$3
      WHERE (tenant_id,patient_id)=($1,$2) AND status='pending'`, cancellation);
    await suppressAppointmentJobs(db, 'patient_id', patient.id, 'Patient transferred to a different owner');
    for (const booking of bookings) await queueReminders(db, booking.id, booking.location_id);
    await ownershipEvent(db, actor, patient.id, source, target, reason, 'patient.transferred');
    await publishBoardChange(db);
    return { id: patient.id, client_id: target.id, status: 'transferred' };
  }).catch((error: { code?: string }) => {
    if (error.code === '40P01') throw new ConflictException('Records changed during the transfer. Refresh and try again.');
    throw error;
  });
}

export async function patientHistory(db: PoolClient, ownerId: string, patientId: string) {
  found((await db.query('SELECT 1 FROM registry.patient WHERE (tenant_id,client_id,id)=($1,$2,$3)',
    [tenant, ownerId, patientId])).rows[0], 'Patient');
  const { rows: ownership } = await db.query(`SELECT h.id, h.from_client_name,h.to_client_name,h.reason,a.occurred_at
    FROM registry.ownership_event h JOIN audit.event a ON a.id=h.audit_id
    WHERE (h.tenant_id,h.patient_id)=($1,$2) ORDER BY a.occurred_at DESC,h.id`, [tenant, patientId]);
  const { rows: sympathy_cards } = await db.query(`SELECT h.id,h.method,h.message,a.occurred_at
    FROM registry.sympathy_card h JOIN audit.event a ON a.id=h.audit_id
    WHERE (h.tenant_id,h.patient_id)=($1,$2) ORDER BY a.occurred_at DESC,h.id`, [tenant, patientId]);
  return { ownership, sympathy_cards };
}

export function recordSympathyCard(actor: string, ownerId: string, patientId: string, method: 'logged' | 'email', message: string) {
  return transaction(async db => {
    const { rows: [client] } = await db.query<{ email: string; reminder_email: boolean; clinic: string }>(`
      SELECT c.email,c.reminder_email,t.name AS clinic FROM registry.client c JOIN identity.tenant t ON t.id=c.tenant_id
      WHERE (c.tenant_id,c.id)=($1,$2) FOR SHARE OF c`, [tenant, ownerId]);
    found(client, 'Client');
    const { rows: [patient] } = await db.query<{ deceased: boolean }>(`
      SELECT deceased FROM registry.patient WHERE (tenant_id,client_id,id)=($1,$2,$3) FOR UPDATE`, [tenant, ownerId, patientId]);
    if (!found(patient, 'Patient').deceased) throw new ConflictException('Only deceased patients can have a sympathy card.');
    if (method === 'email') {
      if (!client.email || !client.reminder_email) throw new ConflictException('The client has not opted in to email. You can log a card instead.');
      const send = clinicalEmailProvider(process.env);
      if (!send) throw new ServiceUnavailableException('Email delivery is not configured. You can log a card instead.');
      try {
        await send({ to: client.email, clinic: client.clinic, subject: 'With sympathy from ' + client.clinic, text: message });
      } catch {
        await audit(db, actor, 'patient.sympathy_card.email_failed', patientId,
          { outcome: 'failure', subjectType: 'patient', reason: 'Email delivery could not be confirmed' });
        return null;
      }
    }
    const auditId = await audit(db, actor, 'patient.sympathy_card.' + (method === 'email' ? 'sent' : 'logged'), patientId,
      { subjectType: 'patient' });
    const { rows: [row] } = await db.query<{ id: string; method: string; message: string }>(`INSERT INTO registry.sympathy_card (tenant_id,patient_id,method,message,audit_id)
      VALUES ($1,$2,$3,$4,$5) RETURNING id,method,message`, [tenant, patientId, method, message, auditId]);
    return row;
  }).then(result => {
    if (!result) throw new ServiceUnavailableException('Email delivery could not be confirmed. Check with the client before trying again.');
    return result;
  });
}
