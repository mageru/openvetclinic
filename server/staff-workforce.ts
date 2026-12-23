import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { auditPermissionDenied, CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { csvCell } from './reporting.js';
import { flagAffectedAppointments } from './roster.js';
import { notifyShift } from './shift-notifications.js';
import { date, found, id, parse, required, text } from './validation.js';

const workforceId = id.transform(value => value.toLowerCase());

async function staffMembers(db: PoolClient, ids: string[], activeOnly = true) {
  const { rows } = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM identity.staff
     WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND (active OR NOT $4)
     ORDER BY id FOR UPDATE`, [...scope, ids, activeOnly]);
  if (rows.length !== new Set(ids).size) found(undefined, activeOnly ? 'Active staff member' : 'Staff member');
  return new Map(rows.map(row => [row.id, row.name]));
}

const credentialFields = z.object({
  credential_type: z.enum(['license', 'dea', 'ce', 'certification']),
  title: required(120),
  credential_number: text(100),
  issuing_authority: text(120),
  issued_on: date.nullable(),
  expires_on: date.nullable(),
  notes: text(500),
});
type CredentialFields = z.infer<typeof credentialFields>;
const newCredential = credentialFields.extend({
  staff_id: workforceId,
  credential_number: text(100).default(''),
  issuing_authority: text(120).default(''),
  issued_on: date.nullable().default(null),
  expires_on: date.nullable().default(null),
  notes: text(500).default(''),
});

function credentialValues(input: CredentialFields) {
  if (input.issued_on && input.expires_on && input.expires_on < input.issued_on) {
    throw new BadRequestException('Expiry date must be on or after the issue date.');
  }
  return [input.credential_type, input.title, input.credential_number, input.issuing_authority,
    input.issued_on, input.expires_on, input.notes];
}

const credentialColumns = `id, staff_id, credential_type, title, credential_number, issuing_authority,
  issued_on::text, expires_on::text, notes, created_at, updated_at`;

function visibleStaff(user: AuthUser, rawStaffId: unknown, canReadAll: boolean) {
  const staffId = parse(workforceId.optional(), rawStaffId);
  if (!canReadAll && staffId && staffId !== user.id) throw new ForbiddenException('You can only view your own records.');
  return staffId ?? (canReadAll ? null : user.id);
}

async function listCredentials(staffId: string | null, days: number, alertsOnly: boolean) {
  const { rows } = await pool.query(`
    SELECT c.id, c.staff_id, s.name AS staff_name, c.credential_type, c.title,
      c.credential_number, c.issuing_authority, c.issued_on::text, c.expires_on::text,
      c.notes, c.created_at, c.updated_at, c.expires_on - clinic.today AS days_until_expiry,
      CASE WHEN c.expires_on IS NULL THEN 'no_expiry'
           WHEN c.expires_on < clinic.today THEN 'expired'
           WHEN c.expires_on <= clinic.today + $4::integer THEN 'expiring_soon'
           ELSE 'valid' END AS alert_status
    FROM identity.staff_credential c
    JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(c.tenant_id,c.location_id,c.staff_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(c.tenant_id,c.location_id)
    CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE l.time_zone)::date AS today) clinic
    WHERE (c.tenant_id,c.location_id)=($1,$2) AND ($3::uuid IS NULL OR c.staff_id=$3)
      AND (NOT $5 OR (s.active AND c.expires_on <= clinic.today + $4::integer))
    ORDER BY c.expires_on, s.name, c.title, c.id`, [...scope, staffId, days, alertsOnly]);
  return rows;
}

@Controller('staff-credentials')
export class StaffCredentialsController {
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('staff_id') rawStaffId: unknown) {
    const staffId = visibleStaff(user, rawStaffId, user.permissions.includes('staff.read'));
    const [credentials, { rows: skills }] = await Promise.all([
      listCredentials(staffId, 60, false),
      pool.query(`SELECT staff_id, skill FROM identity.staff_skill
        WHERE (tenant_id,location_id)=($1,$2) AND ($3::uuid IS NULL OR staff_id=$3) ORDER BY skill`, [...scope, staffId]),
    ]);
    return { credentials, skills };
  }

  @Get('alerts')
  async alerts(@CurrentUser() user: AuthUser, @Query('days') rawDays: unknown) {
    const days = parse(z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(3650)).optional(), rawDays) ?? 60;
    return { alerts: await listCredentials(visibleStaff(user, undefined, user.permissions.includes('staff.read')), days, true) };
  }

  @RequirePermission('staff.manage')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(newCredential, raw);
    const values = credentialValues(input);
    return transaction(async db => {
      await staffMembers(db, [input.staff_id], false);
      const { rows: [credential] } = await db.query(`INSERT INTO identity.staff_credential
        (tenant_id,location_id,staff_id,credential_type,title,credential_number,issuing_authority,issued_on,expires_on,notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${credentialColumns}`, [...scope, input.staff_id, ...values]);
      await audit(db, user.id, 'staff_credential.created', credential.id);
      return credential;
    });
  }

  @RequirePermission('staff.manage')
  @Patch(':credentialId')
  async update(@CurrentUser() user: AuthUser, @Param('credentialId') rawId: string, @Body() raw: unknown) {
    const credentialId = parse(id, rawId);
    const input = parse(credentialFields.partial(), raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query<CredentialFields>(`SELECT ${credentialColumns} FROM identity.staff_credential
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, credentialId]);
      const values = credentialValues({ ...found(row, 'Credential'), ...input });
      const { rows: [credential] } = await db.query(`UPDATE identity.staff_credential
        SET credential_type=$4,title=$5,credential_number=$6,issuing_authority=$7,issued_on=$8,expires_on=$9,notes=$10,updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${credentialColumns}`, [...scope, credentialId, ...values]);
      await audit(db, user.id, 'staff_credential.updated', credentialId);
      return credential;
    });
  }

  @RequirePermission('staff.manage')
  @Delete(':credentialId')
  async remove(@CurrentUser() user: AuthUser, @Param('credentialId') rawId: string) {
    const credentialId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`DELETE FROM identity.staff_credential
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, credentialId]);
      found(row, 'Credential');
      await audit(db, user.id, 'staff_credential.deleted', credentialId);
      return { deleted: true };
    });
  }

  @RequirePermission('staff.manage')
  @Put('skills/:staffId')
  async skills(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string, @Body() raw: unknown) {
    const staffId = parse(id, rawId);
    const { skills } = parse(z.object({ skills: z.array(required(60)).max(50) }), raw);
    const normalized = [...new Set(skills.map(skill => skill.toLowerCase().replace(/\s+/g, ' ')))].sort();
    return transaction(async db => {
      await staffMembers(db, [staffId], false);
      await db.query('DELETE FROM identity.staff_skill WHERE (tenant_id,location_id,staff_id)=($1,$2,$3)', [...scope, staffId]);
      await db.query(`INSERT INTO identity.staff_skill (tenant_id,location_id,staff_id,skill)
        SELECT $1,$2,$3,skill FROM unnest($4::text[]) AS skill`, [...scope, staffId, normalized]);
      await audit(db, user.id, 'staff_skills.updated', staffId);
      return { skills: normalized };
    });
  }
}

const decision = z.object({ decision: z.enum(['approved', 'denied']), review_note: text(500).default('') });
const timeOff = z.object({
  staff_id: workforceId.optional(),
  start_date: date,
  end_date: date,
  start_time: z.iso.time({ precision: -1 }).default('08:00'),
  end_time: z.iso.time({ precision: -1 }).default('18:00'),
  reason: text(500).default(''),
}).refine(v => v.end_date >= v.start_date, { message: 'End date must be on or after start date.' })
  .refine(v => Date.parse(v.end_date) - Date.parse(v.start_date) < 366 * 86400000, { message: 'Time off cannot exceed 366 days.' })
  .refine(v => v.end_time > v.start_time, { message: 'End time must be after start time.' });

const timeOffColumns = `r.id, r.staff_id, r.status, r.reason, r.start_date::text, r.end_date::text,
  to_char(r.start_time, 'HH24:MI') AS start_time, to_char(r.end_time, 'HH24:MI') AS end_time,
  r.reviewed_by, r.reviewed_at, r.review_note, r.created_at`;

const swapColumns = `r.id, r.requester_id, r.target_staff_id, r.requester_shift_id, r.target_shift_id, r.target_shift_required,
  r.status, r.reason, r.reviewed_by, r.reviewed_at, r.review_note, r.created_at`;

type RequestFields = { status: string; reason: string };
type Flagged = Awaited<ReturnType<typeof flagAffectedAppointments>>;
function checkPending(request: RequestFields, user: AuthUser, ownerId: string, next: string) {
  if (next === 'cancelled' && user.id !== ownerId && !user.permissions.includes('schedules.manage')) {
    throw new ForbiddenException('Only the requester or a manager can cancel this request.');
  }
  if (request.status !== 'pending') throw new ConflictException('This request has already been resolved.');
}

function schedulingConflict(error: unknown): never {
  if ((error as { code?: string }).code === '23P01') throw new ConflictException('This change overlaps an existing roster entry of the same kind.');
  throw error;
}

@Controller('time-off-requests')
@RequirePermission('schedules.read')
export class TimeOffRequestsController {
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const { rows: requests } = await pool.query(`SELECT ${timeOffColumns}, s.name AS staff_name
      FROM scheduling.time_off_request r JOIN identity.staff s
        ON (s.tenant_id,s.location_id,s.id)=(r.tenant_id,r.location_id,r.staff_id)
      WHERE (r.tenant_id,r.location_id)=($1,$2) AND ($3 OR r.staff_id=$4)
      ORDER BY r.created_at DESC, r.id`, [...scope, user.permissions.includes('schedules.manage'), user.id]);
    return { requests };
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(timeOff, raw);
    const staffId = visibleStaff(user, input.staff_id, user.permissions.includes('schedules.manage')) ?? user.id;
    return transaction(async db => {
      await staffMembers(db, [staffId]);
      const { rows: [request] } = await db.query(`INSERT INTO scheduling.time_off_request AS r
        (tenant_id,location_id,staff_id,start_date,end_date,start_time,end_time,reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${timeOffColumns}`,
        [...scope, staffId, input.start_date, input.end_date, input.start_time, input.end_time, input.reason]);
      await audit(db, user.id, 'time_off_request.created', request.id);
      return request;
    });
  }

  @Post(':requestId/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('requestId') rawId: string) {
    return this.resolve(user, parse(id, rawId), 'cancelled', '');
  }

  @RequirePermission('schedules.manage')
  @Post(':requestId/decide')
  decide(@CurrentUser() user: AuthUser, @Param('requestId') rawId: string, @Body() raw: unknown) {
    const input = parse(decision, raw);
    return this.resolve(user, parse(id, rawId), input.decision, input.review_note);
  }

  private resolve(user: AuthUser, requestId: string, next: string, note: string) {
    return transaction(async db => {
      const { rows: [row] } = await db.query<RequestFields & { staff_id: string; start_date: string; end_date: string; start_time: string; end_time: string }>(
        `SELECT ${timeOffColumns} FROM scheduling.time_off_request r WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) FOR UPDATE`,
        [...scope, requestId]);
      const request = found(row, 'Time-off request');
      checkPending(request, user, request.staff_id, next);
      const flagged_appointments: Flagged = [];
      if (next === 'approved') {
        const members = await staffMembers(db, [request.staff_id]);
        const { rows: days } = await db.query<{ id: string; shift_date: string }>(`INSERT INTO scheduling.staff_shift
          (tenant_id,location_id,staff_id,shift_date,start_time,end_time,kind)
          SELECT $1,$2,$3,$4::date+day,$6,$7,'time_off'
          FROM generate_series(0,$5::date-$4::date) AS day
          RETURNING id,shift_date::text`, [...scope, request.staff_id, request.start_date, request.end_date, request.start_time, request.end_time]);
        for (const { id: shiftId, shift_date } of days) {
          await notifyShift(db, user.id, request.staff_id, shiftId, shift_date, 'time_off_approved', 'Time off approved',
            `Your time off on ${shift_date}, ${request.start_time.slice(0, 5)}–${request.end_time.slice(0, 5)}, was approved.`);
          flagged_appointments.push(...await flagAffectedAppointments(db, request.staff_id, members.get(request.staff_id)!, shift_date, user.id));
        }
      }
      const { rows: [updated] } = await db.query(`UPDATE scheduling.time_off_request AS r
        SET status=$4, reviewed_by=$5, reviewed_at=now(), review_note=$6
        WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) RETURNING ${timeOffColumns}`,
        [...scope, requestId, next, user.id, note]);
      await audit(db, user.id, 'time_off_request.' + next, requestId);
      return { ...updated, flagged_appointments };
    }).catch(schedulingConflict);
  }
}

const swap = z.object({
  target_staff_id: workforceId,
  requester_shift_id: workforceId,
  target_shift_id: workforceId.nullish(),
  reason: text(500).default(''),
});
type ShiftWindow = { shift_date: string; start_time: string; end_time: string };
type SwapShift = ShiftWindow & { id: string; staff_id: string };
type SwapRequest = RequestFields & {
  requester_id: string; target_staff_id: string;
  requester_shift_id: string | null; target_shift_id: string | null; target_shift_required: boolean;
  requester_shift_date: string; requester_start_time: string; requester_end_time: string;
  target_shift_date: string | null; target_start_time: string | null; target_end_time: string | null;
};

function matchesWindow(shift: ShiftWindow, day: string | null, start: string | null, end: string | null) {
  return shift.shift_date === day && shift.start_time === start && shift.end_time === end;
}

async function workingShifts(db: PoolClient, ids: string[]) {
  const { rows } = await db.query<SwapShift>(`SELECT id,staff_id,shift_date::text,start_time::text,end_time::text FROM scheduling.staff_shift
    WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[]) AND kind IN ('shift','on_call')
    ORDER BY id FOR UPDATE`, [...scope, ids]);
  return new Map(rows.map(row => [row.id, row]));
}

@Controller('shift-swaps')
@RequirePermission('schedules.read')
export class ShiftSwapsController {
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const { rows: requests } = await pool.query(`SELECT ${swapColumns}, s.name AS requester_name, t.name AS target_staff_name,
      CASE WHEN r.requester_shift_id IS NOT NULL
        THEN to_char(r.requester_shift_date + r.requester_start_time, 'YYYY-MM-DD HH24:MI') END AS requester_shift_start,
      CASE WHEN r.target_shift_id IS NOT NULL
        THEN to_char(r.target_shift_date + r.target_start_time, 'YYYY-MM-DD HH24:MI') END AS target_shift_start
      FROM scheduling.shift_swap_request r
      JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(r.tenant_id,r.location_id,r.requester_id)
      JOIN identity.staff t ON (t.tenant_id,t.location_id,t.id)=(r.tenant_id,r.location_id,r.target_staff_id)
      WHERE (r.tenant_id,r.location_id)=($1,$2) AND ($3 OR $4 IN (r.requester_id,r.target_staff_id))
      ORDER BY r.created_at DESC, r.id`, [...scope, user.permissions.includes('schedules.manage'), user.id]);
    return { requests };
  }

  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(swap, raw);
    const targetId = input.target_shift_id ?? null;
    if (user.id === input.target_staff_id) throw new BadRequestException('Choose another staff member.');
    return transaction(async db => {
      await staffMembers(db, [user.id, input.target_staff_id]);
      const shifts = await workingShifts(db, targetId ? [input.requester_shift_id, targetId] : [input.requester_shift_id]);
      const requesterShift = shifts.get(input.requester_shift_id);
      const targetShift = targetId ? shifts.get(targetId) : undefined;
      if (requesterShift?.staff_id !== user.id || (targetId && targetShift?.staff_id !== input.target_staff_id)) {
        throw new BadRequestException('Choose a working shift assigned to each staff member.');
      }
      const { rows: [request] } = await db.query(`INSERT INTO scheduling.shift_swap_request AS r
        (tenant_id,location_id,requester_id,target_staff_id,requester_shift_id,target_shift_id,target_shift_required,reason,
          requester_shift_date,requester_start_time,requester_end_time,target_shift_date,target_start_time,target_end_time)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${swapColumns}`,
        [...scope, user.id, input.target_staff_id, input.requester_shift_id, targetId, targetId !== null, input.reason,
          requesterShift.shift_date, requesterShift.start_time, requesterShift.end_time,
          targetShift?.shift_date ?? null, targetShift?.start_time ?? null, targetShift?.end_time ?? null]);
      await audit(db, user.id, 'shift_swap_request.created', request.id);
      return request;
    });
  }

  @Post(':swapId/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('swapId') rawId: string) {
    return this.resolve(user, parse(id, rawId), 'cancelled', '');
  }

  @RequirePermission('schedules.manage')
  @Post(':swapId/decide')
  decide(@CurrentUser() user: AuthUser, @Param('swapId') rawId: string, @Body() raw: unknown) {
    const input = parse(decision, raw);
    return this.resolve(user, parse(id, rawId), input.decision, input.review_note);
  }

  private resolve(user: AuthUser, requestId: string, next: string, note: string) {
    return transaction(async db => {
      const load = async (lock: boolean) => found((await db.query<SwapRequest>(
        `SELECT ${swapColumns}, r.requester_shift_date::text, r.requester_start_time::text, r.requester_end_time::text,
          r.target_shift_date::text, r.target_start_time::text, r.target_end_time::text
         FROM scheduling.shift_swap_request r
         WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) ${lock ? 'FOR UPDATE' : ''}`, [...scope, requestId])).rows[0], 'Shift swap request');
      const flagged_appointments: Flagged = [];
      if (next === 'approved') {
        const initial = await load(false);
        checkPending(initial, user, initial.requester_id, next);
        const members = await staffMembers(db, [initial.requester_id, initial.target_staff_id]);
        const shiftIds = [initial.requester_shift_id, initial.target_shift_id].filter((v): v is string => v !== null);
        const shifts = await workingShifts(db, shiftIds);
        const request = await load(true);
        const { requester_id, target_staff_id, requester_shift_id, target_shift_id, target_shift_required } = request;
        checkPending(request, user, requester_id, next);
        const requesterShift = requester_shift_id ? shifts.get(requester_shift_id) : undefined;
        const targetShift = target_shift_id ? shifts.get(target_shift_id) : undefined;
        if (!requesterShift || requesterShift.staff_id !== requester_id ||
          (target_shift_required && targetShift?.staff_id !== target_staff_id)) {
          throw new ConflictException('The requested shifts have changed or are no longer available.');
        }
        if (!matchesWindow(requesterShift, request.requester_shift_date, request.requester_start_time, request.requester_end_time) ||
          (targetShift && !matchesWindow(targetShift, request.target_shift_date, request.target_start_time, request.target_end_time))) {
          throw new ConflictException('The shift was rescheduled after this swap was requested.');
        }
        const { rows: [unavailable] } = await db.query(`
          SELECT 1
          FROM (VALUES ($3::uuid,$4::uuid),($5::uuid,$6::uuid)) AS incoming(shift_id,staff_id)
          JOIN scheduling.staff_shift sh ON (sh.tenant_id,sh.location_id,sh.id)=($1,$2,incoming.shift_id)
          JOIN scheduling.staff_shift leave
            ON (leave.tenant_id,leave.location_id,leave.staff_id,leave.shift_date)=($1,$2,incoming.staff_id,sh.shift_date)
            AND leave.kind='time_off' AND leave.start_time < sh.end_time AND leave.end_time > sh.start_time
          LIMIT 1`, [...scope, requester_shift_id, target_staff_id, target_shift_id, requester_id]);
        if (unavailable) throw new ConflictException('A staff member has approved time off during the incoming shift.');
        await db.query(`UPDATE scheduling.staff_shift SET staff_id=CASE WHEN id=$4 THEN $5::uuid ELSE $6::uuid END
          WHERE (tenant_id,location_id)=($1,$2) AND id=ANY($3::uuid[])`, [...scope, shiftIds, requester_shift_id, target_staff_id, requester_id]);
        await db.query(`UPDATE scheduling.on_call_assignment SET acknowledged_at=NULL, acknowledged_by=NULL
          WHERE (tenant_id,location_id)=($1,$2) AND shift_id=ANY($3::uuid[])`, [...scope, shiftIds]);
        for (const shift of [requesterShift, targetShift]) {
          if (!shift) continue;
          const recipient = shift.staff_id === requester_id ? target_staff_id : requester_id;
          const window = `${shift.shift_date}, ${shift.start_time.slice(0, 5)}–${shift.end_time.slice(0, 5)}`;
          await notifyShift(db, user.id, shift.staff_id, shift.id, shift.shift_date, 'shift_swap_approved', 'Shift swap approved',
            `Your shift on ${window} was transferred to ${members.get(recipient)}.`);
          await notifyShift(db, user.id, recipient, shift.id, shift.shift_date, 'shift_swap_approved', 'Shift swap approved',
            `You are now scheduled on ${window}.`);
        }
        const days = new Set([...shifts.values()].map(shift => shift.shift_date));
        for (const [memberId, name] of members) {
          const lostDate = memberId === requester_id ? requesterShift.shift_date : targetShift?.shift_date;
          for (const day of days) {
            const fallback = day === lostDate ? `${name}'s shift on ${day} was swapped; verify coverage.` : undefined;
            flagged_appointments.push(...await flagAffectedAppointments(db, memberId, name, day, user.id, fallback));
          }
        }
      } else {
        const request = await load(true);
        checkPending(request, user, request.requester_id, next);
      }
      const { rows: [updated] } = await db.query(`UPDATE scheduling.shift_swap_request AS r
        SET status=$4, reviewed_by=$5, reviewed_at=now(), review_note=$6
        WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) RETURNING ${swapColumns}`,
        [...scope, requestId, next, user.id, note]);
      await audit(db, user.id, 'shift_swap_request.' + next, requestId);
      return { ...updated, flagged_appointments };
    }).catch(schedulingConflict);
  }
}

