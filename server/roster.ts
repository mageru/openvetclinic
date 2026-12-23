import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { evaluateCoverage, loadCoverageRules } from './coverage-rules.js';
import { audit, pool, scope, transaction } from './db.js';
import { findStaffShiftConflict, publishBoardChange } from './scheduling.js';
import { notifyShift } from './shift-notifications.js';
import { date, found, id, parse, text } from './validation.js';

const shiftKind = z.enum(['shift', 'break', 'time_off', 'on_call']);
const shiftTime = z.iso.time({ precision: -1 });
const roleQuery = z.enum(['veterinarian', 'technician', 'kennel']).optional();

const createShiftSchema = z.object({
  staff_id: id,
  shift_date: date,
  start_time: shiftTime,
  end_time: shiftTime,
  kind: shiftKind.default('shift'),
  notes: text(300).default(''),
}).refine(v => v.end_time > v.start_time, { message: 'End time must be after start time.' });

const updateShiftSchema = z.object({
  shift_date: date,
  start_time: shiftTime,
  end_time: shiftTime,
  kind: shiftKind,
  notes: text(300).default(''),
}).refine(v => v.end_time > v.start_time, { message: 'End time must be after start time.' });

const templateSchema = z.object({
  staff_id: id,
  week_start: date,
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start_time: shiftTime,
  end_time: shiftTime,
  notes: text(300).default(''),
}).refine(v => v.end_time > v.start_time, { message: 'End time must be after start time.' });

