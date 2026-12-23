import { Body, ConflictException, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { recordCommunication } from './communications.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { reminderProviders } from './reminder-providers.js';
import { found, id, parse, required, text } from './validation.js';

export const smsPhone = /^\+[1-9][0-9]{7,14}$/;
const status = z.enum(['open', 'closed']);
const filters = z.object({ status: status.optional(), assigned_staff_id: id.optional(), q: text(120).optional() });
const createThread = z.object({ client_id: id, patient_id: id.nullish() });
const editThread = z.object({ client_id: id.nullable().optional(), patient_id: id.nullable().optional(),
  assigned_staff_id: id.nullable().optional(), status: status.optional() });
const template = z.object({ name: required(100), body: required(1500), category: text(80).default('') });

type Thread = { id: string; phone: string; client_id: string | null; patient_id: string | null;
  assigned_staff_id: string | null; status: 'open' | 'closed' };

export async function lockSmsNumber(db: PoolClient, phone: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [tenant + ':sms:' + phone]);
}

export async function ingestSms(db: PoolClient, from: string, to: string, sid: string, body: string) {
  const { rows: [thread] } = await db.query<{ id: string }>(`
    INSERT INTO clinical.sms_threads AS t
      (tenant_id,location_id,phone,client_id,unread_count,last_message_at,last_message_preview)
    VALUES ($1,$2,$3,(SELECT CASE WHEN count(*)=1 THEN min(id::text)::uuid END
      FROM registry.client WHERE tenant_id=$1 AND (phone=$3 OR $3=ANY(additional_phones))),1,clock_timestamp(),left($4,160))
    ON CONFLICT (tenant_id,location_id,phone) DO UPDATE SET
      (client_id,patient_id)=(SELECT CASE WHEN linked THEN t.client_id ELSE EXCLUDED.client_id END,
        CASE WHEN linked THEN t.patient_id END
        FROM (SELECT EXISTS (SELECT FROM registry.client c
          WHERE (c.tenant_id,c.id)=(t.tenant_id,t.client_id) AND (c.phone=t.phone OR t.phone=ANY(c.additional_phones))) AS linked) owner),
      unread_count=t.unread_count+1,status='open',last_message_at=clock_timestamp(),
      last_message_preview=EXCLUDED.last_message_preview,updated_at=clock_timestamp()
    RETURNING id`, [...scope, from, body]);
  await db.query(`INSERT INTO clinical.sms_messages
    (tenant_id,location_id,thread_id,direction,body,from_phone,to_phone,provider_sid,delivery_status)
    VALUES ($1,$2,$3,'inbound',$4,$5,$6,$7,'received')`, [...scope, thread.id, body, from, to, sid]);
}

async function threadById(db: PoolClient, threadId: string, lock = false) {
  const { rows: [row] } = await db.query<Thread>(`SELECT * FROM clinical.sms_threads
    WHERE (tenant_id,location_id,id)=($1,$2,$3) ${lock ? 'FOR UPDATE' : ''}`, [...scope, threadId]);
  return found(row, 'SMS thread');
}

