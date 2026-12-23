import { Body, ConflictException, Controller, ForbiddenException, Get, Param, Post } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Price } from '../shared/billing.js';
import { amountText } from '../shared/medication.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { insertCharge, pricing } from './billing.js';
import { audit, scope, transaction } from './db.js';
import { lockStock, lots } from './inventory.js';
import { issuePrescription, prescription } from './prescriptions.js';
import { recordVaccination, vaccination } from './vaccines.js';
import { id, parse, text } from './validation.js';
import { findVisit } from './visits.js';

const common = z.object({ catalog_item_id: id.nullish(), quantity: z.int().min(1).max(999).default(1) });
const action = z.discriminatedUnion('kind', [
  common.extend({ kind: z.literal('treatment'), catalog_item_id: id }),
  common.extend({ kind: z.literal('vaccine'), quantity: z.literal(1).default(1),
    vaccination: vaccination.omit({ appointment_id: true, catalog_item_id: true })
      .extend({ administered_on: vaccination.shape.administered_on.optional(), tag_number: text(60).optional() }) }),
  common.extend({ kind: z.literal('prescription'), prescription }),
]);

async function claimEstimateCharge(db: PoolClient, appointmentId: string, item: string, quantity: number, source: string) {
  const { rows: [existing] } = await db.query<{ id: string; price: Price; quantity: number }>(`SELECT id,price,quantity
    FROM billing.charge WHERE (tenant_id,location_id,appointment_id,item_id)=($1,$2,$3,$4)
      AND excluded_at IS NULL AND estimate_version IS NOT NULL AND source_action IS NULL FOR UPDATE`,
  [...scope, appointmentId, item]);
  if (!existing) return;
  if (existing.quantity !== quantity) {
    throw new ConflictException(`The converted estimate already charges ${existing.quantity} units. Match that quantity or reconcile the draft charge first.`);
  }
  await db.query('UPDATE billing.charge SET source_action=$4 WHERE (tenant_id,location_id,id)=($1,$2,$3)',
    [...scope, existing.id, source]);
  return existing;
}

async function noteTarget(db: PoolClient, user: AuthUser, visitId: string, vaccine: boolean) {
  const { rows: [note] } = await db.query<{ signed_at: string | null; objective: string; plan: string }>(`SELECT signed_at,objective,plan
    FROM clinical.note WHERE (tenant_id,location_id,visit_id)=($1,$2,$3) FOR UPDATE`, [...scope, visitId]);
  if (note?.signed_at) {
    if (!user.permissions.includes('clinical.sign')) {
      throw new ConflictException('The SOAP note is signed. Signing permission is required to append an addendum.');
    }
    return { section: 'addendum', previous: '' } as const;
  }
  const section = vaccine ? 'objective' : 'plan';
  return { section, previous: note?.[section] ?? '' };
}

