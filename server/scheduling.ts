import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Sse } from '@nestjs/common';
import pg, { type PoolClient } from 'pg';
import { BehaviorSubject, EMPTY, catchError, exhaustMap, filter, interval, merge, Subject, takeUntil, timer } from 'rxjs';
import { z } from 'zod';
import { auditPermissionDenied, checkSession, CurrentUser, RequireAnyPermission, RequirePermission, sessionRevocations, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, databaseConfig, pool, scope, tenant, transaction } from './db.js';
import { queueReminders, suppressReminders } from './reminders.js';
import { date, found, id, parse, required, text, version } from './validation.js';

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
const optionalId = z.union([id, z.literal(''), z.null()]).optional().transform(v => (v ? v : null));
const booking = z.object({
  patient_id: id,
  provider_id: id,
  technician_id: optionalId,
  type_id: required(40),
  ...localSlot,
  reason: required(500),
  override_reason: text(300).optional(),
});
const rescheduling = z.object({
  ...localSlot,
  provider_id: id.optional(),
  technician_id: optionalId,
  override_reason: text(300).optional(),
  version,
});
const resolveReviewSchema = z.object({ version });
const roleFilterSchema = z.enum(['veterinarian', 'technician']).optional();
const change = z.object({
  version, status: z.enum(['confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'no_show', 'cancelled']),
  reason: text(500).optional(), acknowledge_future: z.boolean().default(false),
}).refine((value) => value.status !== 'cancelled' || value.reason, { message: 'Enter a cancellation reason.' });

const appointmentTaxColumn = ({ permissions }: AuthUser) =>
  permissions.includes('billing.read') || permissions.includes('estimate.read') ? 'c.tax_exempt,' : '';

const appointments = (user: AuthUser) => `
  SELECT a.id, a.starts_at, a.ends_at, a.reason, a.status, a.status_at, a.version,
    (a.starts_at AT TIME ZONE l.time_zone)::date::text AS local_date,
    to_char(a.starts_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_time,
    to_char(a.ends_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_end_time,
    p.id AS patient_id, p.name AS patient, p.species, p.breed, p.alerts, c.name AS client, c.id AS client_id,
    ${appointmentTaxColumn(user)}
    s.id AS provider_id, s.name AS provider, s.role AS provider_role,
    tech.id AS technician_id, tech.name AS technician,
    t.id AS type_id, t.name AS type, t.color AS type_color, t.requires_technician,
    a.needs_scheduling_review, a.scheduling_review_note, a.shift_override_reason,
    EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
  FROM scheduling.appointment a
  JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
  JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
  JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(a.tenant_id,a.location_id,a.provider_id)
  LEFT JOIN identity.staff tech ON (tech.tenant_id,tech.location_id,tech.id)=(a.tenant_id,a.location_id,a.technician_id)
  JOIN scheduling.appointment_type t ON (t.tenant_id,t.id)=(a.tenant_id,a.type_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
  WHERE a.tenant_id=$1 AND a.location_id=$2`;

const changes = new Subject<void>();
const listenerHealthy = new BehaviorSubject(false);

async function localStart(db: PoolClient, dateValue: string, timeValue: string) {
  const { rows: [result] } = await db.query<{ starts_at: Date; valid: boolean }>(`
    SELECT local_time AT TIME ZONE time_zone AS starts_at,
      (local_time AT TIME ZONE time_zone) AT TIME ZONE time_zone = local_time AS valid
    FROM identity.location CROSS JOIN (SELECT $3::date + $4::time AS local_time) slot
    WHERE tenant_id=$1 AND id=$2`, [...scope, dateValue, timeValue]);
  const slot = found(result, 'Clinic location');
  if (!slot.valid) throw new BadRequestException('This local time is skipped when the clocks change. Choose another time.');
  return slot.starts_at;
}

function bookingConflict(error: unknown): never {
  if ((error as { code?: string }).code === '23P01') {
    throw new ConflictException('This provider, technician, or patient is already booked at that time. Choose another slot.');
  }
  throw error;
}

async function lockStaffMembers(db: PoolClient, staffIds: string[]) {
  const unique = [...new Set(staffIds)].sort();
  if (!unique.length) return new Map<string, { id: string; name: string; role: string; active: boolean }>();
  const { rows } = await db.query<{ id: string; name: string; role: string; active: boolean }>(
    'SELECT id, name, role, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id = ANY($3::uuid[]) ORDER BY id FOR UPDATE',
    [...scope, unique],
  );
  return new Map(rows.map(r => [r.id, r]));
}

async function checkCrossRoleOverlap(
  db: PoolClient,
  staffIds: string[],
  startsAt: Date,
  endsAt: Date,
  excludeAppointmentId?: string,
) {
  const unique = [...new Set(staffIds)];
  if (!unique.length) return;
  const { rows } = await db.query<{ staff_id: string }>(`
    SELECT CASE WHEN provider_id = ANY($3::uuid[]) THEN provider_id ELSE technician_id END AS staff_id
    FROM scheduling.appointment
    WHERE tenant_id=$1 AND location_id=$2
      AND status NOT IN ('cancelled', 'no_show')
      AND ($6::uuid IS NULL OR id <> $6::uuid)
      AND (provider_id = ANY($3::uuid[]) OR technician_id = ANY($3::uuid[]))
      AND tstzrange(starts_at, ends_at) && tstzrange($4::timestamptz, $5::timestamptz)
    LIMIT 1`, [...scope, unique, startsAt, endsAt, excludeAppointmentId ?? null]);
  if (rows.length) {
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
  listener.on('notification', () => changes.next());
  listener.on('error', retry);
  listener.on('end', retry);
  try {
    await listener.connect();
    await listener.query('LISTEN ovc_board');
    if (!retrying) listenerHealthy.next(true);
  } catch (error) {
    retry(error instanceof Error ? error : undefined);
  }
}

export async function publishBoardChange(db: PoolClient) {
  await db.query("SELECT pg_notify('ovc_board', '')");
}

export async function recordTransition(db: PoolClient, actorId: string | null, appointmentId: string, revision: number, status: Status, reason?: string) {
  await db.query(`INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...scope, appointmentId, revision, actorId, status, reason]);
  await audit(db, actorId, 'appointment.' + status + (actorId === null ? '.client_link' : ''), appointmentId);
  await publishBoardChange(db);
}

@Controller()
export class SchedulingController {
  @Get('clinic')
  async clinic() {
    const [{ rows: [clinic] }, { rows: staff }, { rows: types }] = await Promise.all([
      pool.query(`SELECT t.name, l.name AS location, l.time_zone, l.currency,
        (now() AT TIME ZONE l.time_zone)::date::text AS today
        FROM identity.location l JOIN identity.tenant t ON t.id=l.tenant_id
        WHERE l.tenant_id=$1 AND l.id=$2`, scope),
      pool.query(
        "SELECT id, name, role FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND role IN ('veterinarian', 'technician', 'kennel') AND active=true ORDER BY role, name",
        scope,
      ),
      pool.query(
        'SELECT id, name, duration_minutes, provider_role, requires_technician, color FROM scheduling.appointment_type WHERE tenant_id=$1 ORDER BY name',
        [tenant],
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
  ) {
    const day = parse(date.optional(), rawDate);
    const providerId = rawProviderId ? parse(id, rawProviderId) : null;
    const role = parse(roleFilterSchema, rawRole);
    return (await pool.query(appointments(user) + `
      AND a.starts_at >= COALESCE($3::date, (now() AT TIME ZONE l.time_zone)::date)::timestamp AT TIME ZONE l.time_zone
      AND a.starts_at < (COALESCE($3::date, (now() AT TIME ZONE l.time_zone)::date) + 1)::timestamp AT TIME ZONE l.time_zone
      AND ($4::uuid IS NULL OR a.provider_id = $4::uuid OR a.technician_id = $4::uuid)
      AND ($5::text IS NULL OR s.role = $5::text OR ($5::text = 'technician' AND a.technician_id IS NOT NULL))
      ORDER BY a.starts_at, a.id`, [...scope, day, providerId, role ?? null])).rows;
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
    return (await pool.query(appointments(user) + `
      AND (
        a.status IN ('checked_in', 'in_room', 'with_doctor', 'ready_for_checkout')
        OR (a.status IN ('booked', 'confirmed')
          AND (a.starts_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
        OR (a.status = 'checked_out'
          AND (a.status_at AT TIME ZONE l.time_zone)::date = (now() AT TIME ZONE l.time_zone)::date)
      )
      ORDER BY a.starts_at, a.id`, scope)).rows;
  }

  @RequirePermission('appointments.book')
  @Post('appointments')
  async book(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const entry = parse(booking, raw);
    return transaction(async (db) => {
      const { rows: [patient] } = await db.query<{ deceased: boolean }>(`SELECT deceased FROM registry.patient
        WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, entry.patient_id]);
      if (found(patient, 'Patient').deceased) throw new ConflictException('Cannot schedule an appointment for a deceased patient.');
      const start = await localStart(db, entry.date, entry.time);
      const { rows: [typeRow] } = await db.query<{
        id: string;
        duration_minutes: number;
        provider_role: string;
        requires_technician: boolean;
      }>(
        'SELECT id, duration_minutes, provider_role, requires_technician FROM scheduling.appointment_type WHERE tenant_id=$1 AND id=$2',
        [tenant, entry.type_id],
      );
      const apptType = found(typeRow, 'Appointment type');
      if (apptType.requires_technician && !entry.technician_id) {
        throw new BadRequestException('Select an assisting technician for this visit type.');
      }
      if (entry.technician_id && entry.technician_id === entry.provider_id) {
        throw new BadRequestException('Assisting technician must be different from the primary provider.');
      }
      const staffIds = [entry.provider_id, ...(entry.technician_id ? [entry.technician_id] : [])];
      const staffMap = await lockStaffMembers(db, staffIds);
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
      const endsAt = new Date(start.getTime() + apptType.duration_minutes * 60000);
      await checkCrossRoleOverlap(db, staffIds, start, endsAt);

      const conflicts: string[] = [];
      const providerConflict = await findStaffShiftConflict(db, provider.id, provider.name, start, endsAt);
      if (providerConflict) conflicts.push(providerConflict);
      if (tech) {
        const techConflict = await findStaffShiftConflict(db, tech.id, tech.name, start, endsAt);
        if (techConflict) conflicts.push(techConflict);
      }
      if (conflicts.length && !entry.override_reason) {
        throw new ConflictException(conflicts.join(' ') + ' Choose another slot or enter an override reason.');
      }

      const overrideReason = conflicts.length && entry.override_reason ? entry.override_reason : '';
      const { rows: [result] } = await db.query(`
        INSERT INTO scheduling.appointment (
          tenant_id, location_id, client_id, patient_id, provider_id, technician_id, type_id, starts_at, ends_at, reason, shift_override_reason
        )
        SELECT $1, $2, p.client_id, p.id, $4::uuid, $5::uuid, $6, $7::timestamptz, $8::timestamptz, $9, $10
        FROM registry.patient p
        WHERE p.tenant_id=$1 AND p.id=$3
        RETURNING id, status, version, shift_override_reason`,
        [...scope, entry.patient_id, provider.id, tech?.id ?? null, apptType.id, start, endsAt, entry.reason, overrideReason]);
      const row = found(result, 'Patient');
      if (overrideReason) {
        await audit(db, user.id, 'appointment.shift_override', row.id);
      }
      await queueReminders(db, row.id);
      await recordTransition(db, user.id, row.id, row.version, 'booked');
      return row;
    }).catch(bookingConflict);
  }

  @RequirePermission('appointments.book')
  @Patch('appointments/:appointmentId')
  reschedule(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(rescheduling, raw);
    return transaction(async db => {
      const { rows: [existing] } = await db.query<{
        id: string;
        provider_id: string;
        technician_id: string | null;
        type_id: string;
        duration_ms: string;
        deceased: boolean;
        status: Status;
        version: number;
        provider_role: string;
        requires_technician: boolean;
      }>(`
        SELECT a.id, a.provider_id, a.technician_id, a.type_id,
          (EXTRACT(EPOCH FROM (a.ends_at - a.starts_at)) * 1000)::bigint::text AS duration_ms,
          a.status, a.version, t.provider_role, t.requires_technician, p.deceased
        FROM scheduling.appointment a
        JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
        JOIN scheduling.appointment_type t ON (t.tenant_id, t.id) = (a.tenant_id, a.type_id)
        WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3 FOR UPDATE OF a`, [...scope, appointmentId]);
      if (!existing || existing.version !== input.version || !['booked', 'confirmed'].includes(existing.status)) {
        throw new ConflictException('This appointment changed or is no longer scheduled. Refresh the schedule and try again.');
      }
      if (existing.deceased) throw new ConflictException('Cannot schedule an appointment for a deceased patient.');
      const nextProviderId = input.provider_id ?? existing.provider_id;
      const nextTechId = input.technician_id !== undefined ? input.technician_id : existing.technician_id;
      if (existing.requires_technician && !nextTechId) {
        throw new BadRequestException('Select an assisting technician for this visit type.');
      }
      if (nextTechId && nextTechId === nextProviderId) {
        throw new BadRequestException('Assisting technician must be different from the primary provider.');
      }
      const staffIds = [nextProviderId, ...(nextTechId ? [nextTechId] : [])];
      const staffMap = await lockStaffMembers(db, staffIds);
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
      const start = await localStart(db, input.date, input.time);
      const endsAt = new Date(start.getTime() + Number(existing.duration_ms));
      await checkCrossRoleOverlap(db, staffIds, start, endsAt, appointmentId);

      const conflicts: string[] = [];
      const providerConflict = await findStaffShiftConflict(db, provider.id, provider.name, start, endsAt);
      if (providerConflict) conflicts.push(providerConflict);
      if (tech) {
        const techConflict = await findStaffShiftConflict(db, tech.id, tech.name, start, endsAt);
        if (techConflict) conflicts.push(techConflict);
      }
      if (conflicts.length && !input.override_reason) {
        throw new ConflictException(conflicts.join(' ') + ' Choose another slot or enter an override reason.');
      }

      const overrideReason = conflicts.length && input.override_reason ? input.override_reason : '';
      const { rows: [updated] } = await db.query(`
        WITH original AS (
          SELECT starts_at, provider_id, technician_id FROM scheduling.appointment
          WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND version=$8 AND status IN ('booked', 'confirmed')
          FOR UPDATE
        )
        UPDATE scheduling.appointment a
        SET starts_at=$4, ends_at=$5, provider_id=$6, technician_id=$7,
          needs_scheduling_review=false, scheduling_review_note='', shift_override_reason=$9, version=a.version+1,
          message_revision=a.message_revision + CASE WHEN
            ROW(original.starts_at,original.provider_id,original.technician_id) IS DISTINCT FROM ROW($4,$6,$7)
            THEN 1 ELSE 0 END
        FROM original WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3)
        RETURNING a.id, a.status, a.version, a.starts_at, a.ends_at, a.provider_id, a.technician_id, a.shift_override_reason,
          ROW(original.starts_at,original.provider_id,original.technician_id) IS DISTINCT FROM
            ROW(a.starts_at,a.provider_id,a.technician_id) AS schedule_changed`,
        [...scope, appointmentId, start, endsAt, provider.id, tech?.id ?? null, input.version, overrideReason]);
      if (!updated) {
        throw new ConflictException('This appointment changed or is no longer scheduled. Refresh the schedule and try again.');
      }
      if (overrideReason) {
        await audit(db, user.id, 'appointment.shift_override', appointmentId);
      }
      const { schedule_changed, ...appointment } = updated;
      await audit(db, user.id, 'appointment.rescheduled', appointmentId);
      if (schedule_changed) {
        await suppressReminders(db, appointmentId, 'Appointment rescheduled');
        await queueReminders(db, appointmentId);
      }
      await publishBoardChange(db);
      return appointment;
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
  @Post('appointments/:appointmentId/status')
  @HttpCode(200)
  advance(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const next = parse(change, raw);
    return transaction(async (db) => {
      const values = [...scope, appointmentId];
      const { rows: [result] } = await db.query<{ status: Status; version: number; patient_id: string; future: boolean }>(`
        SELECT a.status, a.version, a.patient_id,
          (a.starts_at AT TIME ZONE l.time_zone)::date > (now() AT TIME ZONE l.time_zone)::date AS future
        FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
        WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3 FOR UPDATE OF a`, values);
      const row = found(result, 'Appointment');
      if (row.version !== next.version) throw new ConflictException('Appointment changed. Refresh and try again.');
      if (!(transitions[row.status] as readonly Status[]).includes(next.status)) {
        throw new ConflictException('This move is not available from the current status.');
      }
      if (next.status === 'checked_in' && row.future && !next.acknowledge_future) {
        throw new ConflictException('This appointment is scheduled for a future date. Confirm early check-in to continue.');
      }
      if (next.status === 'cancelled') {
        const inpatient = await db.query(`SELECT 1 FROM inpatient.admission
          WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) AND status='admitted'`, values);
        if (inpatient.rowCount) throw new ConflictException('Discharge the inpatient before cancelling this appointment.');
      }
      const { rows: [updated] } = await db.query(`UPDATE scheduling.appointment SET status=$4,status_at=now(),version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id,status,version`, [...values, next.status]);
      if (next.status === 'checked_in') {
        await db.query('INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id) VALUES ($1,$2,$3,$4)',
          [...values, row.patient_id]);
      }
      if (next.status !== 'confirmed') await suppressReminders(db, appointmentId, 'Appointment is no longer upcoming');
      await recordTransition(db, user.id, appointmentId, updated.version, next.status, next.reason);
      return updated;
    });
  }
}
