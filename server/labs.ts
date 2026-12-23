import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { computeLabFlag, followupChannels, labDestinations, labFlags, type LabFlag } from '../shared/labs.js';
import { auditPermissionDenied, CurrentUser, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { deliveryChannel, ownerBlock, ownerDeliveryEligibility, recordCommunication } from './communications.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { clinicalEmailProvider, clinicalSmsProvider, reminderProviders } from './reminder-providers.js';
import type { DeliveryMessage } from './reminder-worker.js';
import { found, id, parse, required, text } from './validation.js';

const links = { appointment_id: id.nullish(), visit_id: id.nullish() };
const orderInput = z.object({
  ...links, assigned_doctor_id: id, destination_type: z.enum(labDestinations),
  provider_name: required(120), panel_code: required(40).transform(s => s.toUpperCase()), panel_name: required(120),
  accession_number: text(100).default(''), specimen: text(120).default(''), notes: text(4000).default(''),
});
const decimal = z.union([z.number(), z.string().trim().regex(/^-?(?:\d{1,10}(?:\.\d{1,4})?|\.\d{1,4})$/).transform(Number)])
  .refine(n => Math.abs(n) < 1e10 && /^-?\d+(?:\.\d{1,4})?$/.test(String(n)), 'Enter a number with up to four decimal places.');
const resultInput = z.object({
  analyte_code: required(40).transform(s => s.toUpperCase()), analyte_name: required(120),
  value_numeric: decimal.nullish().transform(n => n ?? null), value_text: text(200).default(''),
  unit: text(40).default(''), ref_low: decimal.nullish().transform(n => n ?? null),
  ref_high: decimal.nullish().transform(n => n ?? null), ref_text: text(200).default(''),
  flag: z.enum(Object.keys(labFlags) as LabFlag[]).optional(), observed_at: z.iso.datetime({ offset: true }).optional(),
}).refine(r => r.value_numeric !== null || r.value_text, { message: 'Enter a numeric or text value for every result.' })
  .refine(r => r.ref_low === null || r.ref_high === null || r.ref_low <= r.ref_high,
    { message: 'The lower reference limit must not exceed the upper limit.' });
const statusInput = z.object({ status: z.enum(['collected', 'in_progress', 'cancelled']) });
const transitions = { ordered: ['collected', 'in_progress', 'cancelled'], collected: ['in_progress', 'cancelled'], in_progress: ['cancelled'] };
const queueInput = z.object({
  scope: z.enum(['mine', 'all']).default('mine'), status: z.enum(['pending_review', 'needs_followup', 'all']).default('pending_review'),
  abnormal_only: z.enum(['true', 'false']).default('false'),
});

function providerConfigured(provider: typeof clinicalEmailProvider | typeof clinicalSmsProvider) {
  try { return Boolean(provider(process.env)); }
  catch { return false; }
}

export async function labPatient(db: PoolClient, patientId: string) {
  return found((await db.query('SELECT id FROM registry.patient WHERE tenant_id=$1 AND id=$2', [tenant, patientId])).rows[0], 'Patient');
}

export async function clinicalLinks(db: PoolClient, patientId: string, appointmentId?: string | null, visitId?: string | null) {
  if (visitId) {
    const visit = found((await db.query<{ appointment_id: string }>(`SELECT appointment_id FROM clinical.visit
      WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4`, [...scope, patientId, visitId])).rows[0], 'Patient visit');
    if (appointmentId && appointmentId !== visit.appointment_id) throw new BadRequestException('The visit does not belong to this appointment.');
    return [visit.appointment_id, visitId] as const;
  }
  if (!appointmentId) return [null, null] as const;
  const appointment = found((await db.query<{ visit_id: string | null }>(`SELECT v.id AS visit_id FROM scheduling.appointment a
    LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
    WHERE a.tenant_id=$1 AND a.location_id=$2 AND a.patient_id=$3 AND a.id=$4`, [...scope, patientId, appointmentId])).rows[0], 'Patient appointment');
  return [appointmentId, appointment.visit_id] as const;
}

type LabResult = {
  order_id: string; analyte_code: string; analyte_name: string; unit: string; ref_low: number | null; ref_high: number | null;
  observed_at: string; value_numeric: number | null; value_text: string; flag: LabFlag;
};
type LabOrderRow = { id: string; results: LabResult[] };
async function orders(db: PoolClient, filter: string, args: unknown[], limit = '') {
  const { rows } = await db.query<LabOrderRow>(`SELECT o.*, a.name AS ordered_by_name, d.name AS assigned_doctor_name,
    rv.name AS reviewed_by_name, n.name AS client_notified_by_name,
    p.name AS patient_name, p.species, p.deceased AS patient_deceased,
    c.name AS client_name, c.id AS client_id, c.phone AS client_phone, c.email AS client_email, ${ownerDeliveryEligibility},
    r.results, r.result_count, r.abnormal_count, r.critical_count
    FROM clinical.lab_order o
    JOIN identity.staff a ON (a.tenant_id,a.location_id,a.id)=(o.tenant_id,o.location_id,o.ordered_by)
    JOIN identity.staff d ON (d.tenant_id,d.location_id,d.id)=(o.tenant_id,o.location_id,o.assigned_doctor_id)
    LEFT JOIN identity.staff rv ON (rv.tenant_id,rv.location_id,rv.id)=(o.tenant_id,o.location_id,o.reviewed_by)
    LEFT JOIN identity.staff n ON (n.tenant_id,n.location_id,n.id)=(o.tenant_id,o.location_id,o.client_notified_by)
    JOIN registry.patient p ON (p.tenant_id,p.id)=(o.tenant_id,o.patient_id)
    JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(x ORDER BY x.observed_at,x.id),'[]') AS results,
        count(*)::int AS result_count, (count(*) FILTER (WHERE x.flag<>'normal'))::int AS abnormal_count,
        (count(*) FILTER (WHERE x.flag IN ('critical_low','critical_high')))::int AS critical_count
      FROM (SELECT id,order_id,analyte_code,analyte_name,value_numeric,value_text,unit,ref_low,ref_high,ref_text,
        flag,observed_at,recorded_by FROM clinical.lab_result
        WHERE (tenant_id,location_id,order_id)=(o.tenant_id,o.location_id,o.id)) x
    ) r
    WHERE o.tenant_id=$1 AND o.location_id=$2 AND ${filter}
    ORDER BY ${limit
      ? 'o.resulted_at DESC NULLS LAST,o.ordered_at DESC,o.id DESC'
      : 'COALESCE(o.resulted_at,o.ordered_at) DESC,o.id'} ${limit}`, args);
  return rows;
}

export function recentLabOrders(db: PoolClient, patientId: string) {
  return orders(db, 'o.patient_id=$3', [...scope, patientId], 'LIMIT 3');
}

function numericTrends(rows: LabOrderRow[]) {
  type Point = Pick<LabResult, 'order_id' | 'observed_at' | 'value_numeric' | 'value_text' | 'flag' | 'ref_low' | 'ref_high'>;
  const series = new Map<string, Pick<LabResult, 'analyte_code' | 'analyte_name' | 'unit' | 'ref_low' | 'ref_high'> & { points: Point[] }>();
  const numeric = rows.flatMap(row => row.results).filter(r => r.value_numeric !== null)
    .sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));
  for (const r of numeric) {
    const { analyte_code, analyte_name, unit, ref_low, ref_high, order_id, observed_at, value_numeric, value_text, flag } = r;
    const key = JSON.stringify([analyte_code, unit]);
    const points = series.get(key)?.points ?? [];
    points.push({ order_id, observed_at, value_numeric, value_text, flag, ref_low, ref_high });
    series.set(key, { analyte_code, analyte_name, unit, ref_low, ref_high, points });
  }
  return [...series.values()].sort((a, b) => a.analyte_name.localeCompare(b.analyte_name));
}

