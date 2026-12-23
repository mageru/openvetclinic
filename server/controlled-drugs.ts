import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { amountText, drugDisplay, quantityUnits, strengthUnits } from '../shared/medication.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { decimal, positiveAmount } from './prescriptions.js';
import { csvCell } from './reporting.js';
import { date, found, id, parse, required } from './validation.js';

const bottleSchema = z.object({
  bottle_code: required(60), drug: required(100), strength: positiveAmount, strength_unit: z.enum(strengthUnits),
  schedule: z.enum(['II', 'III', 'IV', 'V']), lot: required(80), unit: z.enum(quantityUnits),
  opening_quantity: positiveAmount, received_on: date, supplier_name: required(120), supplier_address: required(250),
  supplier_registration: required(40), receipt_reference: required(100), registrant_name: required(120),
  registrant_address: required(250), registrant_number: required(40),
});
const entrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('dispense'), amount: positiveAmount, prescription_id: id, client_address: required(250), reference: required(250) }),
  z.object({ kind: z.literal('waste'), amount: positiveAmount, reference: required(250) }),
  z.object({ kind: z.literal('count'), amount: decimal, reference: required(250) }),
]);

async function getBottle(db: PoolClient, bottleId: string, lock = false) {
  return found((await db.query(`
    SELECT *,received_on::text FROM clinical.controlled_bottle WHERE (tenant_id,location_id,id)=($1,$2,$3)`
    + (lock ? ' FOR UPDATE' : ''), [...scope, bottleId])).rows[0], 'Controlled drug bottle');
}

async function entries(db: PoolClient, bottleId: string, includeCancelled = false) {
  return (await db.query(`SELECT e.*,(e.kind='count' AND e.amount<>e.balance_before) AS discrepancy
    FROM clinical.controlled_entry e WHERE (tenant_id,location_id,bottle_id)=($1,$2,$3)
      AND ($4 OR cancelled_at IS NULL) ORDER BY created_at DESC,id`, [...scope, bottleId, includeCancelled])).rows;
}

const matchingRx = `(r.tenant_id,r.location_id)=(b.tenant_id,b.location_id)
  AND lower(r.drug)=lower(b.drug) AND r.strength=b.strength AND r.strength_unit=b.strength_unit`;

@Controller('controlled-drugs')
export class ControlledDrugsController {
  @RequirePermission('controlled.read')
  @Get()
  list() {
    return transaction(async db => (await db.query(`
      SELECT b.id,b.drug,b.strength,b.strength_unit,b.bottle_code,b.schedule,b.lot,b.unit,
        COALESCE(last.balance_after,b.opening_quantity) AS balance,
        COALESCE(physical.amount<>physical.balance_before,false) AS discrepancy,
        EXISTS (SELECT 1 FROM clinical.controlled_entry e WHERE (e.tenant_id,e.location_id,e.bottle_id)=(b.tenant_id,b.location_id,b.id)
          AND e.witnessed_at IS NULL AND e.cancelled_at IS NULL) AS pending
      FROM clinical.controlled_bottle b
      LEFT JOIN LATERAL (
        SELECT e.balance_after FROM clinical.controlled_entry e
        WHERE (e.tenant_id,e.location_id,e.bottle_id)=(b.tenant_id,b.location_id,b.id) AND e.witnessed_at IS NOT NULL
        ORDER BY e.witnessed_at DESC,e.id DESC LIMIT 1
      ) last ON true
      LEFT JOIN LATERAL (
        SELECT e.amount,e.balance_before FROM clinical.controlled_entry e
        WHERE (e.tenant_id,e.location_id,e.bottle_id)=(b.tenant_id,b.location_id,b.id) AND e.witnessed_at IS NOT NULL AND e.kind='count'
        ORDER BY e.witnessed_at DESC,e.id DESC LIMIT 1
      ) physical ON true
      WHERE (b.tenant_id,b.location_id)=($1,$2) ORDER BY b.bottle_code`, scope)).rows);
  }

