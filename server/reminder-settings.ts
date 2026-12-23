import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { defaultConfirmation, defaultProcedureReminders, defaultReminder } from '../shared/reminders.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, parse, required } from './validation.js';

const rule = z.object({
  email: z.boolean(), sms: z.boolean(), lead_minutes: z.number().int().min(1).max(10080),
  template: required(320),
  confirmation_email: z.boolean().default(defaultConfirmation.confirmation_email),
  confirmation_sms: z.boolean().default(defaultConfirmation.confirmation_sms),
  confirmation_lead_minutes: z.number().int().min(0).max(60).default(defaultConfirmation.confirmation_lead_minutes),
  confirmation_template: required(320).default(defaultConfirmation.confirmation_template),
  pre_op_email: z.boolean().default(defaultProcedureReminders.pre_op_email),
  pre_op_sms: z.boolean().default(defaultProcedureReminders.pre_op_sms),
  pre_op_lead_minutes: z.number().int().min(1).max(10080).default(defaultProcedureReminders.pre_op_lead_minutes),
  pre_op_template: required(320).default(defaultProcedureReminders.pre_op_template),
  fasting_email: z.boolean().default(defaultProcedureReminders.fasting_email),
  fasting_sms: z.boolean().default(defaultProcedureReminders.fasting_sms),
  fasting_lead_minutes: z.number().int().min(1).max(10080).default(defaultProcedureReminders.fasting_lead_minutes),
  fasting_template: required(320).default(defaultProcedureReminders.fasting_template),
});

@Controller('reminder-settings')
@RequirePermission('reminders.manage')
export class ReminderSettingsController {
  @Get()
  async list() {
    const { rows } = await pool.query(`
      SELECT t.id AS type_id, t.name,t.is_procedure,
        COALESCE(r.email, $3) AS email, COALESCE(r.sms, $4) AS sms,
        COALESCE(r.lead_minutes, $5) AS lead_minutes, COALESCE(r.template, $6) AS template,
        COALESCE(r.confirmation_email,false) AS confirmation_email, COALESCE(r.confirmation_sms,false) AS confirmation_sms,
        COALESCE(r.confirmation_lead_minutes,0) AS confirmation_lead_minutes,
        COALESCE(r.confirmation_template,$7) AS confirmation_template,
        COALESCE(r.pre_op_email,false) AS pre_op_email, COALESCE(r.pre_op_sms,false) AS pre_op_sms,
        COALESCE(r.pre_op_lead_minutes,$8) AS pre_op_lead_minutes, COALESCE(NULLIF(r.pre_op_template,''),$9) AS pre_op_template,
        COALESCE(r.fasting_email,false) AS fasting_email, COALESCE(r.fasting_sms,false) AS fasting_sms,
        COALESCE(r.fasting_lead_minutes,$10) AS fasting_lead_minutes, COALESCE(NULLIF(r.fasting_template,''),$11) AS fasting_template
      FROM scheduling.appointment_type t
      LEFT JOIN scheduling.reminder_rule r ON (r.tenant_id,r.type_id,r.location_id)=(t.tenant_id,t.id,$2)
      WHERE t.tenant_id=$1 ORDER BY t.name`,
    [...scope, defaultReminder.email, defaultReminder.sms, defaultReminder.lead_minutes, defaultReminder.template,
      defaultConfirmation.confirmation_template, defaultProcedureReminders.pre_op_lead_minutes,
      defaultProcedureReminders.pre_op_template, defaultProcedureReminders.fasting_lead_minutes, defaultProcedureReminders.fasting_template]);
    return rows;
  }

  @Put(':typeId')
  update(@CurrentUser() user: AuthUser, @Param('typeId') rawType: string, @Body() raw: unknown) {
    const type = parse(required(40), rawType);
    const input = parse(rule, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`
        INSERT INTO scheduling.reminder_rule (tenant_id,location_id,type_id,email,sms,lead_minutes,template,
          confirmation_email,confirmation_sms,confirmation_lead_minutes,confirmation_template,
          pre_op_email,pre_op_sms,pre_op_lead_minutes,pre_op_template,fasting_email,fasting_sms,fasting_lead_minutes,fasting_template)
        SELECT tenant_id,$2,id,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19
        FROM scheduling.appointment_type WHERE tenant_id=$1 AND id=$3
        ON CONFLICT (tenant_id,location_id,type_id) DO UPDATE SET
          email=EXCLUDED.email,sms=EXCLUDED.sms,lead_minutes=EXCLUDED.lead_minutes,template=EXCLUDED.template,
          confirmation_email=EXCLUDED.confirmation_email,confirmation_sms=EXCLUDED.confirmation_sms,
          confirmation_lead_minutes=EXCLUDED.confirmation_lead_minutes,confirmation_template=EXCLUDED.confirmation_template,
          pre_op_email=EXCLUDED.pre_op_email,pre_op_sms=EXCLUDED.pre_op_sms,
          pre_op_lead_minutes=EXCLUDED.pre_op_lead_minutes,pre_op_template=EXCLUDED.pre_op_template,
          fasting_email=EXCLUDED.fasting_email,fasting_sms=EXCLUDED.fasting_sms,
          fasting_lead_minutes=EXCLUDED.fasting_lead_minutes,fasting_template=EXCLUDED.fasting_template
        RETURNING type_id,email,sms,lead_minutes,template,confirmation_email,confirmation_sms,
          confirmation_lead_minutes,confirmation_template,
          pre_op_email,pre_op_sms,pre_op_lead_minutes,pre_op_template,fasting_email,fasting_sms,fasting_lead_minutes,fasting_template`,
      [...scope, type, input.email, input.sms, input.lead_minutes, input.template, input.confirmation_email,
        input.confirmation_sms, input.confirmation_lead_minutes, input.confirmation_template, input.pre_op_email, input.pre_op_sms,
        input.pre_op_lead_minutes, input.pre_op_template, input.fasting_email, input.fasting_sms, input.fasting_lead_minutes, input.fasting_template]);
      const updated = found(row, 'Appointment type');
      await audit(db, user.id, 'reminder.rule.updated', user.location_id);
      return updated;
    });
  }
}
