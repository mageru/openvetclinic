import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { locationRow, lockStock, receiveLot, stockProduct } from './inventory.js';
import { date, found, id, parse, required, text } from './validation.js';

const minor = z.number().int().min(0).max(2147483647);
const quantity = z.number().int().min(1).max(10000);
const vendor = z.object({
  name: required(120), account_number: text(80).nullish(), contact_name: text(120).nullish(),
  email: z.string().trim().email().max(254).nullish(), phone: text(60).nullish(),
  notes: text(2000).nullish(), active: z.boolean().optional(),
});
const vendorItem = z.object({ vendor_sku: required(80), unit_cost_minor: minor });
const rule = z.object({ location_id: id, reorder_point: minor, par_level: minor,
  preferred_vendor_id: id.nullish(), vendor_sku: required(80).nullish(),
}).refine(input => input.par_level >= input.reorder_point, 'Par level must be at least the reorder point.');
const orderInput = z.object({ location_id: id, vendor_id: id, expected_on: date.nullish(), notes: text(2000).nullish(),
  lines: z.array(z.object({ item_id: id, vendor_sku: required(80).nullish(), ordered_quantity: quantity,
    unit_cost_minor: minor.optional() })).min(1).max(100),
});
const receipt = z.object({ lines: z.array(z.object({ line_id: id, lot_number: required(80),
  expires_on: date.nullish(), quantity })).min(1).max(100) });
const cancelInput = z.object({ reason: required(160) });

type OrderStatus = 'draft' | 'ordered' | 'partially_received' | 'received' | 'cancelled';
type Order = { id: string; status: OrderStatus; vendor_id: string; order_number: string; location_id: string };
type Line = { id: string; item_id: string; received_quantity: number; ordered_quantity: number; units_per_purchase: number };

function uniqueConflict(error: unknown, message: string): never {
  if ((error as { code?: string }).code === '23505') throw new ConflictException(message);
  throw error;
}

async function getVendor(db: PoolClient, vendorId: string) {
  return found((await db.query<{ active: boolean }>('SELECT active FROM inventory.vendor WHERE tenant_id=$1 AND id=$2 FOR SHARE',
    [scope[0], vendorId])).rows[0], 'Vendor');
}

async function activeVendor(db: PoolClient, vendorId: string) {
  if (!(await getVendor(db, vendorId)).active) throw new BadRequestException('Select an active vendor.');
}

async function activeProduct(db: PoolClient, itemId: string) {
  const product = await stockProduct(db, itemId);
  if (!product.active || !product.track_stock) throw new BadRequestException('Select an active stock-tracked product.');
  return product;
}

async function orders(db: PoolClient, locationId: string | null, orderId: string | null = null) {
  return (await db.query(`
    SELECT o.*,o.expected_on::text AS expected_on,v.name AS vendor_name,COALESCE((
      SELECT jsonb_agg(to_jsonb(l) || jsonb_build_object('code',i.code,'description',i.description,'unit',i.unit) ORDER BY i.code,l.id)
      FROM inventory.purchase_order_line l JOIN billing.catalog_item i
        ON (i.tenant_id,i.location_id,i.id)=(l.tenant_id,l.catalog_location_id,l.item_id)
      WHERE (l.tenant_id,l.purchase_order_id)=(o.tenant_id,o.id)
    ),'[]') AS lines
    FROM inventory.purchase_order o JOIN inventory.vendor v ON (v.tenant_id,v.id)=(o.tenant_id,o.vendor_id)
    WHERE (o.tenant_id,o.catalog_location_id)=($1,$2)
      AND ($3::uuid IS NULL OR o.location_id=$3) AND ($4::uuid IS NULL OR o.id=$4)
    ORDER BY o.created_at DESC,o.id`, [...scope, locationId, orderId])).rows;
}

