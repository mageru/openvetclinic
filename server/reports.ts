import { Body, Controller, Delete, Get, Param, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { accountingCsv, accountingFormat } from './accounting-export.js';
import { CurrentUser, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { audit, transaction } from './db.js';
import { buildReport, parseReportRange, reportCsv, reportFilename, reportKind, requireReport, resolveReportRange } from './reporting.js';
import { parse } from './validation.js';

const scheduleInput = z.object({ send_at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/) });
const scheduleFields = "kind,to_char(send_at,'HH24:MI') AS send_at,next_on::text,last_status";

@Controller('reports')
export class ReportsController {
  @RequirePermission('reports.export')
  @Get('schedules')
  async schedules(@CurrentUser() user: AuthUser) {
    return transaction(async db => (await db.query(`SELECT ${scheduleFields}
      FROM reporting.subscription WHERE (tenant_id,location_id,staff_id)=($1,$2,$3) ORDER BY kind`,
    [user.tenant_id, user.location_id, user.id])).rows);
  }

  @Put('schedules/:kind')
  async schedule(@Param('kind') raw: string, @Body() body: unknown, @CurrentUser() user: AuthUser, @Req() req: AuthedRequest) {
    const kind = parse(reportKind, raw);
    await requireReport(user, kind, req, true);
    const { send_at } = parse(scheduleInput, body);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`
        INSERT INTO reporting.subscription (tenant_id,location_id,staff_id,kind,send_at,next_on)
        SELECT $1,$2,$3,$4,$5,(now() AT TIME ZONE time_zone)::date +
          (((now() AT TIME ZONE time_zone)::date + $5::time) AT TIME ZONE time_zone <= now())::int
        FROM identity.location WHERE (tenant_id,id)=($1,$2)
        ON CONFLICT (tenant_id,location_id,staff_id,kind) DO UPDATE
          SET send_at=excluded.send_at,next_on=GREATEST(excluded.next_on,reporting.subscription.last_attempt_on+1)
        RETURNING ${scheduleFields}`, [user.tenant_id, user.location_id, user.id, kind, send_at]);
      await audit(db, user.id, 'report.schedule_saved', user.location_id, { subjectType: 'report', metadata: { kind, send_at } });
      return row;
    });
  }

  @Delete('schedules/:kind')
  async unschedule(@Param('kind') raw: string, @CurrentUser() user: AuthUser) {
    const kind = parse(reportKind, raw);
    await transaction(async db => {
      const { rowCount } = await db.query(`DELETE FROM reporting.subscription
        WHERE (tenant_id,location_id,staff_id,kind)=($1,$2,$3,$4)`, [user.tenant_id, user.location_id, user.id, kind]);
      if (rowCount) await audit(db, user.id, 'report.schedule_removed', user.location_id, { subjectType: 'report', metadata: { kind } });
    });
    return { removed: true };
  }

  @RequirePermission('reports.financial', 'reports.export')
  @Get('accounting/export')
  async accounting(@Query() raw: unknown, @CurrentUser() user: AuthUser, @Res() res: Response) {
    const { format } = parse(z.object({ format: accountingFormat }), raw);
    const range = parseReportRange(raw);
    const { csv, from, to } = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const scope = [user.tenant_id, user.location_id];
      const ctx = await resolveReportRange(db, scope, range);
      const csv = await accountingCsv(db, scope, format, ctx);
      const { from, to } = ctx;
      await audit(db, user.id, 'report.exported', user.location_id, { subjectType: 'report',
        metadata: { kind: 'accounting', format, from, to } });
      return { csv, from, to };
    });
    res.attachment(`accounting-${format}-${from}-${to}.csv`).type('text/csv; charset=utf-8').send(csv);
  }

  @Get(':kind/export')
  async export(@Param('kind') raw: string, @Query() query: unknown, @CurrentUser() user: AuthUser,
    @Req() req: AuthedRequest, @Res() res: Response) {
    const kind = parse(reportKind, raw);
    await requireReport(user, kind, req, true);
    const range = parseReportRange(query);
    const report = await transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const result = await buildReport(db, [user.tenant_id, user.location_id], user, kind, range);
      await audit(db, user.id, 'report.exported', user.location_id, { subjectType: 'report',
        metadata: { kind, from: result.from, to: result.to } });
      return result;
    });
    res.attachment(reportFilename(report)).type('text/csv; charset=utf-8').send(reportCsv(report));
  }

  @Get(':kind')
  async report(@Param('kind') raw: string, @Query() query: unknown, @CurrentUser() user: AuthUser, @Req() req: AuthedRequest) {
    const kind = parse(reportKind, raw);
    await requireReport(user, kind, req, false);
    const range = parseReportRange(query);
    return transaction(async db => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const result = await buildReport(db, [user.tenant_id, user.location_id], user, kind, range);
      if (kind === 'clinical') await audit(db, user.id, 'report.viewed', user.location_id, { subjectType: 'report',
        metadata: { kind, from: result.from, to: result.to } });
      return result;
    });
  }
}
