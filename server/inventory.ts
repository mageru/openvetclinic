import { BadRequestException, Body, ConflictException, Controller, Get, Post, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { date, found, id, parse, required } from './validation.js';

const maxQuantity = 100000000;
const units = z.number().int().min(1).max(10000);
const reason = required(160);
const movement = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('receive'), location_id: id, item_id: id, lot_number: required(80),
    expires_on: date.nullish(), quantity: units, reason }),
  z.object({ kind: z.literal('count'), location_id: id, lot_id: id,
    quantity: z.number().int().min(0).max(maxQuantity), reason }),
  z.object({ kind: z.literal('adjust'), location_id: id, lot_id: id,
    quantity: z.number().int().min(-maxQuantity).max(maxQuantity).refine(n => n !== 0), reason }),
  z.object({ kind: z.literal('transfer'), location_id: id, lot_id: id, destination_id: id, quantity: units, reason }),
]);

export async function lockStock(db: PoolClient) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['inventory:' + scope.join(':')]);
}

export type Lot = { id: string; item_id: string; lot_number: string; expires_on: string | null; on_hand: number };

export async function lots(db: PoolClient, locationId: string, itemId: string | null, lotId: string | null = null) {
  return (await db.query<Lot>(`
    SELECT l.id,l.item_id,l.lot_number,l.expires_on::text,sum(m.quantity)::int AS on_hand
    FROM inventory.lot l JOIN inventory.movement m ON (m.tenant_id,m.lot_id)=(l.tenant_id,l.id)
    WHERE (l.tenant_id,l.catalog_location_id)=($1,$2) AND m.location_id=$3
      AND ($4::uuid IS NULL OR l.item_id=$4) AND ($5::uuid IS NULL OR l.id=$5)
    GROUP BY l.tenant_id,l.id ORDER BY l.expires_on NULLS LAST,l.lot_number,l.id`, [...scope, locationId, itemId, lotId])).rows;
}

type Entry = { location: string; lot: string; kind: string; quantity: number; reason: string; actor: string;
  count?: number; charge?: string; vaccination?: string; transfer?: string; purchaseOrderLine?: string };

async function record(db: PoolClient, e: Entry) {
  return (await db.query<{ id: string }>(`
    INSERT INTO inventory.movement (tenant_id,catalog_location_id,location_id,lot_id,kind,quantity,reason,
      actor_id,counted_quantity,charge_id,vaccination_id,transfer_id,purchase_order_line_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
  [...scope, e.location, e.lot, e.kind, e.quantity, e.reason, e.actor,
    e.count ?? null, e.charge ?? null, e.vaccination ?? null, e.transfer ?? null, e.purchaseOrderLine ?? null])).rows[0];
}

function validateBalance(balance: number) {
  if (balance < 0) throw new ConflictException('There is not enough stock in this lot.');
  if (balance > maxQuantity) throw new ConflictException('The resulting lot balance exceeds the stock limit.');
}

export async function stockProduct(db: PoolClient, item: string) {
  return found((await db.query<{ track_stock: boolean; code: string; units_per_purchase: number; active: boolean }>(`
    SELECT track_stock,code,units_per_purchase,active FROM billing.catalog_item
    WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope,item])).rows[0], 'Catalog item');
}

export async function useStock(db: PoolClient, item: string, quantity: number, today: string,
  link: { actor: string; charge?: string; vaccination?: string }, selectedLot?: string) {
  await lockStock(db);
  const product = await stockProduct(db, item);
  if (!product.track_stock) {
    if (selectedLot) throw new BadRequestException('Select a stock-tracked product for this lot.');
    return;
  }
  const available = (await lots(db, scope[1], item, selectedLot)).filter(lot =>
    lot.on_hand > 0 && (!lot.expires_on || lot.expires_on >= today));
  if (available.reduce((sum, lot) => sum + lot.on_hand, 0) < quantity) {
    throw new ConflictException('Not enough unexpired stock for ' + product.code + ' at this location.');
  }
  for (const lot of available) {
    const used = Math.min(quantity, lot.on_hand);
    await record(db, { ...link, location: scope[1], lot: lot.id, kind: 'use', quantity: -used,
      reason: link.vaccination ? 'Vaccine administered' : 'Completed charge' });
    quantity -= used;
    if (!quantity) break;
  }
}

