import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, GoneException, NotFoundException, Param, Patch, Post, Put, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { amount, catalogKinds, dispenseUnitsByKind, estimateLineCharged, estimateLines, feeLevels, isDispenseUnitForKind, paymentMethods, range, taxCategories, type CatalogItem, type Charge, type Estimate, type FeeLevel, type Price } from '../shared/billing.js';
import { appointmentMessageLinks, estimateLinkPath, validMessageToken } from './appointment-message-links.js';
import { auditPermissionDenied, CurrentUser, Public, RequireAnyPermission, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { billingProviders, validateLineProvider } from './dental-anesthesia.js';
import { consumeChargeStock, lockStock, reverseChargeStock } from './inventory.js';
import { missedCharges } from './missed-charges.js';
import { escapeHtml } from './message-presentation.js';
import { listClinicalOrders } from './order-records.js';
import { date, found, id, noRawCardData, parse, required, version } from './validation.js';

const level = z.enum(feeLevels);
const quantity = z.number().int().min(1).max(999);
const minor = z.number().int().min(0).max(10000000);
const bps = z.number().int().min(0).max(10000);
const catalogItem = z.object({
  code: z.string().trim().min(1).max(32).toUpperCase().regex(/^[A-Z0-9][A-Z0-9._-]*$/),
  description: required(160), kind: z.enum(catalogKinds), category: required(60), unit: required(40),
  tax_category: z.enum(taxCategories).optional(),
  barcode: required(80).nullish(), purchase_unit: required(40).nullish(),
  units_per_purchase: z.number().int().min(1).max(10000).optional(),
  purchase_cost_minor: minor.optional(), markup_bps: z.number().int().min(0).max(100000).nullish(),
  track_stock: z.boolean().optional(),
  components: z.array(z.object({ item_id: id, quantity })).max(20).optional(),
});
function validateDispenseUnit(input: Pick<CatalogItem, 'kind' | 'unit'>) {
  if (!isDispenseUnitForKind(input.kind, input.unit)) {
    throw new BadRequestException(`For ${input.kind} items, choose a dispense unit from: ${dispenseUnitsByKind[input.kind].join(', ')}.`);
  }
}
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
const decisionInput = z.object({
  status: z.enum(['approved', 'declined']), signer: required(120), signature: required(120),
  selected_optional: z.array(id).max(50), authorized: z.literal(true),
});
const decision = decisionInput.extend({ version });
const charge = z.object({
  item_id: id, quantity, level, source_action: id.transform(value => value.toLowerCase()).optional(), provider_id: id.nullish(),
  override: z.object({ unit_price_minor: minor, reason: noRawCardData(required(160)) }).optional(),
});
const conversion = z.object({
  version,
  lines: z.array(z.object({ item_id: id, quantity })).min(1).max(50),
}).refine(n => new Set(n.lines.map(line => line.item_id)).size === n.lines.length,
  { message: 'Use each converted line only once.' });

export async function appointment(db: PoolClient, appointmentId: string, lock = false, allowClosed = false) {
  const row = found((await db.query<{ status: string; today: string; currency: string; has_visit: boolean; tax_exempt: boolean;
    provider_id: string | null; patient_id: string; patient: string; clinic: string }>(`
    SELECT a.status,a.provider_id,a.patient_id, (now() AT TIME ZONE l.time_zone)::date::text AS today, l.currency,c.tax_exempt,p.name AS patient,t.name AS clinic,
      EXISTS (SELECT FROM clinical.visit v WHERE (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)) AS has_visit
    FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)
    JOIN identity.tenant t ON t.id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.id=$3` + (lock ? ' FOR UPDATE OF a' : ''),
  [...scope, appointmentId])).rows[0], 'Appointment');
  if (lock && !allowClosed && ['checked_out', 'cancelled', 'no_show'].includes(row.status)) {
    throw new ConflictException('This appointment is closed.');
  }
  return row;
}

export async function pricing(db: PoolClient, itemId: string, feeLevel: FeeLevel, today: string) {
  const price = (await db.query<Price & { kind: string; has_fee: boolean }>(`
    SELECT COALESCE(f.id,i.id) AS id,$4::text AS level,COALESCE(f.effective_on,$5)::text AS effective_on,
      COALESCE(f.unit_price_minor,round(i.purchase_cost_minor::numeric / i.units_per_purchase * (1 + i.markup_bps / 10000.0))::int,0)
        AS unit_price_minor,COALESCE(f.minimum_minor,0) AS minimum_minor,COALESCE(f.dispensing_minor,0) AS dispensing_minor,
      COALESCE(f.discount_bps,0) AS discount_bps,
      COALESCE(f.tax_bps,0) AS tax_bps,i.code,i.description,i.category,i.kind,i.tax_category,f.id IS NOT NULL AS has_fee
    FROM billing.catalog_item i LEFT JOIN LATERAL (
      SELECT * FROM billing.fee f WHERE (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
        AND f.level=$4 AND f.effective_on <= $5 ORDER BY f.effective_on DESC LIMIT 1
    ) f ON true
    WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.id=$3 AND i.active
      AND (f.id IS NOT NULL OR (i.kind='product' AND i.markup_bps IS NOT NULL AND $4='standard') OR i.kind='bundle')`,
  [...scope, itemId, feeLevel, today])).rows[0];
  if (!price) throw new BadRequestException('Select an active item with a current fee at this price level.');
  const { kind, has_fee, ...snapshot } = price;
  if (kind === 'bundle') {
    const components = (await db.query<{ item_id: string; quantity: number }>(`
      SELECT b.item_id,b.quantity FROM billing.bundle_component b JOIN billing.catalog_item i
        ON (i.tenant_id,i.location_id,i.id)=(b.tenant_id,b.location_id,b.item_id)
      WHERE (b.tenant_id,b.location_id,b.bundle_id)=($1,$2,$3) ORDER BY i.code`, [...scope,itemId])).rows;
    if (!components.length) {
      if (has_fee) return snapshot;
      throw new BadRequestException('Configure bundle components or schedule a fee before using this item.');
    }
    snapshot.components = [];
    for (const part of components) {
      snapshot.components.push({ ...part, price: await pricing(db, part.item_id, feeLevel, today) });
    }
  }
  return snapshot;
}

function duplicate(error: unknown, message: string): never {
  if ((error as { constraint?: string }).constraint === 'catalog_barcode') throw new ConflictException('That barcode already exists.');
  if ((error as { code?: string }).code === '23505') throw new ConflictException(message);
  throw error;
}

async function setComponents(db: PoolClient, item: string, kind: string, components: z.infer<typeof catalogItem>['components']) {
  if (components === undefined) return;
  const ids = components.map(part => part.item_id);
  if ((kind !== 'bundle' && ids.length) || new Set(ids).size !== ids.length || ids.includes(item)) {
    throw new BadRequestException('Use distinct components on bundles only.');
  }
  const eligible = await db.query(`SELECT id FROM billing.catalog_item WHERE (tenant_id,location_id)=($1,$2)
    AND id=ANY($3::uuid[]) AND active AND kind<>'bundle'`, [...scope, ids]);
  if (eligible.rowCount !== ids.length) throw new BadRequestException('Bundle components must be active products or services.');
  await db.query('DELETE FROM billing.bundle_component WHERE (tenant_id,location_id,bundle_id)=($1,$2,$3)', [...scope,item]);
  for (const part of components) await db.query(`
    INSERT INTO billing.bundle_component (tenant_id,location_id,bundle_id,item_id,quantity) VALUES ($1,$2,$3,$4,$5)`,
  [...scope,item,part.item_id,part.quantity]);
}

async function insertCatalogFee(db: PoolClient, user: AuthUser, itemId: string, input: z.infer<typeof fee>) {
  const { rows: [row] } = await db.query(`
    INSERT INTO billing.fee (tenant_id,location_id,item_id,level,effective_on,unit_price_minor,minimum_minor,dispensing_minor,discount_bps,tax_bps)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [...scope, itemId, input.level, input.effective_on,
    input.unit_price_minor, input.minimum_minor, input.dispensing_minor, input.discount_bps, input.tax_bps]);
  await audit(db, user.id, 'catalog.fee_scheduled', row.id);
  return row;
}

@Controller('catalog')
export class CatalogController {
  @RequirePermission('catalog.read')
  @Get()
  async list() {
    return (await pool.query<CatalogItem>(`
      SELECT i.id,i.code,i.description,i.kind,i.category,i.unit,i.active,i.tax_category,i.barcode,i.purchase_unit,
        i.units_per_purchase,i.purchase_cost_minor,i.markup_bps,i.track_stock,COALESCE((
          SELECT jsonb_agg(jsonb_build_object('item_id',b.item_id,'quantity',b.quantity) ORDER BY p.code)
          FROM billing.bundle_component b JOIN billing.catalog_item p
            ON (p.tenant_id,p.location_id,p.id)=(b.tenant_id,b.location_id,b.item_id)
          WHERE (b.tenant_id,b.location_id,b.bundle_id)=(i.tenant_id,i.location_id,i.id)
        ),'[]') AS components,COALESCE((
        SELECT jsonb_agg(to_jsonb(f) - 'tenant_id' - 'location_id' - 'item_id' ORDER BY f.effective_on DESC, f.level)
        FROM billing.fee f WHERE (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
      ),'[]') AS fees FROM billing.catalog_item i WHERE i.tenant_id=$1 AND i.location_id=$2 ORDER BY i.code`, scope)).rows;
  }

  @RequirePermission('catalog.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(catalogItem.extend({ initial_fee: fee.optional() }), raw);
    validateDispenseUnit(input);
    if (input.track_stock && input.kind !== 'product') throw new BadRequestException('Only products can track stock.');
    return transaction(async db => {
      await lockStock(db);
      const { rows: [row] } = await db.query(`
        INSERT INTO billing.catalog_item (tenant_id,location_id,code,description,kind,category,unit,tax_category,
          barcode,purchase_unit,units_per_purchase,purchase_cost_minor,markup_bps,track_stock)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [...scope, input.code, input.description, input.kind, input.category, input.unit, input.tax_category ?? 'standard',
        input.barcode, input.purchase_unit, input.units_per_purchase ?? 1, input.purchase_cost_minor ?? 0, input.markup_bps, input.track_stock ?? false]);
      await setComponents(db, row.id, input.kind, input.components);
      await audit(db, user.id, 'catalog.created', row.id);
      if (input.initial_fee) await insertCatalogFee(db, user, row.id, input.initial_fee);
      return row;
    }).catch(error => duplicate(error, 'That catalog code already exists.'));
  }

  @RequirePermission('catalog.manage')
  @Put(':itemId')
  update(@CurrentUser() user: AuthUser, @Param('itemId') rawId: string, @Body() raw: unknown) {
    const itemId = parse(id, rawId);
    const input = parse(catalogItem.omit({ code: true }).extend({ active: z.boolean() }), raw);
    return transaction(async db => {
      await lockStock(db);
      const before = found((await db.query<CatalogItem>('SELECT * FROM billing.catalog_item WHERE (tenant_id,location_id,id)=($1,$2,$3)',
        [...scope,itemId])).rows[0], 'Catalog item');
      if (before.kind !== input.kind || before.unit !== input.unit) validateDispenseUnit(input);
      const track = input.track_stock ?? before.track_stock;
      if (track && input.kind !== 'product') throw new BadRequestException('Only products can track stock.');
      if (before.kind !== input.kind) {
        const used = await db.query(`SELECT 1 FROM billing.bundle_component WHERE (tenant_id,location_id)=($1,$2)
          AND (bundle_id=$3 OR item_id=$3)`, [...scope,itemId]);
        if (used.rowCount) throw new ConflictException('Remove bundle references before changing the item kind.');
      }
      if (before.track_stock && (!track || before.unit !== input.unit)) {
        const used = await db.query(`SELECT 1 FROM inventory.lot WHERE (tenant_id,catalog_location_id,item_id)=($1,$2,$3)
          UNION ALL SELECT 1 FROM inventory.purchase_order_line l JOIN inventory.purchase_order o
            ON (o.tenant_id,o.id)=(l.tenant_id,l.purchase_order_id)
          WHERE (l.tenant_id,l.catalog_location_id,l.item_id)=($1,$2,$3)
            AND o.status IN ('ordered','partially_received') LIMIT 1`,
          [...scope,itemId]);
        if (used.rowCount) throw new ConflictException('Retire the product instead of removing its stock tracking or changing its dispense unit.');
      }
      const row = found((await db.query(`
        UPDATE billing.catalog_item SET description=$4,kind=$5,category=$6,unit=$7,active=$8,tax_category=COALESCE($9,tax_category),
          barcode=$10,purchase_unit=$11,units_per_purchase=$12,purchase_cost_minor=$13,markup_bps=$14,track_stock=$15
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING id`,
      [...scope, itemId, input.description, input.kind, input.category, input.unit, input.active, input.tax_category,
        input.barcode === undefined ? before.barcode : input.barcode, input.purchase_unit === undefined ? before.purchase_unit : input.purchase_unit,
        input.units_per_purchase ?? before.units_per_purchase, input.purchase_cost_minor ?? before.purchase_cost_minor,
        input.markup_bps === undefined ? before.markup_bps : input.markup_bps, track])).rows[0], 'Catalog item');
      await setComponents(db, itemId, input.kind, input.components);
      await audit(db, user.id, input.active ? 'catalog.updated' : 'catalog.retired', itemId);
      return row;
    }).catch(error => duplicate(error, 'That catalog code already exists.'));
  }

  @RequirePermission('catalog.manage')
  @Post(':itemId/fees')
  addFee(@CurrentUser() user: AuthUser, @Param('itemId') rawId: string, @Body() raw: unknown) {
    const itemId = parse(id, rawId);
    const input = parse(fee, raw);
    return transaction(async db => {
      found((await db.query('SELECT id FROM billing.catalog_item WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
        [...scope, itemId])).rows[0], 'Catalog item');
      return insertCatalogFee(db, user, itemId, input);
    }).catch(error => duplicate(error, 'That item already has a fee for this level and date.'));
  }
}

