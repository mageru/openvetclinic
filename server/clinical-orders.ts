import { BadRequestException, Body, ConflictException, Controller, Get, Param, Patch, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  clinicalOrderTypes, estimateLines, inferClinicalOrderType, type ClinicalOrder, type ClinicalOrderType, type Price,
} from '../shared/billing.js';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { appointment, charges, currentEstimate, insertCharge, pricing } from './billing.js';
import { audit, scope, transaction } from './db.js';
import { validateLineProvider } from './dental-anesthesia.js';
import { lockStock } from './inventory.js';
import { chargeReconciliation } from './missed-charges.js';
import { listClinicalOrders } from './order-records.js';
import { csvCell } from './reporting.js';
import { found, id, parse, required, text, version } from './validation.js';

const quantity = z.number().int().min(1).max(999);
const editable = z.strictObject({
  catalog_item_id: id.nullable(), order_type: z.enum(clinicalOrderTypes),
  quantity, provider_id: id.nullable(), notes: text(2000),
}).partial();
const standalone = editable.extend({ description: required(160).optional() });
const conversion = z.strictObject({
  version,
  lines: z.array(z.strictObject({
    item_id: id.transform(value => value.toLowerCase()), quantity,
    order_type: z.enum(clinicalOrderTypes).optional(), provider_id: id.nullish(),
  })).min(1).max(50),
}).refine(input => new Set(input.lines.map(line => line.item_id)).size === input.lines.length,
  'Use each approved estimate line only once.');
const transition = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('in_progress') }),
  z.strictObject({ status: z.literal('completed') }),
  z.strictObject({ status: z.literal('cancelled'), reason: required(160) }),
]);
const appointmentScope = '(tenant_id,location_id,appointment_id)=($1,$2,$3)';
const orderColumns = [
  'id', 'appointment_id', 'patient_id', 'order_type', 'status', 'description', 'quantity', 'catalog_item_id', 'catalog_code',
  'catalog_description', 'provider_id', 'provider_name', 'estimate_version', 'estimate_line_item_id', 'estimate_bundle_id',
  'price_snapshot', 'notes', 'created_by', 'created_at', 'started_at', 'completed_by', 'completed_at', 'cancelled_by',
  'cancelled_at', 'cancelled_reason', 'charge_id', 'charge_status',
] as const satisfies ReadonlyArray<keyof ClinicalOrder>;

function sendCsv(res: Response, filename: string, columns: readonly string[], rows: unknown[][]) {
  res.attachment(filename).type('text/csv; charset=utf-8').send([columns, ...rows].map(row => row.map(value =>
    csvCell(value == null ? null : value instanceof Date ? value.toISOString() : typeof value === 'object'
      ? JSON.stringify(value) : String(value))).join(',')).join('\r\n') + '\r\n');
}

async function writableVisit(db: PoolClient, appointmentId: string) {
  const visit = await appointment(db, appointmentId, true);
  if (!visit.has_visit) throw new ConflictException('Check the patient in before managing clinical orders.');
  return visit;
}

async function catalogItem(db: PoolClient, itemId?: string | null) {
  if (!itemId) return null;
  const item = (await db.query<{ description: string; category: string; kind: string }>(`
    SELECT description,category,kind FROM billing.catalog_item WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active`,
  [...scope, itemId])).rows[0];
  if (!item) throw new BadRequestException('Select an active catalog item at this location.');
  return item;
}

async function insertOrder(db: PoolClient, appointmentId: string, patientId: string, actor: string, order: {
  catalog_item_id: string | null; order_type: ClinicalOrderType; description: string; quantity: number;
  provider_id: string | null; notes?: string; price_snapshot?: Price; estimate_version?: number;
  estimate_line_item_id?: string; estimate_bundle_id?: string;
}) {
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO clinical.clinical_order
    (tenant_id,location_id,appointment_id,patient_id,created_by,catalog_item_id,order_type,description,quantity,
      provider_id,notes,price_snapshot,estimate_version,estimate_line_item_id,estimate_bundle_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
  [...scope, appointmentId, patientId, actor, order.catalog_item_id, order.order_type, order.description, order.quantity,
    order.provider_id, order.notes ?? '', order.price_snapshot ?? null, order.estimate_version ?? null,
    order.estimate_line_item_id ?? null, order.estimate_bundle_id ?? null]);
  return id;
}

