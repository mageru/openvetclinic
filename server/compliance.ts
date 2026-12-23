import { Body, ConflictException, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { date, found, id, parse, required, text } from './validation.js';
import { anonymizeSubject, buildSubjectExport, retentionExceptions } from './compliance-subject.js';

const checklistCategory = z.enum(['medical_retention', 'controlled_substances', 'consent', 'access_control',
  'data_handling', 'incident_response']);
const checklistInput = z.object({
  category: checklistCategory, title: required(150), description: required(3000), jurisdiction_note: text(3000).default(''),
});
const checklistReview = z.object({
  status: z.enum(['not_started', 'in_progress', 'complete', 'not_applicable']),
  evidence: text(3000), jurisdiction_note: text(3000),
}).partial();
const policyInput = z.object({
  jurisdiction: required(100),
  medical_record_retention_years: z.number().int().min(3).max(25),
  controlled_drug_retention_years: z.number().int().min(2).max(25),
  billing_retention_years: z.number().int().min(3).max(25),
  notes: text(3000),
}).partial();
const holdInput = z.intersection(z.object({ case_reference: required(120), reason: required(3000) }),
  z.discriminatedUnion('scope_type', [
    z.object({ scope_type: z.literal('clinic'), client_id: z.null().optional(), patient_id: z.null().optional() }),
    z.object({ scope_type: z.literal('client'), client_id: id, patient_id: z.null().optional() }),
    z.object({ scope_type: z.literal('patient'), patient_id: id, client_id: z.null().optional() }),
  ]));
const incidentInput = z.object({
  title: required(150), summary: required(3000),
  category: z.enum(['privacy', 'security', 'controlled_substance', 'clinical_record', 'other']),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  status: z.enum(['open', 'investigating', 'contained', 'resolved', 'closed']).optional(),
  affected_scope: text(3000).optional(), discovered_at: z.iso.datetime({ offset: true }).optional(),
  root_cause: text(3000).optional(), remediation: text(3000).optional(),
  regulatory_notification_required: z.boolean().optional(),
  regulatory_notified_at: z.iso.datetime({ offset: true }).nullable().optional(),
});
const privacyInput = z.object({
  client_id: id, request_type: z.enum(['export', 'deletion']), regulation: z.enum(['ccpa', 'gdpr', 'other']),
  requester_name: text(150).default(''), requester_email: z.union([z.email().max(254), z.literal('')]).default(''),
  notes: text(3000).default(''), due_at: date.nullable().optional(),
});

type PrivacyRequest = {
  id: string; client_id: string; request_type: 'export' | 'deletion';
  status: 'submitted' | 'in_review' | 'fulfilled' | 'partially_fulfilled' | 'denied';
};

async function lockComplianceScope(db: PoolClient) {
  // Client identity is tenant-wide, so hold changes and anonymization must serialize across locations.
  await db.query('SELECT id FROM identity.tenant WHERE id=$1 FOR NO KEY UPDATE', [scope[0]]);
}

async function clientExists(db: PoolClient, clientId: string) {
  return found((await db.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2)',
    [scope[0], clientId])).rows[0], 'Client');
}