async function estimates(db: PoolClient, appointmentId: string, today: string) {
  return (await db.query<Estimate>(`
    SELECT e.version,e.currency,e.expires_on::text,e.lines,e.tax_exempt,
      COALESCE(d.status,CASE WHEN e.expires_on < $4 THEN 'expired' ELSE 'draft' END) AS status,
      e.version <= a.transferred_estimate_version AS superseded_by_transfer,
      d.signer,d.decided_at,d.selected_optional,d.source AS decision_source
    FROM billing.estimate_revision e LEFT JOIN billing.estimate_decision d USING (tenant_id,location_id,appointment_id,version)
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(e.tenant_id,e.location_id,e.appointment_id)
    WHERE e.tenant_id=$1 AND e.location_id=$2 AND e.appointment_id=$3 ORDER BY e.version DESC`,
  [...scope, appointmentId, today])).rows;
}

export async function currentEstimate(db: PoolClient, appointmentId: string, today: string) {
  const [current] = await estimates(db, appointmentId, today);
  return current?.status === 'approved' && !current.superseded_by_transfer && current.expires_on >= today ? current : null;
}

async function decideEstimate(db: PoolClient, appointmentId: string, current: Estimate,
  input: z.infer<typeof decisionInput>, actor: string | null) {
  if (input.selected_optional.some(itemId => !current.lines.some(row => row.optional && row.item_id === itemId))
    || (input.status === 'approved' && !current.lines.some(row => !row.optional || input.selected_optional.includes(row.item_id)))) {
    throw new BadRequestException('Select valid optional items and approve at least one line.');
  }
  const source = actor ? 'clinic' : 'remote';
  await db.query(`INSERT INTO billing.estimate_decision
    (tenant_id,location_id,appointment_id,version,status,signer,signature,selected_optional,recorded_by,source)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...scope, appointmentId, current.version, input.status, input.signer,
    input.signature, input.status === 'approved' ? [...new Set(input.selected_optional)] : [], actor, source]);
  await audit(db, actor, 'estimate.' + input.status, appointmentId, { metadata: { version: current.version, source } });
}

function hashLink(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

async function remoteEstimate(db: PoolClient, token: string, lock = false) {
  if (!validMessageToken(token, 'estimate', null)) throw new NotFoundException('Estimate link is invalid or expired.');
  const tokenHash = hashLink(token);
  const { rows: [link] } = await db.query<{ appointment_id: string; version: number; expires_at: Date }>(`
    SELECT appointment_id,version,expires_at FROM billing.estimate_link
    WHERE (tenant_id,location_id,token_hash)=($1,$2,$3) AND expires_at>clock_timestamp() AND used_at IS NULL`, [...scope, tokenHash]);
  if (!link) throw new GoneException('Estimate link is no longer available.');
  const { today, patient, clinic, status } = await appointment(db, link.appointment_id, lock, true);
  const [estimate] = await estimates(db, link.appointment_id, today);
  if (!estimate || estimate.version !== link.version || estimate.status !== 'draft' || estimate.superseded_by_transfer ||
    link.expires_at.getTime() <= Date.now() || ['checked_out', 'cancelled', 'no_show'].includes(status)) {
    throw new GoneException('Estimate link is no longer available.');
  }
  return { ...link, estimate, patient, clinic, tokenHash };
}

function estimatePage(res: Response, body: string) {
  res.set({ 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'" })
    .type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Treatment estimate</title><style>body{background:#f6f7f3;color:#192b23;font:1rem/1.55 system-ui;margin:2rem auto;max-width:52rem;padding:0 1rem}
    main{background:white;padding:clamp(1rem,5vw,2rem);border-radius:1rem}table{width:100%;border-collapse:collapse}
    th,td{text-align:left;vertical-align:top;border-bottom:1px solid #ddd;padding:.5rem}label{display:block;margin:.5rem 0}
    input:not([type=checkbox]),button{font:inherit;padding:.4rem}button{cursor:pointer}</style><main>${body}</main></html>`);
}