async function verifyClient(db: PoolClient, clientId: string, phone?: string) {
  const { rows: [client] } = await db.query<{ phone: string; additional_phones: string[] }>(`
    SELECT phone,additional_phones FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, clientId]);
  found(client, 'Client');
  if (!smsPhone.test(phone ?? client.phone) || (phone && phone !== client.phone && !client.additional_phones.includes(phone))) {
    throw new ConflictException('The client must have the same valid mobile number as the thread.');
  }
  return client.phone;
}

async function verifyPatient(db: PoolClient, patientId: string, clientId: string | null, sending = false) {
  const { rows: [patient] } = await db.query<{ client_id: string; deceased: boolean }>(`
    SELECT client_id,deceased FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR SHARE`, [tenant, patientId]);
  found(patient, 'Patient');
  if (patient.client_id !== clientId) throw new ConflictException('The patient must belong to the linked client.');
  if (sending && patient.deceased) throw new ConflictException('Owner messages are suppressed for deceased patients.');
}

@Controller('sms-inbox')
@RequirePermission('clients.write')
export class SmsInboxController {
  @Get('threads')
  async list(@Query() raw: unknown) {
    const filter = parse(filters, raw);
    const { rows } = await pool.query(`SELECT t.*, c.name AS client_name,p.name AS patient_name,
        s.name AS assigned_staff_name
      FROM clinical.sms_threads t
      LEFT JOIN registry.client c ON (c.tenant_id,c.id)=(t.tenant_id,t.client_id)
      LEFT JOIN registry.patient p ON (p.tenant_id,p.id)=(t.tenant_id,t.patient_id)
      LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(t.tenant_id,t.location_id,t.assigned_staff_id)
      WHERE (t.tenant_id,t.location_id)=($1,$2)
        AND ($3::text IS NULL OR t.status=$3) AND ($4::uuid IS NULL OR t.assigned_staff_id=$4)
        AND ($5::text IS NULL OR strpos(lower(concat_ws(' ',t.phone,c.name,p.name,t.last_message_preview)),lower($5))>0)
      ORDER BY COALESCE(t.last_message_at,t.created_at) DESC,t.id`, [...scope, filter.status, filter.assigned_staff_id, filter.q]);
    return rows;
  }

  @Get('staff')
  async staff() {
    return (await pool.query('SELECT id,name FROM identity.staff WHERE (tenant_id,location_id)=($1,$2) AND active ORDER BY name', scope)).rows;
  }

  @Get('threads/:id')
  detail(@Param('id') raw: string, @Query('markRead') rawMarkRead: unknown) {
    const threadId = parse(id, raw);
    const markRead = parse(z.enum(['true', 'false']).default('true'), rawMarkRead) === 'true';
    return transaction(async db => {
      const thread = markRead ? found((await db.query(`UPDATE clinical.sms_threads SET unread_count=0
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`, [...scope, threadId])).rows[0], 'SMS thread')
        : await threadById(db, threadId);
      const { rows: messages } = await db.query(`SELECT m.*,s.name AS staff_name FROM clinical.sms_messages m
        LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(m.tenant_id,m.location_id,m.sent_by)
        WHERE (m.tenant_id,m.location_id,m.thread_id)=($1,$2,$3)
        ORDER BY m.created_at,m.id`, [...scope, threadId]);
      return { thread, messages };
    });
  }

  @Post('threads')
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createThread, raw);
    return transaction(async db => {
      const phone = await verifyClient(db, input.client_id);
      if (input.patient_id) await verifyPatient(db, input.patient_id, input.client_id);
      const { rows: [thread] } = await db.query<Thread>(`
        INSERT INTO clinical.sms_threads AS t (tenant_id,location_id,phone,client_id,patient_id)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (tenant_id,location_id,phone) DO UPDATE SET
          client_id=EXCLUDED.client_id,
          patient_id=EXCLUDED.patient_id,status='open',updated_at=clock_timestamp()
          WHERE t.client_id IS NULL OR t.client_id=EXCLUDED.client_id
        RETURNING *`, [...scope, phone, input.client_id, input.patient_id]);
      if (!thread) throw new ConflictException('This phone has a thread linked to another client.');
      await audit(db, user.id, 'sms_thread.started', thread.id, { subjectType: 'sms_thread' });
      return thread;
    });
  }

  @Patch('threads/:id')
  update(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const threadId = parse(id, rawId);
    const input = parse(editThread, raw);
    return transaction(async db => {
      const thread = await threadById(db, threadId, true);
      const client = input.client_id === undefined ? thread.client_id : input.client_id;
      const patient = input.patient_id === undefined ? (client === thread.client_id ? thread.patient_id : null) : input.patient_id;
      if (input.client_id) await verifyClient(db, input.client_id, thread.phone);
      if (input.patient_id) await verifyPatient(db, input.patient_id, client);
      if (input.assigned_staff_id) found((await db.query(`SELECT id FROM identity.staff
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND active`, [...scope, input.assigned_staff_id])).rows[0], 'Active staff member');
      const assigned = input.assigned_staff_id === undefined ? thread.assigned_staff_id : input.assigned_staff_id;
      const { rows: [updated] } = await db.query(`UPDATE clinical.sms_threads
        SET client_id=$4,patient_id=$5,assigned_staff_id=$6,status=$7,updated_at=clock_timestamp()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
      [...scope, threadId, client, patient, assigned, input.status ?? thread.status]);
      await audit(db, user.id, 'sms_thread.updated', threadId, { subjectType: 'sms_thread' });
      return updated;
    });
  }

  @Post('threads/:id/messages')
  reply(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const threadId = parse(id, rawId);
    const { body } = parse(z.object({ body: required(1500) }), raw);
    return transaction(async db => {
      const { phone } = await threadById(db, threadId);
      await lockSmsNumber(db, phone);
      const thread = await threadById(db, threadId, true);
      if (thread.status !== 'open') throw new ConflictException('Reopen the thread before replying.');
      if (!smsPhone.test(phone) || (await db.query('SELECT FROM scheduling.sms_opt_out WHERE (tenant_id,phone)=($1,$2)', [tenant, phone])).rowCount) {
        throw new ConflictException('This number is invalid or has opted out of SMS.');
      }
      if (thread.client_id) {
        const client = found((await db.query<{ reminder_sms: boolean }>(`
          SELECT reminder_sms FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR SHARE`,
        [tenant, thread.client_id])).rows[0], 'Client');
        if (!client.reminder_sms) throw new ConflictException('The linked client has not opted in to SMS.');
      }
      if (thread.patient_id) await verifyPatient(db, thread.patient_id, thread.client_id, true);
      const { rows: [clinic] } = await db.query<{ name: string }>('SELECT name FROM identity.tenant WHERE id=$1', [tenant]);
      const messageId = randomUUID();
      let sid: string | void = undefined;
      let error: string | undefined;
      try {
        sid = await reminderProviders(process.env).sms({ id: messageId, to: phone, body, kind: 'status_update',
          clinic: clinic.name, logo: null, primary: null, accent: null, sidebar: null });
      } catch {
        error = 'Delivery could not be confirmed.';
      }
      const delivery = error ? 'failed' : 'sent';
      const { rows: [message] } = await db.query(`INSERT INTO clinical.sms_messages
        (tenant_id,location_id,id,thread_id,direction,body,from_phone,to_phone,provider_sid,delivery_status,delivery_error,sent_by)
        VALUES ($1,$2,$3,$4,'outbound',$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [...scope, messageId, threadId, body, process.env.TWILIO_FROM_NUMBER ?? '', phone, sid, delivery, error, user.id]);
      await db.query(`UPDATE clinical.sms_threads SET last_message_at=clock_timestamp(),
        last_message_preview=left($4,160),updated_at=clock_timestamp()
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, threadId, body]);
      if (thread.patient_id && thread.client_id) {
        await recordCommunication(db, user.id, { patient_id: thread.patient_id, client_id: thread.client_id,
          channel: 'sms', direction: 'outbound', subject: 'SMS inbox reply', body, category: 'general',
          contact_value: phone, delivery_status: delivery, delivery_error: error }, messageId);
      } else {
        await audit(db, user.id, 'sms_thread.replied', threadId, { subjectType: 'sms_thread',
          outcome: error ? 'failure' : 'success', metadata: { message_id: messageId } });
      }
      return message;
    });
  }

  @Get('templates')
  async templates() {
    return (await pool.query('SELECT * FROM clinical.sms_templates WHERE (tenant_id,location_id)=($1,$2) ORDER BY name,id', scope)).rows;
  }

  @Post('templates')
  createTemplate(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { name, body, category } = parse(template, raw);
    return transaction(async db => {
      const { rows: [item] } = await db.query(`INSERT INTO clinical.sms_templates
        (tenant_id,location_id,name,body,category,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [...scope, name, body, category, user.id]);
      await audit(db, user.id, 'sms_template.created', item.id, { subjectType: 'sms_template' });
      return item;
    });
  }

  @Patch('templates/:id')
  editTemplate(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const templateId = parse(id, rawId);
    const { name, body, category } = parse(template, raw);
    return transaction(async db => {
      const item = found((await db.query(`UPDATE clinical.sms_templates
        SET name=$4,body=$5,category=$6,updated_at=clock_timestamp()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`, [...scope, templateId, name, body, category])).rows[0], 'SMS template');
      await audit(db, user.id, 'sms_template.updated', templateId, { subjectType: 'sms_template' });
      return item;
    });
  }

  @Delete('templates/:id')
  deleteTemplate(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const templateId = parse(id, rawId);
    return transaction(async db => {
      const item = found((await db.query(`DELETE FROM clinical.sms_templates
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, templateId])).rows[0], 'SMS template');
      await audit(db, user.id, 'sms_template.deleted', templateId, { subjectType: 'sms_template' });
      return item;
    });
  }
}