export async function reverseChargeStock(db: PoolClient, charge: string, actor: string, reason: string) {
  await lockStock(db);
  await db.query('DELETE FROM inventory.vaccination_charge WHERE (tenant_id,location_id,charge_id)=($1,$2,$3)', [...scope, charge]);
  const { rows } = await db.query<{ lot_id: string; quantity: number }>(`
    SELECT lot_id,sum(-quantity)::int AS quantity FROM inventory.movement
    WHERE tenant_id=$1 AND catalog_location_id=$2 AND charge_id=$3 AND kind='use' GROUP BY lot_id`, [...scope, charge]);
  for (const row of rows) {
    const [lot] = await lots(db, scope[1], null, row.lot_id);
    validateBalance(lot.on_hand + row.quantity);
    await record(db, { location: scope[1], lot: lot.id, kind: 'reverse', quantity: row.quantity, reason, actor, charge });
  }
}

export async function consumeChargeStock(db: PoolClient, appointment: string, item: string, quantity: number,
  today: string, actor: string, charge: string, vaccinationId?: string | null) {
  await lockStock(db);
  const linked = vaccinationId === null ? 0 : (await db.query(`
    INSERT INTO inventory.vaccination_charge (tenant_id,location_id,vaccination_id,charge_id)
    SELECT v.tenant_id,v.location_id,v.id,$5
    FROM scheduling.appointment a JOIN clinical.vaccination v
      ON (v.tenant_id,v.location_id,v.patient_id)=(a.tenant_id,a.location_id,a.patient_id)
    JOIN identity.location loc ON (loc.tenant_id,loc.id)=(a.tenant_id,a.location_id)
    WHERE (a.tenant_id,a.location_id,a.id)=($1,$2,$3) AND v.catalog_item_id=$4 AND v.stock_lot_id IS NOT NULL
      AND (v.appointment_id=a.id OR (v.appointment_id IS NULL AND v.administered_on=(a.starts_at AT TIME ZONE loc.time_zone)::date))
      AND ($7::uuid IS NULL OR v.id=$7)
      AND NOT EXISTS (SELECT 1 FROM inventory.vaccination_charge c
        WHERE (c.tenant_id,c.location_id,c.vaccination_id)=(v.tenant_id,v.location_id,v.id))
    ORDER BY (v.appointment_id IS NULL),v.administered_on,v.id LIMIT $6`,
  [...scope, appointment, item, charge, quantity, vaccinationId ?? null])).rowCount ?? 0;
  const remaining = quantity - linked;
  if (remaining) await useStock(db, item, remaining, today, { actor, charge });
}

export function locationRow(db: PoolClient, locationId: string) {
  return db.query<{ id: string; currency: string; today: string }>(`
    SELECT id,currency,(now() AT TIME ZONE time_zone)::date::text AS today FROM identity.location
    WHERE tenant_id=$1 AND id=$2`, [scope[0], locationId]).then(result => found(result.rows[0], 'Stock location'));
}

