import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { resolvePermissions, type Role } from '../shared/rbac.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { documentVisit } from './clinical-documents.js';
import { audit, scope, transaction } from './db.js';
import { date, found, id, parse, required, text } from './validation.js';

const taskInput = z.object({ title: required(160), notes: text(4000).default(''), assignee_id: id, due_on: date });
const taskQuery = `SELECT k.id,k.title,k.notes,k.assignee_id,s.name AS assignee,k.due_on::text,k.completed_at,
    k.due_on < (now() AT TIME ZONE l.time_zone)::date AND k.completed_at IS NULL AS overdue,
    v.appointment_id,p.name AS patient
  FROM clinical.staff_task k JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(k.tenant_id,k.location_id,k.visit_id)
  JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(k.tenant_id,k.location_id)
  JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(k.tenant_id,k.location_id,k.assignee_id)
  WHERE (k.tenant_id,k.location_id)=($1,$2)`;
const order = ' ORDER BY k.completed_at IS NOT NULL,k.due_on,k.created_at,k.id';

async function eligibleStaff(db: PoolClient) {
  const { rows } = await db.query<{ id: string; name: string; role: Role; effect: 'grant' | 'revoke' | null }>(`
    SELECT s.id,s.name,s.role,g.effect FROM identity.staff s LEFT JOIN identity.staff_permission_grant g
      ON (g.tenant_id,g.location_id,g.staff_id)=(s.tenant_id,s.location_id,s.id) AND g.permission='clinical.tasks'
    WHERE (s.tenant_id,s.location_id)=($1,$2) AND s.active ORDER BY s.name,s.id`, scope);
  return rows.filter(s => resolvePermissions(s.role, s.effect ? [{ permission: 'clinical.tasks', effect: s.effect }] : [])
    .includes('clinical.tasks')).map(({ id, name }) => ({ id, name }));
}

@Controller('clinical-tasks')
@RequirePermission('clinical.tasks')
export class ClinicalTasksController {
  @Get()
  list(@CurrentUser() user: AuthUser, @Query('status') rawStatus: string, @Query('mine') rawMine: string) {
    const status = parse(z.enum(['open', 'completed', 'overdue']).default('open'), rawStatus);
    const mine = parse(z.enum(['true', 'false']).default('false'), rawMine);
    const statusFilter = status === 'completed' ? 'k.completed_at IS NOT NULL' : 'k.completed_at IS NULL';
    const overdueFilter = status === 'overdue' ? ' AND k.due_on < (now() AT TIME ZONE l.time_zone)::date' : '';
    return transaction(async db => {
      const args = mine === 'true' ? [...scope, user.id] : scope;
      return (await db.query(taskQuery + ' AND ' + statusFilter + overdueFilter +
        (mine === 'true' ? ' AND k.assignee_id=$3' : '') + order, args)).rows;
    });
  }

  @Get('visit/:appointmentId')
  visit(@Param('appointmentId') raw: string) {
    const appointment = parse(id, raw);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      return { patient: visit.patient, staff: await eligibleStaff(db),
        tasks: (await db.query(taskQuery + ' AND k.visit_id=$3' + order, [...scope, visit.id])).rows };
    });
  }

  @Post('visit/:appointmentId')
  create(@CurrentUser() user: AuthUser, @Param('appointmentId') rawAppointment: string, @Body() raw: unknown) {
    const appointment = parse(id, rawAppointment);
    const task = parse(taskInput, raw);
    return transaction(async db => {
      const visit = await documentVisit(db, appointment);
      if (!(await eligibleStaff(db)).some(s => s.id === task.assignee_id)) {
        throw new BadRequestException('Choose an active staff member with access to tasks.');
      }
      const { rows: [{ id: taskId }] } = await db.query(`INSERT INTO clinical.staff_task
        (tenant_id,location_id,visit_id,title,notes,assignee_id,due_on,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [...scope, visit.id, task.title, task.notes, task.assignee_id, task.due_on, user.id]);
      await audit(db, user.id, 'clinical_task.created', taskId, { subjectType: 'staff_task' });
      return (await db.query(taskQuery + ' AND k.id=$3', [...scope, taskId])).rows[0];
    });
  }

  @Patch(':taskId')
  complete(@CurrentUser() user: AuthUser, @Param('taskId') rawTask: string, @Body() raw: unknown) {
    const taskId = parse(id, rawTask);
    parse(z.object({ completed: z.literal(true) }), raw);
    return transaction(async db => {
      const args = [...scope, taskId];
      const { rowCount } = await db.query(`UPDATE clinical.staff_task SET completed_at=now(),completed_by=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND completed_at IS NULL`, [...args, user.id]);
      const task = found((await db.query(taskQuery + ' AND k.id=$3', args)).rows[0], 'Staff task');
      if (rowCount) await audit(db, user.id, 'clinical_task.completed', taskId, { subjectType: 'staff_task' });
      return task;
    });
  }
}
