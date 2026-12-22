import { Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Put } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { hasPermission } from '../shared/rbac.js';
import { parseWeight, weightError } from '../shared/weight.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { recordTransition } from './scheduling.js';
import { found, id, parse, required, text, version } from './validation.js';

const fields = 'version, subjective, objective, assessment, plan, weight_kg, signed_at, updated_at';
const note = z.object({
  version, subjective: text(12000), objective: text(12000), assessment: text(12000), plan: text(12000),
  weight_kg: z.union([z.string(), z.number()]).transform((value, ctx) => {
    const weight = parseWeight(value);
    if (weight !== null) return weight;
    ctx.addIssue({ code: 'custom', message: weightError });
    return z.NEVER;
  }).nullable(), sign: z.boolean().default(false),
}).refine(n => !n.sign || [n.subjective, n.objective, n.assessment, n.plan].some(Boolean),
  { message: 'Enter some clinical notes before signing.' });

const checkout = z.object({
  version, method: z.enum(['cash', 'check', 'external_card']), acknowledge_unsigned: z.boolean().default(false),
  lines: z.array(z.object({
    description: required(160), quantity: z.number().int().min(1).max(999),
    unit_price_minor: z.number().int().min(0).max(10000000),
  })).min(1).max(50),
}).refine(value => value.lines.some(line => line.unit_price_minor > 0), { message: 'Invoice total must be greater than zero.' });

async function findVisit(db: PoolClient, appointmentId: string, lock = false) {
  return found((await db.query<{ id: string; status: string; version: number; currency: string }>(`
    SELECT v.id, a.status, a.version, l.currency FROM clinical.visit v
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
    JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
    WHERE v.tenant_id=$1 AND v.location_id=$2 AND v.appointment_id=$3` + (lock ? ' FOR UPDATE OF a' : ''),
    [...scope, appointmentId])).rows[0], 'Visit (check in the patient first)');
}

async function receipt(db: PoolClient, visitId: string) {
  return (await db.query(`
    SELECT i.invoice_number, i.currency, i.total_minor, i.posted_at, p.method,
      p.amount_minor, p.recorded_at,
      (SELECT json_agg(x ORDER BY x.position) FROM
        (SELECT position,description,quantity,unit_price_minor::text,total_minor::text
          FROM billing.invoice_line WHERE tenant_id=i.tenant_id AND location_id=i.location_id AND invoice_id=i.id) x) AS lines
    FROM billing.invoice i JOIN billing.payment p
      ON (p.tenant_id,p.location_id,p.invoice_id)=(i.tenant_id,i.location_id,i.id)
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.visit_id=$3`, [...scope, visitId])).rows[0] ?? null;
}

async function signedNote(db: PoolClient, visitId: string) {
  const { rowCount } = await db.query(`SELECT FROM clinical.note
    WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3 AND signed_at IS NOT NULL`, [...scope, visitId]);
  return Boolean(rowCount);
}

@Controller('appointments/:appointmentId')
export class VisitsController {
  @RequirePermission('clinical.read')
  @Get('visit')
  getVisit(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId);
      const { rows: [current] } = await db.query(`SELECT ${fields} FROM clinical.note
        WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3`, [...scope, visit.id]);
      await audit(db, user.id, 'visit.viewed', visit.id);
      return { note: current ?? null };
    });
  }

  @RequirePermission('clinical.write')
  @Put('visit/note')
  saveNote(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const n = parse(note, raw);
    if (n.sign && !hasPermission(user.role, 'clinical.sign')) {
      throw new ForbiddenException('Only veterinarians or admins can sign and lock SOAP notes.');
    }
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId, true);
      const values = [...scope, visit.id, n.subjective, n.objective, n.assessment, n.plan, n.weight_kg, user.id, n.sign];
      const { rows: [updated] } = n.version === 0
        ? await db.query(`INSERT INTO clinical.note (tenant_id,location_id,visit_id,subjective,objective,assessment,plan,weight_kg,author_id,signed_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10 THEN now() END)
          ON CONFLICT DO NOTHING RETURNING ${fields}`, values)
        : await db.query(`UPDATE clinical.note SET subjective=$4,objective=$5,assessment=$6,plan=$7,weight_kg=$8,
          author_id=$9,signed_at=CASE WHEN $10 THEN now() END,updated_at=now(),version=version+1
          WHERE tenant_id=$1 AND location_id=$2 AND visit_id=$3 AND signed_at IS NULL AND version=$11 RETURNING ${fields}`,
          [...values, n.version]);
      if (!updated) throw new ConflictException('This note has changed or is signed. Keep your text and reopen the current note before trying again.');
      await audit(db, user.id, n.sign ? 'note.signed' : 'note.saved', visit.id);
      return updated;
    });
  }

  @RequirePermission('billing.read')
  @Get('checkout')
  getCheckout(@Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId);
      return { receipt: await receipt(db, visit.id), note_signed: await signedNote(db, visit.id) };
    });
  }

  @RequirePermission('billing.write')
  @Post('checkout')
  pay(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(checkout, raw);
    return transaction(async (db) => {
      const visit = await findVisit(db, appointmentId, true);
      if (visit.status !== 'ready_for_checkout' || visit.version !== input.version) {
        throw new ConflictException('The appointment changed or is not ready for checkout. Open its current status before recording payment.');
      }
      if (!input.acknowledge_unsigned && !await signedNote(db, visit.id)) {
        throw new ConflictException('The SOAP note is unsigned. Confirm checkout without a signed note or return to Visit notes.');
      }
      const total = input.lines.reduce((sum, line) => sum + BigInt(line.quantity) * BigInt(line.unit_price_minor), 0n).toString();
      const { rows: [invoice] } = await db.query(`
        INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
        VALUES ($1,$2,$3,$4,$5) RETURNING id`, [...scope, visit.id, visit.currency, total]);
      for (const [index, line] of input.lines.entries()) {
        await db.query(`INSERT INTO billing.invoice_line
          (tenant_id,location_id,invoice_id,position,description,quantity,unit_price_minor)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...scope, invoice.id, index + 1, line.description, line.quantity, line.unit_price_minor]);
      }
      await db.query('INSERT INTO billing.payment (tenant_id,location_id,invoice_id,amount_minor,method) VALUES ($1,$2,$3,$4,$5)',
        [...scope, invoice.id, total, input.method]);
      await db.query("UPDATE scheduling.appointment SET status='checked_out',status_at=now(),version=version+1 WHERE tenant_id=$1 AND location_id=$2 AND id=$3",
        [...scope, appointmentId]);
      await audit(db, user.id, 'payment.recorded', invoice.id);
      await recordTransition(db, user.id, appointmentId, visit.version + 1, 'checked_out');
      return receipt(db, visit.id);
    });
  }
}