@Controller('client-estimates')
export class ClientEstimateController {
  @Public()
  @Get(':token')
  async show(@Param('token') token: string, @Res() res: Response) {
    const { patient, clinic, estimate, expires_at } = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return remoteEstimate(db, token);
    });
    const money = (value: number) => new Intl.NumberFormat('en', { style: 'currency', currency: estimate.currency }).format(value / 100);
    const options = { taxExempt: estimate.tax_exempt };
    const lineAmount = (price: Price, qty: number) => {
      const value = amount(price, qty, options);
      return `${money(value.total_minor)}<br><small>Tax: ${money(value.tax_minor)} · Discount: ${money(value.discount_minor)}</small>`;
    };
    const total = (lines: Estimate['lines']) => range(lines, estimate.tax_exempt).map(money).join(' – ');
    return estimatePage(res, `<header>${escapeHtml(clinic)}</header><h1>Treatment estimate for ${escapeHtml(patient)}</h1>
      <p>Version ${estimate.version} · Estimate expires ${estimate.expires_on} · Link valid until ${escapeHtml(expires_at.toISOString())}</p>
      <form method="post" action="${estimateLinkPath}/${token}/decision">
      <table><thead><tr><th scope="col">Item</th><th scope="col">Quantity</th><th scope="col">Low</th><th scope="col">High</th></tr></thead>
      <tbody>${estimate.lines.map(row => `<tr><td>${escapeHtml(row.price.description)}${row.optional ?
        `<label><input type="checkbox" name="optional" value="${row.item_id}"> Include optional item</label>` : ''}
        </td><td>${row.low_quantity} – ${row.high_quantity}</td><td>${lineAmount(row.price, row.low_quantity)}</td>
        <td>${lineAmount(row.price, row.high_quantity)}</td></tr>`).join('')}</tbody></table>
      <p>Required items: <strong>${total(estimate.lines.filter(row => !row.optional))}</strong><br>
      Total including all optional items: <strong>${total(estimate.lines)}</strong></p>
      <label>Authorized signer <input name="signer" required maxlength="120" autocomplete="name"></label>
      <label>Typed signature <input name="signature" required maxlength="120"></label>
      <label><input type="checkbox" name="authorized" value="true" required> I am authorized to make this decision and intend my typed name to be my signature.</label>
      <button name="status" value="approved">Approve estimate</button> <button name="status" value="declined">Decline estimate</button>
      </form>`);
  }

  @Public()
  @Post(':token/decision')
  async decide(@Param('token') token: string, @Body() raw: unknown, @Res() res: Response) {
    const form = parse(z.record(z.string(), z.unknown()), raw);
    const optional = form.optional === undefined ? [] : Array.isArray(form.optional) ? form.optional : [form.optional];
    const input = parse(decisionInput, { ...form, authorized: form.authorized === 'true' || form.authorized === true,
      selected_optional: form.selected_optional ?? optional });
    await transaction(async db => {
      const { appointment_id, estimate, tokenHash } = await remoteEstimate(db, token, true);
      const { rowCount } = await db.query(`UPDATE billing.estimate_link SET used_at=clock_timestamp()
        WHERE (tenant_id,location_id,token_hash)=($1,$2,$3) AND used_at IS NULL AND expires_at>clock_timestamp()`, [...scope, tokenHash]);
      if (!rowCount) throw new GoneException('Estimate link is no longer available.');
      await decideEstimate(db, appointment_id, estimate, input, null);
    });
    return estimatePage(res, `<h1>Estimate ${input.status}</h1><p>Your decision has been recorded. You can close this page.</p>`);
  }
}