  @RequirePermission('controlled.read', 'controlled.record', 'clinical.sign')
  @Post()
  register(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const b = parse(bottleSchema, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`
        INSERT INTO clinical.controlled_bottle (tenant_id,location_id,bottle_code,drug,strength,strength_unit,schedule,lot,unit,
          opening_quantity,received_on,supplier_name,supplier_address,supplier_registration,receipt_reference,registrant_name,
          registrant_address,registrant_number,recorded_by,recorded_by_name)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20
        FROM identity.location l WHERE (l.tenant_id,l.id)=($1,$2) AND $11::date<=(now() AT TIME ZONE l.time_zone)::date
        ON CONFLICT (tenant_id,location_id,bottle_code) DO NOTHING RETURNING id`,
      [...scope, b.bottle_code.toUpperCase(), drugDisplay(b.drug), b.strength, b.strength_unit, b.schedule, b.lot,
        b.unit, b.opening_quantity, b.received_on, b.supplier_name, b.supplier_address, b.supplier_registration,
        b.receipt_reference, b.registrant_name, b.registrant_address, b.registrant_number, user.id, user.name]);
      if (!row) throw new ConflictException('Use a unique bottle identifier and a receipt date no later than today.');
      await audit(db, user.id, 'controlled.bottle_registered', row.id);
      return row;
    });
  }

  @RequirePermission('controlled.read')
  @Get(':bottleId/entries')
  history(@CurrentUser() user: AuthUser, @Param('bottleId') rawId: string) {
    const bottleId = parse(id, rawId);
    return transaction(async db => {
      await getBottle(db, bottleId);
      const rows = await entries(db, bottleId);
      await audit(db, user.id, 'controlled.ledger_viewed', bottleId);
      return rows;
    });
  }

  @RequirePermission('controlled.read', 'controlled.record', 'clinical.read')
  @Get(':bottleId/prescriptions')
  eligiblePrescriptions(@Param('bottleId') rawId: string) {
    const bottleId = parse(id, rawId);
    return transaction(async db => (await db.query(`
      SELECT r.id,p.name AS patient,c.name AS client,r.created_at FROM clinical.controlled_bottle b
      JOIN clinical.prescription r ON ${matchingRx}
      JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
      WHERE (b.tenant_id,b.location_id,b.id)=($1,$2,$3)
      ORDER BY r.created_at DESC,r.id`, [...scope, bottleId])).rows);
  }

  @RequirePermission('controlled.read', 'controlled.record')
  @Post(':bottleId/entries')
  request(@CurrentUser() user: AuthUser, @Param('bottleId') rawId: string, @Body() raw: unknown) {
    const bottleId = parse(id, rawId);
    const input = parse(entrySchema, raw);
    if (input.kind === 'dispense' && !user.permissions.includes('clinical.read')) {
      throw new ForbiddenException('You do not have permission to read a prescription for dispensing.');
    }
    return transaction(async db => {
      const b = await getBottle(db, bottleId, true);
      const rx = input.kind === 'dispense' ? found((await db.query(`
        SELECT r.id,r.quantity,r.quantity_unit,r.refills,p.id AS patient_id,p.name AS patient,c.name AS client FROM clinical.controlled_bottle b
        JOIN clinical.prescription r ON ${matchingRx}
        JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        WHERE (b.tenant_id,b.location_id,b.id,r.id)=($1,$2,$3,$4) FOR UPDATE OF r`, [...scope, bottleId, input.prescription_id])).rows[0],
      'Prescription matching this bottle drug and strength') : undefined;
      if (rx && (rx.quantity_unit !== b.unit || (b.schedule === 'II' && rx.refills !== 0))) {
        throw new BadRequestException('The prescription must use the bottle inventory unit. Schedule II prescriptions cannot authorize refills.');
      }
      if (rx) {
        const { rows: [check] } = await db.query(`
          SELECT COALESCE(sum(amount),0)+$4::numeric <= $5::numeric * ($6::int+1) AS allowed
          FROM clinical.controlled_entry WHERE (tenant_id,location_id,prescription_id)=($1,$2,$3) AND cancelled_at IS NULL`,
        [...scope, rx.id, input.amount, rx.quantity, rx.refills]);
        if (!check.allowed) throw new BadRequestException('This dispense would exceed the prescription quantity and authorized refills.');
      }
      const { rows: [latest] } = await db.query(`
        SELECT balance_after FROM clinical.controlled_entry WHERE (tenant_id,location_id,bottle_id)=($1,$2,$3)
          AND witnessed_at IS NOT NULL ORDER BY witnessed_at DESC,id DESC LIMIT 1`, [...scope, bottleId]);
      const balance = latest?.balance_after ?? b.opening_quantity;
      if (input.kind !== 'count' && Number(input.amount) > Number(balance)) {
        throw new BadRequestException('Amount exceeds the available bottle balance.');
      }
      const { rows: [row] } = await db.query(`
        INSERT INTO clinical.controlled_entry (tenant_id,location_id,bottle_id,kind,amount,balance_before,balance_after,
          patient_id,prescription_id,patient_name,client_name,client_address,reference,actor_id,actor_name)
        VALUES ($1,$2,$3,$4,$5,$6,$6::numeric-CASE WHEN $4='count' THEN 0 ELSE $5::numeric END,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (tenant_id,location_id,bottle_id) WHERE witnessed_at IS NULL AND cancelled_at IS NULL DO NOTHING RETURNING id`,
      [...scope, bottleId, input.kind, input.amount, balance, rx?.patient_id ?? null, rx?.id ?? null,
        rx?.patient ?? null, rx?.client ?? null, input.kind === 'dispense' ? input.client_address : null,
        input.reference, user.id, user.name]);
      if (!row) throw new ConflictException('Resolve the pending entry before recording another movement or count.');
      await audit(db, user.id, 'controlled.entry_requested', row.id, { metadata: { bottle_id: bottleId, kind: input.kind } });
      return row;
    });
  }

  @RequirePermission('controlled.read', 'controlled.record')
  @Post(':bottleId/entries/:entryId/:action')
  attest(@CurrentUser() user: AuthUser, @Param('bottleId') rawBottle: string, @Param('entryId') rawEntry: string,
    @Param('action') rawAction: string) {
    const bottleId = parse(id, rawBottle);
    const entryId = parse(id, rawEntry);
    const action = parse(z.enum(['witness', 'cancel']), rawAction);
    return transaction(async db => {
      await getBottle(db, bottleId, true);
      const args = [...scope, bottleId, entryId];
      const row = found((await db.query(`
        SELECT actor_id,witnessed_at,cancelled_at,kind,amount<>balance_before AS discrepancy
        FROM clinical.controlled_entry WHERE (tenant_id,location_id,bottle_id,id)=($1,$2,$3,$4)`, args)).rows[0], 'Ledger entry');
      if (row.witnessed_at || row.cancelled_at) throw new ConflictException('The ledger entry is no longer pending.');
      if (action === 'witness' && row.actor_id === user.id) throw new ForbiddenException('A different staff member must witness this entry.');
      if (action === 'cancel' && row.actor_id !== user.id && !user.permissions.includes('clinical.sign')) {
        throw new ForbiddenException('Only the recorder or a clinician with signing permission can cancel this entry.');
      }
      if (action === 'witness') {
        await db.query(`UPDATE clinical.controlled_entry SET witness_id=$5,witness_name=$6,witnessed_at=clock_timestamp()
          WHERE (tenant_id,location_id,bottle_id,id)=($1,$2,$3,$4)`, [...args, user.id, user.name]);
        if (row.kind === 'count' && row.discrepancy) {
          await audit(db, user.id, 'controlled.discrepancy_detected', entryId, { metadata: { bottle_id: bottleId } });
        }
      } else {
        await db.query(`UPDATE clinical.controlled_entry SET cancelled_at=clock_timestamp()
          WHERE (tenant_id,location_id,bottle_id,id)=($1,$2,$3,$4)`, args);
      }
      await audit(db, user.id, action === 'witness' ? 'controlled.entry_witnessed' : 'controlled.entry_cancelled',
        entryId, { metadata: { bottle_id: bottleId, kind: row.kind } });
      return { id: entryId };
    });
  }

  @RequirePermission('controlled.read', 'reports.export')
  @Get(':bottleId/report.csv')
  async report(@CurrentUser() user: AuthUser, @Param('bottleId') rawId: string, @Res() res: Response) {
    const bottleId = parse(id, rawId);
    const rows = await transaction(async db => {
      const b = await getBottle(db, bottleId);
      const ledger = await entries(db, bottleId, true);
      const headers = ['Bottle ID', 'Drug', 'Strength', 'Schedule', 'Lot', 'Registrant', 'Registrant address', 'Registrant DEA number',
        'Activity', 'Status', 'Recorded at (UTC)', 'Quantity', 'Inventory unit', 'Balance before', 'Balance after', 'Physical discrepancy',
        'Patient', 'Client', 'Client address', 'Prescription ID', 'Reference / reason', 'Recorder', 'Witness', 'Witnessed at (UTC)',
        'Cancelled at (UTC)', 'Supplier', 'Supplier address', 'Supplier DEA number'];
      const prefix = [b.bottle_code, b.drug, amountText(b.strength, b.strength_unit), b.schedule, b.lot, b.registrant_name,
        b.registrant_address, b.registrant_number];
      const quantity = (value: string) => amountText(value, b.unit);
      const receipt = [...prefix, 'Receipt', 'Received', b.received_on, quantity(b.opening_quantity), b.unit, quantity('0'),
        quantity(b.opening_quantity), null, null, null, null, null, b.receipt_reference, b.recorded_by_name,
        null, null, null, b.supplier_name, b.supplier_address, b.supplier_registration];
      const lines = ledger.reverse().map(e => [...prefix, e.kind, e.witnessed_at ? 'Witnessed' : e.cancelled_at ? 'Cancelled' : 'Pending',
        e.created_at.toISOString(), quantity(e.amount), b.unit, quantity(e.balance_before),
        e.witnessed_at ? quantity(e.balance_after) : null, e.witnessed_at && e.discrepancy ? 'Yes' : '',
        e.patient_name, e.client_name, e.client_address, e.prescription_id, e.reference, e.actor_name, e.witness_name,
        e.witnessed_at?.toISOString(), e.cancelled_at?.toISOString(), null, null, null]);
      await audit(db, user.id, 'controlled.report_exported', bottleId);
      return [headers, receipt, ...lines];
    });
    res.attachment('controlled-drug-bottle-report.csv').type('text/csv; charset=utf-8')
      .send(rows.map(row => row.map(value => csvCell(value ?? null)).join(',')).join('\r\n') + '\r\n');
  }
}
