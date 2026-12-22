import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { defaultReminder } from '../shared/reminders.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, parse, required } from './validation.js';

const rule = z.object({
  email: z.boolean(), sms: z.boolean(), lead_minutes: z.number().int().min(1).max(10080),
  template: required(320),
});

@Controller('reminder-settings')
@RequirePermission('reminders.manage')
export class ReminderSettingsController {
  @Get()
  async list() {
    const { rows } = await pool.query(`
      SELECT t.id AS type_id, t.name,
        COALESCE(r.email, $3) AS email, COALESCE(r.sms, $4) AS sms,
        COALESCE(r.lead_minutes, $5) AS lead_minutes, COALESCE(r.template, $6) AS template
      FROM scheduling.appointment_type t
      LEFT JOIN scheduling.reminder_rule r ON (r.tenant_id,r.type_id,r.location_id)=(t.tenant_id,t.id,$2)
      WHERE t.tenant_id=$1 ORDER BY t.name`,
    [...scope, defaultReminder.email, defaultReminder.sms, defaultReminder.lead_minutes, defaultReminder.template]);
    return rows;
  }

  @Put(':typeId')
  update(@CurrentUser() user: AuthUser, @Param('typeId') rawType: string, @Body() raw: unknown) {
    const type = parse(required(40), rawType);
    const input = parse(rule, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`
        INSERT INTO scheduling.reminder_rule (tenant_id,location_id,type_id,email,sms,lead_minutes,template)
        SELECT tenant_id,$2,id,$4,$5,$6,$7 FROM scheduling.appointment_type WHERE tenant_id=$1 AND id=$3
        ON CONFLICT (tenant_id,location_id,type_id) DO UPDATE SET
          email=EXCLUDED.email,sms=EXCLUDED.sms,lead_minutes=EXCLUDED.lead_minutes,template=EXCLUDED.template
        RETURNING type_id,email,sms,lead_minutes,template`,
      [...scope, type, input.email, input.sms, input.lead_minutes, input.template]);
      const updated = found(row, 'Appointment type');
      await audit(db, user.id, 'reminder.rule.updated', user.location_id);
      return updated;
    });
  }
}
