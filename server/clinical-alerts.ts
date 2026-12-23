import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { alertRules, type AlertCode, type AlertStatus, type AlertTier, type ClinicalAlert } from '../shared/clinical-alerts.js';
import { CurrentUser, RequireAnyPermission, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { found, id, parse, required } from './validation.js';

const codes = Object.keys(alertRules) as [AlertCode, ...AlertCode[]];
const codeSchema = z.enum(codes);
const rulePatch = z.object({
  status: z.enum(['active', 'retuned', 'retired']),
  tier_override: z.enum(['interruptive_warning', 'passive_info']).optional(),
  tuning_note: required(1000),
}).refine(rule => !rule.tier_override || rule.status === 'retuned', 'Only a retuned rule can change tier.');
const fixEvent = z.object({ alert_code: codeSchema, patient_id: id, appointment_id: id.optional(),
  source: z.enum(['prescription', 'visit_action']), outcome: z.literal('fixed') });

type Rule = { alert_code: AlertCode; status: AlertStatus; tier_override: Exclude<AlertTier, 'hard_stop'> | null; tuning_note: string };
export type AlertContext = { actor: string; patientId: string; appointmentId?: string; source: 'prescription' | 'visit_action' };

async function rules(db: PoolClient) {
  const { rows } = await db.query<Rule>(`SELECT alert_code,status,tier_override,tuning_note FROM clinical.alert_rule_state
    WHERE (tenant_id,location_id)=($1,$2)`, scope);
  return new Map(rows.map(rule => [rule.alert_code, rule]));
}

export async function applyAlertRules(db: PoolClient, alerts: ClinicalAlert[]) {
  const configured = await rules(db);
  return alerts.flatMap(alert => {
    const rule = configured.get(alert.code);
    if (!rule || alert.tier === 'hard_stop') return [alert];
    if (rule.status === 'retired') return [];
    return [{ ...alert, tier: rule.tier_override ?? alert.tier, status: rule.status, tuning_note: rule.tuning_note }];
  });
}

export async function recordAlert(db: PoolClient, alert: Pick<ClinicalAlert, 'code' | 'tier'>, context: AlertContext,
  outcome: 'shown' | 'blocked' | 'overridden' | 'fixed', reason?: string, preview = false) {
  const { rows: [row] } = await db.query<{ id: string }>(`INSERT INTO clinical.alert_event
    (tenant_id,location_id,alert_code,tier,outcome,override_reason,patient_id,appointment_id,source,actor_id,context)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
  [...scope, alert.code, alert.tier, outcome, reason ?? null, context.patientId, context.appointmentId ?? null,
    context.source, context.actor, preview ? { preview: true } : {}]);
  if (outcome === 'overridden') {
    await audit(db, context.actor, 'clinical_alert.overridden', row.id, { subjectType: 'clinical_alert', reason,
      metadata: { alert_code: alert.code, patient_id: context.patientId, appointment_id: context.appointmentId, source: context.source } });
  }
}

@Controller('clinical-alerts')
export class ClinicalAlertsController {
  @RequireAnyPermission('reports.clinical', 'audit.read')
  @Get('analytics')
  analytics() {
    return transaction(async db => {
      const configured = await rules(db);
      const { rows: totals } = await db.query<{ alert_code: AlertCode; shown_count: number; warning_count: number;
        overridden_count: number; fixed_count: number; blocked_count: number }>(`SELECT alert_code,
        count(*) FILTER (WHERE outcome='shown')::int AS shown_count,
        count(*) FILTER (WHERE outcome='shown' AND tier='interruptive_warning' AND NOT (context @> '{"preview":true}'))::int AS warning_count,
        count(*) FILTER (WHERE outcome='overridden')::int AS overridden_count,
        count(*) FILTER (WHERE outcome='fixed')::int AS fixed_count,
        count(*) FILTER (WHERE outcome='blocked')::int AS blocked_count
        FROM clinical.alert_event WHERE (tenant_id,location_id)=($1,$2) GROUP BY alert_code`, scope);
      const byCode = new Map(totals.map(total => [total.alert_code, total]));
      const metrics = codes.map(alert_code => {
        const { title, tier } = alertRules[alert_code];
        const rule = tier === 'hard_stop' ? undefined : configured.get(alert_code);
        const { shown_count = 0, overridden_count = 0, fixed_count = 0, blocked_count = 0, warning_count = 0 } = byCode.get(alert_code) ?? {};
        const override_rate = warning_count ? 100 * overridden_count / warning_count : 0;
        return { alert_code, title, default_tier: tier, effective_tier: rule?.tier_override ?? tier,
          status: rule?.status ?? 'active', tuning_note: rule?.tuning_note ?? '',
          shown_count, overridden_count, fixed_count, blocked_count, override_rate, needs_review: override_rate > 90 };
      });
      const { rows: recent_overrides } = await db.query(`SELECT e.id,e.alert_code,e.override_reason,e.created_at,e.source,
        a.actor_name,p.name AS patient_name
        FROM clinical.alert_event e JOIN registry.patient p ON (p.tenant_id,p.id)=(e.tenant_id,e.patient_id)
        JOIN audit.event a ON (a.tenant_id,a.location_id,a.subject_id)=(e.tenant_id,e.location_id,e.id)
          AND a.action='clinical_alert.overridden'
        WHERE (e.tenant_id,e.location_id)=($1,$2) AND e.outcome='overridden'
        ORDER BY e.created_at DESC,e.id DESC LIMIT 50`, scope);
      return { metrics, recent_overrides };
    });
  }

  @RequireAnyPermission('clinical.templates.manage', 'compliance.manage', 'staff.manage')
  @Post('rules/:code')
  updateRule(@CurrentUser() user: AuthUser, @Param('code') rawCode: string, @Body() raw: unknown) {
    const code = parse(codeSchema, rawCode);
    const input = parse(rulePatch, raw);
    if (alertRules[code].tier === 'hard_stop') throw new ConflictException('Hard-stop rules cannot be changed.');
    return transaction(async db => {
      await db.query(`INSERT INTO clinical.alert_rule_state
        (tenant_id,location_id,alert_code,status,tier_override,tuning_note,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (tenant_id,location_id,alert_code) DO UPDATE SET status=EXCLUDED.status,
          tier_override=EXCLUDED.tier_override,tuning_note=EXCLUDED.tuning_note,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [...scope, code, input.status, input.tier_override ?? null, input.tuning_note, user.id]);
      await audit(db, user.id, 'clinical_alert.rule_updated', scope[1],
        { subjectType: 'clinical_alert_rule', reason: input.tuning_note, metadata: { alert_code: code, ...input } });
      return { alert_code: code, ...input };
    });
  }

  @RequirePermission('clinical.write')
  @Post('events')
  recordFix(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(fixEvent, raw);
    if (!['dose_above_maximum', 'dose_below_minimum', 'feline_enrofloxacin_max'].includes(input.alert_code)) {
      throw new BadRequestException('This alert has no automatic fix.');
    }
    return transaction(async db => {
      found((await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2)',
        [tenant, input.patient_id])).rows[0], 'Patient');
      if (input.appointment_id) found((await db.query(`SELECT id FROM scheduling.appointment
        WHERE (tenant_id,location_id,id,patient_id)=($1,$2,$3,$4)`,
      [...scope, input.appointment_id, input.patient_id])).rows[0], 'Patient appointment');
      const { rows: [prior] } = await db.query<{ tier: AlertTier }>(`SELECT tier FROM clinical.alert_event
        WHERE (tenant_id,location_id,alert_code,patient_id)=($1,$2,$3,$4)
          AND outcome IN ('shown','blocked') AND created_at >= now() - interval '30 minutes'
        ORDER BY created_at DESC,id DESC LIMIT 1`, [...scope, input.alert_code, input.patient_id]);
      if (!prior) throw new ConflictException('No recent matching clinical alert was shown for this patient.');
      await recordAlert(db, { code: input.alert_code, tier: prior.tier }, {
        actor: user.id, patientId: input.patient_id, appointmentId: input.appointment_id, source: input.source,
      }, 'fixed');
      return { recorded: true };
    });
  }
}