async function lockOrder(db: PoolClient, orderId: string, patientId: string | null = null) {
  return found((await db.query<{ status: string }>(`SELECT status FROM clinical.lab_order
    WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND ($4::uuid IS NULL OR patient_id=$4) FOR UPDATE`,
  [...scope, orderId, patientId])).rows[0], 'Lab order');
}

async function recordLabFollowup(db: PoolClient, orderId: string, staffId: string, channel: string, summary: string,
  communicationId: string | null = null) {
  const { rows: [row] } = await db.query(`UPDATE clinical.lab_order
    SET client_notified_by=$4,client_notified_at=now(),client_notification_channel=$5,
      client_notification_summary=$6,updated_at=now()
    WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING *`, [...scope, orderId, staffId, channel, summary]);
  await db.query(`INSERT INTO clinical.lab_followup (tenant_id,location_id,order_id,staff_id,channel,summary,logged_at,communication_id)
    VALUES ($1,$2,$3,$4,$5,$6,now(),$7)`, [...scope, orderId, staffId, channel, summary, communicationId]);
  await audit(db, staffId, communicationId ? 'lab.client_followup.sent' : 'lab.client_followup.logged', orderId, {
    subjectType: 'lab_order', metadata: { channel, ...(communicationId ? { communication_id: communicationId } : {}) },
  });
  return row;
}

