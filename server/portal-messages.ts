import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { found, id, parse, required } from './validation.js';

export async function portalPet(db: PoolClient, clientId: string, patientId: string) {
  return found((await db.query<{ name: string }>(`SELECT p.name FROM registry.patient p
    WHERE (p.tenant_id,p.client_id,p.id)=($1,$2,$3) AND NOT EXISTS (
      SELECT 1 FROM registry.record_merge m WHERE (m.tenant_id,m.kind,m.source_id)=(p.tenant_id,'patient',p.id))
    FOR SHARE OF p`, [tenant, clientId, patientId])).rows[0], 'Pet');
}

const messageInput = z.object({ body: required(4000), patient_id: id.nullish() });

export async function portalMessages(db: PoolClient, clientId: string) {
  return (await db.query(`SELECT m.id,m.patient_id,p.name AS patient_name,m.sender_type,m.sender_name,m.body,m.created_at
    FROM portal.message m LEFT JOIN registry.patient p
      ON (p.tenant_id,p.id,p.client_id)=(m.tenant_id,m.patient_id,m.client_id)
    WHERE (m.tenant_id,m.location_id,m.client_id)=($1,$2,$3)
    ORDER BY m.created_at,m.id`, [...scope, clientId])).rows;
}

export async function sendPortalMessage(db: PoolClient, clientId: string, sender: { id: string | null; name: string }, raw: unknown) {
  const { body, patient_id } = parse(messageInput, raw);
  const pet = patient_id ? await portalPet(db, clientId, patient_id) : null;
  const senderType = sender.id ? 'staff' : 'client';
  const { rows: [message] } = await db.query(`INSERT INTO portal.message
    (tenant_id,location_id,client_id,patient_id,sender_type,sender_staff_id,sender_name,body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    RETURNING id,patient_id,sender_type,sender_name,body,created_at`,
  [...scope, clientId, patient_id, senderType, sender.id, sender.name, body]);
  await audit(db, sender.id, sender.id ? 'portal.message.replied' : 'portal.message.sent', message.id, {
    subjectType: 'portal_message', metadata: { client_id: clientId, patient_id: patient_id ?? null },
  });
  return { ...message, patient_name: pet?.name ?? null };
}

async function activeClient(db: PoolClient, clientId: string) {
  found((await db.query(`SELECT c.id FROM registry.client c
    WHERE (c.tenant_id,c.id)=($1,$2) AND NOT EXISTS (
      SELECT 1 FROM registry.record_merge m WHERE (m.tenant_id,m.kind,m.source_id)=(c.tenant_id,'client',c.id))`,
  [tenant, clientId])).rows[0], 'Client');
}

@Controller('clients/:clientId/portal-messages')
export class StaffPortalMessagesController {
  @RequirePermission('clinical.read')
  @Get()
  list(@Param('clientId') rawClient: string) {
    const clientId = parse(id, rawClient);
    return transaction(async db => {
      await activeClient(db, clientId);
      return portalMessages(db, clientId);
    });
  }

  @RequirePermission('clinical.write')
  @Post()
  reply(@CurrentUser() user: AuthUser, @Param('clientId') rawClient: string, @Body() raw: unknown) {
    const clientId = parse(id, rawClient);
    return transaction(async db => {
      await activeClient(db, clientId);
      return sendPortalMessage(db, clientId, user, raw);
    });
  }
}