async function appendNote(db: PoolClient, user: AuthUser, visitId: string, target: Awaited<ReturnType<typeof noteTarget>>, entry: string) {
  if (target.section === 'addendum') {
    const { rows: [row] } = await db.query<{ id: string }>(`INSERT INTO clinical.note_addendum
      (tenant_id,location_id,visit_id,author_id,author_name,body) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [...scope, visitId, user.id, user.name, entry]);
    await audit(db, user.id, 'note.addendum_signed', row.id, { subjectType: 'note_addendum', metadata: { visit_id: visitId } });
    return;
  }
  const content = [target.previous, entry].filter(Boolean).join('\n');
  if (content.length > 12000) throw new ConflictException('The SOAP section is full. Shorten it or sign the note before recording another action.');
  await db.query(`INSERT INTO clinical.note (tenant_id,location_id,visit_id,author_id,${target.section}) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (tenant_id,location_id,visit_id) DO UPDATE SET ${target.section}=EXCLUDED.${target.section},
      version=clinical.note.version+1,updated_at=now(),draft_write_id=NULL,author_id=EXCLUDED.author_id`,
  [...scope, visitId, user.id, content]);
  await audit(db, user.id, 'note.saved', visitId, { subjectType: 'visit' });
}

@Controller('appointments/:appointmentId/clinical-actions')
export class VisitActionsController {
  @RequirePermission('clinical.read')
  @Get()
  list(@Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const { today } = await findVisit(db, appointmentId);
      const { rows: actions } = await db.query(`SELECT v.id,v.kind,v.note_section,v.note_text,v.charge_id,v.stock_summary,v.created_at,
        c.excluded_at IS NOT NULL AS charge_excluded,i.invoice_id IS NOT NULL AS charge_posted
        FROM clinical.visit_action v LEFT JOIN billing.charge c
          ON (c.tenant_id,c.location_id,c.id)=(v.tenant_id,v.location_id,v.charge_id)
        LEFT JOIN LATERAL (SELECT invoice_id FROM billing.invoice_line i WHERE
          (i.tenant_id,i.location_id,i.charge_id)=(c.tenant_id,c.location_id,c.id) LIMIT 1) i ON true
        WHERE (v.tenant_id,v.location_id,v.appointment_id)=($1,$2,$3) ORDER BY v.created_at DESC,v.id`, [...scope, appointmentId]);
      const { rows: catalog } = await db.query(`SELECT i.id,i.code,i.description,i.kind,i.track_stock,COALESCE((
        SELECT jsonb_agg(jsonb_build_object('item_id',p.id,'description',p.description,'quantity',b.quantity,'track_stock',p.track_stock) ORDER BY p.code)
        FROM billing.bundle_component b JOIN billing.catalog_item p ON (p.tenant_id,p.location_id,p.id)=(b.tenant_id,b.location_id,b.item_id)
        WHERE (b.tenant_id,b.location_id,b.bundle_id)=(i.tenant_id,i.location_id,i.id)
        ),'[]') AS components FROM billing.catalog_item i WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.active ORDER BY i.code`, scope);
      const activeLots = (await lots(db, scope[1], null)).filter(lot => lot.on_hand > 0 && (!lot.expires_on || lot.expires_on >= today));
      const tracked = new Set(catalog.filter(item => item.track_stock).map(item => item.id));
      return { actions, catalog, lots: activeLots.filter(lot => tracked.has(lot.item_id)) };
    });
  }

  @RequirePermission('clinical.write')
  @Post()
  async record(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(action, raw);
    if (input.catalog_item_id && !user.permissions.includes('charges.write')) {
      throw new ForbiddenException('You do not have permission to add visit charges.');
    }
    if (input.kind === 'prescription' && !user.permissions.includes('clinical.sign')) {
      throw new ForbiddenException('You do not have permission to issue prescriptions.');
    }
    const result = await transaction(async db => {
      const visit = await findVisit(db, appointmentId, true);
      if (['checked_out', 'cancelled', 'no_show'].includes(visit.status)) throw new ConflictException('This appointment is closed.');
      const target = await noteTarget(db, user, visit.id, input.kind === 'vaccine');
      const actionId = randomUUID();
      let vaccinationId: string | null = null;
      let prescriptionId: string | null = null;
      let chargeId: string | null = null;
      const item = input.catalog_item_id;
      let note: string;
      if (input.kind === 'prescription') {
        const rx = input.prescription;
        const issued = await issuePrescription(db, user, visit.patient_id, rx, appointmentId);
        if ('error' in issued) return issued;
        prescriptionId = issued.row.id;
        note = `Prescription: ${rx.drug}, ${amountText(rx.dose, rx.dose_unit)}, ${rx.route.toLowerCase()}, ${rx.frequency.toLowerCase()} for ${rx.duration_days} day(s).`;
      } else if (input.kind === 'vaccine') {
        const { tag_number, administered_on, ...v } = input.vaccination;
        const record = await recordVaccination(db, user, visit.patient_id,
          { ...v, rabies_tag: tag_number ?? v.rabies_tag, appointment_id: appointmentId, catalog_item_id: item,
            administered_on: administered_on ?? visit.visit_date });
        vaccinationId = record.id;
        const details = [record.lot_number && 'lot ' + record.lot_number, v.dose, v.route, v.site, record.due_on && 'due ' + record.due_on].filter(Boolean);
        note = 'Vaccination: ' + v.vaccine_name + (details.length ? ' (' + details.join(', ') + ')' : '') + '.';
      } else {
        note = '';
      }
      if (item) {
        await lockStock(db);
        const source = 'visit_action:' + actionId;
        const existing = input.kind === 'treatment' ? await claimEstimateCharge(db, appointmentId, item, input.quantity, source) : undefined;
        const charge = existing ?? await insertCharge(db, appointmentId, item, input.quantity,
          await pricing(db, item, 'standard', visit.today), null, source, user.id, visit.today, visit.provider_id, vaccinationId);
        chargeId = charge.id;
        if (!existing) await audit(db, user.id, 'charge.completed', charge.id);
        if (input.kind === 'treatment') note = `Treatment: ${charge.price.description} × ${input.quantity}.`;
      }
      await appendNote(db, user, visit.id, target, note);
      const { rows: stock } = await db.query(`SELECT m.id,m.quantity,l.item_id,l.lot_number
        FROM inventory.movement m JOIN inventory.lot l ON (l.tenant_id,l.id)=(m.tenant_id,m.lot_id)
        WHERE (m.tenant_id,m.catalog_location_id,m.location_id)=($1,$2,$2)
          AND (m.charge_id=$3 OR m.vaccination_id=$4) ORDER BY m.id`, [...scope, chargeId, vaccinationId]);
      const { rows: [row] } = await db.query(`INSERT INTO clinical.visit_action
        (tenant_id,location_id,id,visit_id,appointment_id,patient_id,kind,catalog_item_id,quantity,
          charge_id,vaccination_id,prescription_id,note_section,note_text,stock_summary,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [...scope, actionId, visit.id, appointmentId, visit.patient_id, input.kind, item ?? null,
        input.quantity, chargeId, vaccinationId, prescriptionId, target.section, note, JSON.stringify(stock), user.id]);
      await audit(db, user.id, 'visit_action.recorded', actionId, { subjectType: 'visit_action', metadata: {
        appointment_id: appointmentId, patient_id: visit.patient_id, kind: input.kind, charge_id: chargeId,
      } });
      return { row };
    });
    if ('error' in result) throw result.error;
    return result.row;
  }
}