const optionalRange = z.object({ start: date.optional(), end: date.optional() })
  .refine(v => !v.start || !v.end || v.end >= v.start, { message: 'End date must be on or after start date.' });
const exportRange = z.object({ start: date, end: date })
  .refine(v => v.end >= v.start, { message: 'End date must be on or after start date.' });
const openEntry = 'clock_out_at IS NULL';
const ownOpenEntry = `(tenant_id,location_id,staff_id)=($1,$2,$3) AND ${openEntry}`;
const entryColumns = 'id,staff_id,clock_in_at,clock_out_at,break_start_at,break_seconds,break_minutes,notes';
const elapsedBreak = `greatest(0,floor(extract(epoch FROM (clock_timestamp()-break_start_at)))::integer)`;

async function timesheet(staffId: string | null, start?: string, end?: string) {
  const { rows } = await pool.query<{
    staff_name: string; staff_role: string; work_date: string; clock_in_at: Date; clock_out_at: Date | null;
    break_seconds: number; net_hours: number; notes: string;
  }>(`SELECT e.id,e.staff_id,e.clock_in_at,e.clock_out_at,e.break_start_at,e.break_seconds,e.break_minutes,e.notes,
      s.name AS staff_name,s.role AS staff_role,work.day::text AS work_date,
      (work.net_seconds/60.0)::float AS net_minutes, round(work.net_seconds/3600.0,4)::float AS net_hours
    FROM scheduling.time_entry e
    JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(e.tenant_id,e.location_id,e.staff_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
    CROSS JOIN LATERAL (SELECT (e.clock_in_at AT TIME ZONE l.time_zone)::date AS day,
      greatest(0, floor(extract(epoch FROM (coalesce(e.clock_out_at,now())-e.clock_in_at)))::integer
        - e.break_seconds - greatest(0,floor(extract(epoch FROM (now()-e.break_start_at)))::integer)) AS net_seconds) work
    WHERE (e.tenant_id,e.location_id)=($1,$2) AND ($3::uuid IS NULL OR e.staff_id=$3)
      AND ($4::date IS NULL OR work.day >= $4) AND ($5::date IS NULL OR work.day <= $5)
    ORDER BY e.clock_in_at DESC,e.id`, [...scope, staffId, start ?? null, end ?? null]);
  return rows;
}