async function getOrder(db: PoolClient, appointmentId: string, orderId: string, includeNotes = false) {
  return found((await listClinicalOrders(db, appointmentId, { orderId, includeNotes }))[0], 'Clinical order');
}

async function capture(db: PoolClient, order: ClinicalOrder, actor: string, visit: Awaited<ReturnType<typeof writableVisit>>) {
  if (!order.catalog_item_id) return;
  const source = 'order:' + order.id;
  const { rows: [existing] } = await db.query<{ id: string }>(`
    SELECT id FROM billing.charge WHERE ${appointmentScope} AND excluded_at IS NULL AND source_action=$4`,
  [...scope, order.appointment_id, source]);
  let chargeId = existing?.id;
  if (!chargeId) {
    if (order.estimate_version !== null &&
      (await currentEstimate(db, order.appointment_id, visit.today))?.version !== order.estimate_version) {
      throw new ConflictException('Cancel this outdated estimate order and reorder from the current approved estimate.');
    }
    if (order.estimate_version !== null && order.estimate_bundle_id !== null) {
      const { rows: [component] } = await db.query<{ id: string; quantity: number }>(`
        SELECT id,quantity FROM billing.charge WHERE ${appointmentScope} AND excluded_at IS NULL
          AND estimate_version=$4 AND estimate_bundle_id=$5 AND item_id=$6`,
      [...scope, order.appointment_id, order.estimate_version, order.estimate_bundle_id, order.catalog_item_id]);
      if (component) {
        if (component.quantity !== order.quantity) {
          throw new ConflictException('Exclude the existing bundle charge with a different quantity before completing this order.');
        }
        chargeId = component.id;
        const providerId = order.provider_id ?? visit.provider_id;
        const { rowCount } = await db.query(`UPDATE billing.charge SET provider_id=$5
          WHERE ${appointmentScope} AND id=$4 AND provider_id IS DISTINCT FROM $5`,
        [...scope, order.appointment_id, chargeId, providerId]);
        if (rowCount) await audit(db, actor, 'charge.provider_changed', chargeId, { metadata: { provider_id: providerId } });
      }
    }
  }
  if (!chargeId) {
    await lockStock(db);
    const price = order.price_snapshot ?? await pricing(db, order.catalog_item_id, 'standard', visit.today);
    const charge = await insertCharge(db, order.appointment_id, order.catalog_item_id, order.quantity, price, order.estimate_version,
      source, actor, visit.today, order.provider_id ?? visit.provider_id, undefined, order.estimate_bundle_id ?? undefined);
    chargeId = charge.id;
    await audit(db, actor, 'charge.completed', chargeId, { metadata: { clinical_order_id: order.id } });
  }
  if (order.charge_id !== chargeId) await db.query(`UPDATE clinical.clinical_order SET charge_id=$5 WHERE ${appointmentScope} AND id=$4`,
    [...scope, order.appointment_id, order.id, chargeId]);
}