export async function charges(db: PoolClient, appointmentId: string) {
  return (await db.query<Charge>(`
    SELECT c.id,c.item_id,c.quantity,c.price,c.estimate_version,c.estimate_bundle_id,c.provider_id,s.name AS provider_name FROM billing.charge c
    LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(c.tenant_id,c.location_id,c.provider_id)
    WHERE (c.tenant_id,c.location_id,c.appointment_id)=($1,$2,$3) AND c.excluded_at IS NULL ORDER BY c.id`, [...scope, appointmentId])).rows;
}

export async function insertCharge(db: PoolClient, appointmentId: string, itemId: string, qty: number, price: Price,
  estimateVersion: number | null, source: string | null, actor: string, today: string, providerId: string | null,
  vaccinationId?: string | null, estimateBundleId?: string) {
  if (price.components?.some(part => part.quantity * qty > 999)) {
    throw new BadRequestException('Each expanded bundle line can contain at most 999 units.');
  }
  const row = (await db.query<Charge>(`
    INSERT INTO billing.charge (tenant_id,location_id,appointment_id,item_id,quantity,price,estimate_version,source_action,provider_id,estimate_bundle_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    RETURNING id,item_id,quantity,price,estimate_version,provider_id`,
  [...scope, appointmentId, itemId, qty, price, estimateVersion, source?.toLowerCase() ?? null, providerId, estimateBundleId ?? null])).rows[0];
  if (price.components?.length) {
    for (const part of price.components) await consumeChargeStock(db, appointmentId, part.item_id, part.quantity * qty, today, actor, row.id, vaccinationId);
  } else await consumeChargeStock(db, appointmentId, itemId, qty, today, actor, row.id, vaccinationId);
  return row;
}