@Controller('time-clock')
export class TimeClockController {
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const input = parse(optionalRange.and(z.object({ all: z.enum(['true', 'false']).optional(), staff_id: id.optional() })), query);
    const canViewAll = user.permissions.some(p => p === 'schedules.manage' || p === 'staff.manage' || p === 'reports.financial');
    if (input.all === 'true' && !canViewAll) throw new ForbiddenException('You can only view your own time entries.');
    const staffId = visibleStaff(user, input.staff_id, canViewAll) ?? (input.all === 'true' ? null : user.id);
    const [entries, { rows: [active] }] = await Promise.all([
      timesheet(staffId, input.start, input.end),
      pool.query(`SELECT ${entryColumns}
        FROM scheduling.time_entry WHERE ${ownOpenEntry}`, [...scope, user.id]),
    ]);
    return { entries, active: active ?? null };
  }

  @Post('clock-in')
  clockIn(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { notes } = parse(z.object({ notes: text(500).default('') }), raw ?? {});
    return transaction(async db => {
      const { rows: [entry] } = await db.query(`INSERT INTO scheduling.time_entry (tenant_id,location_id,staff_id,notes)
        VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,location_id,staff_id) WHERE ${openEntry}
        DO NOTHING RETURNING ${entryColumns}`, [...scope, user.id, notes]);
      if (!entry) throw new ConflictException('You are already clocked in.');
      await audit(db, user.id, 'time_entry.clocked_in', entry.id);
      return entry;
    });
  }

  @Post('break-start')
  breakStart(@CurrentUser() user: AuthUser) { return this.update(user, 'break_start'); }

  @Post('break-end')
  breakEnd(@CurrentUser() user: AuthUser) { return this.update(user, 'break_end'); }

  @Post('clock-out')
  clockOut(@CurrentUser() user: AuthUser) { return this.update(user, 'clock_out'); }

  private update(user: AuthUser, action: 'break_start' | 'break_end' | 'clock_out') {
    const settings = action === 'break_start' ? 'break_start_at=clock_timestamp()' :
      `break_start_at=NULL,break_seconds=break_seconds+${elapsedBreak}${action === 'clock_out' ? ',clock_out_at=clock_timestamp()' : ''}`;
    const extra = action === 'break_start' ? 'AND break_start_at IS NULL' :
      action === 'break_end' ? 'AND break_start_at IS NOT NULL' : '';
    return transaction(async db => {
      const { rows: [entry] } = await db.query(`UPDATE scheduling.time_entry SET ${settings} WHERE ${ownOpenEntry} ${extra}
        RETURNING ${entryColumns}`, [...scope, user.id]);
      if (!entry) throw new BadRequestException(action === 'break_start' ? 'Clock in before starting a break, and end any current break first.' :
        action === 'break_end' ? 'You are not on a break.' : 'You are not clocked in.');
      if (action === 'clock_out') await audit(db, user.id, 'time_entry.clocked_out', entry.id);
      return entry;
    });
  }

  @Get('export')
  async export(@CurrentUser() user: AuthUser, @Query() query: unknown, @Res() res: Response) {
    const canExport = user.permissions.includes('schedules.manage') || user.permissions.includes('staff.manage') ||
      (user.permissions.includes('reports.financial') && user.permissions.includes('reports.export'));
    if (!canExport) {
      await auditPermissionDenied(user, ['schedules.manage', 'staff.manage', 'reports.financial', 'reports.export'], 'GET', '/time-clock/export');
      throw new ForbiddenException('You do not have permission to export payroll.');
    }
    const { start, end } = parse(exportRange, query);
    const entries = await timesheet(null, start, end);
    const lines = ['Staff name,Role,Date,Clock in,Clock out,Break minutes,Net hours,Notes'];
    for (const entry of entries) {
      if (!entry.clock_out_at) continue;
      lines.push([entry.staff_name, entry.staff_role, entry.work_date, entry.clock_in_at.toISOString(),
        entry.clock_out_at.toISOString(), Number((entry.break_seconds / 60).toFixed(4)),
        entry.net_hours.toFixed(4), entry.notes].map(value => csvCell(value)).join(','));
    }
    await audit(pool, user.id, 'time_entry.payroll_exported', user.location_id, { metadata: { start, end } });
    res.attachment(`payroll-${start}-to-${end}.csv`).type('text/csv; charset=utf-8').send(lines.join('\r\n') + '\r\n');
  }
}