@Controller('appointments/:appointmentId')
export class ClinicalOrdersController {
  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write', 'estimate.read')
  @Get('orders')
  list(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      await appointment(db, appointmentId);
      return listClinicalOrders(db, appointmentId, { includeNotes: user.permissions.includes('clinical.read') });
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write', 'estimate.read')
  @Get('orders.csv')
  async exportOrders(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Res() res: Response) {
    const rows = await this.list(user, rawId);
    sendCsv(res, 'clinical-orders-' + rawId + '.csv', orderColumns, rows.map(row => orderColumns.map(key => row[key])));
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write', 'estimate.read')
  @Get('charge-reconciliation')
  reconciliation(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      await appointment(db, appointmentId);
      return chargeReconciliation(db, appointmentId, user.permissions.includes('clinical.read'));
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write', 'estimate.read')
  @Get('charge-reconciliation.csv')
  async exportReconciliation(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Res() res: Response) {
    const { missed_charges, pending_orders, excluded_charges, duplicate_charges } = await this.reconciliation(user, rawId);
    const toChargeRow = (type: string, charge: (typeof duplicate_charges)[number]) =>
      [type, charge.id, charge.source_action, charge.price.description, charge.item_id, charge.quantity, charge.provider_id,
        charge.estimate_version, charge.exclusion_reason, charge.excluded_at];
    sendCsv(res, 'charge-reconciliation-' + rawId + '.csv',
      ['type', 'id', 'source_action', 'description', 'catalog_item_id', 'quantity', 'provider_id', 'estimate_version', 'reason', 'excluded_at'],
      [...pending_orders.map(row => ['pending_order', row.id, 'order:' + row.id, row.description, row.catalog_item_id, row.quantity,
        row.provider_id, row.estimate_version, row.status, null]),
      ...missed_charges.map(row => [row.kind, row.order_id ?? row.source_action, row.source_action, row.description, row.catalog_item_id, null,
        row.provider_id, row.estimate_version, row.issue, null]),
      ...excluded_charges.map(row => toChargeRow('excluded_charge', row)),
      ...duplicate_charges.map(row => toChargeRow('duplicate_charge', row))]);
  }

  @RequirePermission('charges.write')
  @Post('orders')
  create(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(standalone, raw);
    return transaction(async db => {
      const visit = await writableVisit(db, appointmentId);
      await validateLineProvider(db, input.provider_id);
      const item = await catalogItem(db, input.catalog_item_id);
      const description = input.description ?? item?.description;
      if (!description) throw new BadRequestException('Enter a description or select a catalog item.');
      const orderId = await insertOrder(db, appointmentId, visit.patient_id, user.id, {
        ...input, description, catalog_item_id: input.catalog_item_id ?? null, quantity: input.quantity ?? 1,
        provider_id: input.provider_id ?? null, order_type: input.order_type ?? inferClinicalOrderType(item?.category ?? '', item?.kind ?? ''),
      });
      await audit(db, user.id, 'clinical_order.created', orderId);
      return getOrder(db, appointmentId, orderId, user.permissions.includes('clinical.read'));
    });
  }

  @RequirePermission('charges.write')
  @Post('orders/from-estimate')
  convert(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(conversion, raw);
    return transaction(async db => {
      const visit = await writableVisit(db, appointmentId);
      const approved = await currentEstimate(db, appointmentId, visit.today);
      if (!approved || approved.version !== input.version) throw new ConflictException('Only the current approved estimate can be ordered.');
      const included = estimateLines(approved);
      const existing = await listClinicalOrders(db, appointmentId);
      const activeCharges = await charges(db, appointmentId);
      for (const line of input.lines) {
        const estimate = included.find(row => row.item_id === line.item_id);
        if (!estimate) throw new BadRequestException('Order only approved estimate lines.');
        const parts = estimate.price.components;
        if (parts?.length && activeCharges.some(row => row.estimate_version === input.version && row.estimate_bundle_id === line.item_id
          && row.quantity !== line.quantity * (parts.find(part => part.item_id === row.item_id)?.quantity ?? 0))) {
          throw new ConflictException('Exclude the remaining bundle charges before ordering a different quantity.');
        }
        const missing = (parts?.length ? parts : [{ item_id: line.item_id, quantity: 1, price: estimate.price }])
          .filter(part => !existing.some(row => row.estimate_version === input.version && row.estimate_line_item_id === line.item_id
            && row.catalog_item_id === part.item_id && row.status !== 'cancelled'));
        if (!missing.length) continue;
        if (parts?.length && existing.some(row => row.status !== 'cancelled' && row.estimate_version === input.version
          && row.estimate_bundle_id === line.item_id
          && row.quantity !== line.quantity * (parts.find(part => part.item_id === row.catalog_item_id)?.quantity ?? 0))) {
          throw new ConflictException('Cancel the remaining bundle orders before ordering a different quantity.');
        }
        await validateLineProvider(db, line.provider_id);
        for (const part of missing) {
          const qty = part.quantity * line.quantity;
          if (qty > 999) throw new BadRequestException('Each expanded bundle line can contain at most 999 units.');
          const orderId = await insertOrder(db, appointmentId, visit.patient_id, user.id, {
            order_type: line.order_type ?? inferClinicalOrderType(part.price.category ?? '', ''),
            catalog_item_id: part.item_id, description: part.price.description, quantity: qty,
            provider_id: line.provider_id ?? null, price_snapshot: part.price, estimate_version: input.version,
            estimate_line_item_id: line.item_id, estimate_bundle_id: parts?.length ? line.item_id : undefined,
          });
          await audit(db, user.id, 'clinical_order.estimate_converted', orderId,
            { metadata: { estimate_version: input.version, estimate_item_id: line.item_id } });
        }
      }
      return listClinicalOrders(db, appointmentId, { includeNotes: user.permissions.includes('clinical.read') });
    });
  }

  @RequirePermission('charges.write')
  @Patch('orders/:orderId')
  update(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Param('orderId') rawOrderId: string,
    @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const orderId = parse(id, rawOrderId);
    const input = parse(editable.refine(value => Object.keys(value).length > 0, 'Enter an order change.'), raw);
    return transaction(async db => {
      const visit = await writableVisit(db, appointmentId);
      const order = await getOrder(db, appointmentId, orderId, true);
      if (order.status === 'cancelled') throw new ConflictException('Cancelled orders cannot be updated.');
      const mapped = input.catalog_item_id !== undefined && input.catalog_item_id !== order.catalog_item_id;
      if (mapped && order.price_snapshot) throw new ConflictException('The catalog item is fixed by the approved estimate snapshot.');
      if (order.charge_status === 'included' && (mapped || (input.quantity !== undefined && input.quantity !== order.quantity))) {
        throw new ConflictException('Exclude the current charge before changing the order mapping or quantity.');
      }
      if (mapped) await catalogItem(db, input.catalog_item_id);
      await validateLineProvider(db, input.provider_id);
      await db.query(`UPDATE clinical.clinical_order
        SET catalog_item_id=$5,provider_id=$6,order_type=$7,quantity=$8,notes=$9 WHERE ${appointmentScope} AND id=$4`,
      [...scope, appointmentId, orderId, input.catalog_item_id === undefined ? order.catalog_item_id : input.catalog_item_id,
        input.provider_id === undefined ? order.provider_id : input.provider_id,
        input.order_type ?? order.order_type, input.quantity ?? order.quantity, input.notes ?? order.notes]);
      if (order.charge_status === 'included' && input.provider_id !== undefined) {
        await db.query(`UPDATE billing.charge SET provider_id=$5 WHERE ${appointmentScope} AND id=$4`,
          [...scope, appointmentId, order.charge_id, input.provider_id ?? visit.provider_id]);
        await audit(db, user.id, 'charge.provider_changed', order.charge_id!, { metadata: { provider_id: input.provider_id ?? visit.provider_id } });
      }
      if (order.status === 'completed' && order.charge_status !== 'included' && input.catalog_item_id) {
        await capture(db, await getOrder(db, appointmentId, orderId), user.id, visit);
      }
      await audit(db, user.id, mapped ? 'clinical_order.mapped' : 'clinical_order.updated', orderId);
      return getOrder(db, appointmentId, orderId, user.permissions.includes('clinical.read'));
    });
  }

  @RequirePermission('charges.write')
  @Post('orders/:orderId/status')
  status(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Param('orderId') rawOrderId: string,
    @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const orderId = parse(id, rawOrderId);
    const input = parse(transition, raw);
    return transaction(async db => {
      const visit = await writableVisit(db, appointmentId);
      const order = await getOrder(db, appointmentId, orderId, user.permissions.includes('clinical.read'));
      if (order.status === input.status) return order;
      if (order.status === 'cancelled' || order.status === 'completed') {
        throw new ConflictException('Completed and cancelled orders cannot change status.');
      }
      const filter = `WHERE ${appointmentScope} AND id=$4`;
      const params = [...scope, appointmentId, orderId];
      if (input.status === 'in_progress') {
        await db.query(`UPDATE clinical.clinical_order SET status='in_progress',started_at=now() ${filter}`, params);
        await audit(db, user.id, 'clinical_order.started', orderId);
      } else if (input.status === 'completed') {
        await capture(db, order, user.id, visit);
        await db.query(`UPDATE clinical.clinical_order SET status='completed',completed_at=now(),completed_by=$5 ${filter}`, [...params, user.id]);
        await audit(db, user.id, 'clinical_order.completed', orderId);
      } else {
        await db.query(`UPDATE clinical.clinical_order SET status='cancelled',cancelled_at=now(),cancelled_by=$5,cancelled_reason=$6 ${filter}`,
          [...params, user.id, input.reason]);
        await audit(db, user.id, 'clinical_order.cancelled', orderId, { reason: input.reason });
      }
      return getOrder(db, appointmentId, orderId, user.permissions.includes('clinical.read'));
    });
  }
}
