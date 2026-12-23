import { Body, ConflictException, Controller, Get, Param, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, id, parse, required, text } from './validation.js';

export const refillCounts = `LEFT JOIN LATERAL (
  SELECT count(*) FILTER (WHERE rr.status='approved')::int AS approved_refills,
    (array_agg(rr.id) FILTER (WHERE rr.status='pending'))[1] AS pending_request_id
  FROM clinical.prescription_refill_request rr
  WHERE (rr.tenant_id,rr.location_id,rr.prescription_id)=(rx.tenant_id,rx.location_id,rx.id)
    AND rr.status IN ('pending','approved')
) refills ON true`;

export async function lockRefillPrescription(db: PoolClient, prescriptionId: string, clientId?: string) {
  const args = [...scope, prescriptionId, clientId ?? null];
  const pet = found((await db.query<{ patient_id: string; client_id: string; deceased: boolean }>(`
    SELECT p.id AS patient_id,p.client_id,p.deceased
    FROM clinical.prescription rx
    JOIN registry.patient p ON (p.tenant_id,p.id)=(rx.tenant_id,rx.patient_id)
    WHERE (rx.tenant_id,rx.location_id,rx.id)=($1,$2,$3)
      AND ($4::uuid IS NULL OR p.client_id=$4)
    FOR NO KEY UPDATE OF p`, args)).rows[0], 'Prescription');
  const rx = found((await db.query<{ id: string; refills: number }>(`
    SELECT id,refills FROM clinical.prescription WHERE (tenant_id,location_id,id,patient_id)=($1,$2,$3,$4)
    FOR NO KEY UPDATE`, [...scope, prescriptionId, pet.patient_id])).rows[0], 'Prescription');
  return { ...rx, ...pet };
}

export async function approvedRefills(db: PoolClient, prescriptionId: string) {
  return (await db.query<{ count: number }>(`SELECT count(*)::int AS count
    FROM clinical.prescription_refill_request
    WHERE (tenant_id,location_id,prescription_id)=($1,$2,$3) AND status='approved'`, [...scope, prescriptionId])).rows[0].count;
}

const filter = z.enum(['pending', 'approved', 'denied', 'cancelled', 'all']).default('pending');
const approval = z.object({ decision_notes: text(1000).default('') });
const denial = z.object({ decision_notes: required(1000) });

@Controller('refill-requests')
export class RefillsController {
  @RequirePermission('clinical.read')
  @Get()
  async list(@Query('status') rawStatus: unknown) {
    const status = parse(filter, rawStatus);
    return (await pool.query(`SELECT r.id,r.prescription_id,r.patient_id,r.client_id,r.requested_by_name,
        r.requested_by_email,r.notes,r.status,r.refill_number,r.reviewed_by_name,r.reviewed_at,r.decision_notes,r.created_at,
        rx.drug,rx.strength::text,rx.strength_unit,rx.frequency,rx.quantity::text,rx.quantity_unit,
        p.name AS patient,c.name AS client,rx.refills-refills.approved_refills AS remaining_refills,
        (NOT p.deceased AND p.client_id=r.client_id) AS eligible_patient
      FROM clinical.prescription_refill_request r
      JOIN clinical.prescription rx ON (rx.tenant_id,rx.location_id,rx.id)=(r.tenant_id,r.location_id,r.prescription_id)
      JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,rx.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id)
      ${refillCounts}
      WHERE (r.tenant_id,r.location_id)=($1,$2) AND ($3='all' OR r.status=$3)
      ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,
        CASE WHEN r.status='pending' THEN r.created_at END, r.created_at DESC, r.id`, [...scope, status])).rows;
  }

  @RequirePermission('clinical.sign')
  @Post(':id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    return this.decide(user, parse(id, rawId), 'approved', parse(approval, raw).decision_notes);
  }

  @RequirePermission('clinical.sign')
  @Post(':id/deny')
  deny(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    return this.decide(user, parse(id, rawId), 'denied', parse(denial, raw).decision_notes);
  }

  private decide(user: AuthUser, requestId: string, status: 'approved' | 'denied', notes: string) {
    return transaction(async db => {
      const args = [...scope, requestId];
      const request = found((await db.query<{ prescription_id: string; client_id: string }>(`
        SELECT prescription_id,client_id FROM clinical.prescription_refill_request
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, args)).rows[0], 'Refill request');
      const rx = status === 'approved' ? await lockRefillPrescription(db, request.prescription_id) : undefined;
      const locked = found((await db.query<{ status: string; client_id: string }>(`
        SELECT status,client_id FROM clinical.prescription_refill_request
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, args)).rows[0], 'Refill request');
      if (locked.status !== 'pending') throw new ConflictException('This refill request has already been decided.');
      let number: number | null = null;
      if (rx) {
        if (rx.deceased || rx.client_id !== locked.client_id) throw new ConflictException('This pet is no longer eligible for a refill from this household.');
        number = (await approvedRefills(db, rx.id)) + 1;
        if (number > rx.refills) throw new ConflictException('No refills remain on this prescription.');
      }
      const { rows: [updated] } = await db.query(`UPDATE clinical.prescription_refill_request
        SET status=$4,refill_number=$5,reviewed_by=$6,reviewed_by_name=$7,reviewed_at=clock_timestamp(),decision_notes=$8
        WHERE (tenant_id,location_id,id)=($1,$2,$3)
        RETURNING id,status,refill_number,reviewed_by_name,reviewed_at,decision_notes`,
      [...args, status, number, user.id, user.name, notes]);
      await audit(db, user.id, 'prescription.refill.' + status, requestId, {
        subjectType: 'prescription_refill_request', reason: notes || undefined,
        metadata: { prescription_id: request.prescription_id, refill_number: number },
      });
      return updated;
    });
  }
}
