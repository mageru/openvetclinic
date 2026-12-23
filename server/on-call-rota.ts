import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { addDays, clinicToday, flagAffectedAppointments, shiftConflict } from './roster.js';
import { notifyShift } from './shift-notifications.js';
import { activeSchedulingStaff, insertRotatedShift, lockSchedulingStaff, shiftTime } from './staff-rotations.js';
import { date, found, id, parse, required, text } from './validation.js';

const staffId = id.transform(value => value.toLowerCase());
const tier = z.enum(['primary', 'backup']);
const windowFields = { start_time: shiftTime, end_time: shiftTime, tier };
const orderedTimes = { message: 'End time must be after start time.' };
const rotationSchema = z.object({
  ...windowFields, name: required(100), staff_ids: z.array(staffId).min(1).max(50)
    .refine(ids => new Set(ids).size === ids.length, 'Select each staff member only once.'),
  rotation_days: z.number().int().min(1).max(14), notes: text(300).default(''), active: z.boolean().default(true),
}).refine(value => value.end_time > value.start_time, orderedTimes);
const assignmentSchema = z.object({
  ...windowFields, staff_id: staffId, shift_date: date, escalation_notes: text(300).default(''),
}).refine(value => value.end_time > value.start_time, orderedTimes);
const handoffSchema = z.object({ staff_id: staffId, escalation_notes: text(300).optional() });
const optionalRange = z.object({ start: date.optional(), end: date.optional() });
const generationRange = z.object({ start_date: date, end_date: date });
const rotationColumns = "id,name,tier,staff_ids,to_char(start_time,'HH24:MI') AS start_time,to_char(end_time,'HH24:MI') AS end_time,rotation_days,notes,active";
type Rotation = z.output<typeof rotationSchema> & { id: string };

function checkRange(start: string, end: string) {
  if (end < start) throw new BadRequestException('End date must be on or after start date.');
  if (end > addDays(start, 92)) throw new BadRequestException('Date range cannot exceed 93 days.');
}

async function resolveRange(rawStart: unknown, rawEnd: unknown) {
  const range = parse(optionalRange, { start: rawStart, end: rawEnd });
  const today = await clinicToday();
  const start = range.start ?? today;
  const end = range.end ?? addDays(start, 14);
  checkRange(start, end);
  return { start, end, today };
}

const assignmentColumns = `a.id,a.shift_id,a.rotation_id,a.tier,a.escalation_notes,a.acknowledged_at,a.acknowledged_by,
  sh.staff_id,s.name AS staff_name,s.role AS staff_role,sh.shift_date::text,
  to_char(sh.start_time,'HH24:MI') AS start_time,to_char(sh.end_time,'HH24:MI') AS end_time,
  s.active AS staff_active, EXISTS (
    SELECT 1 FROM scheduling.staff_shift leave
    WHERE (leave.tenant_id,leave.location_id,leave.staff_id,leave.shift_date)
        =(sh.tenant_id,sh.location_id,sh.staff_id,sh.shift_date)
      AND leave.kind='time_off' AND leave.start_time < sh.end_time AND leave.end_time > sh.start_time
  ) AS has_time_off_conflict`;
const assignmentJoin = `FROM scheduling.on_call_assignment a
  JOIN scheduling.staff_shift sh ON (sh.tenant_id,sh.location_id,sh.id)=(a.tenant_id,a.location_id,a.shift_id)
  JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(sh.tenant_id,sh.location_id,sh.staff_id)`;
type AssignmentRow = {
  id: string; shift_id: string; rotation_id: string | null; tier: z.output<typeof tier>;
  escalation_notes: string; acknowledged_at: Date | null; acknowledged_by: string | null;
  staff_id: string; staff_name: string; staff_role: string; shift_date: string; start_time: string; end_time: string;
  staff_active: boolean; has_time_off_conflict: boolean;
};
function withAvailability(assignment: AssignmentRow) {
  const availability_warning = !assignment.staff_active ? 'Staff member is inactive; reassign duty'
    : assignment.has_time_off_conflict ? 'Overlapping approved time off; reassign duty' : null;
  return { ...assignment, availability_warning };
}
type Assignment = ReturnType<typeof withAvailability>;