async function orderForUpdate(db: PoolClient, orderId: string, allowed: OrderStatus[]) {
  const order = found((await db.query<Order>(`SELECT id,status,vendor_id,order_number,location_id FROM inventory.purchase_order
    WHERE (tenant_id,catalog_location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope,orderId])).rows[0], 'Purchase order');
  if (!allowed.includes(order.status)) throw new ConflictException('That action is not available for this purchase order status.');
  return order;
}

async function saveLines(db: PoolClient, orderId: string, input: z.infer<typeof orderInput>) {
  const itemIds = input.lines.map(line => line.item_id);
  if (new Set(itemIds).size !== itemIds.length) throw new BadRequestException('List each product once per purchase order.');
  await db.query('DELETE FROM inventory.purchase_order_line WHERE (tenant_id,purchase_order_id)=($1,$2)', [scope[0],orderId]);
  for (const line of input.lines) {
    const product = await activeProduct(db, line.item_id);
    await db.query(`INSERT INTO inventory.purchase_order_line
      (tenant_id,catalog_location_id,purchase_order_id,item_id,vendor_sku,ordered_quantity,unit_cost_minor,purchase_unit,units_per_purchase)
      SELECT $1,$2,$3,i.id,COALESCE($5,v.vendor_sku),$6,COALESCE($7,v.unit_cost_minor,i.purchase_cost_minor),i.purchase_unit,$8
      FROM billing.catalog_item i LEFT JOIN inventory.vendor_item v
        ON (v.tenant_id,v.catalog_location_id,v.item_id,v.vendor_id)=(i.tenant_id,i.location_id,i.id,$9)
      WHERE (i.tenant_id,i.location_id,i.id)=($1,$2,$4)`,
    [...scope,orderId,line.item_id,line.vendor_sku,line.ordered_quantity,line.unit_cost_minor,product.units_per_purchase,input.vendor_id]);
  }
}

@Controller('inventory')
@RequirePermission('catalog.manage')
export class PurchasingController {
  @Get('vendors')
  listVendors() {
    return transaction(async db => (await db.query(`SELECT * FROM inventory.vendor
      WHERE tenant_id=$1 ORDER BY active DESC,lower(name),id`, [scope[0]])).rows);
  }

  @Post('vendors')
  createVendor(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(vendor, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO inventory.vendor
        (tenant_id,name,account_number,contact_name,email,phone,notes,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [scope[0],input.name,input.account_number,input.contact_name,input.email,input.phone,input.notes,input.active ?? true]);
      await audit(db, user.id, 'inventory.vendor_created', row.id);
      return row;
    }).catch(error => uniqueConflict(error, 'An active vendor already has that name.'));
  }

  @Patch('vendors/:id')
  updateVendor(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const vendorId = parse(id, rawId);
    const input = parse(vendor.partial().refine(fields => Object.keys(fields).length > 0, 'Provide a vendor field to update.'), raw);
    const fields = Object.entries(input);
    return transaction(async db => {
      const row = found((await db.query(`UPDATE inventory.vendor
        SET ${fields.map(([key], index) => key + '=$' + (index + 3)).join(',')},updated_at=now()
        WHERE tenant_id=$1 AND id=$2 RETURNING *`, [scope[0],vendorId,...fields.map(([,value]) => value)])).rows[0], 'Vendor');
      await audit(db, user.id, 'inventory.vendor_updated', vendorId);
      return row;
    }).catch(error => uniqueConflict(error, 'An active vendor already has that name.'));
  }

  @Get('vendors/:id/items')
  vendorItems(@Param('id') rawId: string) {
    const vendorId = parse(id, rawId);
    return transaction(async db => {
      await getVendor(db, vendorId);
      return (await db.query(`SELECT v.item_id,v.vendor_sku,v.unit_cost_minor,i.code,i.description,i.active
        FROM inventory.vendor_item v JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.id)=(v.tenant_id,v.catalog_location_id,v.item_id)
        WHERE (v.tenant_id,v.catalog_location_id,v.vendor_id)=($1,$2,$3) ORDER BY i.code`, [...scope,vendorId])).rows;
    });
  }

  @Put('vendors/:id/items/:itemId')
  setVendorItem(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Param('itemId') rawItem: string, @Body() raw: unknown) {
    const vendorId = parse(id, rawId);
    const itemId = parse(id, rawItem);
    const input = parse(vendorItem, raw);
    return transaction(async db => {
      await lockStock(db);
      await activeVendor(db, vendorId);
      await activeProduct(db, itemId);
      const { rows: [row] } = await db.query(`INSERT INTO inventory.vendor_item
        (tenant_id,catalog_location_id,vendor_id,item_id,vendor_sku,unit_cost_minor) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (tenant_id,catalog_location_id,vendor_id,item_id) DO UPDATE
        SET vendor_sku=excluded.vendor_sku,unit_cost_minor=excluded.unit_cost_minor RETURNING item_id,vendor_sku,unit_cost_minor`,
      [...scope,vendorId,itemId,input.vendor_sku,input.unit_cost_minor]);
      await audit(db, user.id, 'inventory.vendor_item_saved', vendorId, { metadata: { item_id: itemId } });
      return row;
    }).catch(error => uniqueConflict(error, 'That SKU already exists in this vendor catalog.'));
  }

  @Delete('vendors/:id/items/:itemId')
  deleteVendorItem(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Param('itemId') rawItem: string) {
    const vendorId = parse(id, rawId);
    const itemId = parse(id, rawItem);
    return transaction(async db => {
      await lockStock(db);
      const row = found((await db.query(`DELETE FROM inventory.vendor_item
        WHERE (tenant_id,catalog_location_id,vendor_id,item_id)=($1,$2,$3,$4) RETURNING item_id`,
      [...scope,vendorId,itemId])).rows[0], 'Vendor catalog item');
      await audit(db, user.id, 'inventory.vendor_item_removed', vendorId, { metadata: { item_id: itemId } });
      return row;
    });
  }

  @Get('reorder')
  reorder(@Query('location_id') raw?: string) {
    const locationId = raw === undefined ? scope[1] : parse(id, raw);
    return transaction(async db => {
      const location = await locationRow(db, locationId);
      return (await db.query(`
        WITH stock AS (
          SELECT l.item_id,sum(m.quantity) AS on_hand FROM inventory.movement m
          JOIN inventory.lot l ON (l.tenant_id,l.id)=(m.tenant_id,m.lot_id)
          WHERE (m.tenant_id,m.catalog_location_id,m.location_id)=($1,$2,$3)
            AND (l.expires_on IS NULL OR l.expires_on >= $4::date) GROUP BY l.item_id
        ), incoming AS (
          SELECT l.item_id,sum((l.ordered_quantity-l.received_quantity)*l.units_per_purchase) AS on_order
          FROM inventory.purchase_order o JOIN inventory.purchase_order_line l ON (l.tenant_id,l.purchase_order_id)=(o.tenant_id,o.id)
          WHERE (o.tenant_id,o.catalog_location_id,o.location_id)=($1,$2,$3)
            AND o.status IN ('ordered','partially_received') GROUP BY l.item_id
        ), balances AS (
          SELECT i.id AS item_id,i.code,i.description,i.unit,COALESCE(i.purchase_unit,i.unit) AS purchase_unit,
            i.units_per_purchase,COALESCE(s.on_hand,0) AS on_hand,COALESCE(p.on_order,0) AS on_order,
            r.reorder_point,r.par_level,r.preferred_vendor_id,r.vendor_sku,
            COALESCE(r.vendor_sku,v.vendor_sku) AS effective_vendor_sku,
            COALESCE(v.unit_cost_minor,i.purchase_cost_minor) AS unit_cost_minor
          FROM billing.catalog_item i LEFT JOIN stock s ON s.item_id=i.id LEFT JOIN incoming p ON p.item_id=i.id
          LEFT JOIN inventory.reorder_rule r ON (r.tenant_id,r.catalog_location_id,r.location_id,r.item_id)=(i.tenant_id,i.location_id,$3,i.id)
          LEFT JOIN inventory.vendor_item v ON (v.tenant_id,v.catalog_location_id,v.vendor_id,v.item_id)=
            (i.tenant_id,i.location_id,r.preferred_vendor_id,i.id)
          WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.track_stock AND i.active
        )
        SELECT *,on_hand::float8 AS on_hand,on_order::float8 AS on_order,
          COALESCE(on_hand<=reorder_point,false) AS low_stock,
          CASE WHEN on_hand<=reorder_point THEN GREATEST(0,ceil((par_level-on_hand-on_order)::numeric/units_per_purchase))::float8
            ELSE 0 END AS suggested_order_quantity
        FROM balances ORDER BY code`, [...scope,locationId,location.today])).rows;
    });
  }

  @Put('reorder/:itemId')
  setReorder(@CurrentUser() user: AuthUser, @Param('itemId') rawId: string, @Body() raw: unknown) {
    const itemId = parse(id, rawId);
    const input = parse(rule, raw);
    return transaction(async db => {
      await lockStock(db);
      await locationRow(db, input.location_id);
      await activeProduct(db, itemId);
      if (input.preferred_vendor_id && !(await getVendor(db, input.preferred_vendor_id)).active) {
        const existing = await db.query(`SELECT 1 FROM inventory.reorder_rule
          WHERE (tenant_id,catalog_location_id,location_id,item_id,preferred_vendor_id)=($1,$2,$3,$4,$5)`,
        [...scope,input.location_id,itemId,input.preferred_vendor_id]);
        if (!existing.rowCount) throw new BadRequestException('Select an active vendor.');
      }
      const { rows: [row] } = await db.query(`INSERT INTO inventory.reorder_rule
        (tenant_id,catalog_location_id,location_id,item_id,preferred_vendor_id,vendor_sku,reorder_point,par_level)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,catalog_location_id,location_id,item_id) DO UPDATE
        SET preferred_vendor_id=excluded.preferred_vendor_id,vendor_sku=excluded.vendor_sku,
          reorder_point=excluded.reorder_point,par_level=excluded.par_level,updated_at=now() RETURNING *`,
      [...scope,input.location_id,itemId,input.preferred_vendor_id,input.vendor_sku,input.reorder_point,input.par_level]);
      await audit(db, user.id, 'inventory.reorder_saved', itemId, { metadata: { location_id: input.location_id } });
      return row;
    });
  }

  @Get('purchase-orders')
  listOrders(@Query('location_id') raw?: string) {
    const locationId = raw === undefined ? scope[1] : parse(id, raw);
    return transaction(async db => {
      await locationRow(db, locationId);
      return orders(db, locationId);
    });
  }

  @Post('purchase-orders')
  createOrder(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(orderInput, raw);
    return transaction(async db => {
      await lockStock(db);
      await locationRow(db, input.location_id);
      await activeVendor(db, input.vendor_id);
      const { rows: [{ id: orderId }] } = await db.query(`INSERT INTO inventory.purchase_order
        (tenant_id,catalog_location_id,location_id,vendor_id,expected_on,notes,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [...scope,input.location_id,input.vendor_id,input.expected_on,input.notes,user.id]);
      await saveLines(db, orderId, input);
      await audit(db, user.id, 'inventory.purchase_order_created', orderId, { metadata: { location_id: input.location_id } });
      return (await orders(db, null, orderId))[0];
    });
  }

  @Patch('purchase-orders/:id')
  editOrder(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const orderId = parse(id, rawId);
    const input = parse(orderInput.partial().refine(fields => Object.keys(fields).length > 0, 'Provide a purchase order field to update.'), raw);
    return transaction(async db => {
      await lockStock(db);
      const order = await orderForUpdate(db, orderId, ['draft']);
      if (input.location_id !== undefined) await locationRow(db, input.location_id);
      if (input.vendor_id !== undefined) await activeVendor(db, input.vendor_id);
      if (input.vendor_id && input.vendor_id !== order.vendor_id && !input.lines) {
        throw new BadRequestException('Review the order lines when changing the vendor.');
      }
      await db.query(`UPDATE inventory.purchase_order SET location_id=COALESCE($4,location_id),vendor_id=COALESCE($5,vendor_id),
        expected_on=CASE WHEN $6 THEN $7 ELSE expected_on END,notes=CASE WHEN $8 THEN $9 ELSE notes END,updated_at=now()
        WHERE (tenant_id,catalog_location_id,id)=($1,$2,$3)`,
      [...scope,orderId,input.location_id,input.vendor_id,input.expected_on !== undefined,input.expected_on,
        input.notes !== undefined,input.notes]);
      if (input.lines) await saveLines(db, orderId, { ...input, lines: input.lines,
        location_id: input.location_id ?? order.location_id, vendor_id: input.vendor_id ?? order.vendor_id });
      await audit(db, user.id, 'inventory.purchase_order_updated', orderId);
      return (await orders(db, null, orderId))[0];
    });
  }

  @Post('purchase-orders/:id/order')
  order(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const orderId = parse(id, rawId);
    return transaction(async db => {
      await lockStock(db);
      const order = await orderForUpdate(db, orderId, ['draft']);
      await activeVendor(db, order.vendor_id);
      const lines = (await db.query<Line>(`SELECT id,item_id,units_per_purchase FROM inventory.purchase_order_line
        WHERE (tenant_id,purchase_order_id)=($1,$2)`, [scope[0],orderId])).rows;
      if (!lines.length) throw new BadRequestException('Add at least one product before ordering.');
      for (const line of lines) {
        const product = await activeProduct(db, line.item_id);
        if (product.units_per_purchase !== line.units_per_purchase) {
          throw new ConflictException('A purchase unit conversion changed. Review and save the draft before ordering.');
        }
      }
      await db.query(`UPDATE inventory.purchase_order SET status='ordered',ordered_at=now(),updated_at=now()
        WHERE (tenant_id,catalog_location_id,id)=($1,$2,$3)`, [...scope,orderId]);
      await audit(db, user.id, 'inventory.purchase_order_ordered', orderId);
      return (await orders(db, null, orderId))[0];
    });
  }

  @Post('purchase-orders/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const orderId = parse(id, rawId);
    const input = parse(cancelInput, raw);
    return transaction(async db => {
      await orderForUpdate(db, orderId, ['draft','ordered']);
      await db.query(`UPDATE inventory.purchase_order SET status='cancelled',cancelled_at=now(),cancel_reason=$4,updated_at=now()
        WHERE (tenant_id,catalog_location_id,id)=($1,$2,$3)`, [...scope,orderId,input.reason]);
      await audit(db, user.id, 'inventory.purchase_order_cancelled', orderId, { reason: input.reason });
      return (await orders(db, null, orderId))[0];
    });
  }

  @Post('purchase-orders/:id/receive')
  receive(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const orderId = parse(id, rawId);
    const input = parse(receipt, raw);
    return transaction(async db => {
      await lockStock(db);
      const order = await orderForUpdate(db, orderId, ['ordered','partially_received']);
      const location = await locationRow(db, order.location_id);
      const lines = (await db.query<Line>(`SELECT id,item_id,received_quantity,ordered_quantity,units_per_purchase
        FROM inventory.purchase_order_line WHERE (tenant_id,purchase_order_id)=($1,$2)`, [scope[0],orderId])).rows;
      for (const part of input.lines) {
        const line = lines.find(row => row.id === part.line_id);
        if (!line) throw new BadRequestException('Select a line from this purchase order.');
        if (line.received_quantity + part.quantity > line.ordered_quantity) {
          throw new ConflictException('Receipt quantity exceeds what is still on order.');
        }
        const quantity = part.quantity * line.units_per_purchase;
        const reason = 'Received against ' + order.order_number;
        const { movement, lotId } = await receiveLot(db, location, { ...part, item_id: line.item_id }, {
          actor: user.id, quantity, reason, purchaseOrderLine: line.id,
        });
        line.received_quantity += part.quantity;
        await db.query(`UPDATE inventory.purchase_order_line SET received_quantity=$3 WHERE (tenant_id,id)=($1,$2)`,
          [scope[0],line.id,line.received_quantity]);
        await audit(db, user.id, 'inventory.receive', movement.id, { reason, metadata: {
          location_id: location.id, lot_id: lotId, quantity, purchase_order_id: orderId, purchase_order_line_id: line.id,
        } });
      }
      const complete = lines.every(line => line.received_quantity === line.ordered_quantity);
      const status = complete ? 'received' : 'partially_received';
      await db.query(`UPDATE inventory.purchase_order SET status=$4,received_at=CASE WHEN $5 THEN now() END,updated_at=now()
        WHERE (tenant_id,catalog_location_id,id)=($1,$2,$3)`, [...scope,orderId,status,complete]);
      await audit(db, user.id, 'inventory.purchase_order_received', orderId, { metadata: { status } });
      return (await orders(db, null, orderId))[0];
    });
  }
}
