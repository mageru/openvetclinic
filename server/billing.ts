import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { catalogKinds, estimateLines, feeLevels, paymentMethods, taxCategories, type CatalogItem, type Charge, type Estimate, type FeeLevel, type Price } from '../shared/billing.js';
import { auditPermissionDenied, CurrentUser, RequireAnyPermission, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { date, found, id, noRawCardData, parse, required, version } from './validation.js';

const level = z.enum(feeLevels);
const quantity = z.number().int().min(1).max(999);
const minor = z.number().int().min(0).max(10000000);
const bps = z.number().int().min(0).max(10000);
const catalogItem = z.object({
  code: z.string().trim().min(1).max(32).toUpperCase().regex(/^[A-Z0-9][A-Z0-9._-]*$/),
  description: required(160), kind: z.enum(catalogKinds), category: required(60), unit: required(40),
  tax_category: z.enum(taxCategories).optional(),
});
const fee = z.object({
  level, effective_on: date, unit_price_minor: minor, minimum_minor: minor, dispensing_minor: minor,
  discount_bps: bps, tax_bps: bps,
});
const revision = z.object({
  version, expires_on: date, level,
  lines: z.array(z.object({ item_id: id, low_quantity: quantity, high_quantity: quantity, optional: z.boolean() })).min(1).max(50),
}).refine(n => n.lines.every(row => row.low_quantity <= row.high_quantity),
  { message: 'High quantities must be at least the low quantities.' })
  .refine(n => new Set(n.lines.map(row => row.item_id)).size === n.lines.length,
    { message: 'Use each catalog item only once per estimate.' });
const decision = z.object({
  version, status: z.enum(['approved', 'declined']), signer: required(120), signature: required(120),
  selected_optional: z.array(id).max(50), authorized: z.literal(true),
});
const charge = z.object({
  item_id: id, quantity, level, source_action: id.optional(),
  override: z.object({ unit_price_minor: minor, reason: noRawCardData(required(160)) }).optional(),
});
const conversion = z.object({
  version,
  lines: z.array(z.object({ item_id: id, quantity })).min(1).max(50),
}).refine(n => new Set(n.lines.map(line => line.item_id)).size === n.lines.length,
  { message: 'Use each converted line only once.' });

async function appointment(db: PoolClient, appointmentId: string, lock = false) {
  const row = found((await db.query<{ status: string; today: string; currency: string; has_visit: boolean; tax_exempt: boolean }>(`
    SELECT a.status, (now() AT TIME ZONE l.time_zone)::date::text AS today, l.currency,c.tax_exempt,
      EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
    FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
    WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3` + (lock ? ' FOR UPDATE OF a' : ''),
  [...scope, appointmentId])).rows[0], 'Appointment');
  if (lock && ['checked_out', 'cancelled', 'no_show'].includes(row.status)) {
    throw new ConflictException('This appointment is closed.');
  }
  return row;
}

async function pricing(db: PoolClient, itemId: string, feeLevel: FeeLevel, today: string) {
  const price = (await db.query<Price>(`
    SELECT f.id,f.level,f.effective_on::text,f.unit_price_minor,f.minimum_minor,f.dispensing_minor,
      f.discount_bps,f.tax_bps,i.code,i.description,i.tax_category
    FROM billing.catalog_item i JOIN billing.fee f ON (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.id=$3 AND i.active AND f.level=$4 AND f.effective_on <= $5
    ORDER BY f.effective_on DESC LIMIT 1`, [...scope, itemId, feeLevel, today])).rows[0];
  if (!price) throw new BadRequestException('Select an active item with a current fee at this price level.');
  return price;
}

function duplicate(error: unknown, message: string): never {
  if ((error as { code?: string }).code === '23505') throw new ConflictException(message);
  throw error;
}

@Controller('catalog')
export class CatalogController {
  @RequirePermission('catalog.read')
  @Get()
  async list() {
    return (await pool.query<CatalogItem>(`
      SELECT i.id,i.code,i.description,i.kind,i.category,i.unit,i.active,i.tax_category,COALESCE((
        SELECT jsonb_agg(to_jsonb(f) - 'tenant_id' - 'location_id' - 'item_id' ORDER BY f.effective_on DESC, f.level)
        FROM billing.fee f WHERE (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
      ),'[]') AS fees FROM billing.catalog_item i WHERE i.tenant_id=$1 AND i.location_id=$2 ORDER BY i.code`, scope)).rows;
  }

  @RequirePermission('catalog.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(catalogItem, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`
        INSERT INTO billing.catalog_item (tenant_id,location_id,code,description,kind,category,unit,tax_category)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [...scope, input.code, input.description, input.kind, input.category, input.unit, input.tax_category ?? 'standard']);
      await audit(db, user.id, 'catalog.created', row.id);
      return row;
    }).catch(error => duplicate(error, 'That catalog code already exists.'));
  }

  @RequirePermission('catalog.manage')
  @Put(':itemId')
  update(@CurrentUser() user: AuthUser, @Param('itemId') rawId: string, @Body() raw: unknown) {
    const itemId = parse(id, rawId);
    const input = parse(catalogItem.omit({ code: true }).extend({ active: z.boolean() }), raw);
    return transaction(async db => {
      const row = found((await db.query(`
        UPDATE billing.catalog_item SET description=$4,kind=$5,category=$6,unit=$7,active=$8,tax_category=COALESCE($9,tax_category)
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id`,
      [...scope, itemId, input.description, input.kind, input.category, input.unit, input.active, input.tax_category])).rows[0], 'Catalog item');
      await audit(db, user.id, input.active ? 'catalog.updated' : 'catalog.retired', itemId);
      return row;
    });
  }

  @RequirePermission('catalog.manage')
  @Post(':itemId/fees')
  addFee(@CurrentUser() user: AuthUser, @Param('itemId') rawId: string, @Body() raw: unknown) {
    const itemId = parse(id, rawId);
    const input = parse(fee, raw);
    return transaction(async db => {
      found((await db.query('SELECT id FROM billing.catalog_item WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
        [...scope, itemId])).rows[0], 'Catalog item');
      const { rows: [row] } = await db.query(`
        INSERT INTO billing.fee (tenant_id,location_id,item_id,level,effective_on,unit_price_minor,minimum_minor,dispensing_minor,discount_bps,tax_bps)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [...scope, itemId, input.level, input.effective_on,
        input.unit_price_minor, input.minimum_minor, input.dispensing_minor, input.discount_bps, input.tax_bps]);
      await audit(db, user.id, 'catalog.fee_scheduled', row.id);
      return row;
    }).catch(error => duplicate(error, 'That item already has a fee for this level and date.'));
  }
}

async function estimates(db: PoolClient, appointmentId: string, today: string) {
  return (await db.query<Estimate>(`
    SELECT e.version,e.currency,e.expires_on::text,e.lines,e.tax_exempt,
      COALESCE(d.status,CASE WHEN e.expires_on < $4 THEN 'expired' ELSE 'draft' END) AS status,
      d.signer,d.decided_at,d.selected_optional
    FROM billing.estimate_revision e LEFT JOIN billing.estimate_decision d USING (tenant_id,location_id,appointment_id,version)
    WHERE e.tenant_id=$1 AND e.location_id=$2 AND e.appointment_id=$3 ORDER BY e.version DESC`,
  [...scope, appointmentId, today])).rows;
}

export async function currentEstimate(db: PoolClient, appointmentId: string, today: string) {
  const [current] = await estimates(db, appointmentId, today);
  return current?.status === 'approved' && current.expires_on >= today ? current : null;
}

export async function charges(db: PoolClient, appointmentId: string) {
  return (await db.query<Charge>(`
    SELECT id,item_id,quantity,price,estimate_version FROM billing.charge
    WHERE tenant_id=$1 AND location_id=$2 AND appointment_id=$3 AND excluded_at IS NULL ORDER BY id`, [...scope, appointmentId])).rows;
}

async function insertCharge(db: PoolClient, appointmentId: string, itemId: string, qty: number, price: Price,
  estimateVersion: number | null, source: string | null) {
  return (await db.query<Charge>(`
    INSERT INTO billing.charge (tenant_id,location_id,appointment_id,item_id,quantity,price,estimate_version,source_action)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (tenant_id,location_id,appointment_id,source_action) DO NOTHING
    RETURNING id,item_id,quantity,price,estimate_version`,
  [...scope, appointmentId, itemId, qty, price, estimateVersion, source])).rows[0];
}

@Controller('appointments/:appointmentId')
export class EstimateController {
  @RequirePermission('estimate.read')
  @Get('estimates')
  list(@Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => estimates(db, appointmentId, (await appointment(db, appointmentId)).today));
  }

  @RequirePermission('estimate.write')
  @Post('estimates')
  revise(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(revision, raw);
    return transaction(async db => {
      const { today, currency, tax_exempt } = await appointment(db, appointmentId, true);
      const [previous] = await estimates(db, appointmentId, today);
      if ((previous?.version ?? 0) !== input.version) throw new ConflictException('Open the latest estimate before revising it.');
      if (input.expires_on < today) throw new BadRequestException('Expiry must be today or later.');
      const lines = await Promise.all(input.lines.map(async line => ({
        ...line, price: await pricing(db, line.item_id, input.level, today),
      })));
      await db.query(`INSERT INTO billing.estimate_revision (tenant_id,location_id,appointment_id,version,currency,expires_on,lines,tax_exempt)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...scope, appointmentId, input.version + 1, currency, input.expires_on, JSON.stringify(lines), tax_exempt]);
      await audit(db, user.id, 'estimate.revised', appointmentId);
      return (await estimates(db, appointmentId, today))[0];
    });
  }

  @RequirePermission('estimate.decide')
  @Post('estimates/decision')
  decide(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(decision, raw);
    return transaction(async db => {
      const { today } = await appointment(db, appointmentId, true);
      const [current] = await estimates(db, appointmentId, today);
      if (current?.version !== input.version || current.status !== 'draft') {
        throw new ConflictException('Only the current, unexpired draft can be approved or declined.');
      }
      if (input.selected_optional.some(itemId => !current.lines.some(row => row.optional && row.item_id === itemId))
        || (input.status === 'approved' && !current.lines.some(row => !row.optional || input.selected_optional.includes(row.item_id)))) {
        throw new BadRequestException('Select valid optional items and approve at least one line.');
      }
      await db.query(`INSERT INTO billing.estimate_decision
        (tenant_id,location_id,appointment_id,version,status,signer,signature,selected_optional,recorded_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...scope, appointmentId, input.version, input.status, input.signer,
        input.signature, input.status === 'approved' ? [...new Set(input.selected_optional)] : [], user.id]);
      await audit(db, user.id, 'estimate.' + input.status, appointmentId);
      return (await estimates(db, appointmentId, today))[0];
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write')
  @Get('charges')
  listCharges(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const { today, tax_exempt } = await appointment(db, appointmentId);
      return { charges: await charges(db, appointmentId),
        approved: user.permissions.includes('estimate.read') ? await currentEstimate(db, appointmentId, today) : null, tax_exempt };
    });
  }

  @RequirePermission('charges.write')
  @Post('charges')
  async addCharge(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    const appointmentId = parse(id, rawId);
    const input = parse(charge, raw);
    if (input.override && !user.permissions.includes('billing.override')) {
      await auditPermissionDenied(user, 'billing.override', req.method, req.path);
      throw new ForbiddenException('Price override is restricted.');
    }
    return transaction(async db => {
      const { today, has_visit } = await appointment(db, appointmentId, true);
      if (!has_visit) throw new ConflictException('Check the patient in before recording completed work.');
      if (input.source_action) {
        const existing = (await db.query<Charge>(`
          SELECT id,item_id,quantity,price,estimate_version FROM billing.charge
          WHERE tenant_id=$1 AND location_id=$2 AND appointment_id=$3 AND source_action=$4`,
        [...scope, appointmentId, input.source_action])).rows[0];
        if (existing) {
          if (existing.item_id !== input.item_id || existing.quantity !== input.quantity) {
            throw new ConflictException('That source action already has a different charge.');
          }
          return existing;
        }
      }
      const price = await pricing(db, input.item_id, input.level, today);
      if (input.override) {
        price.catalog_unit_price_minor = price.unit_price_minor;
        price.unit_price_minor = input.override.unit_price_minor;
        price.override_reason = input.override.reason;
      }
      const row = await insertCharge(db, appointmentId, input.item_id, input.quantity, price, null, input.source_action ?? null);
      await audit(db, user.id, input.override ? 'charge.price_overridden' : 'charge.completed', row.id);
      return row;
    });
  }

  @RequirePermission('charges.write')
  @Post('charges/convert')
  convert(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(conversion, raw);
    return transaction(async db => {
      const { today, has_visit } = await appointment(db, appointmentId, true);
      if (!has_visit) throw new ConflictException('Check the patient in before recording completed work.');
      const approved = await currentEstimate(db, appointmentId, today);
      if (!approved || approved.version !== input.version) throw new ConflictException('Only the current approved estimate can be converted.');
      const included = estimateLines(approved);
      const existing = new Set((await charges(db, appointmentId)).map(row => row.item_id));
      for (const line of input.lines) {
        const estimate = included.find(row => row.item_id === line.item_id);
        if (!estimate) throw new BadRequestException('Convert only approved lines.');
        if (existing.has(line.item_id)) continue;
        const row = await insertCharge(db, appointmentId, line.item_id, line.quantity, estimate.price, approved.version, null);
        await audit(db, user.id, 'charge.estimate_converted', row.id);
      }
      return charges(db, appointmentId);
    });
  }

  @RequirePermission('charges.write')
  @Post('charges/:chargeId/exclude')
  exclude(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Param('chargeId') rawCharge: string,
    @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const chargeId = parse(id, rawCharge);
    const { reason } = parse(z.object({ reason: noRawCardData(required(160)) }), raw);
    return transaction(async db => {
      await appointment(db, appointmentId, true);
      const { rowCount } = await db.query(`
        UPDATE billing.charge SET excluded_at=now(), exclusion_reason=$5
        WHERE tenant_id=$1 AND location_id=$2 AND appointment_id=$3 AND id=$4 AND excluded_at IS NULL`,
      [...scope, appointmentId, chargeId, reason]);
      if (!rowCount) throw new ConflictException('This charge is no longer included.');
      await audit(db, user.id, 'charge.excluded', chargeId);
      return { excluded: true };
    });
  }
}

const tally = z.object({ business_date: date, cash_count_minor: minor, deposit_minor: minor });
async function totals(db: PoolClient, day: string) {
  const { rows } = await db.query<{ kind: string; method: string; amount_minor: string }>(`
    WITH entries AS (
      SELECT 'payments' AS kind,method,amount_minor,recorded_at FROM billing.payment WHERE tenant_id=$1 AND location_id=$2
      UNION ALL SELECT 'deposits',method,amount_minor,recorded_at FROM billing.deposit WHERE tenant_id=$1 AND location_id=$2
      UNION ALL SELECT 'refunds',method,amount_minor,recorded_at FROM billing.refund WHERE tenant_id=$1 AND location_id=$2
    )
    SELECT kind,method,SUM(amount_minor)::text AS amount_minor FROM entries
    JOIN identity.location l ON l.tenant_id=$1 AND l.id=$2
    WHERE (recorded_at AT TIME ZONE l.time_zone)::date=$3 GROUP BY kind,method`,
  [...scope, day]);
  const forKind = (kind: string) => Object.fromEntries(paymentMethods.map(method =>
    [method, rows.find(row => row.kind === kind && row.method === method)?.amount_minor ?? '0']));
  const sum = (byMethod: ReturnType<typeof forKind>) => Object.values(byMethod).reduce((total, value) => total + BigInt(value), 0n).toString();
  const deposits = forKind('deposits');
  const refunds = forKind('refunds');
  return { ...forKind('payments'), deposits: sum(deposits), refunds: sum(refunds), deposits_by_method: deposits, refunds_by_method: refunds };
}

@Controller('billing/reconciliation')
export class ReconciliationController {
  @RequirePermission('billing.reconcile')
  @Get()
  get(@Query('date') day: string) {
    return transaction(db => totals(db, parse(date, day)));
  }

  @RequirePermission('billing.reconcile')
  @Post()
  post(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(tally, raw);
    return transaction(async db => {
      const expected = await totals(db, input.business_date);
      const { rows: [row] } = await db.query(`INSERT INTO billing.reconciliation
        (tenant_id,location_id,business_date,expected,cash_count_minor,deposit_minor)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [...scope, input.business_date, expected, input.cash_count_minor, input.deposit_minor]);
      await audit(db, user.id, 'billing.reconciled', row.id);
      return { id: row.id, expected };
    });
  }
}
