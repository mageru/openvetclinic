import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, HttpException, Param, Patch, Post, Query, Req, Sse } from '@nestjs/common';
import pg, { type PoolClient } from 'pg';
import { BehaviorSubject, EMPTY, catchError, exhaustMap, filter, interval, merge, Subject, takeUntil, timer } from 'rxjs';
import { z } from 'zod';
import { isReversibleAppointmentMove } from '../shared/appointment-undo.js';
import { recordAttendance } from './attendance.js';
import { auditPermissionDenied, checkSession, CurrentUser, PassiveSession, RequireAnyPermission, RequirePermission, sessionRevocations, type AuthedRequest, type AuthUser } from './auth.js';
import { assignedEquipment, eligibleProviderGroups, findClinicConflict, lockClinicSettings, requiredEquipment, saveAppointmentEquipment, selectAppointmentResources } from './clinic-availability.js';
import { audit, databaseConfig, pool, scope, tenant, transaction } from './db.js';
import { queueReminders, suppressReminders } from './reminders.js';
import { date, found, id, parse, required, text, version } from './validation.js';
import { queueWaitlistOffer, type WaitlistSlot } from './waitlist-offers.js';
import { emitWebhookEvent, processDueWebhookDeliveries, reportDeliveryError } from './webhooks.js';

const transitions = {
  booked: ['confirmed', 'checked_in', 'no_show', 'cancelled'],
  confirmed: ['checked_in', 'no_show', 'cancelled'],
  checked_in: ['in_room', 'with_doctor', 'cancelled'],
  in_room: ['with_doctor', 'ready_for_checkout'],
  with_doctor: ['ready_for_checkout'],
  ready_for_checkout: ['with_doctor'],
  checked_out: [], no_show: [], cancelled: [],
} as const;
type Status = keyof typeof transitions;
const localSlot = { date, time: z.iso.time({ precision: -1 }) };
const optionalId = z.union([id, z.literal(''), z.null()]).transform(v => (v ? v : null));
const procedureFields = {
  drop_off_time: localSlot.time.nullish(),
  pick_up_time: localSlot.time.nullish(),
  pre_op_instructions: text(2000).optional(),
  fasting_hours: z.number().int().min(1).max(72).nullish(),
};
type ProcedureFields = z.output<z.ZodObject<typeof procedureFields>>;
const resourceFields = {
  room_id: optionalId.optional(),
  equipment_ids: z.array(id).max(100).optional(),
  duration_minutes: z.number().int().min(5).max(480).optional(),
};
const visitFields = {
  additional_patient_ids: z.array(id).max(9).optional(),
  video_link: z.union([z.url({ protocol: /^https$/ }).max(2048).refine(url =>
    url.startsWith('https://') && !new URL(url).username && !new URL(url).password,
  'Enter an HTTPS video link without credentials.'), z.literal(''), z.null()]).optional(),
};
const booking = z.object({
  patient_id: id,
  provider_id: id,
  technician_id: optionalId.optional().transform(v => v ?? null),
  type_id: required(40),
  ...localSlot,
  reason: required(500),
  override_reason: text(300).optional(),
  ...resourceFields,
  ...procedureFields,
  ...visitFields,
});
const seriesBooking = booking.extend({
  frequency: z.enum(['daily', 'weekly', 'biweekly', 'monthly']), occurrences: z.number().int().min(2).max(52),
});
const rescheduling = z.object({
  ...localSlot,
  provider_id: id.optional(),
  technician_id: optionalId.optional(),
  override_reason: text(300).optional(),
  version,
  ...resourceFields,
  ...procedureFields,
  ...visitFields,
});
const resolveReviewSchema = z.object({ version });
const bookingPreflight = booking.omit({ reason: true, override_reason: true });
const reschedulePreflight = rescheduling.omit({ override_reason: true }).extend({ exclude_appointment_id: id, version: version.optional() });
const roleFilterSchema = z.enum(['veterinarian', 'technician']).optional();
const calendarRange = z.object({ date: date.optional(), from: date.optional(), to: date.optional() })
  .refine(({ date, from, to }) => !from && !to || !date && from && to &&
    Date.parse(to) >= Date.parse(from) && Date.parse(to) - Date.parse(from) < 14 * 86400000, {
    message: 'Use either a date or a from/to range of up to 14 days.',
  });
