import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { id, parse, text } from './validation.js';

const filters = z.object({
  action: text(120).optional(),
  actor_id: id.optional(),
  outcome: z.enum(['success', 'denied', 'failure']).optional(),
  subject_id: id.optional(),
  from: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  to: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  q: text(200).optional(),
});
const paging = z.object({
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(200)).default(50),
  offset: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(2147483647)).default(0),
});
const actorName = 'COALESCE(e.actor_name,s.name)';
const actorEmail = 'COALESCE(e.actor_email,s.email)';
const actorRole = 'COALESCE(e.actor_role,s.role)';
const fields = `e.id, e.occurred_at, e.actor_id, ${actorName} AS actor_name, ${actorEmail} AS actor_email,
  ${actorRole} AS actor_role, e.action, e.outcome, e.subject_id, e.subject_type, e.reason, e.metadata`;
const source = `FROM audit.event e LEFT JOIN identity.staff s
  ON (s.tenant_id,s.location_id,s.id)=(e.tenant_id,e.location_id,e.actor_id)`;
const ordering = 'ORDER BY e.occurred_at DESC, e.id DESC';

function search(raw: unknown) {
  const input = parse(filters, raw);
  const params: (string | number)[] = [...scope];
  const where = ['e.tenant_id=$1', 'e.location_id=$2'];
  const param = (value: string) => '$' + params.push(value);
  if (input.action) where.push('e.action=' + param(input.action));
  if (input.actor_id) where.push('e.actor_id=' + param(input.actor_id));
  if (input.outcome) where.push('e.outcome=' + param(input.outcome));
  if (input.subject_id) where.push('e.subject_id=' + param(input.subject_id));
  const utc = (value: string) => value.length === 10 ? value + 'T00:00:00Z' : value;
  if (input.from) where.push('e.occurred_at >= ' + param(utc(input.from)) + '::timestamptz');
  if (input.to) where.push('e.occurred_at ' + (input.to.length === 10
    ? '< ' + param(utc(input.to)) + "::timestamptz + interval '24 hours'"
    : '<= ' + param(input.to) + '::timestamptz'));
  if (input.q) where.push(`concat_ws(' ', e.action, e.subject_id, e.subject_type, e.reason,
    e.metadata::text, ${actorName}, ${actorEmail}, ${actorRole}) ILIKE ${param('%' + input.q.replace(/[\\%_]/g, '\\$&') + '%')}`);
  return { from: source + ' WHERE ' + where.join(' AND '), params, input };
}

const csvColumns = ['id', 'occurred_at', 'actor_id', 'actor_name', 'actor_email', 'actor_role', 'action', 'outcome',
  'subject_id', 'subject_type', 'reason', 'metadata'];

function cell(value: unknown) {
  const text = value instanceof Date ? value.toISOString() : typeof value === 'object' && value !== null
    ? JSON.stringify(value) : String(value ?? '');
  const safe = /^[\s\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

@Controller('audit')
export class AuditController {
  @RequirePermission('audit.read')
  @Get()
  list(@Query() raw: unknown) {
    const { from, params } = search(raw);
    const { limit, offset } = parse(paging, raw);
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows: [{ count }] } = await db.query<{ count: string }>('SELECT count(*) ' + from, params);
      const items = await this.page(db, from, params, limit, offset);
      return { total: Number(count), items };
    });
  }

  @RequirePermission('audit.export')
  @Get('export')
  async export(@Query() raw: unknown, @CurrentUser() user: AuthUser, @Res() res: Response) {
    const { from, params } = search(raw);
    await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const { rows: [{ count }] } = await db.query<{ count: string }>('SELECT count(*) ' + from, params);
      const eventId = await audit(db, user.id, 'audit.exported', tenant, {
        subjectType: 'audit_log', metadata: { count: Number(count) },
      });
      await db.query(`DECLARE audit_export NO SCROLL CURSOR FOR SELECT ${fields} ${from}
        AND e.id <> $${params.length + 1} ${ordering}`, [...params, eventId]);
      res.type('text/csv').attachment('audit-log.csv');
      res.write(csvColumns.join(',') + '\r\n');
      while (!res.destroyed) {
        const { rows } = await db.query('FETCH 500 FROM audit_export');
        if (!rows.length) break;
        if (!res.write(rows.map(row => csvColumns.map(key => cell(row[key])).join(',')).join('\r\n') + '\r\n')) {
          await new Promise<void>(resolve => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done);
            res.once('close', done);
          });
        }
      }
    });
    res.end();
  }

  private async page(db: PoolClient, from: string, params: (string | number)[], limit: number, offset: number) {
    return (await db.query(`SELECT ${fields} ${from} ${ordering}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset])).rows;
  }
}
