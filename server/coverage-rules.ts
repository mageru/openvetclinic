import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, id, parse, required } from './validation.js';

export const weekday = z.number().int().min(0).max(6);
export function weekdayIndex(day: string) {
  return (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7;
}

const minimum = z.number().int().min(0).max(2147483647);
const ruleFields = z.object({
  name: required(100),
  weekdays: z.array(weekday).min(1).max(7).transform(values => [...new Set(values)].sort()),
  min_doctors: minimum,
  min_technicians: minimum,
  min_kennel: minimum,
  skill_requirements: z.array(z.object({
    skill: required(60).transform(value => value.toLowerCase().replace(/\s+/g, ' ')),
    min_count: minimum.min(1),
  })).max(50).refine(items => new Set(items.map(item => item.skill)).size === items.length, 'Each skill must be listed only once.'),
  active: z.boolean(),
});
const createRule = ruleFields.extend({
  min_doctors: minimum.default(0), min_technicians: minimum.default(0), min_kennel: minimum.default(0),
  skill_requirements: ruleFields.shape.skill_requirements.default([]), active: z.boolean().default(true),
});
type CoverageRule = z.output<typeof ruleFields> & { id: string };
const columns = 'id, name, weekdays, min_doctors, min_technicians, min_kennel, skill_requirements, active';

export function loadCoverageRules(activeOnly = false) {
  return pool.query<CoverageRule>(`SELECT ${columns} FROM scheduling.coverage_rule
    WHERE (tenant_id,location_id)=($1,$2) AND (NOT $3::boolean OR active) ORDER BY name,id`, [...scope, activeOnly]);
}

export function evaluateCoverage(day: string, rules: CoverageRule[], counts: {
  doctors: number; technicians: number; kennel: number; skills: Map<string, number>;
}) {
  const warnings: string[] = [];
  const rule_alerts: { rule_id: string; rule_name: string; message: string }[] = [];
  function check(rule: CoverageRule | null, actual: number, min: number, label: string) {
    if (actual >= min) return;
    const message = min === 1 && (label === 'veterinarians' || label === 'technicians')
      ? `No ${label.slice(0, -1)} scheduled`
      : `Needs at least ${min} ${label} (scheduled: ${actual})`;
    warnings.push(message);
    if (rule) rule_alerts.push({ rule_id: rule.id, rule_name: rule.name, message });
  }
  const weekday = weekdayIndex(day);
  const matchingRules = rules.filter(rule => rule.weekdays.includes(weekday));
  if (!matchingRules.length) {
    check(null, counts.doctors, 1, 'veterinarians');
    check(null, counts.technicians, 1, 'technicians');
  }
  for (const rule of matchingRules) {
    check(rule, counts.doctors, rule.min_doctors, 'veterinarians');
    check(rule, counts.technicians, rule.min_technicians, 'technicians');
    check(rule, counts.kennel, rule.min_kennel, 'kennel staff');
    for (const { skill, min_count } of rule.skill_requirements) {
      check(rule, counts.skills.get(skill) ?? 0, min_count, `staff with skill: ${skill}`);
    }
  }
  return { warnings: [...new Set(warnings)], rule_alerts };
}

function fields(rule: z.output<typeof ruleFields>) {
  return [rule.name, rule.weekdays, rule.min_doctors, rule.min_technicians, rule.min_kennel,
    JSON.stringify(rule.skill_requirements), rule.active];
}

@Controller('coverage-rules')
export class CoverageRulesController {
  @RequirePermission('schedules.read')
  @Get()
  async list() {
    return { rules: (await loadCoverageRules()).rows };
  }

  @RequirePermission('schedules.manage')
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createRule, raw);
    return transaction(async db => {
      const { rows: [rule] } = await db.query<CoverageRule>(`INSERT INTO scheduling.coverage_rule
        (tenant_id,location_id,name,weekdays,min_doctors,min_technicians,min_kennel,skill_requirements,active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${columns}`, [...scope, ...fields(input)]);
      await audit(db, user.id, 'coverage_rule.created', rule.id);
      return rule;
    });
  }

  @RequirePermission('schedules.manage')
  @Patch(':id')
  async update(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const ruleId = parse(id, rawId);
    const input = parse(ruleFields.partial(), raw);
    return transaction(async db => {
      const { rows: [current] } = await db.query<CoverageRule>(`SELECT ${columns} FROM scheduling.coverage_rule
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, ruleId]);
      const { rows: [rule] } = await db.query<CoverageRule>(`UPDATE scheduling.coverage_rule
        SET name=$4,weekdays=$5,min_doctors=$6,min_technicians=$7,min_kennel=$8,skill_requirements=$9,active=$10
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${columns}`,
        [...scope, ruleId, ...fields({ ...found(current, 'Coverage rule'), ...input })]);
      await audit(db, user.id, 'coverage_rule.updated', ruleId);
      return rule;
    });
  }

  @RequirePermission('schedules.manage')
  @Delete(':id')
  async remove(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const ruleId = parse(id, rawId);
    return transaction(async db => {
      const { rows: [rule] } = await db.query(`DELETE FROM scheduling.coverage_rule
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, ruleId]);
      found(rule, 'Coverage rule');
      await audit(db, user.id, 'coverage_rule.deleted', ruleId);
      return { deleted: true };
    });
  }
}