async function privacyRequest(db: PoolClient, requestId: string) {
  return found((await db.query<PrivacyRequest>(`SELECT id,client_id,request_type,status FROM compliance.privacy_request
    WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, requestId])).rows[0], 'Privacy request');
}

@Controller('compliance')
export class ComplianceController {
  @RequirePermission('compliance.read')
  @Get('overview')
  async overview(@CurrentUser() user: AuthUser) {
    const [policy, checklist, holds, incidents, requests, subjects, counts] = await Promise.all([
      pool.query('SELECT * FROM compliance.retention_policy WHERE (tenant_id,location_id)=($1,$2)', scope),
      pool.query(`SELECT i.*, s.name AS reviewer_name FROM compliance.checklist_item i
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(i.tenant_id,i.location_id,i.reviewed_by)
        WHERE (i.tenant_id,i.location_id)=($1,$2) ORDER BY i.sort_order,i.title`, scope),
      pool.query(`SELECT h.*,COALESCE(c.name,p.name,'Clinic-wide') AS subject_name
        FROM compliance.legal_hold h LEFT JOIN registry.client c ON (c.tenant_id,c.id)=(h.tenant_id,h.client_id)
        LEFT JOIN registry.patient p ON (p.tenant_id,p.id)=(h.tenant_id,h.patient_id)
        WHERE (h.tenant_id,h.location_id)=($1,$2) ORDER BY h.status,h.placed_at DESC`, scope),
      pool.query(`SELECT i.*, r.name AS reporter_name, s.name AS reviewer_name FROM compliance.incident i
        JOIN identity.staff r ON (r.tenant_id,r.location_id,r.id)=(i.tenant_id,i.location_id,i.reported_by)
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(i.tenant_id,i.location_id,i.reviewed_by)
        WHERE (i.tenant_id,i.location_id)=($1,$2) ORDER BY i.created_at DESC`, scope),
      pool.query(`SELECT r.*,r.due_at::text AS due_at,c.name AS client_name FROM compliance.privacy_request r
        JOIN registry.client c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id)
        WHERE (r.tenant_id,r.location_id)=($1,$2) ORDER BY r.created_at DESC`, scope),
      user.permissions.includes('compliance.manage') ? pool.query(`SELECT c.id,c.name,c.email,c.phone,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'name',p.name) ORDER BY p.name,p.id)
          FROM registry.patient p WHERE (p.tenant_id,p.client_id)=(c.tenant_id,c.id)
          AND NOT EXISTS (SELECT 1 FROM registry.record_merge m WHERE (m.tenant_id,m.kind,m.source_id)=(p.tenant_id,'patient',p.id))), '[]') AS patients
        FROM registry.client c WHERE c.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM registry.record_merge m
          WHERE (m.tenant_id,m.kind,m.source_id)=(c.tenant_id,'client',c.id)) ORDER BY c.name,c.id`, [scope[0]]) : { rows: [] },
      pool.query(`SELECT
        (SELECT count(*)::int FROM clinical.visit WHERE (tenant_id,location_id)=($1,$2)) AS clinical_visits,
        (SELECT count(*)::int FROM clinical.controlled_entry WHERE (tenant_id,location_id)=($1,$2)) AS controlled_drug_entries,
        (SELECT count(*)::int FROM billing.invoice WHERE (tenant_id,location_id)=($1,$2)) AS invoices`, scope),
    ]);
    return {
      retention_policy: found(policy.rows[0], 'Retention policy'), checklist_items: checklist.rows,
      legal_holds: holds.rows, incidents: incidents.rows, privacy_requests: requests.rows,
      subjects: subjects.rows, retention_summary: counts.rows[0],
    };
  }

  @RequirePermission('compliance.manage')
  @Patch('retention-policy')
  updatePolicy(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const p = parse(policyInput, raw);
    return transaction(async db => {
      await lockComplianceScope(db);
      const row = found((await db.query(`UPDATE compliance.retention_policy SET jurisdiction=COALESCE($3,jurisdiction),
        medical_record_retention_years=COALESCE($4,medical_record_retention_years),
        controlled_drug_retention_years=COALESCE($5,controlled_drug_retention_years),
        billing_retention_years=COALESCE($6,billing_retention_years), notes=COALESCE($7,notes),
        updated_by=$8,updated_at=now() WHERE (tenant_id,location_id)=($1,$2) RETURNING *`,
      [...scope, p.jurisdiction, p.medical_record_retention_years, p.controlled_drug_retention_years,
        p.billing_retention_years, p.notes, user.id])).rows[0], 'Retention policy');
      await audit(db, user.id, 'compliance.retention_policy.updated', scope[1], { subjectType: 'retention_policy',
        metadata: { jurisdiction: row.jurisdiction, medical_record_retention_years: row.medical_record_retention_years,
          controlled_drug_retention_years: row.controlled_drug_retention_years, billing_retention_years: row.billing_retention_years } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Post('checklist')
  addChecklist(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const item = parse(checklistInput, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO compliance.checklist_item
        (tenant_id,location_id,code,category,title,description,jurisdiction_note)
        VALUES ($1,$2,'custom-' || gen_random_uuid()::text,$3,$4,$5,$6) RETURNING *`,
      [...scope, item.category, item.title, item.description, item.jurisdiction_note]);
      await audit(db, user.id, 'compliance.checklist.created', row.id, { subjectType: 'checklist_item' });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Patch('checklist/:id')
  reviewChecklist(@CurrentUser() user: AuthUser, @Param('id') itemId: string, @Body() raw: unknown) {
    const item = parse(checklistReview, raw);
    return transaction(async db => {
      const row = found((await db.query(`UPDATE compliance.checklist_item SET status=COALESCE($4,status),
        evidence=COALESCE($5,evidence),jurisdiction_note=COALESCE($6,jurisdiction_note),reviewed_by=$7,reviewed_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
      [...scope, parse(id, itemId), item.status, item.evidence, item.jurisdiction_note, user.id])).rows[0], 'Checklist item');
      await audit(db, user.id, 'compliance.checklist.updated', row.id,
        { subjectType: 'checklist_item', metadata: { status: row.status } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Post('legal-holds')
  placeHold(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const h = parse(holdInput, raw);
    return transaction(async db => {
      await lockComplianceScope(db);
      if (h.client_id) await clientExists(db, h.client_id);
      if (h.patient_id) found((await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2)',
        [scope[0], h.patient_id])).rows[0], 'Patient');
      const { rows: [row] } = await db.query(`INSERT INTO compliance.legal_hold
        (tenant_id,location_id,scope_type,client_id,patient_id,case_reference,reason,placed_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [...scope, h.scope_type, h.client_id, h.patient_id, h.case_reference, h.reason, user.id]);
      await audit(db, user.id, 'compliance.legal_hold.placed', row.id, { subjectType: 'legal_hold',
        metadata: { scope: h.scope_type, ...(h.client_id ? { client_id: h.client_id } : {}), ...(h.patient_id ? { patient_id: h.patient_id } : {}) } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @HttpCode(200)
  @Post('legal-holds/:id/release')
  releaseHold(@CurrentUser() user: AuthUser, @Param('id') holdId: string, @Body() raw: unknown) {
    const { release_reason } = parse(z.object({ release_reason: required(3000) }), raw);
    return transaction(async db => {
      await lockComplianceScope(db);
      const args = [...scope, parse(id, holdId)];
      const { status } = found((await db.query(`SELECT status FROM compliance.legal_hold
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, args)).rows[0], 'Legal hold');
      if (status !== 'active') throw new ConflictException('This legal hold is already released.');
      const { rows: [row] } = await db.query(`UPDATE compliance.legal_hold SET
        status='released',released_by=$4,released_at=now(),release_reason=$5
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`, [...args, user.id, release_reason]);
      await audit(db, user.id, 'compliance.legal_hold.released', row.id, { subjectType: 'legal_hold' });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Post('incidents')
  createIncident(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const i = parse(incidentInput, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO compliance.incident
        (tenant_id,location_id,title,category,severity,summary,affected_scope,discovered_at,
          status,root_cause,remediation,regulatory_notification_required,regulatory_notified_at,reported_by)
        VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,''),COALESCE($8,now()),COALESCE($9,'open'),
          COALESCE($10,''),COALESCE($11,''),COALESCE($12,false),$13,$14) RETURNING *`,
      [...scope, i.title, i.category, i.severity, i.summary, i.affected_scope, i.discovered_at,
        i.status, i.root_cause, i.remediation, i.regulatory_notification_required, i.regulatory_notified_at, user.id]);
      await audit(db, user.id, 'compliance.incident.reported', row.id, { subjectType: 'incident',
        metadata: { category: i.category, severity: i.severity } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Patch('incidents/:id')
  reviewIncident(@CurrentUser() user: AuthUser, @Param('id') incidentId: string, @Body() raw: unknown) {
    const i = parse(incidentInput.partial(), raw);
    return transaction(async db => {
      const row = found((await db.query(`UPDATE compliance.incident SET title=COALESCE($4,title),category=COALESCE($5,category),
        severity=COALESCE($6,severity),summary=COALESCE($7,summary),affected_scope=COALESCE($8,affected_scope),
        discovered_at=COALESCE($9,discovered_at),status=COALESCE($10,status),root_cause=COALESCE($11,root_cause),
        remediation=COALESCE($12,remediation),regulatory_notification_required=COALESCE($13,regulatory_notification_required),
        regulatory_notified_at=CASE WHEN $14 THEN $15 ELSE regulatory_notified_at END,
        reviewed_by=$16,reviewed_at=now(),updated_at=now() WHERE (tenant_id,location_id,id)=($1,$2,$3)
        RETURNING *`, [...scope, parse(id, incidentId), i.title, i.category, i.severity, i.summary, i.affected_scope,
          i.discovered_at, i.status, i.root_cause, i.remediation, i.regulatory_notification_required,
          i.regulatory_notified_at !== undefined, i.regulatory_notified_at, user.id])).rows[0], 'Incident');
      await audit(db, user.id, 'compliance.incident.reviewed', row.id, { subjectType: 'incident',
        metadata: { status: row.status, severity: row.severity } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Post('privacy-requests')
  createRequest(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const r = parse(privacyInput, raw);
    return transaction(async db => {
      await clientExists(db, r.client_id);
      const { rows: [row] } = await db.query(`INSERT INTO compliance.privacy_request
        (tenant_id,location_id,client_id,request_type,regulation,requester_name,requester_email,notes,due_at,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [...scope, r.client_id, r.request_type, r.regulation, r.requester_name, r.requester_email, r.notes, r.due_at, user.id]);
      await audit(db, user.id, 'compliance.privacy_request.created', row.id, { subjectType: 'privacy_request',
        metadata: { request_type: r.request_type, regulation: r.regulation } });
      return row;
    });
  }

  @RequirePermission('compliance.manage')
  @Get('privacy-requests/:id/export')
  exportRequest(@CurrentUser() user: AuthUser, @Param('id') requestId: string) {
    return transaction(async db => {
      await lockComplianceScope(db);
      const request = await privacyRequest(db, parse(id, requestId));
      if (request.request_type !== 'export' || request.status === 'denied') {
        throw new ConflictException('Only export requests can generate a subject-data export.');
      }
      const data = await buildSubjectExport(db, request.client_id);
      const { rows: [{ export_generated_at }] } = await db.query(`UPDATE compliance.privacy_request SET
        export_generated_at=now(),updated_at=now(),status='fulfilled',
        completed_by=COALESCE(completed_by,$4),completed_at=COALESCE(completed_at,now()),
        resolution_summary='Subject-data export generated for secure delivery.'
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING export_generated_at`, [...scope, request.id, user.id]);
      await audit(db, user.id, 'compliance.privacy_export.generated', request.id, { subjectType: 'privacy_request' });
      return { request_id: request.id, generated_at: export_generated_at, ...data };
    });
  }

  @RequirePermission('compliance.manage')
  @HttpCode(200)
  @Post('privacy-requests/:id/execute-deletion')
  async executeDeletion(@CurrentUser() user: AuthUser, @Param('id') requestId: string) {
    const result = await transaction(async db => {
      await lockComplianceScope(db);
      const args = [...scope, parse(id, requestId)];
      const { client_id } = found((await db.query<Pick<PrivacyRequest, 'client_id'>>(`SELECT client_id FROM compliance.privacy_request
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, args)).rows[0], 'Privacy request');
      const client = (await db.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR NO KEY UPDATE',
        [scope[0], client_id])).rows[0];
      const request = await privacyRequest(db, args[2]);
      if (!client || request.client_id !== client_id) {
        throw new ConflictException('The client record changed during review. Refresh and try again.');
      }
      if (request.request_type !== 'deletion' || !['submitted', 'in_review'].includes(request.status)) {
        throw new ConflictException('Only open deletion requests can be executed.');
      }
      const { rows: holds } = await db.query<{ id: string; case_reference: string }>(`SELECT h.id,h.case_reference
        FROM compliance.legal_hold h WHERE h.tenant_id=$1 AND h.status='active' AND (
          h.scope_type='clinic' OR h.client_id=$2 OR h.patient_id IN (
            SELECT id FROM registry.patient WHERE (tenant_id,client_id)=($1,$2)
            UNION SELECT patient_id FROM scheduling.appointment WHERE (tenant_id,client_id)=($1,$2)
            UNION SELECT patient_id FROM registry.ownership_event WHERE tenant_id=$1 AND $2 IN (from_client_id,to_client_id)
          )
        ) ORDER BY h.placed_at,h.id`, [scope[0], request.client_id]);
      if (holds.length) {
        const message = 'Deletion blocked by active legal holds: ' + holds.map(hold => hold.case_reference).join(', ') + '.';
        await db.query(`UPDATE compliance.privacy_request SET status='in_review',updated_at=now(),
          resolution_summary=$4 WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...args, message]);
        await audit(db, user.id, 'compliance.privacy_deletion.blocked', request.id, { outcome: 'denied',
          subjectType: 'privacy_request', reason: 'Active legal hold', metadata: { hold_ids: holds.map(hold => hold.id) } });
        return { blocked: message };
      }
      const exceptions = await retentionExceptions(db, request.client_id);
      await anonymizeSubject(db, request.client_id);
      const status = exceptions.length ? 'partially_fulfilled' : 'fulfilled';
      const { rows: [row] } = await db.query(`UPDATE compliance.privacy_request SET status=$4,
        retained_exceptions=$5,completed_by=$6,completed_at=now(),updated_at=now(),resolution_summary=$7
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`, [...args, status, JSON.stringify(exceptions), user.id,
        exceptions.length ? 'Client contact data anonymized. Retained records are listed below.' : 'Client contact data anonymized.']);
      await audit(db, user.id, 'compliance.privacy_deletion.executed', request.id, { subjectType: 'privacy_request',
        metadata: { status, retained_exceptions: exceptions } });
      return { row };
    });
    if (result.blocked) throw new ConflictException(result.blocked);
    return result.row;
  }
}