function listAssignments(start: string, end: string, staffId: string | null = null) {
  return pool.query<AssignmentRow>(`SELECT ${assignmentColumns} ${assignmentJoin}
    WHERE (a.tenant_id,a.location_id)=($1,$2) AND sh.shift_date BETWEEN $3::date AND $4::date
      AND ($5::uuid IS NULL OR sh.staff_id=$5)
    ORDER BY sh.shift_date,sh.start_time,a.tier DESC,a.id`, [...scope, start, end, staffId])
    .then(({ rows }) => rows.map(withAvailability));
}

async function getAssignment(db: PoolClient, assignmentId: string, lockShift = false) {
  const { rows: [assignment] } = await db.query<AssignmentRow>(`SELECT ${assignmentColumns} ${assignmentJoin}
    WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3) ${lockShift ? 'FOR UPDATE OF sh' : ''}`, [...scope, assignmentId]);
  return withAvailability(found(assignment, 'On-call assignment'));
}

async function createAssignment(db: PoolClient, actorId: string, staffName: string,
  input: z.output<typeof assignmentSchema>, rotationId: string | null = null) {
  const shift = await insertRotatedShift(db, input.staff_id, input.shift_date, {
    ...input, kind: 'on_call', notes: input.escalation_notes,
  });
  if (!shift) return undefined;
  const { rows: [{ id: assignmentId }] } = await db.query<{ id: string }>(`INSERT INTO scheduling.on_call_assignment
    (tenant_id,location_id,shift_id,rotation_id,tier,escalation_notes)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [...scope, shift.id, rotationId, input.tier, input.escalation_notes]);
  await audit(db, actorId, 'staff_shift.created', shift.id);
  await audit(db, actorId, 'on_call_assignment.created', assignmentId);
  await notifyShift(db, actorId, input.staff_id, shift.id, input.shift_date, 'on_call_assigned', 'On-call duty assigned',
    `${input.tier === 'primary' ? 'Primary' : 'Backup'} on call on ${input.shift_date}, ${input.start_time}–${input.end_time}.`);
  return {
    assignment: await getAssignment(db, assignmentId),
    flagged_appointments: await flagAffectedAppointments(db, input.staff_id, staffName, input.shift_date, actorId),
  };
}

@Controller('on-call-rota')
export class OnCallRotaController {
  @RequirePermission('schedules.read')
  @Get()
  async list(@Query('start') rawStart: string, @Query('end') rawEnd: string) {
    const range = await resolveRange(rawStart, rawEnd);
    const [{ rows: rotations }, assignments] = await Promise.all([
      pool.query<Rotation>(`SELECT ${rotationColumns} FROM scheduling.on_call_rotation
        WHERE (tenant_id,location_id)=($1,$2) ORDER BY name,id`, scope),
      listAssignments(range.start, range.end),
    ]);
    return { ...range, rotations, assignments };
  }

  @RequirePermission('schedules.manage')
  @Post('rotations')
  async createRotation(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(rotationSchema, raw);
    return transaction(async db => {
      const members = await lockSchedulingStaff(db, input.staff_ids);
      for (const memberId of input.staff_ids) activeSchedulingStaff(members.get(memberId));
      const { rows: [rotation] } = await db.query<Rotation>(`INSERT INTO scheduling.on_call_rotation
        (tenant_id,location_id,name,tier,staff_ids,start_time,end_time,rotation_days,notes,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${rotationColumns}`,
        [...scope, input.name, input.tier, input.staff_ids, input.start_time, input.end_time, input.rotation_days, input.notes, input.active]);
      await audit(db, user.id, 'on_call_rotation.created', rotation.id);
      return rotation;
    });
  }

  @RequirePermission('schedules.manage')
  @Delete('rotations/:id')
  async removeRotation(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const rotationId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [rotation] } = await db.query(`DELETE FROM scheduling.on_call_rotation
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, rotationId]);
      found(rotation, 'On-call rotation');
      await audit(db, user.id, 'on_call_rotation.deleted', rotationId);
      return { deleted: true };
    });
  }

  @RequirePermission('schedules.manage')
  @Post('rotations/:id/generate')
  async generate(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const rotationId = parse(id, rawId);
    const { start_date, end_date } = parse(generationRange, raw);
    checkRange(start_date, end_date);
    return transaction(async db => {
      const { rows: [row] } = await db.query<Rotation>(`SELECT ${rotationColumns} FROM scheduling.on_call_rotation
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, rotationId]);
      const rotation = found(row, 'On-call rotation');
      if (!rotation.active) throw new BadRequestException('Cannot generate an inactive on-call rotation.');
      const members = await lockSchedulingStaff(db, rotation.staff_ids);
      for (const memberId of rotation.staff_ids) activeSchedulingStaff(members.get(memberId));
      const { rows: existing } = await db.query<{ shift_date: string }>(`SELECT sh.shift_date::text ${assignmentJoin}
        WHERE (a.tenant_id,a.location_id,a.rotation_id)=($1,$2,$3) AND sh.shift_date BETWEEN $4::date AND $5::date`,
        [...scope, rotationId, start_date, end_date]);
      const scheduledDays = new Set(existing.map(row => row.shift_date));
      const assignments: Assignment[] = [];
      const flagged_appointments = [];
      let skipped = 0;
      for (let offset = 0, day = start_date; day <= end_date; day = addDays(start_date, ++offset)) {
        const memberId = rotation.staff_ids[Math.floor(offset / rotation.rotation_days) % rotation.staff_ids.length];
        const result = !scheduledDays.has(day) && await createAssignment(db, user.id, members.get(memberId)!.name, {
          ...rotation, staff_id: memberId, shift_date: day, escalation_notes: rotation.notes,
        }, rotationId);
        if (!result) { skipped++; continue; }
        assignments.push(result.assignment);
        flagged_appointments.push(...result.flagged_appointments);
      }
      const created = assignments.length;
      await audit(db, user.id, 'on_call_rotation.generated', rotationId, { metadata: { start_date, end_date, created, skipped } });
      return { assignments, created, skipped, flagged_appointments };
    }).catch(shiftConflict);
  }

  @RequirePermission('schedules.manage')
  @Post('assignments')
  async assign(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(assignmentSchema, raw);
    return transaction(async db => {
      const member = activeSchedulingStaff((await lockSchedulingStaff(db, [input.staff_id])).get(input.staff_id));
      const result = await createAssignment(db, user.id, member.name, input);
      if (!result) throw new ConflictException('This employee already has work or time off during that window.');
      return { ...result.assignment, flagged_appointments: result.flagged_appointments };
    }).catch(shiftConflict);
  }

  @RequirePermission('schedules.manage')
  @Patch('assignments/:id/reassign')
  async reassign(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const assignmentId = parse(id, rawId);
    const input = parse(handoffSchema, raw);
    return transaction(async db => {
      const original = await getAssignment(db, assignmentId);
      const members = await lockSchedulingStaff(db, [original.staff_id, input.staff_id]);
      const member = activeSchedulingStaff(members.get(input.staff_id));
      const assignment = await getAssignment(db, assignmentId, true);
      if (assignment.staff_id !== original.staff_id) throw new ConflictException('The on-call assignment has changed. Refresh and try again.');
      if (assignment.staff_id === member.id) throw new BadRequestException('Choose a different staff member for the handoff.');
      const { rows: [leave] } = await db.query(`SELECT 1 FROM scheduling.staff_shift
        WHERE (tenant_id,location_id,staff_id,shift_date)=($1,$2,$3,$4::date)
          AND kind='time_off' AND start_time < $6::time AND end_time > $5::time LIMIT 1`,
        [...scope, member.id, assignment.shift_date, assignment.start_time, assignment.end_time]);
      if (leave) throw new ConflictException('This employee has time off during that window.');
      const notes = input.escalation_notes ?? assignment.escalation_notes;
      await db.query(`UPDATE scheduling.staff_shift SET staff_id=$4,notes=$5 WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
        [...scope, assignment.shift_id, member.id, notes]);
      await db.query(`UPDATE scheduling.on_call_assignment SET escalation_notes=$4,acknowledged_at=NULL,acknowledged_by=NULL
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, assignmentId, notes]);
      const { staff_id, staff_name, shift_id, shift_date, start_time, end_time } = assignment;
      await audit(db, user.id, 'on_call_assignment.reassigned', assignmentId, { metadata: { from: staff_id, to: member.id } });
      await notifyShift(db, user.id, staff_id, shift_id, shift_date, 'on_call_reassigned', 'On-call duty handed off',
        `Your ${assignment.tier} on-call duty on ${shift_date}, ${start_time}–${end_time}, was handed off to ${member.name}.`);
      await notifyShift(db, user.id, member.id, shift_id, shift_date, 'on_call_assigned', 'On-call duty assigned',
        `You are ${assignment.tier} on call on ${shift_date}, ${start_time}–${end_time}.`);
      const flagged_appointments = [
        ...await flagAffectedAppointments(db, staff_id, staff_name, shift_date, user.id,
          `${staff_name}'s on-call duty on ${shift_date} was reassigned; verify coverage.`),
        ...await flagAffectedAppointments(db, member.id, member.name, shift_date, user.id),
      ];
      return { ...await getAssignment(db, assignmentId), flagged_appointments };
    }).catch(shiftConflict);
  }

  @Post('assignments/:id/acknowledge')
  async acknowledge(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const assignmentId = parse(id, rawId);
    return transaction(async db => {
      const assignment = await getAssignment(db, assignmentId, true);
      // Read again after acquiring the shift lock: another acknowledgement may have committed while waiting.
      const current = await getAssignment(db, assignment.id);
      if (current.staff_id !== user.id) throw new ForbiddenException('Only the assigned employee can acknowledge this duty.');
      if (current.acknowledged_at) return current;
      await db.query(`UPDATE scheduling.on_call_assignment SET acknowledged_at=now(),acknowledged_by=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, assignmentId, user.id]);
      await audit(db, user.id, 'on_call_assignment.acknowledged', assignmentId);
      return getAssignment(db, assignmentId);
    });
  }
}

@Controller('my-roster')
export class MyRosterController {
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('start') rawStart: string, @Query('end') rawEnd: string) {
    const range = await resolveRange(rawStart, rawEnd);
    const [{ rows: shifts }, assignments, { rows: notifications }] = await Promise.all([
      pool.query(`SELECT id,staff_id,shift_date::text,to_char(start_time,'HH24:MI') AS start_time,
        to_char(end_time,'HH24:MI') AS end_time,kind,notes FROM scheduling.staff_shift
        WHERE (tenant_id,location_id,staff_id)=($1,$2,$3) AND shift_date BETWEEN $4::date AND $5::date
        ORDER BY shift_date,start_time,kind,id`, [...scope, user.id, range.start, range.end]),
      listAssignments(range.start, range.end, user.id),
      pool.query<{ read_at: Date | null }>(`SELECT id,shift_id,kind,title,body,shift_date::text,read_at,created_at
        FROM scheduling.shift_notification WHERE (tenant_id,location_id,staff_id)=($1,$2,$3)
        ORDER BY (read_at IS NULL) DESC,created_at DESC,id`, [...scope, user.id]),
    ]);
    return { ...range, shifts, assignments, notifications, unread_count: notifications.filter(item => !item.read_at).length };
  }

  @Post('notifications/read-all')
  async readAll(@CurrentUser() user: AuthUser) {
    await pool.query(`UPDATE scheduling.shift_notification SET read_at=now()
      WHERE (tenant_id,location_id,staff_id)=($1,$2,$3) AND read_at IS NULL`, [...scope, user.id]);
    return { unread_count: 0 };
  }

  @Post('notifications/:id/read')
  async read(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const notificationId = parse(id, rawId);
    const { rows: [notification] } = await pool.query(`UPDATE scheduling.shift_notification SET read_at=COALESCE(read_at,now())
      WHERE (tenant_id,location_id,staff_id,id)=($1,$2,$3,$4) RETURNING id,read_at`, [...scope, user.id, notificationId]);
    return found(notification, 'Shift notification');
  }
}