const change = z.object({
  version, status: z.enum(['confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'no_show', 'cancelled']),
  reason: text(500).optional(), acknowledge_future: z.boolean().default(false), waive_fee: z.boolean().default(false),
  arrived_at: z.iso.datetime({ offset: true }).optional(),
}).refine((value) => value.status !== 'cancelled' || value.reason, { message: 'Enter a cancellation reason.' })
  .refine(({ arrived_at, status }) => !arrived_at || status === 'checked_in', {
    message: 'Arrival time is only valid for check-in.',
  });

const appointmentTaxColumn = ({ permissions }: AuthUser) =>
  permissions.includes('billing.read') || permissions.includes('estimate.read') ? 'c.tax_exempt,' : '';

const onSiteStatuses = "('checked_in','in_room','with_doctor','ready_for_checkout')";
const displayLocation = `COALESCE(a.physical_location,CASE a.status
  WHEN 'checked_in' THEN 'Lobby' WHEN 'ready_for_checkout' THEN 'Front desk'
  WHEN 'in_room' THEN COALESCE(room.name,'Exam room') WHEN 'with_doctor' THEN COALESCE(room.name,'Exam room') END)`;
const boardLocations = `
  SELECT * FROM (VALUES ('Lobby','lobby'),('Front desk','lobby'),('Exam room','exam'),
    ('Treatment','treatment'),('Surgery','treatment'),('Recovery','treatment')) AS basics(name,area)
  UNION ALL
  SELECT name,CASE WHEN lower(category)='exam' THEN 'exam' ELSE 'treatment' END FROM scheduling.resource
    WHERE (tenant_id,location_id)=($1,$2) AND active AND kind='room'
  UNION ALL
  SELECT 'Kennel ' || code || ' · ' || name,'boarding' FROM boarding.kennel
    WHERE (tenant_id,location_id)=($1,$2) AND active`;

export const appointmentPatients = `(SELECT json_agg(json_build_object('id',p.id,'name',p.name,'species',p.species,'breed',p.breed)
  ORDER BY (p.id=a.patient_id) DESC,p.name,p.id)
  FROM scheduling.appointment_patient ap
  JOIN registry.patient p ON (p.tenant_id,p.id)=(ap.tenant_id,ap.patient_id)
  WHERE (ap.tenant_id,ap.location_id,ap.appointment_id)=(a.tenant_id,a.location_id,a.id)
    AND p.client_id=a.client_id)`;

const appointments = (user: AuthUser) => `
  SELECT a.id, a.starts_at, a.ends_at, a.reason, a.status, a.status_at, a.version,
    a.video_link,a.booked_online,a.deposit_required_cents,t.is_telemedicine,${appointmentPatients} AS patients,
    a.series_id,a.occurrence_index,a.drop_off_at,a.pick_up_at,a.pre_op_instructions,a.fasting_hours,
    to_char(a.drop_off_at AT TIME ZONE l.time_zone, 'HH24:MI') AS drop_off_time,
    to_char(a.pick_up_at AT TIME ZONE l.time_zone, 'HH24:MI') AS pick_up_time,
    to_char(a.drop_off_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_drop_off_time,
    to_char(a.pick_up_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_pick_up_time,
    (a.starts_at AT TIME ZONE l.time_zone)::date::text AS local_date,
    to_char(a.starts_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_time,
    to_char(a.ends_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_end_time,
    p.id AS patient_id, p.name AS patient, p.species, p.breed, p.alerts, c.name AS client, c.id AS client_id,
    ${appointmentTaxColumn(user)}
    s.id AS provider_id, s.name AS provider, s.role AS provider_role,
    tech.id AS technician_id, tech.name AS technician,
    t.id AS type_id, t.name AS type, t.color AS type_color, t.requires_technician, t.is_procedure,
    a.room_id, room.name AS room_name, room.category AS room_category,
    ${displayLocation} AS physical_location,a.location_updated_at,
    COALESCE((SELECT json_agg(json_build_object('id',r.id,'name',r.name,'category',r.category) ORDER BY r.name,r.id)
      FROM scheduling.appointment_resource ar
      JOIN scheduling.resource r ON (r.tenant_id,r.location_id,r.id)=(ar.tenant_id,ar.location_id,ar.resource_id)
      WHERE (ar.tenant_id,ar.location_id,ar.appointment_id)=(a.tenant_id,a.location_id,a.id)), '[]') AS equipment,
    a.needs_scheduling_review, a.scheduling_review_note, a.shift_override_reason,
    EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
  FROM scheduling.appointment a
  JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
  JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
  JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(a.tenant_id,a.location_id,a.provider_id)
  LEFT JOIN identity.staff tech ON (tech.tenant_id,tech.location_id,tech.id)=(a.tenant_id,a.location_id,a.technician_id)
  JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
  LEFT JOIN scheduling.resource room ON (room.tenant_id,room.location_id,room.id)=(a.tenant_id,a.location_id,a.room_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
  WHERE a.tenant_id=$1 AND a.location_id=$2`;

const changes = new Subject<void>();
const listenerHealthy = new BehaviorSubject(false);
const videoBase = new URL(process.env.TELEMEDICINE_VIDEO_BASE_URL ?? 'https://meet.jit.si/');
if (videoBase.protocol !== 'https:' || videoBase.username || videoBase.password || videoBase.search || videoBase.hash) {
  throw new Error('TELEMEDICINE_VIDEO_BASE_URL must be an HTTPS URL without credentials, query or fragment.');
}

// The bounds are bound as parameters so the planner can estimate the date range; derived from a join, it cannot
// and scans whole tables.
async function localDays(from?: string | null, to?: string | null) {
  const { rows: [bounds] } = await pool.query<{ starts: Date; ends: Date }>(`
    SELECT COALESCE($3::date, today)::timestamp AT TIME ZONE time_zone AS starts,
      (COALESCE($4::date, $3::date, today) + 1)::timestamp AT TIME ZONE time_zone AS ends
    FROM (SELECT time_zone, (now() AT TIME ZONE time_zone)::date AS today FROM identity.location
      WHERE tenant_id=$1 AND id=$2) location`, [...scope, from ?? null, to ?? null]);
  return found(bounds, 'Clinic location');
}

export async function localStart(db: PoolClient, dateValue: string, timeValue: string) {
  const { rows: [result] } = await db.query<{ starts_at: Date; valid: boolean }>(`
    SELECT local_time AT TIME ZONE time_zone AS starts_at,
      (local_time AT TIME ZONE time_zone) AT TIME ZONE time_zone = local_time AS valid
    FROM identity.location CROSS JOIN (SELECT $3::date + $4::time AS local_time) slot
    WHERE tenant_id=$1 AND id=$2`, [...scope, dateValue, timeValue]);
  const slot = found(result, 'Clinic location');
  if (!slot.valid) throw new BadRequestException('This local time is skipped when the clocks change. Choose another time.');
  return slot.starts_at;
}

export function bookingConflict(error: unknown): never {
  const { code, constraint } = error as { code?: string; constraint?: string };
  if (code === '23P01') {
    if (constraint === 'appointment_room_overlap') throw new ConflictException('This room is already booked at that time. Choose another room or slot.');
    throw new ConflictException('This provider, technician, or patient is already booked at that time. Choose another slot.');
  }
  throw error;
}

async function procedureDetails(db: PoolClient, procedure: boolean, day: string, start: Date, end: Date, input: ProcedureFields) {
  if (!procedure && (input.drop_off_time || input.pick_up_time || input.pre_op_instructions || input.fasting_hours)) {
    throw new BadRequestException('Procedure details are only available for procedure appointments.');
  }
  const dropOff = input.drop_off_time ? await localStart(db, day, input.drop_off_time) : null;
  const pickUp = input.pick_up_time ? await localStart(db, day, input.pick_up_time) : null;
  if (dropOff && dropOff > start) throw new BadRequestException('Drop-off must be at or before the procedure starts.');
  if (pickUp && pickUp < end) throw new BadRequestException('Pick-up must be at or after the procedure ends.');
  return { dropOff, pickUp, instructions: input.pre_op_instructions ?? '', fasting: input.fasting_hours ?? null };
}

export async function lockStaffMembers(db: PoolClient, staffIds: string[], lock = true) {
  const unique = [...new Set(staffIds)].sort();
  if (!unique.length) return new Map<string, { id: string; name: string; role: string; active: boolean }>();
  const { rows } = await db.query<{ id: string; name: string; role: string; active: boolean }>(
    'SELECT id, name, role, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id = ANY($3::uuid[]) ORDER BY id' + (lock ? ' FOR UPDATE' : ''),
    [...scope, unique],
  );
  return new Map(rows.map(r => [r.id, r]));
}

export async function hasStaffOverlap(
  db: PoolClient,
  staffIds: string[],
  startsAt: Date,
  endsAt: Date,
  excludeAppointmentId?: string,
) {
  const unique = [...new Set(staffIds)];
  if (!unique.length) return false;
  const { rows } = await db.query<{ staff_id: string }>(`
    SELECT CASE WHEN provider_id = ANY($3::uuid[]) THEN provider_id ELSE technician_id END AS staff_id
    FROM scheduling.appointment
    WHERE tenant_id=$1 AND location_id=$2
      AND status NOT IN ('cancelled', 'no_show')
      AND ($6::uuid IS NULL OR id <> $6::uuid)
      AND (provider_id = ANY($3::uuid[]) OR technician_id = ANY($3::uuid[]))
      AND tstzrange(starts_at, ends_at) && tstzrange($4::timestamptz, $5::timestamptz)
    LIMIT 1`, [...scope, unique, startsAt, endsAt, excludeAppointmentId ?? null]);
  return rows.length > 0;
}

async function checkCrossRoleOverlap(db: PoolClient, staffIds: string[], startsAt: Date, endsAt: Date, excludeAppointmentId?: string) {
  if (await hasStaffOverlap(db, staffIds, startsAt, endsAt, excludeAppointmentId)) {
    throw new ConflictException('This provider, technician, or patient is already booked at that time. Choose another slot.');
  }
}

export async function findStaffShiftConflict(
  db: PoolClient,
  staffId: string,
  staffName: string,
  startsAt: Date,
  endsAt: Date,
): Promise<string | null> {
  const { rows: [slot] } = await db.query<{ local_start: string; local_end: string; shift_date: string }>(`
    SELECT
      to_char($3::timestamptz AT TIME ZONE l.time_zone, 'YYYY-MM-DD HH24:MI:SS') AS local_start,
      to_char($4::timestamptz AT TIME ZONE l.time_zone, 'YYYY-MM-DD HH24:MI:SS') AS local_end,
      ($3::timestamptz AT TIME ZONE l.time_zone)::date::text AS shift_date
    FROM identity.location l
    WHERE l.tenant_id=$1 AND l.id=$2`, [...scope, startsAt, endsAt]);
  if (!slot) return null;

  const { rows: shifts } = await db.query<{
    kind: string;
    overlaps: boolean;
    covers: boolean;
    start_str: string;
    end_str: string;
  }>(`
    SELECT kind,
      tsrange(shift_date + start_time, shift_date + end_time) && tsrange($4::timestamp, $5::timestamp) AS overlaps,
      tsrange(shift_date + start_time, shift_date + end_time) @> tsrange($4::timestamp, $5::timestamp) AS covers,
      to_char(start_time, 'HH24:MI') AS start_str,
      to_char(end_time, 'HH24:MI') AS end_str
    FROM scheduling.staff_shift
    WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3
      AND shift_date = $6::date
    ORDER BY start_time`, [...scope, staffId, slot.local_start, slot.local_end, slot.shift_date]);

  const timeOff = shifts.find(s => s.kind === 'time_off' && s.overlaps);
  if (timeOff) {
    return `${staffName} has time off (${timeOff.start_str}–${timeOff.end_str}) during this slot.`;
  }
  const brk = shifts.find(s => s.kind === 'break' && s.overlaps);
  if (brk) {
    return `${staffName} has a break (${brk.start_str}–${brk.end_str}) during this slot.`;
  }
  const workingShifts = shifts.filter(s => s.kind === 'shift' || s.kind === 'on_call');
  if (workingShifts.length > 0 && !workingShifts.some(s => s.covers)) {
    const hours = workingShifts.map(s => `${s.start_str}–${s.end_str}`).join(', ');
    return `${staffName} is only scheduled ${hours} on ${slot.shift_date}.`;
  }
  return null;
}

type EligibleProviderGroups = { eligible_provider_ids: string[]; eligible_primary_provider_ids: string[]; eligible_technician_ids: string[] };

function providerEligibilityError(type: EligibleProviderGroups, providerId: string, technicianId?: string | null) {
  if (type.eligible_provider_ids.length && !type.eligible_primary_provider_ids.includes(providerId)) {
    return 'Selected provider is not on the eligible provider list for this appointment type.';
  }
  if (technicianId && type.eligible_technician_ids.length && !type.eligible_technician_ids.includes(technicianId)) {
    return 'Selected assisting technician is not on the eligible provider list for this appointment type.';
  }
}

export async function offerOpenedSlot(db: PoolClient, slot: WaitlistSlot, appointmentId: string, actorId: string | null) {
  if (slot.starts_at.getTime() <= Date.now()) return;
  const { rows: [type] } = await db.query<EligibleProviderGroups & {
    active: boolean; provider_role: string; requires_technician: boolean;
    required_room_category: string | null; required_equipment_ids: string[];
  }>(`SELECT active,provider_role,requires_technician,required_room_category,${requiredEquipment},${eligibleProviderGroups}
    FROM scheduling.appointment_type t WHERE tenant_id=$1 AND id=$3`, [...scope, slot.type_id]);
  if (!type || (type.requires_technician && !slot.technician_id) || slot.provider_id === slot.technician_id) return;
  const staffIds = [slot.provider_id, ...(slot.technician_id ? [slot.technician_id] : [])];
  const { rows: staff } = await db.query<{ id: string; name: string; role: string }>(`
    SELECT id,name,role FROM identity.staff WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND active`, [...scope, staffIds]);
  if (staff.length !== staffIds.length || staff.some(member =>
    member.role !== (member.id === slot.provider_id ? type.provider_role : 'technician'))) return;
  if (providerEligibilityError(type, slot.provider_id, slot.technician_id)) return;
  const offer = await queueWaitlistOffer(db, slot, null, null, async candidate => {
    const currentId = candidate.current_appointment_id ?? undefined;
    if ((!type.active && !currentId) || await findClinicConflict(db, slot.starts_at, candidate.ends_at)
      || await hasStaffOverlap(db, staffIds, slot.starts_at, candidate.ends_at, currentId)) return false;
    for (const member of staff) {
      if (await findStaffShiftConflict(db, member.id, member.name, slot.starts_at, candidate.ends_at)) return false;
    }
    try {
      await selectAppointmentResources(db, {
        room_id: type.required_room_category ? undefined : candidate.room_id,
        equipment_ids: currentId ? await assignedEquipment(db, currentId) : undefined,
      }, type.required_room_category, type.required_equipment_ids, slot.starts_at, candidate.ends_at,
      currentId, candidate.room_id, false);
      return true;
    } catch (error) {
      if (error instanceof ConflictException) return false;
      throw error;
    }
  });
  if (offer) await audit(db, actorId, 'waitlist.offer.queued', offer.id, {
    subjectType: 'waitlist_offer', metadata: { opened_appointment_id: appointmentId },
  });
}

export async function offerCancelledSlot(db: PoolClient, appointmentId: string, actorId: string | null) {
  const { rows: [slot] } = await db.query<WaitlistSlot>(`
    SELECT type_id,provider_id,technician_id,starts_at,ends_at FROM scheduling.appointment
    WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='cancelled' AND starts_at>now()`, [...scope, appointmentId]);
  if (slot) await offerOpenedSlot(db, slot, appointmentId, actorId);
}

export async function listenForBoardChanges() {
  const listener = new pg.Client(databaseConfig);
  let retrying = false;
  function retry(error?: Error) {
    if (retrying) return;
    retrying = true;
    listenerHealthy.next(false);
    if (error) console.error('Board listener disconnected:', error.message);
    void listener.end().catch(() => {});
    setTimeout(() => void listenForBoardChanges(), 3000).unref();
  }
  listener.on('notification', ({ channel }) => {
    if (channel === 'ovc_board') changes.next();
    if (channel === 'ovc_webhooks') void processDueWebhookDeliveries().catch(reportDeliveryError);
  });
  listener.on('error', retry);
  listener.on('end', retry);
  try {
    await listener.connect();
    await listener.query('LISTEN ovc_board');
    await listener.query('LISTEN ovc_webhooks');
    if (!retrying) listenerHealthy.next(true);
  } catch (error) {
    retry(error instanceof Error ? error : undefined);
  }
}

export async function publishBoardChange(db: PoolClient) {
  await db.query("SELECT pg_notify('ovc_board', '')");
}

export async function recordTransition(db: PoolClient, actorId: string | null, appointmentId: string, revision: number, status: Status, reason?: string, occurredAt?: string, undo = false) {
  await db.query(`INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status, reason, occurred_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,now()))`, [...scope, appointmentId, revision, actorId, status, reason, occurredAt]);
  await audit(db, actorId, undo ? 'appointment.move_undone' : 'appointment.' + status +
    (actorId === null ? status === 'booked' ? '_online' : '.client_link' : ''), appointmentId);
  await emitWebhookEvent(status === 'booked' && !undo ? 'appointment.booked' : 'appointment.status_changed',
    { id: appointmentId, version: revision, status }, db);
  await publishBoardChange(db);
}

type BookingInput = z.output<typeof booking>;
type BookingSlot = Omit<BookingInput, 'date' | 'time' | 'reason' | keyof ProcedureFields> & {
  starts_at: Date; ends_at?: Date;
};

async function checkClinicSlot(db: PoolClient, start: Date, end: Date, allowOverride: boolean, overrideReason?: string) {
  const conflict = await findClinicConflict(db, start, end);
  if (conflict && !(allowOverride && overrideReason)) {
    throw new ConflictException(conflict + (allowOverride ? ' Choose another slot or enter an override reason.' : ' Choose another slot.'));
  }
  return conflict;
}

export function generatedVideoLink(roomId: string = randomUUID()) {
  return `${videoBase.href.replace(/\/$/, '')}/OpenVetClinic-${roomId}`;
}

function videoLink(appointmentId: string, isTelemedicine: boolean, link?: string | null) {
  if (!isTelemedicine) {
    if (link) throw new BadRequestException('Choose a video visit type to add a video link.');
    return null;
  }
  return link || generatedVideoLink(appointmentId);
}

export async function hasPatientOverlap(db: PoolClient, ids: string[], start: Date, end: Date, appointmentId?: string, clientId?: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM scheduling.appointment_patient ap
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(ap.tenant_id,ap.location_id,ap.appointment_id)
    WHERE ap.tenant_id=$1 AND ap.patient_id=ANY($2::uuid[]) AND a.id IS DISTINCT FROM $3::uuid
      AND a.status NOT IN ('cancelled','no_show') AND tstzrange(a.starts_at,a.ends_at) && tstzrange($4,$5)
      AND ($6::uuid IS NULL OR a.client_id=$6)
    LIMIT 1`, [tenant, ids, appointmentId ?? null, start, end, clientId ?? null]);
  return Boolean(rowCount);
}

async function validateVisitPatients(db: PoolClient, primary: string, additional: string[], start: Date, end: Date, appointmentId?: string, lock = true) {
  const primaryId = primary.toLowerCase();
  const ids = [...new Set([primaryId, ...additional.map(value => value.toLowerCase())])];
  const { rows } = await db.query<{ id: string; client_id: string; deceased: boolean; name: string; species: string; breed: string }>(`
    SELECT id,client_id,deceased,name,species,breed FROM registry.patient
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id ${lock ? 'FOR NO KEY UPDATE' : ''}`, [tenant, ids]);
  const patient = found(rows.find(row => row.id === primaryId), 'Patient');
  if (rows.length !== ids.length || rows.some(row => row.client_id !== patient.client_id)) {
    throw new BadRequestException('Select pets that belong to the same client.');
  }
  if (rows.some(row => row.deceased)) throw new ConflictException('Cannot schedule an appointment for a deceased patient.');
  if (await hasPatientOverlap(db, ids, start, end, appointmentId)) {
    throw new ConflictException('One of the pets already has an appointment at this time.');
  }
  return { patient, patients: ids.map(id => rows.find(row => row.id === id)!).map(({ id,name,species,breed }) => ({ id,name,species,breed })) };
}

async function saveVisitPatients(db: PoolClient, appointmentId: string, primaryId: string, patients: { id: string }[]) {
  await db.query(`DELETE FROM scheduling.appointment_patient
    WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND patient_id<>$4`, [...scope, appointmentId, primaryId]);
  await db.query(`INSERT INTO scheduling.appointment_patient (tenant_id,location_id,appointment_id,patient_id)
    SELECT $1,$2,$3,patient_id FROM unnest($4::uuid[]) patient_id ON CONFLICT DO NOTHING`,
  [...scope, appointmentId, patients.map(patient => patient.id)]);
}

function preflightWarnings(shifts: string[], clinic: string | null, allowClinicOverride: boolean) {
  return { conflicts: [
    ...shifts.map(message => ({ message, overridable: true })),
    ...(clinic ? [{ message: clinic, overridable: allowClinicOverride }] : []),
  ] };
}

export async function prepareBooking(db: PoolClient, entry: Omit<BookingInput, 'reason'> | BookingSlot, excludeAppointmentId?: string,
  allowClinicOverride = false, preferredRoomId?: string | null, preflight = false) {
  if (!preflight) await lockClinicSettings(db);
  const start = 'starts_at' in entry ? entry.starts_at : await localStart(db, entry.date, entry.time);
  const { rows: [typeRow] } = await db.query<EligibleProviderGroups & {
    id: string;
    duration_minutes: number;
    provider_role: string;
    requires_technician: boolean;
    is_procedure: boolean;
    is_telemedicine: boolean;
    active: boolean;
    required_room_category: string | null;
    required_equipment_ids: string[];
  }>(
    `SELECT id,duration_minutes,provider_role,requires_technician,is_procedure,is_telemedicine,active,required_room_category,${requiredEquipment},${eligibleProviderGroups}
      FROM scheduling.appointment_type t WHERE tenant_id=$1 AND id=$3`,
    [...scope, entry.type_id],
  );
  const apptType = found(typeRow, 'Appointment type');
  if (!apptType.active && !excludeAppointmentId) throw new ConflictException('This appointment type is inactive.');
  if (apptType.requires_technician && !entry.technician_id) {
    throw new BadRequestException('Select an assisting technician for this visit type.');
  }
  if (entry.technician_id && entry.technician_id === entry.provider_id) {
    throw new BadRequestException('Assisting technician must be different from the primary provider.');
  }
  const staffIds = [entry.provider_id, ...(entry.technician_id ? [entry.technician_id] : [])];
  const staffMap = await lockStaffMembers(db, staffIds, !preflight);
  const provider = staffMap.get(entry.provider_id);
  if (!provider || !provider.active || provider.role !== apptType.provider_role) {
    throw new BadRequestException(
      apptType.provider_role === 'technician'
        ? 'This visit type requires an active veterinary technician as the primary provider.'
        : 'This visit type requires an active veterinarian as the primary provider.',
    );
  }
  let tech: { id: string; name: string; role: string; active: boolean } | undefined;
  if (entry.technician_id) {
    tech = staffMap.get(entry.technician_id);
    if (!tech || !tech.active || tech.role !== 'technician') {
      throw new BadRequestException('Select an active veterinary technician to assist.');
    }
  }
  const eligibilityError = providerEligibilityError(apptType, provider.id, tech?.id);
  if (eligibilityError) throw new BadRequestException(eligibilityError);
  const endsAt = 'starts_at' in entry && entry.ends_at ? entry.ends_at :
    new Date(start.getTime() + (entry.duration_minutes ?? apptType.duration_minutes) * 60000);
  const additionalIds = entry.additional_patient_ids ?? (excludeAppointmentId
    ? (await db.query<{ patient_id: string }>(`SELECT patient_id FROM scheduling.appointment_patient
        WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND patient_id<>$4`,
      [...scope, excludeAppointmentId, entry.patient_id])).rows.map(row => row.patient_id)
    : []);
  const { patient, patients } = await validateVisitPatients(db, entry.patient_id, additionalIds, start, endsAt, excludeAppointmentId, !preflight);
  await checkCrossRoleOverlap(db, staffIds, start, endsAt, excludeAppointmentId);

  const conflicts: string[] = [];
  const providerConflict = await findStaffShiftConflict(db, provider.id, provider.name, start, endsAt);
  if (providerConflict) conflicts.push(providerConflict);
  if (tech) {
    const techConflict = await findStaffShiftConflict(db, tech.id, tech.name, start, endsAt);
    if (techConflict) conflicts.push(techConflict);
  }
  if (!preflight && conflicts.length && !entry.override_reason) {
    throw new ConflictException(conflicts.join(' ') + ' Choose another slot or enter an override reason.');
  }
  const clinicConflict = preflight ? await findClinicConflict(db, start, endsAt)
    : await checkClinicSlot(db, start, endsAt, allowClinicOverride, entry.override_reason);
  const resources = await selectAppointmentResources(db, {
    ...entry, room_id: entry.room_id === undefined && !apptType.required_room_category ? preferredRoomId : entry.room_id,
  }, apptType.required_room_category, apptType.required_equipment_ids, start, endsAt, excludeAppointmentId, preferredRoomId, !preflight);

  return {
    patient, patients, provider, tech, apptType, start, endsAt, clinicConflict, shiftConflicts: conflicts, ...resources,
    overrideReason: (conflicts.length || clinicConflict) && entry.override_reason ? entry.override_reason : '',
  };
}

export async function createAppointment(db: PoolClient, actorId: string | null, entry: BookingInput | (BookingSlot & { reason: string }),
  series?: { id: string; index: number }, allowClinicOverride = false, online?: { clientId: string; deposit: number }) {
  const { patient, patients, provider, tech, apptType, start, endsAt, overrideReason, clinicConflict, roomId, equipmentIds } =
    await prepareBooking(db, entry, undefined, allowClinicOverride);
  if (online && patient.client_id !== online.clientId) throw new BadRequestException('Choose pets from your own account.');
  const procedure = 'date' in entry ? await procedureDetails(db, apptType.is_procedure, entry.date, start, endsAt, entry) : {
    dropOff: null, pickUp: null, instructions: '', fasting: null,
  };
  const appointmentId = randomUUID();
  const { rows: [row] } = await db.query(`
    INSERT INTO scheduling.appointment (tenant_id, location_id, client_id, patient_id, provider_id, technician_id,
      type_id, starts_at, ends_at, reason, shift_override_reason, series_id, occurrence_index,
      drop_off_at,pick_up_at,pre_op_instructions,fasting_hours,room_id,id,video_link,booked_online,deposit_required_cents)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
    RETURNING id,status,version,shift_override_reason,series_id,occurrence_index,starts_at,ends_at,
      drop_off_at,pick_up_at,pre_op_instructions,fasting_hours,room_id,video_link,booked_online,deposit_required_cents`,
  [...scope, patient.client_id, entry.patient_id, provider.id, tech?.id ?? null, apptType.id, start, endsAt,
    entry.reason, overrideReason, series?.id ?? null, series?.index ?? null,
    procedure.dropOff, procedure.pickUp, procedure.instructions, procedure.fasting, roomId,
    appointmentId, videoLink(appointmentId, apptType.is_telemedicine, entry.video_link), Boolean(online), online?.deposit ?? 0]);
  await saveVisitPatients(db, row.id, patient.id, patients);
  if (equipmentIds.length) await saveAppointmentEquipment(db, row.id, equipmentIds);
  if (overrideReason) await audit(db, actorId, 'appointment.shift_override', row.id, {
    reason: overrideReason, metadata: clinicConflict ? { clinic_conflict: clinicConflict } : {},
  });
  await queueReminders(db, row.id);
  await recordTransition(db, actorId, row.id, row.version, 'booked');
  return { ...row, patients, is_telemedicine: apptType.is_telemedicine, equipment_ids: equipmentIds };
}

@Controller()
export class SchedulingController {
  @Get('clinic')
  async clinic() {
    const [{ rows: [clinic] }, { rows: staff }, { rows: types }] = await Promise.all([
      pool.query(`SELECT t.name, l.name AS location, l.time_zone, l.currency, l.locale, l.date_format, l.time_format, l.weight_unit,
        (now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM identity.location l JOIN identity.tenant t ON t.id=l.tenant_id
        WHERE l.tenant_id=$1 AND l.id=$2`, scope),
      pool.query(
        "SELECT id, name, role FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND role IN ('veterinarian', 'technician', 'kennel') AND active=true ORDER BY role, name",
        scope,
      ),
      pool.query(
        `SELECT id,name,duration_minutes,provider_role,requires_technician,color,is_procedure,is_telemedicine,required_room_category,
          ${requiredEquipment},${eligibleProviderGroups}
          FROM scheduling.appointment_type t WHERE tenant_id=$1 AND active ORDER BY name`,
        scope,
      ),
    ]);
    const doctors = staff.filter(s => s.role === 'veterinarian');
    const technicians = staff.filter(s => s.role === 'technician');
    const kennel_staff = staff.filter(s => s.role === 'kennel');
    return { ...found(clinic, 'Clinic'), providers: doctors, doctors, technicians, kennel_staff, types };
  }

  @RequirePermission('appointments.read')
  @Get('appointments')
  async list(
    @CurrentUser() user: AuthUser,
    @Query('date') rawDate?: string,
    @Query('provider_id') rawProviderId?: string,
    @Query('role') rawRole?: string,
    @Query('patient_id') rawPatient?: string,
    @Query('from') rawFrom?: string,
    @Query('to') rawTo?: string,
  ) {
    const range = parse(calendarRange, { date: rawDate, from: rawFrom, to: rawTo });
    const providerId = rawProviderId ? parse(id, rawProviderId) : null;
    const role = parse(roleFilterSchema, rawRole);
    if (rawPatient !== undefined) {
      return (await pool.query(appointments(user) + `
        AND a.patient_id=$3 AND a.starts_at>now() AND a.status IN ('booked','confirmed')
        ORDER BY a.starts_at,a.id`, [...scope, parse(id, rawPatient)])).rows;
    }
    const { starts, ends } = await localDays(range.from ?? range.date, range.to);
    return (await pool.query(appointments(user) + `
      AND a.starts_at >= $3 AND a.starts_at < $4
      AND ($5::uuid IS NULL OR a.provider_id = $5::uuid OR a.technician_id = $5::uuid)
      AND ($6::text IS NULL OR s.role = $6::text OR ($6::text = 'technician' AND a.technician_id IS NOT NULL))
      ORDER BY a.starts_at, a.id`, [...scope, starts, ends, providerId, role ?? null])).rows;
  }

  @RequireAnyPermission('appointments.read', 'clinical.read', 'billing.read', 'billing.write', 'estimate.read')
  @Get('appointments/:appointmentId')
  async appointment(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const params = [...scope, parse(id, rawId)];
    const query = user.permissions.includes('appointments.read') || user.permissions.includes('clinical.read')
      ? appointments(user)
      : `SELECT a.id, a.status, a.version, p.name AS patient, p.species, c.name AS client, s.name AS provider,
          ${appointmentTaxColumn(user)}
          EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
        FROM scheduling.appointment a
        JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
        JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(a.tenant_id,a.location_id,a.provider_id)
        WHERE a.tenant_id=$1 AND a.location_id=$2`;
    return found((await pool.query(query + ' AND a.id=$3', params)).rows[0], 'Appointment');
  }

  @RequirePermission('appointments.read')
  @Get('appointments/:appointmentId/reminders')
  async reminders(@Param('appointmentId') rawId: string) {
    const { rows: [row] } = await pool.query(`
      SELECT COALESCE((SELECT json_agg(r ORDER BY r.booking_version DESC, r.kind, r.channel)
        FROM (SELECT id, kind, channel, status, scheduled_at, sent_at, delivered_at, attempts, last_error, booking_version
          FROM scheduling.reminder
          WHERE (tenant_id,location_id,appointment_id)=(a.tenant_id,a.location_id,a.id)) r), '[]') AS reminders
      FROM scheduling.appointment a WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
    [...scope, parse(id, rawId)]);
    return found(row, 'Appointment').reminders;
  }

  @RequirePermission('appointments.read')
  @Sse('board/events')
  events(@Req() req: AuthedRequest) {
    const tokenHash = req.sessionTokenHash;
    const staffId = req.user?.id;
    const ttlMs = Math.max(0, (req.sessionExpiresAt ?? Date.now()) - Date.now());
    const revoked$ = sessionRevocations.pipe(
      filter(ev =>
        (Boolean(tokenHash) && ev.tokenHash === tokenHash)
        || (Boolean(staffId) && ev.staffId === staffId && (!ev.keepTokenHash || ev.keepTokenHash !== tokenHash))),
    );
    return merge(changes, listenerHealthy, interval(15000)).pipe(
      exhaustMap(async () => {
        const { user } = await checkSession(tokenHash!, false);
        if (!user.permissions.includes('appointments.read')) {
          await auditPermissionDenied(user, 'appointments.read', 'GET', req.path);
          throw new Error('Board access is no longer available.');
        }
        return { type: 'board', data: listenerHealthy.value ? 'live' : 'degraded' };
      }),
      takeUntil(merge(revoked$, timer(ttlMs))),
      catchError(() => EMPTY),
    );
  }

  @RequirePermission('appointments.read')
  @Get('board')
  async board(@CurrentUser() user: AuthUser) {
    const { starts, ends } = await localDays();
    return (await pool.query(appointments(user) + `
      AND (
        a.status IN ${onSiteStatuses}
        -- The padded ranges use the indexes; the date tests keep both passes of a repeated midnight.
        OR (a.status IN ('booked', 'confirmed')
          AND a.starts_at >= $3::timestamptz - interval '1 day' AND a.starts_at < $4::timestamptz + interval '1 day'
          AND (a.starts_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
        OR (a.status = 'checked_out'
          AND a.status_at >= $3::timestamptz - interval '1 day' AND a.status_at < $4::timestamptz + interval '1 day'
          AND (a.status_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
      )
      ORDER BY a.starts_at, a.id`, [...scope, starts, ends])).rows;
  }

  @RequirePermission('appointments.read')
  @Get('board/on-site')
  async onSite() {
    return (await pool.query(`
      WITH locations AS (${boardLocations}), options AS (
        SELECT DISTINCT ON (name) name,area FROM locations ORDER BY name,area
      ), on_site AS (
        SELECT a.id,p.id AS patient_id,p.name AS patient,'appointment' AS kind,a.status::text,a.status_at,
          a.id AS appointment_id,${displayLocation} AS physical_location,
          s.name AS provider,tech.name AS technician,a.location_updated_at,
          CASE WHEN a.physical_location IS NOT NULL OR a.status IN ('in_room','with_doctor') THEN 1 ELSE 2 END AS location_priority,
          GREATEST(CASE WHEN a.physical_location IS NOT NULL OR a.status IN ('in_room','with_doctor') THEN a.location_updated_at END,
            CASE WHEN a.status IN ('in_room','with_doctor') THEN a.status_at END) AS location_observed_at
        FROM scheduling.appointment a
        JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
        JOIN scheduling.appointment_patient ap
          ON (ap.tenant_id,ap.location_id,ap.appointment_id)=(a.tenant_id,a.location_id,a.id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(ap.tenant_id,ap.patient_id) AND p.client_id=a.client_id
        LEFT JOIN scheduling.resource room ON (room.tenant_id,room.location_id,room.id)=(a.tenant_id,a.location_id,a.room_id)
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(a.tenant_id,a.location_id,a.provider_id)
        LEFT JOIN identity.staff tech ON (tech.tenant_id,tech.location_id,tech.id)=(a.tenant_id,a.location_id,a.technician_id)
        WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.status IN ${onSiteStatuses}
          AND (NOT t.is_telemedicine OR a.physical_location IS NOT NULL)
        UNION ALL
        SELECT b.id,p.id,p.name,'boarding',b.status,b.checked_in_at,NULL,
          'Kennel ' || k.code || ' · ' || k.name,NULL,staff.name,NULL,1,b.checked_in_at
        FROM boarding.reservation b
        JOIN boarding.kennel k ON (k.tenant_id,k.location_id,k.id)=(b.tenant_id,b.location_id,b.kennel_id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(b.tenant_id,b.patient_id)
        LEFT JOIN identity.staff staff ON (staff.tenant_id,staff.location_id,staff.id)=(b.tenant_id,b.location_id,b.assigned_staff_id)
        WHERE (b.tenant_id,b.location_id)=($1,$2) AND b.status='checked_in'
        UNION ALL
        SELECT i.id,p.id,p.name,'inpatient',i.status,i.admitted_at,i.appointment_id,
          i.ward || ' · Kennel ' || k.code,s.name,tech.name,NULL,0,i.admitted_at
        FROM inpatient.admission i
        JOIN boarding.kennel k ON (k.tenant_id,k.location_id,k.id)=(i.tenant_id,i.location_id,i.kennel_id)
        JOIN registry.patient p ON (p.tenant_id,p.id)=(i.tenant_id,i.patient_id)
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(i.tenant_id,i.location_id,i.attending_vet_id)
        LEFT JOIN identity.staff tech ON (tech.tenant_id,tech.location_id,tech.id)=(i.tenant_id,i.location_id,i.assigned_tech_id)
        WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.status='admitted'
      ), unique_patients AS (
        SELECT DISTINCT ON (patient_id) * FROM on_site ORDER BY patient_id,
          location_priority,location_observed_at DESC NULLS LAST,status_at DESC,id
      )
      SELECT COALESCE((SELECT json_agg(o ORDER BY name) FROM options o),'[]') AS locations,
        COALESCE((SELECT json_agg(r ORDER BY r.status_at,r.patient,r.id) FROM (
          SELECT u.id,u.patient_id,u.patient,u.kind,u.status,u.status_at,u.appointment_id,u.physical_location,
            u.provider,u.technician,u.location_updated_at,
            CASE WHEN u.kind<>'appointment' THEN 'boarding' ELSE COALESCE(o.area,'exam') END AS area
          FROM unique_patients u LEFT JOIN options o ON o.name=u.physical_location
        ) r),'[]') AS patients`, scope)).rows[0];
  }

  @RequirePermission('appointments.status')
  @Patch('appointments/:appointmentId/location')
  moveLocation(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const { physical_location } = parse(z.object({ physical_location: required(300).nullable() }), raw);
    return transaction(async db => {
      const args = [...scope, appointmentId];
      const current = found((await db.query<{ on_site: boolean; physical_location: string | null; location_updated_at: Date | null }>(`
        SELECT status IN ${onSiteStatuses} AS on_site,physical_location,location_updated_at
        FROM scheduling.appointment WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, args)).rows[0], 'Appointment');
      if (!current.on_site) throw new ConflictException('Check the patient in before assigning a physical location.');
      if (physical_location !== null && !(await db.query(`
        SELECT 1 FROM (${boardLocations}) options WHERE name=$3`, [...scope, physical_location])).rowCount) {
        throw new BadRequestException('Choose an active clinic location.');
      }
      if (physical_location === current.physical_location) return { id: appointmentId,
        physical_location: current.physical_location, location_updated_at: current.location_updated_at };
      const { rows: [updated] } = await db.query(`
        UPDATE scheduling.appointment SET physical_location=$4,location_updated_at=clock_timestamp()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id,physical_location,location_updated_at`, [...args, physical_location]);
      await audit(db, user.id, 'appointment.location_changed', appointmentId,
        { metadata: { from: current.physical_location, to: physical_location } });
      await publishBoardChange(db);
      return updated;
    });
  }

  @RequirePermission('appointments.book')
  @Post('appointments/series')
  bookSeries(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const entry = parse(seriesBooking, raw);
    const allowClinicOverride = user.permissions.includes('schedules.manage');
    return transaction(async db => {
      const { patient, provider, tech, apptType, start } = await prepareBooking(db, entry, undefined, allowClinicOverride);
      if (start.getTime() <= Date.now()) throw new BadRequestException('The first occurrence must be in the future.');
      const { rows: [series] } = await db.query(`INSERT INTO scheduling.appointment_series
        (tenant_id,location_id,client_id,patient_id,provider_id,technician_id,type_id,reason,frequency,occurrences,local_time,start_date,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *,start_date::text`,
      [...scope, patient.client_id, entry.patient_id, provider.id, tech?.id ?? null,
        apptType.id, entry.reason, entry.frequency, entry.occurrences, entry.time, entry.date, user.id]);
      const { rows: days } = await db.query<{ index: number; date: string }>(`
        SELECT i+1 AS index, ($1::date+i*CASE $2::text
          WHEN 'daily' THEN interval '1 day' WHEN 'weekly' THEN interval '1 week'
          WHEN 'biweekly' THEN interval '2 weeks' ELSE interval '1 month' END)::date::text AS date
        FROM generate_series(0,$3::integer-1) i ORDER BY i`, [entry.date, entry.frequency, entry.occurrences]);
      const booked = [];
      for (const { index, date } of days) {
        booked.push(await createAppointment(db, user.id, { ...entry, date }, { id: series.id, index }, allowClinicOverride));
      }
      await audit(db, user.id, 'appointment.series.created', series.id, { metadata: { occurrences: booked.length } });
      return { ...series, appointments: booked };
    }).catch(bookingConflict);
  }

  @RequirePermission('appointments.read')
  @Get('appointments/series/:seriesId')
  async series(@CurrentUser() user: AuthUser, @Param('seriesId') rawId: string) {
    const params = [...scope, parse(id, rawId)];
    const { rows: [series] } = await pool.query(`SELECT *,start_date::text FROM scheduling.appointment_series
      WHERE (tenant_id,location_id,id)=($1,$2,$3)`, params);
    found(series, 'Appointment series');
    const { rows } = await pool.query(appointments(user) + ' AND a.series_id=$3 ORDER BY a.occurrence_index', params);
    return { ...series, appointments: rows };
  }

  @RequirePermission('appointments.status')
  @Post('appointments/series/:seriesId/cancel')
  @HttpCode(200)
  cancelSeries(@CurrentUser() user: AuthUser, @Param('seriesId') rawId: string, @Body() raw: unknown) {
    const seriesId = parse(id, rawId);
    const { reason } = parse(z.object({ reason: text(500).optional() }), raw ?? {});
    const cancellationReason = reason || 'Recurring series cancelled';
    return transaction(async db => {
      const { rows: [series] } = await db.query(`UPDATE scheduling.appointment_series SET status='cancelled'
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id,status`, [...scope, seriesId]);
      found(series, 'Appointment series');
      const { rows: cancelled } = await db.query(`UPDATE scheduling.appointment a SET status='cancelled',status_at=now(),version=a.version+1
        WHERE (a.tenant_id,a.location_id,a.series_id)=($1,$2,$3) AND a.status IN ('booked','confirmed') AND a.starts_at>now()
        AND NOT EXISTS (SELECT FROM inpatient.admission i WHERE (i.tenant_id,i.location_id,i.appointment_id)=(a.tenant_id,a.location_id,a.id)
          AND i.status='admitted')
        RETURNING a.id,a.version`, [...scope, seriesId]);
      for (const a of cancelled) {
        await suppressReminders(db, a.id, cancellationReason);
        await recordTransition(db, user.id, a.id, a.version, 'cancelled', cancellationReason);
        await recordAttendance(db, a.id, 'cancelled', user.id);
        await offerCancelledSlot(db, a.id, user.id);
      }
      await audit(db, user.id, 'appointment.series.cancelled', seriesId, { reason: cancellationReason, metadata: { occurrences: cancelled.length } });
      return { ...series, cancelled_count: cancelled.length };
    });
  }

  @RequirePermission('appointments.book')
  @Post('appointments')
  book(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const entry = parse(booking, raw);
    return transaction(db => createAppointment(db, user.id, entry, undefined, user.permissions.includes('schedules.manage'))).catch(bookingConflict);
  }

  @RequirePermission('appointments.book')
  @PassiveSession()
  @Post('appointments/check-conflicts')
  @HttpCode(200)
  async checkConflicts(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const allowClinicOverride = user.permissions.includes('schedules.manage');
    try {
      if (typeof raw === 'object' && raw && 'exclude_appointment_id' in raw) {
        const { exclude_appointment_id: appointmentId, ...input } = parse(reschedulePreflight, raw);
        return await this.moveAppointment(user, appointmentId, input, true);
      }
      const input = parse(bookingPreflight, raw);
      return await transaction(async db => {
        await db.query('SET TRANSACTION READ ONLY');
        const slot = await prepareBooking(db, input, undefined, allowClinicOverride, undefined, true);
        return preflightWarnings(slot.shiftConflicts, slot.clinicConflict, allowClinicOverride);
      });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 409) {
        return { conflicts: [{ message: error.message, overridable: false }] };
      }
      throw error;
    }
  }

  @RequirePermission('appointments.book')
  @Patch('appointments/:appointmentId')
  reschedule(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    return this.moveAppointment(user, parse(id, rawId), parse(rescheduling, raw));
  }

  private moveAppointment(user: AuthUser, appointmentId: string,
    input: Omit<z.output<typeof rescheduling>, 'version'> & { version?: number }, preflight = false) {
    return transaction(async db => {
      if (preflight) await db.query('SET TRANSACTION READ ONLY');
      else await lockClinicSettings(db);
      const { rows: [existing] } = await db.query<EligibleProviderGroups & {
        id: string;
        patient_id: string;
        additional_patient_ids: string[];
        video_link: string | null;
        is_telemedicine: boolean;
        provider_id: string;
        technician_id: string | null;
        type_id: string;
        duration_ms: string;
        status: Status;
        version: number;
        provider_role: string;
        requires_technician: boolean;
        is_procedure: boolean;
        room_id: string | null;
        required_room_category: string | null;
        required_equipment_ids: string[];
        drop_off_time: string | null;
        pick_up_time: string | null;
        pre_op_instructions: string;
        fasting_hours: number | null;
      }>(`
        SELECT a.id,a.patient_id,a.video_link,t.is_telemedicine,a.provider_id,a.technician_id,a.type_id,
          ARRAY(SELECT ap.patient_id FROM scheduling.appointment_patient ap
            JOIN registry.patient pet ON (pet.tenant_id,pet.id)=(ap.tenant_id,ap.patient_id)
            WHERE (ap.tenant_id,ap.location_id,ap.appointment_id)=(a.tenant_id,a.location_id,a.id)
              AND ap.patient_id<>a.patient_id AND pet.client_id=a.client_id) AS additional_patient_ids,
          (EXTRACT(EPOCH FROM (a.ends_at - a.starts_at)) * 1000)::bigint::text AS duration_ms,
          a.status, a.version, t.provider_role, t.requires_technician,t.is_procedure,
          a.room_id,t.required_room_category,${requiredEquipment},${eligibleProviderGroups},
          to_char(a.drop_off_at AT TIME ZONE l.time_zone,'HH24:MI') AS drop_off_time,
          to_char(a.pick_up_at AT TIME ZONE l.time_zone,'HH24:MI') AS pick_up_time,
          a.pre_op_instructions,a.fasting_hours
        FROM scheduling.appointment a
        JOIN scheduling.appointment_type t ON (t.tenant_id, t.id) = (a.tenant_id, a.type_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3 ${preflight ? '' : 'FOR UPDATE OF a'}`, [...scope, appointmentId]);
      if (!existing || (input.version !== undefined && existing.version !== input.version) || !['booked', 'confirmed'].includes(existing.status)) {
        throw new ConflictException('This appointment changed or is no longer scheduled. Refresh the schedule and try again.');
      }
      const nextProviderId = input.provider_id ?? existing.provider_id;
      const nextTechId = input.technician_id !== undefined ? input.technician_id : existing.technician_id;
      if (existing.requires_technician && !nextTechId) {
        throw new BadRequestException('Select an assisting technician for this visit type.');
      }
      if (nextTechId && nextTechId === nextProviderId) {
        throw new BadRequestException('Assisting technician must be different from the primary provider.');
      }
      const staffIds = [nextProviderId, ...(nextTechId ? [nextTechId] : [])];
      const staffMap = await lockStaffMembers(db, staffIds, !preflight);
      const provider = staffMap.get(nextProviderId);
      if (!provider || !provider.active || provider.role !== existing.provider_role) {
        throw new BadRequestException('Selected provider is not eligible for this appointment type.');
      }
      let tech: { id: string; name: string; role: string; active: boolean } | undefined;
      if (nextTechId) {
        tech = staffMap.get(nextTechId);
        if (!tech || !tech.active || tech.role !== 'technician') {
          throw new BadRequestException('Selected assisting technician is not active.');
        }
      }
      const eligibilityError = providerEligibilityError(existing, provider.id, tech?.id);
      if (eligibilityError) throw new BadRequestException(eligibilityError);
      const start = await localStart(db, input.date, input.time);
      const endsAt = new Date(start.getTime() + (input.duration_minutes === undefined
        ? Number(existing.duration_ms) : input.duration_minutes * 60000));
      const { patients } = await validateVisitPatients(db, existing.patient_id,
        input.additional_patient_ids ?? existing.additional_patient_ids, start, endsAt, appointmentId, !preflight);
      const nextLink = preflight ? null : input.video_link === undefined && existing.video_link ? existing.video_link
        : videoLink(appointmentId, existing.is_telemedicine, input.video_link);
      const procedure = preflight ? { dropOff: null, pickUp: null, instructions: '', fasting: null }
        : await procedureDetails(db, existing.is_procedure, input.date, start, endsAt, existing.is_procedure ? {
        drop_off_time: input.drop_off_time === undefined ? existing.drop_off_time : input.drop_off_time,
        pick_up_time: input.pick_up_time === undefined ? existing.pick_up_time : input.pick_up_time,
        pre_op_instructions: input.pre_op_instructions ?? existing.pre_op_instructions,
        fasting_hours: input.fasting_hours === undefined ? existing.fasting_hours : input.fasting_hours,
      } : input);
      await checkCrossRoleOverlap(db, staffIds, start, endsAt, appointmentId);

      const conflicts: string[] = [];
      const providerConflict = await findStaffShiftConflict(db, provider.id, provider.name, start, endsAt);
      if (providerConflict) conflicts.push(providerConflict);
      if (tech) {
        const techConflict = await findStaffShiftConflict(db, tech.id, tech.name, start, endsAt);
        if (techConflict) conflicts.push(techConflict);
      }
      if (!preflight && conflicts.length && !input.override_reason) {
        throw new ConflictException(conflicts.join(' ') + ' Choose another slot or enter an override reason.');
      }

      const allowClinicOverride = user.permissions.includes('schedules.manage');
      const clinicConflict = preflight ? await findClinicConflict(db, start, endsAt)
        : await checkClinicSlot(db, start, endsAt, allowClinicOverride, input.override_reason);
      const { roomId, equipmentIds } = await selectAppointmentResources(db, {
        room_id: input.room_id === undefined && !existing.required_room_category ? existing.room_id : input.room_id,
        equipment_ids: input.equipment_ids ?? await assignedEquipment(db, appointmentId),
      }, existing.required_room_category, existing.required_equipment_ids, start, endsAt, appointmentId,
      input.room_id === undefined ? existing.room_id : undefined, !preflight);
      if (preflight) return preflightWarnings(conflicts, clinicConflict, allowClinicOverride);
      const overrideReason = (conflicts.length || clinicConflict) && input.override_reason ? input.override_reason : '';
      const { rows: [updated] } = await db.query(`
        WITH original AS (
          SELECT starts_at,ends_at,provider_id,technician_id,drop_off_at,pick_up_at,pre_op_instructions,fasting_hours FROM scheduling.appointment
          WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND version=$8 AND status IN ('booked', 'confirmed')
          FOR UPDATE
        )
        UPDATE scheduling.appointment a
        SET starts_at=$4, ends_at=$5, provider_id=$6, technician_id=$7,
          drop_off_at=$10,pick_up_at=$11,pre_op_instructions=$12,fasting_hours=$13,room_id=$14,video_link=$15,
          needs_scheduling_review=false, scheduling_review_note='', shift_override_reason=$9, version=a.version+1,
          message_revision=a.message_revision + CASE WHEN
            ROW(original.starts_at,original.ends_at,original.provider_id,original.technician_id,
              original.drop_off_at,original.pick_up_at,original.pre_op_instructions,original.fasting_hours)
              IS DISTINCT FROM ROW($4,$5,$6,$7,$10,$11,$12,$13)
            THEN 1 ELSE 0 END
        FROM original WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)
        RETURNING a.id, a.status, a.version, a.starts_at, a.ends_at, a.provider_id, a.technician_id, a.shift_override_reason,
          a.drop_off_at,a.pick_up_at,a.pre_op_instructions,a.fasting_hours,a.room_id,a.video_link,
          ROW(original.starts_at,original.ends_at,original.provider_id,original.technician_id,original.drop_off_at,
            original.pick_up_at,original.pre_op_instructions,original.fasting_hours) IS DISTINCT FROM
            ROW(a.starts_at,a.ends_at,a.provider_id,a.technician_id,a.drop_off_at,a.pick_up_at,a.pre_op_instructions,a.fasting_hours) AS schedule_changed`,
        [...scope, appointmentId, start, endsAt, provider.id, tech?.id ?? null, input.version, overrideReason,
          procedure.dropOff, procedure.pickUp, procedure.instructions, procedure.fasting, roomId, nextLink]);
      if (!updated) {
        throw new ConflictException('This appointment changed or is no longer scheduled. Refresh the schedule and try again.');
      }
      await saveAppointmentEquipment(db, appointmentId, equipmentIds);
      await saveVisitPatients(db, appointmentId, existing.patient_id, patients);
      if (overrideReason) await audit(db, user.id, 'appointment.shift_override', appointmentId, {
        reason: overrideReason, metadata: clinicConflict ? { clinic_conflict: clinicConflict } : {},
      });
      const { schedule_changed, ...appointment } = updated;
      await audit(db, user.id, 'appointment.rescheduled', appointmentId);
      if (schedule_changed) {
        await suppressReminders(db, appointmentId, 'Appointment rescheduled');
        await queueReminders(db, appointmentId);
      }
      await publishBoardChange(db);
      return { ...appointment, patients, is_telemedicine: existing.is_telemedicine, equipment_ids: equipmentIds };
    }).catch(bookingConflict);
  }

  @RequirePermission('appointments.book')
  @Post('appointments/:appointmentId/resolve-review')
  @HttpCode(200)
  resolveReview(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(resolveReviewSchema, raw);
    return transaction(async db => {
      const { rows: [updated] } = await db.query(`
        UPDATE scheduling.appointment
        SET needs_scheduling_review=false, scheduling_review_note='', version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND version=$4
        RETURNING id, status, version, needs_scheduling_review`,
        [...scope, appointmentId, input.version]);
      if (!updated) throw new ConflictException('Appointment changed. Refresh and try again.');
      await audit(db, user.id, 'appointment.review_resolved', appointmentId);
      await publishBoardChange(db);
      return updated;
    });
  }

  @RequirePermission('appointments.status')
  @Post('appointments/:appointmentId/status/undo')
  @HttpCode(200)
  undoMove(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const values = [...scope, parse(id, rawId)];
    const input = parse(z.object({ version }), raw);
    return transaction(async db => {
      const { rows: [current] } = await db.query<{ status: Status; version: number }>(
        `SELECT status,version FROM scheduling.appointment WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, values);
      const row = found(current, 'Appointment');
      if (row.version !== input.version || !isReversibleAppointmentMove(row.status)) {
        throw new ConflictException('This move is no longer available to undo. Refresh the schedule.');
      }
      const { rows: [last, prior] } = await db.query<{ version: number; status: Status; actor_id: string;
        occurred_at: Date; recent: boolean; reason: string | null }>(`
        SELECT version,status,actor_id,occurred_at,reason,occurred_at>=now()-interval '20 seconds' AS recent
        FROM scheduling.transition WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3)
        ORDER BY version DESC LIMIT 2`, values);
      if (!last || !prior || last.version !== row.version || last.status !== row.status ||
          last.actor_id !== user.id || !last.recent || last.reason === 'Undo appointment move' ||
          !(transitions[prior.status] as readonly Status[]).includes(row.status)) {
        throw new ConflictException('This move is no longer available to undo. Refresh the schedule.');
      }
      const { rows: [updated] } = await db.query<{ id: string; version: number; status: Status }>(`
        UPDATE scheduling.appointment SET status=$4,status_at=$5,version=version+1
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id,status,version`,
      [...values, prior.status, prior.occurred_at]);
      await recordTransition(db, user.id, updated.id, updated.version, updated.status, 'Undo appointment move', undefined, true);
      return updated;
    });
  }

  @RequirePermission('appointments.status')
  @Post('appointments/:appointmentId/status')
  @HttpCode(200)
  advance(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const next = parse(change, raw);
    if (next.waive_fee && !user.permissions.includes('billing.override')) {
      throw new ForbiddenException('Waiving attendance fees requires billing override permission.');
    }
    const receivedAt = Date.now();
    const reportedArrival = next.arrived_at ? Date.parse(next.arrived_at) : undefined;
    if (reportedArrival !== undefined && reportedArrival > receivedAt + 5 * 60_000) {
      throw new BadRequestException('Arrival time cannot be more than five minutes in the future.');
    }
    const submittedArrival = reportedArrival !== undefined && reportedArrival > receivedAt
      ? new Date(receivedAt).toISOString() : next.arrived_at;
    return transaction(async (db) => {
      const values = [...scope, appointmentId];
      const { rows: [result] } = await db.query<{
        status: Status; version: number; patient_id: string; future: boolean; arrival_too_early: boolean | null; arrived_at: string | null;
      }>(`
        SELECT a.status, a.version, a.patient_id, arrival.checked_in_at::text AS arrived_at,
          (a.starts_at AT TIME ZONE l.time_zone)::date >
            (COALESCE(arrival.checked_in_at,now()) AT TIME ZONE l.time_zone)::date AS future,
          $4::timestamptz < COALESCE(prior.status_at - interval '5 minutes', a.starts_at - interval '24 hours')
            AS arrival_too_early
        FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        LEFT JOIN LATERAL (
          SELECT t.occurred_at AS booked_at FROM scheduling.transition t
          WHERE (t.tenant_id,t.location_id,t.appointment_id)=(a.tenant_id,a.location_id,a.id)
            AND t.version=1 AND t.status='booked'
        ) booking ON true
        CROSS JOIN LATERAL (
          SELECT GREATEST(booking.booked_at, CASE WHEN a.status='confirmed' THEN a.status_at END) AS status_at
        ) prior
        CROSS JOIN LATERAL (
          SELECT CASE WHEN $4::timestamptz IS NOT NULL THEN GREATEST($4::timestamptz,prior.status_at) END AS checked_in_at
        ) arrival
        WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3 FOR UPDATE OF a`, [...values, submittedArrival]);
      const row = found(result, 'Appointment');
      if (row.version !== next.version) throw new ConflictException('Appointment changed. Refresh and try again.');
      if (!(transitions[row.status] as readonly Status[]).includes(next.status)) {
        throw new ConflictException('This move is not available from the current status.');
      }
      if (row.arrival_too_early) throw new BadRequestException('Arrival time is before this appointment could be checked in.');
      const arrivedAt = row.arrived_at ?? undefined;
      if (next.status === 'checked_in' && row.future && !next.acknowledge_future) {
        throw new ConflictException('This appointment is scheduled for a future date. Confirm early check-in to continue.');
      }
      if (next.status === 'cancelled') {
        const inpatient = await db.query(`SELECT 1 FROM inpatient.admission
          WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND status='admitted'`, values);
        if (inpatient.rowCount) throw new ConflictException('Discharge the inpatient before cancelling this appointment.');
      }
      const { rows: [updated] } = await db.query(`UPDATE scheduling.appointment
        SET status=$4,status_at=COALESCE($5::timestamptz,clock_timestamp()),version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id,status,version`, [...values, next.status, arrivedAt]);
      if (next.status === 'checked_in') {
        const { rows: [visit] } = await db.query(`INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
          VALUES ($1,$2,$3,$4,COALESCE($5::timestamptz,now())) RETURNING id`,
          [...values, row.patient_id, arrivedAt]);
        await db.query(`UPDATE clinical.intake_form_requests SET visit_id=$4
          WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND visit_id IS NULL`, [...values, visit.id]);
      }
      if (next.status !== 'confirmed') await suppressReminders(db, appointmentId, 'Appointment is no longer upcoming');
      await recordTransition(db, user.id, appointmentId, updated.version, next.status, next.reason, arrivedAt);
      if (next.status === 'no_show' || next.status === 'cancelled') {
        await recordAttendance(db, appointmentId, next.status, user.id, next.waive_fee, next.reason || 'Waived by staff');
      }
      if (next.status === 'cancelled') await offerCancelledSlot(db, appointmentId, user.id);
      return updated;
    });
  }
}