type LabFollowupContact = Pick<DeliveryMessage, 'clinic' | 'logo' | 'primary' | 'sidebar' | 'accent'> & {
  patient_id: string; client_id: string; appointment_id: string | null; visit_id: string | null; panel_name: string;
  deceased: boolean; email: string; phone: string; email_allowed: boolean; sms_allowed: boolean;
};

@Controller()
export class LabsController {
  @RequirePermission('clinical.read')
  @Get('labs/doctors')
  async doctors() {
    return (await pool.query(`SELECT id,name FROM identity.staff
      WHERE tenant_id=$1 AND location_id=$2 AND active AND role IN ('veterinarian','admin') ORDER BY name,id`, scope)).rows;
  }

  @RequirePermission('clinical.read')
  @Get('patients/:patientId/labs')
  async patient(@CurrentUser() user: AuthUser, @Param('patientId') raw: string) {
    const patientId = parse(id, raw);
    return transaction(async db => {
      await labPatient(db, patientId);
      const rows = await orders(db, 'o.patient_id=$3', [...scope, patientId]);
      await audit(db, user.id, 'lab.orders.viewed', patientId);
      return { orders: rows, trends: numericTrends(rows) };
    });
  }

  @RequirePermission('clinical.write')
  @Post('patients/:patientId/labs/orders')
  async create(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const o = parse(orderInput, raw);
    return transaction(async db => {
      await labPatient(db, patientId);
      const [appointmentId, visitId] = await clinicalLinks(db, patientId, o.appointment_id, o.visit_id);
      found((await db.query(`SELECT id FROM identity.staff
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND active AND role IN ('veterinarian','admin')`,
      [...scope, o.assigned_doctor_id])).rows[0], 'Active doctor');
      const { rows: [row] } = await db.query(`INSERT INTO clinical.lab_order
        (tenant_id,location_id,patient_id,appointment_id,visit_id,ordered_by,assigned_doctor_id,destination_type,
          provider_name,panel_code,panel_name,accession_number,specimen,notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [...scope, patientId, appointmentId, visitId, user.id, o.assigned_doctor_id, o.destination_type,
        o.provider_name, o.panel_code, o.panel_name, o.accession_number, o.specimen, o.notes]);
      await audit(db, user.id, 'lab.order.created', row.id, { subjectType: 'lab_order' });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Patch('patients/:patientId/labs/orders/:orderId/status')
  async status(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('orderId') rawOrder: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const orderId = parse(id, rawOrder);
    const { status } = parse(statusInput, raw);
    return transaction(async db => {
      const order = await lockOrder(db, orderId, patientId);
      if (!transitions[order.status as keyof typeof transitions]?.includes(status)) throw new ConflictException('This lab order cannot move to that status.');
      const { rows: [row] } = await db.query(`UPDATE clinical.lab_order SET status=$4,updated_at=now(),
        collected_at=CASE WHEN $4='collected' THEN now() ELSE collected_at END
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING *`, [...scope, orderId, status]);
      await audit(db, user.id, 'lab.order.status_updated', orderId, { subjectType: 'lab_order', metadata: { status } });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('patients/:patientId/labs/orders/:orderId/results')
  async results(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('orderId') rawOrder: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const orderId = parse(id, rawOrder);
    const schema = z.array(resultInput).min(1).max(100);
    const results = Array.isArray(raw) ? parse(schema, raw) : parse(z.object({ results: schema }), raw).results;
    return transaction(async db => {
      const order = await lockOrder(db, orderId, patientId);
      if (['cancelled', 'reviewed'].includes(order.status)) throw new ConflictException('Results cannot be added to a cancelled or reviewed order.');
      for (const r of results) {
        await db.query(`INSERT INTO clinical.lab_result
          (tenant_id,location_id,order_id,patient_id,analyte_code,analyte_name,value_numeric,value_text,
           unit,ref_low,ref_high,ref_text,flag,observed_at,recorded_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14::timestamptz,now()),$15)`,
        [...scope, orderId, patientId, r.analyte_code, r.analyte_name, r.value_numeric, r.value_text || String(r.value_numeric),
          r.unit, r.ref_low, r.ref_high, r.ref_text, computeLabFlag(r.value_numeric, r.ref_low, r.ref_high, r.flag), r.observed_at, user.id]);
      }
      await db.query(`UPDATE clinical.lab_order SET status='resulted',resulted_at=now(),updated_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3`, [...scope, orderId]);
      await audit(db, user.id, 'lab.results.recorded', orderId, { subjectType: 'lab_order', metadata: { count: results.length } });
      return (await orders(db, 'o.id=$3', [...scope, orderId]))[0];
    });
  }

  @RequirePermission('clinical.read')
  @Get('labs/queue')
  async queue(@CurrentUser() user: AuthUser, @Query() raw: unknown) {
    const filter = parse(queueInput, raw);
    return transaction(async db => {
      const rows = await orders(db, `o.status IN ('resulted','reviewed') AND ($3::uuid IS NULL OR o.assigned_doctor_id=$3)
        AND ($4='all' OR ($4='pending_review' AND o.status='resulted') OR
          ($4='needs_followup' AND o.status='reviewed' AND o.client_notified_at IS NULL))
        AND (NOT $5::boolean OR r.abnormal_count>0)`,
      [...scope, filter.scope === 'mine' ? user.id : null, filter.status, filter.abnormal_only === 'true']);
      await audit(db, user.id, 'lab.queue.viewed', user.id);
      const email_configured = providerConfigured(clinicalEmailProvider);
      const sms_configured = providerConfigured(clinicalSmsProvider);
      return rows.map(row => ({ ...row, email_configured, sms_configured }));
    });
  }

  @RequirePermission('clinical.sign')
  @Post('labs/orders/:orderId/review')
  async review(@CurrentUser() user: AuthUser, @Param('orderId') rawOrder: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    if (user.role !== 'veterinarian' && user.role !== 'admin') {
      await auditPermissionDenied(user, 'clinical.sign', req.method, req.path);
      throw new ForbiddenException('Only a veterinarian or administrator can review lab results.');
    }
    const orderId = parse(id, rawOrder);
    const { notes, expected_result_ids } = parse(z.object({
      notes: text(4000).default(''), expected_result_ids: z.array(id).min(1),
    }), raw);
    return transaction(async db => {
      const order = await lockOrder(db, orderId);
      if (order.status !== 'resulted') throw new ConflictException('Only resulted orders can be reviewed.');
      const { rows: current } = await db.query<{ id: string }>(`SELECT id FROM clinical.lab_result
        WHERE tenant_id=$1 AND location_id=$2 AND order_id=$3 ORDER BY id`, [...scope, orderId]);
      const expected = expected_result_ids.map(resultId => resultId.toLowerCase()).sort();
      if (current.length !== expected.length || current.some((result, i) => result.id !== expected[i])) {
        throw new ConflictException('The lab results have changed. Refresh the results before signing off.');
      }
      const { rows: [row] } = await db.query(`UPDATE clinical.lab_order
        SET status='reviewed',reviewed_by=$4,reviewed_at=now(),review_notes=$5,updated_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3 RETURNING *`, [...scope, orderId, user.id, notes]);
      await audit(db, user.id, 'lab.order.reviewed', orderId, { subjectType: 'lab_order' });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('labs/orders/:orderId/client-followup')
  async followup(@CurrentUser() user: AuthUser, @Param('orderId') rawOrder: string, @Body() raw: unknown) {
    const orderId = parse(id, rawOrder);
    const { channel, summary } = parse(z.object({
      channel: z.enum(Object.keys(followupChannels) as (keyof typeof followupChannels)[]), summary: required(4000),
    }), raw);
    return transaction(async db => {
      const order = await lockOrder(db, orderId);
      if (order.status !== 'reviewed') throw new ConflictException('Review the results before logging client follow-up.');
      return recordLabFollowup(db, orderId, user.id, channel, summary);
    });
  }

  @RequirePermission('clinical.write')
  @Post('labs/orders/:orderId/send-followup')
  async sendFollowup(@CurrentUser() user: AuthUser, @Param('orderId') rawOrder: string, @Body() raw: unknown, @Req() req: AuthedRequest) {
    if (user.role !== 'veterinarian' && user.role !== 'admin') {
      await auditPermissionDenied(user, 'clinical.write', req.method, req.path);
      throw new ForbiddenException('Only a veterinarian or administrator can send a lab result follow-up.');
    }
    const orderId = parse(id, rawOrder);
    const { channel, body, expected_client_id } = parse(z.object({
      channel: deliveryChannel, body: required(600), expected_client_id: id.optional(),
    }), raw);
    return transaction(async db => {
      const order = await lockOrder(db, orderId);
      if (order.status !== 'reviewed') throw new ConflictException('Review the results before sending client follow-up.');
      const { rows: [contact] } = await db.query<LabFollowupContact>(`SELECT o.patient_id,o.panel_name,o.appointment_id,o.visit_id,
        p.deceased,c.id AS client_id,c.email,c.phone,${ownerDeliveryEligibility},
        t.name AS clinic,b.logo_data_url AS logo,b.primary_color AS primary,b.sidebar_color AS sidebar,b.accent_color AS accent
        FROM clinical.lab_order o
        JOIN registry.patient p ON (p.tenant_id,p.id)=(o.tenant_id,o.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        JOIN identity.tenant t ON t.id=o.tenant_id
        LEFT JOIN identity.branding b ON b.tenant_id=t.id
        WHERE (o.tenant_id,o.location_id,o.id)=($1,$2,$3) FOR SHARE OF p,c`, [...scope, orderId]);
      if (expected_client_id && expected_client_id.toLowerCase() !== contact.client_id) {
        throw new ConflictException('The patient owner has changed. Refresh the queue before sending.');
      }
      const blocked = ownerBlock({ ...contact, current_owner: true }, channel);
      if (blocked) throw new ConflictException(blocked);
      const communicationId = randomUUID();
      const to = channel === 'email' ? contact.email : contact.phone;
      const subject = 'Lab result follow-up: ' + contact.panel_name;
      let delivery_error: string | undefined;
      try {
        await reminderProviders(process.env, false)[channel]({ ...contact, id: communicationId, to, body, subject, kind: 'lab_followup' });
      } catch {
        delivery_error = 'Delivery could not be confirmed. Check with the owner before retrying.';
      }
      const communication = await recordCommunication(db, user.id, {
        ...contact, channel, subject, body, category: 'clinical_follow_up', direction: 'outbound',
        contact_value: to, delivery_status: delivery_error ? 'failed' : 'sent', delivery_error,
      }, communicationId);
      if (!delivery_error) await recordLabFollowup(db, orderId, user.id, channel, body, communicationId);
      return communication;
    });
  }
}