export async function receiveLot(db: PoolClient, location: Awaited<ReturnType<typeof locationRow>>, input: {
  item_id: string; lot_number: string; expires_on?: string | null;
}, entry: { actor: string; reason: string; quantity: number; purchaseOrderLine?: string }) {
  const expires = input.expires_on ?? null;
  if (expires && expires < location.today) throw new BadRequestException('Cannot receive an expired lot.');
  await db.query(`INSERT INTO inventory.lot (tenant_id,catalog_location_id,item_id,lot_number,expires_on)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id,catalog_location_id,item_id,lot_number) DO NOTHING`,
  [...scope,input.item_id,input.lot_number,expires]);
  const { rows: [lot] } = await db.query<Lot>(`SELECT id,expires_on::text FROM inventory.lot
    WHERE (tenant_id,catalog_location_id,item_id,lot_number)=($1,$2,$3,$4)`, [...scope,input.item_id,input.lot_number]);
  if (lot.expires_on !== expires) throw new ConflictException('That lot was received with a different expiry date.');
  const [balance] = await lots(db, location.id, input.item_id, lot.id);
  validateBalance((balance?.on_hand ?? 0) + entry.quantity);
  const movement = await record(db, { ...entry, location: location.id, lot: lot.id, kind: 'receive' });
  return { movement, lotId: lot.id };
}

@Controller('inventory')
export class InventoryController {
  @Get('clinical-lots')
  @RequirePermission('clinical.write')
  clinicalLots(@Query('item_id') raw: string) {
    const item = parse(id, raw);
    return transaction(async db => {
      const today = (await locationRow(db, scope[1])).today;
      return (await lots(db, scope[1], item)).filter(lot => lot.on_hand > 0 && (!lot.expires_on || lot.expires_on >= today));
    });
  }

