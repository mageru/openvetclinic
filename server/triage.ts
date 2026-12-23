import { BadRequestException, Body, ConflictException, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { found, id, parse, required, text, version } from './validation.js';

const priority = z.enum(['critical', 'urgent', 'stable']);
const states = z.enum(['waiting', 'in_treatment', 'admitted', 'discharged', 'left']);
type State = z.infer<typeof states>;
const transitions: Record<State, State[]> = {
  waiting: ['in_treatment', 'left'], in_treatment: ['admitted', 'discharged', 'left'], admitted: [], discharged: [], left: [],
};
const details = {
  priority, chief_complaint: required(500), vitals_summary: text(1000), triage_notes: text(2000),
  assigned_provider_id: id.nullable(),
};
const registration = z.object({
  ...details, patient_id: id, appointment_id: id.nullish(), vitals_summary: details.vitals_summary.default(''),
  triage_notes: details.triage_notes.default(''), assigned_provider_id: details.assigned_provider_id.default(null),
});
const update = z.object(details).partial().extend({ version, status: states.optional() });

function visibleTriage(row: Record<string, unknown>, user: AuthUser) {
  return user.permissions.includes('clinical.read') ? row : { ...row, vitals_summary: '', triage_notes: '' };
}

async function validateProvider(db: PoolClient, providerId: string | null | undefined) {
  if (providerId && !(await db.query(`SELECT FROM identity.staff WHERE (tenant_id,location_id,id)=($1,$2,$3)
    AND active AND role='veterinarian' FOR SHARE`, [...scope, providerId])).rowCount) {
    throw new BadRequestException('Select an active veterinarian.');
  }
}

@Controller('triage')
export class TriageController {
  @RequirePermission('appointments.read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query('include_resolved') rawResolved: unknown) {
    const includeResolved = parse(z.enum(['true', 'false']).default('false'), rawResolved) === 'true';
    const { rows } = await pool.query(`SELECT q.*,p.name AS patient,c.name AS client,s.name AS assigned_provider
      FROM scheduling.triage_entry q
      JOIN registry.patient p ON (p.tenant_id,p.id)=(q.tenant_id,q.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(q.tenant_id,q.client_id)
      LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(q.tenant_id,q.location_id,q.assigned_provider_id)
      WHERE (q.tenant_id,q.location_id)=($1,$2) AND ($3 OR q.resolved_at IS NULL)
      ORDER BY CASE q.priority WHEN 'critical' THEN 1 WHEN 'urgent' THEN 2 ELSE 3 END,q.arrived_at,q.id`,
    [...scope, includeResolved]);
    return rows.map(row => visibleTriage(row, user));
  }

  @RequirePermission('appointments.status')
  @Post()
  register(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(registration, raw);
    return transaction(async db => {
      const patient = found((await db.query(`SELECT client_id,deceased FROM registry.patient
        WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, input.patient_id])).rows[0], 'Patient');
      if (patient.deceased) throw new ConflictException('Cannot register a deceased patient for triage.');
      if (input.appointment_id) found((await db.query(`SELECT id FROM scheduling.appointment
        WHERE (tenant_id,location_id,id,patient_id)=($1,$2,$3,$4)`,
      [...scope, input.appointment_id, input.patient_id])).rows[0], 'Patient appointment');
      await validateProvider(db, input.assigned_provider_id);
      const { rows: [row] } = await db.query(`INSERT INTO scheduling.triage_entry (tenant_id,location_id,client_id,
        patient_id,appointment_id,priority,chief_complaint,vitals_summary,triage_notes,triaged_by,assigned_provider_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [...scope, patient.client_id, input.patient_id, input.appointment_id ?? null, input.priority, input.chief_complaint,
        input.vitals_summary, input.triage_notes, user.id, input.assigned_provider_id]);
      await audit(db, user.id, 'triage.registered', row.id, { subjectType: 'triage_entry', metadata: { priority: input.priority } });
      return visibleTriage(row, user);
    });
  }

  @RequirePermission('appointments.status')
  @Patch(':entryId')
  update(@CurrentUser() user: AuthUser, @Param('entryId') rawId: string, @Body() raw: unknown) {
    const entryId = parse(id, rawId);
    const input = parse(update, raw);
    return transaction(async db => {
      const { rows: [result] } = await db.query<{
        status: State; version: number; assigned_provider_id: string | null;
      }>(`SELECT status,version,assigned_provider_id FROM scheduling.triage_entry
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, entryId]);
      const entry = found(result, 'Triage entry');
      if (entry.version !== input.version) throw new ConflictException('Triage entry changed. Refresh and try again.');
      if (!transitions[entry.status].length) throw new ConflictException('This triage entry is resolved.');
      if (input.status && !transitions[entry.status].includes(input.status)) throw new ConflictException('This triage transition is not available.');
      await validateProvider(db, input.assigned_provider_id);
      const retriaged = [input.priority, input.chief_complaint, input.vitals_summary, input.triage_notes].some(value => value !== undefined);
      const { rows: [row] } = await db.query(`UPDATE scheduling.triage_entry SET priority=COALESCE($4,priority),
        chief_complaint=COALESCE($5,chief_complaint),vitals_summary=COALESCE($6,vitals_summary),
        triage_notes=COALESCE($7,triage_notes),assigned_provider_id=$8,status=COALESCE($9,status),
        triaged_at=CASE WHEN $10 THEN now() ELSE triaged_at END,
        triaged_by=CASE WHEN $10 THEN $11 ELSE triaged_by END,
        seen_at=CASE WHEN $9='in_treatment' THEN now() ELSE seen_at END,
        resolved_at=CASE WHEN $9 IN ('admitted','discharged','left') THEN now() ELSE resolved_at END,version=version+1
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
      [...scope, entryId, input.priority, input.chief_complaint, input.vitals_summary, input.triage_notes,
        input.assigned_provider_id === undefined ? entry.assigned_provider_id : input.assigned_provider_id,
        input.status, retriaged, user.id]);
      await audit(db, user.id, 'triage.updated', entryId,
        { subjectType: 'triage_entry', metadata: { status: row.status, priority: row.priority } });
      return visibleTriage(row, user);
    });
  }
}