export function shiftConflict(error: unknown): never {
  if ((error as { code?: string }).code === '23P01') {
    throw new ConflictException('This staff member already has an overlapping shift or block during that time.');
  }
  throw error;
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function clinicToday() {
  const { rows: [loc] } = await pool.query<{ today: string }>(
    'SELECT (now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location WHERE tenant_id=$1 AND id=$2',
    scope,
  );
  return found(loc, 'Clinic location').today;
}

function dateRange(start: string, end: string): string[] {
  const result: string[] = [];
  let cursor = start;
  while (cursor <= end && result.length < 35) {
    result.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return result;
}

type ShiftWindow = { start_time: string; end_time: string };

function isFullyCovered(shift: ShiftWindow, sortedBlocks: ShiftWindow[]): boolean {
  let coveredUntil = shift.start_time;
  for (const block of sortedBlocks) {
    if (block.start_time > coveredUntil) break;
    if (block.end_time > coveredUntil) coveredUntil = block.end_time;
    if (coveredUntil >= shift.end_time) return true;
  }
  return false;
}

function staffDayKey(shift: { staff_id: string; shift_date: string }): string {
  return `${shift.staff_id}:${shift.shift_date}`;
}

export async function flagAffectedAppointments(
  db: PoolClient,
  staffId: string,
  staffName: string,
  shiftDate: string,
  actorId: string,
  removedShiftFallback?: string,
) {
  const { rows: impacted } = await db.query<{
    id: string;
    starts_at: Date;
    ends_at: Date;
    patient: string;
    local_time: string;
  }>(`
    SELECT a.id, a.starts_at, a.ends_at, p.name AS patient,
      to_char(a.starts_at AT TIME ZONE l.time_zone, 'HH24:MI') AS local_time
    FROM scheduling.appointment a
    JOIN registry.patient p ON (p.tenant_id, p.id) = (a.tenant_id, a.patient_id)
    JOIN identity.location l ON (l.tenant_id, l.id) = (a.tenant_id, a.location_id)
    WHERE a.tenant_id=$1 AND a.location_id=$2
      AND a.status IN ('booked', 'confirmed')
      AND (a.provider_id=$3 OR a.technician_id=$3)
      AND (a.starts_at AT TIME ZONE l.time_zone)::date = $4::date
    FOR UPDATE OF a`, [...scope, staffId, shiftDate]);

  const flagged: { id: string; patient: string; local_time: string; note: string }[] = [];
  for (const appt of impacted) {
    let reason = await findStaffShiftConflict(db, staffId, staffName, appt.starts_at, appt.ends_at);
    if (!reason && removedShiftFallback) {
      const { rows: remaining } = await db.query(
        `SELECT 1 FROM scheduling.staff_shift
         WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND shift_date=$4::date AND kind IN ('shift', 'on_call')
         LIMIT 1`,
        [...scope, staffId, shiftDate],
      );
      if (!remaining.length) {
        reason = removedShiftFallback;
      }
    }
    if (reason) {
      await db.query(`
        UPDATE scheduling.appointment
        SET needs_scheduling_review=true, scheduling_review_note=$4, version=version+1
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3`,
        [...scope, appt.id, reason]);
      await audit(db, actorId, 'appointment.flagged_for_review', appt.id);
      flagged.push({ id: appt.id, patient: appt.patient, local_time: appt.local_time, note: reason });
    }
  }
  if (flagged.length) {
    await publishBoardChange(db);
  }
  return flagged;
}

@Controller('staff-shifts')
export class RosterController {
  @RequirePermission('schedules.read')
  @Get()
  async list(
    @Query('start') rawStart?: string,
    @Query('end') rawEnd?: string,
    @Query('staff_id') rawStaffId?: string,
    @Query('role') rawRole?: string,
    @Query('all_staff') rawAllStaff?: string,
  ) {
    const startInput = parse(date.optional(), rawStart);
    const endInput = parse(date.optional(), rawEnd);
    const staffId = rawStaffId ? parse(id, rawStaffId) : null;
    const role = parse(roleQuery, rawRole);
    const allStaff = parse(z.enum(['true', 'false']).optional(), rawAllStaff) === 'true';

    const today = await clinicToday();
    const start = startInput ?? today;
    const end = endInput ?? addDays(start, 6);
    if (end < start) throw new BadRequestException('End date must be on or after start date.');
    const days = dateRange(start, end);
    if (days.length > 31) throw new BadRequestException('Roster range cannot exceed 31 days.');

    const [{ rows: staff }, { rows: allShifts }, { rows: rules }, { rows: staffSkills }] = await Promise.all([
      pool.query<{ id: string; name: string; role: string }>(
        `SELECT id, name, role FROM identity.staff
         WHERE tenant_id=$1 AND location_id=$2 AND active=true
           AND ($5 OR role IN ('veterinarian', 'technician', 'kennel'))
           AND ($3::text IS NULL OR role=$3::text)
           AND ($4::uuid IS NULL OR id=$4::uuid)
         ORDER BY CASE role WHEN 'veterinarian' THEN 1 WHEN 'technician' THEN 2 ELSE 3 END, name`,
        [...scope, role ?? null, staffId, allStaff],
      ),
      pool.query<{
        id: string;
        staff_id: string;
        staff_name: string;
        staff_role: string;
        shift_date: string;
        start_time: string;
        end_time: string;
        kind: string;
        notes: string;
        staff_active: boolean;
      }>(
        `SELECT sh.id, sh.staff_id, s.name AS staff_name, s.role AS staff_role,
           sh.shift_date::text AS shift_date,
           sh.start_time::text AS start_time, sh.end_time::text AS end_time,
           sh.kind, sh.notes, s.active AS staff_active
         FROM scheduling.staff_shift sh
         JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (sh.tenant_id, sh.location_id, sh.staff_id)
         WHERE sh.tenant_id=$1 AND sh.location_id=$2
           AND sh.shift_date BETWEEN $3::date AND $4::date
         ORDER BY sh.shift_date, sh.start_time, s.name`,
        [...scope, start, end],
      ),
      loadCoverageRules(true),
      pool.query<{ staff_id: string; skill: string }>(
        `SELECT sk.staff_id, sk.skill FROM identity.staff_skill sk
         WHERE (sk.tenant_id,sk.location_id)=($1,$2) AND EXISTS (
           SELECT 1 FROM scheduling.staff_shift sh
           WHERE (sh.tenant_id,sh.location_id,sh.staff_id)=(sk.tenant_id,sk.location_id,sk.staff_id)
             AND sh.shift_date BETWEEN $3::date AND $4::date AND sh.kind IN ('shift','on_call')
         )`, [...scope, start, end]),
    ]);

    const leaveByStaffDay = new Map<string, ShiftWindow[]>();
    for (const shift of allShifts) {
      if (shift.kind !== 'time_off') continue;
      const key = staffDayKey(shift);
      const blocks = leaveByStaffDay.get(key);
      if (blocks) blocks.push(shift);
      else leaveByStaffDay.set(key, [shift]);
    }

    const coverage = days.map(day => {
      const activeForDay = allShifts.filter(s => s.staff_active && s.shift_date === day &&
        (s.kind === 'shift' || s.kind === 'on_call') && !isFullyCovered(s, leaveByStaffDay.get(staffDayKey(s)) ?? []));
      const doctors = new Set(activeForDay.filter(s => s.staff_role === 'veterinarian').map(s => s.staff_id)).size;
      const technicians = new Set(activeForDay.filter(s => s.staff_role === 'technician').map(s => s.staff_id)).size;
      const kennel = new Set(activeForDay.filter(s => s.staff_role === 'kennel').map(s => s.staff_id)).size;
      const staffIds = new Set(activeForDay.map(s => s.staff_id));
      const skills = new Map<string, number>();
      for (const { staff_id, skill } of staffSkills) {
        if (staffIds.has(staff_id)) skills.set(skill, (skills.get(skill) ?? 0) + 1);
      }
      return { date: day, doctors, technicians, kennel, skills: Object.fromEntries(skills),
        ...evaluateCoverage(day, rules, { doctors, technicians, kennel, skills }) };
    });

    const shifts = allShifts.filter(s =>
      (!staffId || s.staff_id === staffId) &&
      (!role || s.staff_role === role),
    ).map(({ staff_active, start_time, end_time, ...shift }) => ({
      ...shift, start_time: start_time.slice(0, 5), end_time: end_time.slice(0, 5),
    }));

    return { start, end, today, staff, shifts, coverage };
  }

  @RequirePermission('schedules.manage')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createShiftSchema, raw);
    return transaction(async db => {
      const { rows: [member] } = await db.query<{ id: string; name: string; role: string; active: boolean }>(
        'SELECT id, name, role, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, input.staff_id],
      );
      const staff = found(member, 'Staff member');
      if (!staff.active) throw new BadRequestException('Cannot schedule shifts for an inactive staff member.');

      const { rows: [shift] } = await db.query(`
        INSERT INTO scheduling.staff_shift (tenant_id, location_id, staff_id, shift_date, start_time, end_time, kind, notes)
        VALUES ($1, $2, $3, $4::date, $5::time, $6::time, $7, $8)
        RETURNING id, staff_id, shift_date::text AS shift_date,
          to_char(start_time, 'HH24:MI') AS start_time,
          to_char(end_time, 'HH24:MI') AS end_time, kind, notes`,
        [...scope, staff.id, input.shift_date, input.start_time, input.end_time, input.kind, input.notes]);
      await audit(db, user.id, 'staff_shift.created', shift.id);
      await notifyShift(db, user.id, staff.id, shift.id, input.shift_date, 'shift_created', 'Roster entry added',
        `${input.kind.replaceAll('_', ' ')} on ${input.shift_date}, ${input.start_time}–${input.end_time}.`);
      const flagged_appointments = await flagAffectedAppointments(db, staff.id, staff.name, input.shift_date, user.id);
      return { ...shift, staff_name: staff.name, staff_role: staff.role, flagged_appointments };
    }).catch(shiftConflict);
  }

  @RequirePermission('schedules.manage')
  @Patch(':shiftId')
  async update(@CurrentUser() user: AuthUser, @Param('shiftId') rawId: string, @Body() raw: unknown) {
    const shiftId = parse(id, rawId);
    const input = parse(updateShiftSchema, raw);
    return transaction(async db => {
      if (input.kind === 'on_call') {
        // Take the same rotation lock as generation before locking the shift.
        await db.query(`SELECT r.id FROM scheduling.on_call_rotation r
          JOIN scheduling.on_call_assignment a
            ON (a.tenant_id,a.location_id,a.rotation_id)=(r.tenant_id,r.location_id,r.id)
          WHERE (a.tenant_id,a.location_id,a.shift_id)=($1,$2,$3) FOR UPDATE OF r`, [...scope, shiftId]);
      }
      const { rows: [existing] } = await db.query<{ id: string; staff_id: string; shift_date: string; kind: string; notes: string; name: string; role: string }>(
        `SELECT sh.id, sh.staff_id, sh.shift_date::text AS shift_date, sh.kind, sh.notes, s.name, s.role
         FROM scheduling.staff_shift sh
         JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (sh.tenant_id, sh.location_id, sh.staff_id)
         WHERE sh.tenant_id=$1 AND sh.location_id=$2 AND sh.id=$3 FOR UPDATE OF sh, s`,
        [...scope, shiftId],
      );
      const current = found(existing, 'Shift');
      const { rows: [assignment] } = await db.query<{ id: string; rotation_id: string | null }>(
        `SELECT id,rotation_id FROM scheduling.on_call_assignment
         WHERE (tenant_id,location_id,shift_id)=($1,$2,$3)`, [...scope, shiftId]);
      if (assignment && input.kind !== 'on_call') {
        throw new ConflictException('A dedicated on-call assignment must remain an on-call shift.');
      }
      if (assignment?.rotation_id && input.shift_date !== current.shift_date) {
        const { rowCount } = await db.query(`SELECT 1 FROM scheduling.on_call_assignment a
          JOIN scheduling.staff_shift sh ON (sh.tenant_id,sh.location_id,sh.id)=(a.tenant_id,a.location_id,a.shift_id)
          WHERE (a.tenant_id,a.location_id,a.rotation_id)=($1,$2,$3) AND sh.shift_date=$4::date AND a.id<>$5
          LIMIT 1`, [...scope, assignment.rotation_id, input.shift_date, assignment.id]);
        if (rowCount) throw new ConflictException('That on-call rotation already has a duty assigned on that date.');
      }
      const { rows: [updated] } = await db.query(`
        UPDATE scheduling.staff_shift
        SET shift_date=$4::date, start_time=$5::time, end_time=$6::time, kind=$7, notes=$8
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3
        RETURNING id, staff_id, shift_date::text AS shift_date,
          to_char(start_time, 'HH24:MI') AS start_time,
          to_char(end_time, 'HH24:MI') AS end_time, kind, notes`,
        [...scope, shiftId, input.shift_date, input.start_time, input.end_time, input.kind, input.notes]);
      await audit(db, user.id, 'staff_shift.updated', shiftId);
      if (assignment) {
        const changedNotes = input.notes !== current.notes;
        await db.query(`UPDATE scheduling.on_call_assignment SET acknowledged_at=NULL, acknowledged_by=NULL
          ${changedNotes ? ', escalation_notes=$4' : ''}
          WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, assignment.id, ...(changedNotes ? [input.notes] : [])]);
      }
      await notifyShift(db, user.id, current.staff_id, shiftId, input.shift_date, 'shift_updated', 'Roster entry changed',
        `Entry for ${current.shift_date} is now ${input.kind.replaceAll('_', ' ')} on ${input.shift_date}, ${input.start_time}–${input.end_time}.`);
      const wasWorkingShift = current.kind === 'shift' || current.kind === 'on_call';
      const movedOrNonWorking = input.shift_date !== current.shift_date || (input.kind !== 'shift' && input.kind !== 'on_call');
      const datesToCheck = new Set([current.shift_date, input.shift_date]);
      const flagged_appointments = [];
      for (const d of datesToCheck) {
        const fallback = (d === current.shift_date && wasWorkingShift && movedOrNonWorking)
          ? `${current.name}'s shift on ${current.shift_date} was moved or changed; verify coverage.`
          : undefined;
        flagged_appointments.push(...await flagAffectedAppointments(db, current.staff_id, current.name, d, user.id, fallback));
      }
      return { ...updated, staff_name: current.name, staff_role: current.role, flagged_appointments };
    }).catch(shiftConflict);
  }

  @RequirePermission('schedules.manage')
  @Delete(':shiftId')
  async remove(@CurrentUser() user: AuthUser, @Param('shiftId') rawId: string) {
    const shiftId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [existing] } = await db.query<{
        id: string;
        staff_id: string;
        shift_date: string;
        kind: string;
        name: string;
      }>(
        `SELECT sh.id, sh.staff_id, sh.shift_date::text AS shift_date, sh.kind, s.name
         FROM scheduling.staff_shift sh
         JOIN identity.staff s ON (s.tenant_id, s.location_id, s.id) = (sh.tenant_id, sh.location_id, sh.staff_id)
         WHERE sh.tenant_id=$1 AND sh.location_id=$2 AND sh.id=$3 FOR UPDATE OF sh, s`,
        [...scope, shiftId],
      );
      const current = found(existing, 'Shift');
      await db.query('DELETE FROM scheduling.staff_shift WHERE tenant_id=$1 AND location_id=$2 AND id=$3', [...scope, shiftId]);
      await audit(db, user.id, 'staff_shift.deleted', shiftId);
      await notifyShift(db, user.id, current.staff_id, null, current.shift_date, 'shift_deleted', 'Roster entry removed',
        `${current.kind.replaceAll('_', ' ')} on ${current.shift_date} was removed.`);
      const fallback = (current.kind === 'shift' || current.kind === 'on_call')
        ? `${current.name}'s shift on ${current.shift_date} was removed; verify coverage.`
        : undefined;
      const flagged_appointments = await flagAffectedAppointments(db, current.staff_id, current.name, current.shift_date, user.id, fallback);
      return { deleted: true, flagged_appointments };
    });
  }

  @RequirePermission('schedules.manage')
  @Post('apply-template')
  async applyTemplate(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(templateSchema, raw);
    return transaction(async db => {
      const { rows: [member] } = await db.query<{ id: string; name: string; active: boolean }>(
        'SELECT id, name, active FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, input.staff_id],
      );
      const staff = found(member, 'Staff member');
      if (!staff.active) throw new BadRequestException('Cannot apply a shift template to an inactive staff member.');

      let created = 0;
      let skipped = 0;
      const flagged_appointments = [];
      const uniqueDays = [...new Set(input.days)].sort((a, b) => a - b);
      for (const offset of uniqueDays) {
        const shiftDate = addDays(input.week_start, offset);
        const { rows: [inserted] } = await db.query<{ id: string }>(`
          INSERT INTO scheduling.staff_shift (tenant_id, location_id, staff_id, shift_date, start_time, end_time, kind, notes)
          SELECT $1, $2, $3, $4::date, $5::time, $6::time, 'shift', $7
          WHERE NOT EXISTS (
            SELECT 1 FROM scheduling.staff_shift
            WHERE (tenant_id, location_id, staff_id, shift_date)=($1,$2,$3,$4::date)
              AND kind IN ('shift', 'on_call') AND start_time < $6::time AND end_time > $5::time
          )
          RETURNING id`,
          [...scope, staff.id, shiftDate, input.start_time, input.end_time, input.notes]);
        if (inserted) {
          created++;
          await audit(db, user.id, 'staff_shift.created', inserted.id);
          await notifyShift(db, user.id, staff.id, inserted.id, shiftDate, 'shift_created', 'Roster entry added',
            `Shift on ${shiftDate}, ${input.start_time}–${input.end_time}, was added from a weekly template.`);
          flagged_appointments.push(...await flagAffectedAppointments(db, staff.id, staff.name, shiftDate, user.id));
        } else {
          skipped++;
        }
      }
      return { created, skipped, flagged_appointments };
    });
  }
}