  @RequirePermission('catalog.manage')
  @Get()
  stock(@Query('location_id') raw?: string) {
    const location = raw ? parse(id, raw) : scope[1];
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const current = await locationRow(db, location);
      const places = await db.query('SELECT id,name FROM identity.location WHERE tenant_id=$1 ORDER BY name,id', [scope[0]]);
      const stock = await lots(db, location, null);
      const products = await db.query(`SELECT id,code,description,unit,purchase_unit,units_per_purchase,active FROM billing.catalog_item
        WHERE (tenant_id,location_id)=($1,$2) AND track_stock ORDER BY code`, scope);
      const movements = await db.query(`SELECT m.id,m.kind,m.quantity,m.counted_quantity,m.reason,m.purchase_order_line_id,l.item_id,l.lot_number
        FROM inventory.movement m JOIN inventory.lot l ON (l.tenant_id,l.id)=(m.tenant_id,m.lot_id)
        WHERE (m.tenant_id,m.catalog_location_id,m.location_id)=($1,$2,$3)
        ORDER BY m.recorded_at DESC,m.id LIMIT 50`, [...scope,location]);
      return { location: current, locations: places.rows, lots: stock, products: products.rows, movements: movements.rows };
    });
  }

  @RequirePermission('catalog.manage')
  @Post('movements')
  move(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(movement, raw);
    return transaction(async db => {
      await lockStock(db);
      const location = await locationRow(db, input.location_id);
      const startingEntry = { location: location.id, kind: input.kind, quantity: input.quantity,
        reason: input.reason, actor: user.id };
      if (input.kind === 'receive') {
        const product = await stockProduct(db, input.item_id);
        if (!product.track_stock || !product.active) throw new BadRequestException('Select an active stock-tracked product.');
        const quantity = input.quantity * product.units_per_purchase;
        const { movement, lotId } = await receiveLot(db, location, input, { ...startingEntry, quantity });
        await audit(db, user.id, 'inventory.receive', movement.id, { reason: input.reason,
          metadata: { location_id: location.id, lot_id: lotId, quantity } });
        return movement;
      }
      const lot = found((await lots(db, location.id, null, input.lot_id))[0], 'Stock lot at this location');
      let entry: Entry = { ...startingEntry, lot: lot.id };
      if (input.kind === 'count') {
        entry.count = input.quantity;
        entry.quantity = input.quantity - lot.on_hand;
      }
      if (input.kind === 'transfer') {
        if (input.destination_id === location.id) throw new BadRequestException('Select a different destination.');
        const destination = await locationRow(db, input.destination_id);
        if (destination.currency !== location.currency) throw new BadRequestException('Transfers require matching location currencies.');
        const [balance] = await lots(db, destination.id, null, lot.id);
        validateBalance((balance?.on_hand ?? 0) + input.quantity);
        const { rows: [{ id: transfer }] } = await db.query('SELECT gen_random_uuid() AS id');
        await record(db, { ...entry, location: destination.id, kind: 'transfer_in', transfer });
        entry = { ...entry, kind: 'transfer_out', quantity: -input.quantity, transfer };
      }
      validateBalance(lot.on_hand + entry.quantity);
      const row = await record(db, entry);
      await audit(db, user.id, 'inventory.' + input.kind, row.id, { reason: input.reason,
        metadata: { location_id: location.id, lot_id: entry.lot, quantity: entry.quantity, transfer_id: entry.transfer } });
      return row;
    });
  }

  @RequirePermission('reports.financial')
  @Get('report')
  report(@Query() raw: unknown) {
    const query = parse(z.object({ location_id: id.optional(), from: date, to: date }), raw);
    if (query.from > query.to) throw new BadRequestException('End date must be on or after the start date.');
    const location = query.location_id ?? scope[1];
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const current = await locationRow(db, location);
      if (query.to > current.today) throw new BadRequestException('Choose a report end date no later than today.');
      const { rows } = await db.query(`
        WITH periods AS (
          SELECT l.item_id,i.code,i.description,i.unit,
            i.purchase_cost_minor::numeric / i.units_per_purchase AS unit_cost,
            (m.recorded_at AT TIME ZONE loc.time_zone)::date AS day,m.quantity,m.kind
          FROM inventory.movement m JOIN inventory.lot l ON (l.tenant_id,l.id)=(m.tenant_id,m.lot_id)
          JOIN identity.location loc ON (loc.tenant_id,loc.id)=(m.tenant_id,m.location_id)
          JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(l.tenant_id,l.catalog_location_id,l.item_id)
          WHERE (l.tenant_id,l.catalog_location_id,m.location_id)=($1,$2,$3)
        ), balances AS (
          SELECT item_id,code,description,unit,unit_cost,
            COALESCE(sum(quantity) FILTER (WHERE day < $4),0) AS opening,
            sum(quantity) AS closing,
            COALESCE(-sum(quantity) FILTER (WHERE day >= $4 AND kind IN ('use','reverse')),0) AS net_used,
            COALESCE(-sum(quantity) FILTER (WHERE day >= $4 AND kind IN ('count','adjust') AND quantity < 0),0) AS shrinkage
          FROM periods WHERE day <= $5 GROUP BY item_id,code,description,unit,unit_cost
        )
        SELECT item_id,code,description,unit,opening::float8,closing::float8,net_used::float8,shrinkage::float8,
          round(closing * unit_cost)::float8 AS value_minor,round(shrinkage * unit_cost)::float8 AS shrinkage_minor,
          round(2.0 * net_used / NULLIF(opening+closing,0),2)::float8 AS turnover
        FROM balances ORDER BY code`, [...scope, location, query.from, query.to]);
      const expiring = (await db.query(`
        SELECT l.item_id,l.lot_number,l.expires_on::text,sum(m.quantity)::int AS on_hand,i.code
        FROM inventory.lot l JOIN inventory.movement m ON (m.tenant_id,m.lot_id)=(l.tenant_id,l.id)
        JOIN identity.location loc ON (loc.tenant_id,loc.id)=(m.tenant_id,m.location_id)
        JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(l.tenant_id,l.catalog_location_id,l.item_id)
        WHERE (l.tenant_id,l.catalog_location_id,m.location_id)=($1,$2,$3)
          AND (m.recorded_at AT TIME ZONE loc.time_zone)::date <= $4::date AND l.expires_on <= $4::date + 30
        GROUP BY l.tenant_id,l.id,i.code HAVING sum(m.quantity)>0 ORDER BY l.expires_on,i.code,l.lot_number`,
      [...scope, location, query.to])).rows;
      const places = (await db.query('SELECT id,name FROM identity.location WHERE tenant_id=$1 ORDER BY name,id', [scope[0]])).rows;
      return { location: current, locations: places, rows, expiring };
    });
  }
}