export async function validateInpatientTreatmentPrice(db: PoolClient, appointmentId: string, itemId: string) {
  const { today } = await appointment(db, appointmentId);
  await pricing(db, itemId, 'standard', today);
}

export async function chargeInpatientTreatment(db: PoolClient, appointmentId: string, itemId: string,
  qty: number, source: string, actor: string) {
  const { today, has_visit, provider_id } = await appointment(db, appointmentId, true);
  if (!has_visit) throw new ConflictException('Check the patient in before recording completed work.');
  await lockStock(db);
  const price = await pricing(db, itemId, 'standard', today);
  const row = await insertCharge(db, appointmentId, itemId, qty, price, null, source, actor, today, provider_id);
  await audit(db, actor, 'charge.completed', row.id);
  return row;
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
      await lockStock(db);
      const [previous] = await estimates(db, appointmentId, today);
      if ((previous?.version ?? 0) !== input.version) throw new ConflictException('Open the latest estimate before revising it.');
      if (input.expires_on < today) throw new BadRequestException('Expiry must be today or later.');
      const lines = [];
      for (const line of input.lines) lines.push({ ...line, price: await pricing(db, line.item_id, input.level, today) });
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
      if (current?.version === input.version && current.superseded_by_transfer) {
        throw new ConflictException('Create a new estimate for the current owner and pet before recording a decision.');
      }
      if (current?.version !== input.version || current.status !== 'draft') {
        throw new ConflictException('Only the current, unexpired draft can be approved or declined.');
      }
      await decideEstimate(db, appointmentId, current, input, user.id);
      return (await estimates(db, appointmentId, today))[0];
    });
  }

  @RequirePermission('estimate.write', 'estimate.decide')
  @Post('estimates/share')
  share(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(z.object({ version }), raw);
    const link = appointmentMessageLinks();
    if (!link) throw new ServiceUnavailableException('Remote estimate sharing is not configured for this clinic.');
    return transaction(async db => {
      const { today } = await appointment(db, appointmentId, true);
      const [current] = await estimates(db, appointmentId, today);
      if (current?.version !== input.version || current.status !== 'draft' || current.superseded_by_transfer) {
        throw new ConflictException('Share only the current, unexpired draft.');
      }
      const { rows: [{ expires_at }] } = await db.query<{ expires_at: Date }>(`
        SELECT date_trunc('second',LEAST(now()+interval '7 days',(($3::date+1)::timestamp AT TIME ZONE time_zone))) AS expires_at
        FROM identity.location WHERE (tenant_id,id)=($1,$2)`, [...scope, current.expires_on]);
      const url = link('estimate', randomUUID(), expires_at.getTime(), null);
      await db.query(`INSERT INTO billing.estimate_link (tenant_id,location_id,appointment_id,version,token_hash,expires_at,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...scope, appointmentId, current.version, hashLink(url.slice(url.lastIndexOf('/') + 1)), expires_at, user.id]);
      await audit(db, user.id, 'estimate.shared', appointmentId, { metadata: { version: current.version } });
      return { url, expires_at };
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write')
  @Get('charges')
  listCharges(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const { today, tax_exempt } = await appointment(db, appointmentId);
      return { charges: await charges(db, appointmentId),
        orders: await listClinicalOrders(db, appointmentId, { includeNotes: user.permissions.includes('clinical.read') }),
        providers: await billingProviders(db),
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
      const { today, has_visit, provider_id } = await appointment(db, appointmentId, true);
      if (!has_visit) throw new ConflictException('Check the patient in before recording completed work.');
      await validateLineProvider(db, input.provider_id);
      if (input.source_action) {
        const existing = (await db.query<Charge>(`
          SELECT id,item_id,quantity,price,estimate_version,provider_id FROM billing.charge
          WHERE tenant_id=$1 AND location_id=$2 AND appointment_id=$3 AND source_action=$4 AND excluded_at IS NULL`,
        [...scope, appointmentId, input.source_action])).rows[0];
        if (existing) {
          if (existing.item_id !== input.item_id || existing.quantity !== input.quantity) {
            throw new ConflictException('That source action already has a different charge.');
          }
          return existing;
        }
      }
      await lockStock(db);
      const price = await pricing(db, input.item_id, input.level, today);
      if (input.override) {
        if (price.components?.length) throw new BadRequestException('Price overrides apply to individual items, not bundles.');
        price.catalog_unit_price_minor = price.unit_price_minor;
        price.unit_price_minor = input.override.unit_price_minor;
        price.override_reason = input.override.reason;
      }
      const row = await insertCharge(db, appointmentId, input.item_id, input.quantity, price, null, input.source_action ?? null,
        user.id, today, input.provider_id ?? provider_id);
      await audit(db, user.id, input.override ? 'charge.price_overridden' : 'charge.completed', row.id);
      return row;
    });
  }

  @RequireAnyPermission('billing.read', 'billing.write', 'charges.write')
  @Get('missed-charges')
  listMissedCharges(@Param('appointmentId') rawId: string) {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const { status } = await appointment(db, appointmentId);
      return status === 'checked_out' ? [] : missedCharges(db, appointmentId);
    });
  }

  @RequirePermission('charges.write')
  @Patch('charges/:chargeId')
  changeProvider(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Param('chargeId') rawCharge: string,
    @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const chargeId = parse(id, rawCharge);
    const input = parse(z.object({ provider_id: id.nullable() }), raw);
    return transaction(async db => {
      const { provider_id } = await appointment(db, appointmentId, true);
      await validateLineProvider(db, input.provider_id);
      const row = (await db.query<Charge>(`
        UPDATE billing.charge SET provider_id=$5
        WHERE (tenant_id,location_id,appointment_id,id)=($1,$2,$3,$4) AND excluded_at IS NULL
        RETURNING id,item_id,quantity,price,estimate_version,provider_id`,
      [...scope, appointmentId, chargeId, input.provider_id ?? provider_id])).rows[0];
      if (!row) throw new ConflictException('This charge is no longer included.');
      const { rows: linked } = await db.query<{ id: string }>(`
        UPDATE clinical.clinical_order SET provider_id=$5 WHERE (tenant_id,location_id,appointment_id,charge_id)=($1,$2,$3,$4)
        RETURNING id`, [...scope, appointmentId, chargeId, input.provider_id]);
      for (const order of linked) await audit(db, user.id, 'clinical_order.updated', order.id);
      await audit(db, user.id, 'charge.provider_changed', chargeId, { metadata: { provider_id: row.provider_id } });
      return row;
    });
  }

  @RequirePermission('charges.write')
  @Post('charges/convert')
  convert(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown) {
    const appointmentId = parse(id, rawId);
    const input = parse(conversion, raw);
    return transaction(async db => {
      const { today, has_visit, provider_id } = await appointment(db, appointmentId, true);
      if (!has_visit) throw new ConflictException('Check the patient in before recording completed work.');
      const approved = await currentEstimate(db, appointmentId, today);
      if (!approved || approved.version !== input.version) throw new ConflictException('Only the current approved estimate can be converted.');
      const included = estimateLines(approved);
      const existing = await charges(db, appointmentId);
      await lockStock(db);
      for (const line of input.lines) {
        const estimate = included.find(row => row.item_id === line.item_id);
        if (!estimate) throw new BadRequestException('Convert only approved lines.');
        const parts = estimate.price.components;
        if (parts?.length) {
          const remaining = existing.filter(row => row.estimate_version === approved.version && row.estimate_bundle_id === line.item_id);
          if (remaining.some(row => row.quantity !== line.quantity * (parts.find(part => part.item_id === row.item_id)?.quantity ?? 0))) {
            throw new ConflictException('Exclude the remaining bundle components before recording a different quantity.');
          }
          if (estimateLineCharged(estimate, approved.version, existing)) continue;
          for (const part of parts) {
            const qty = part.quantity * line.quantity;
            if (qty > 999) throw new BadRequestException('Each expanded bundle line can contain at most 999 units.');
            if (remaining.some(row => row.item_id === part.item_id)) continue;
            const row = await insertCharge(db, appointmentId, part.item_id, qty, part.price, approved.version, null,
              user.id, today, provider_id, undefined, line.item_id);
            await audit(db, user.id, 'charge.estimate_converted', row.id);
          }
        } else if (!estimateLineCharged(estimate, approved.version, existing)) {
          const row = await insertCharge(db, appointmentId, line.item_id, line.quantity, estimate.price, approved.version, null, user.id, today, provider_id);
          await audit(db, user.id, 'charge.estimate_converted', row.id);
        }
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
      await reverseChargeStock(db, chargeId, user.id, reason);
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
      UNION ALL SELECT CASE kind WHEN 'payment' THEN 'payments' ELSE 'refunds' END,method,amount_minor,recorded_at
        FROM billing.wellness_transaction WHERE tenant_id=$1 AND location_id=$2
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
