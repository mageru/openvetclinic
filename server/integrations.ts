import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, id, parse, required, text } from './validation.js';
import { deliverWebhookById, processDueWebhookDeliveries, reportDeliveryError, WEBHOOK_EVENTS, webhookUrl } from './webhooks.js';

export const API_KEY_SCOPES = ['clients:read', 'clients:write', 'patients:read', 'appointments:read', 'billing:read'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const hashApiKey = (key: string) => createHash('sha256').update(key).digest('hex');

const keyFields = 'id,name,description,key_prefix,scopes,expires_at,last_used_at,revoked_at,revoked_by,revoked_reason,rotated_from_id,created_by,created_at';
const subscriptionFields = 'id,name,target_url,events,active,max_retries,created_by,created_at,updated_at';
const deliveryFields = 'id,subscription_id,event_id,event_type,status,attempt_count,max_attempts,next_attempt_at,last_http_status,last_response_body,last_error,delivered_at,created_at,updated_at';
const keyInput = z.object({
  name: required(100), description: text(500).default(''),
  scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).max(API_KEY_SCOPES.length),
  expires_at: z.iso.datetime({ offset: true }).refine(value => Date.parse(value) > Date.now(), 'Expiry must be in the future.').nullish(),
});
const webhookFields = z.object({
  name: required(100),
  target_url: required(2000).transform((value, context) => {
    try { return webhookUrl(value).href; } catch {
      context.addIssue({ code: 'custom', message: 'Enter a valid HTTPS webhook URL without credentials or fragments.' });
      return z.NEVER;
    }
  }),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
  active: z.boolean(),
  max_retries: z.int().min(0).max(10),
});
const webhookCreate = webhookFields.extend({ active: webhookFields.shape.active.default(true), max_retries: webhookFields.shape.max_retries.default(3) });
const webhookPatch = webhookFields.partial().refine(value => Object.keys(value).length > 0, 'Enter a change to save.');
const revokeInput = z.object({ reason: required(500).optional() });

async function insertKey(db: PoolClient, actor: string, input: z.output<typeof keyInput>, rotatedFrom?: string) {
  const key = 'ovc_live_' + randomBytes(32).toString('base64url');
  const { rows: [row] } = await db.query(`INSERT INTO integrations.api_key
    (tenant_id,location_id,name,description,key_prefix,key_hash,scopes,expires_at,created_by,rotated_from_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${keyFields}`,
  [...scope, input.name, input.description, key.slice(0, 17), hashApiKey(key), [...new Set(input.scopes)], input.expires_at ?? null,
    actor, rotatedFrom ?? null]);
  return { ...row, key };
}

function signingSecret() {
  return 'ovc_whsec_' + randomBytes(32).toString('base64url');
}

@Controller('integrations')
@RequirePermission('integrations.manage')
export class IntegrationsController {
  @Get('meta')
  meta() {
    return { scopes: API_KEY_SCOPES, events: WEBHOOK_EVENTS };
  }

  @Get('api-keys')
  async keys() {
    return (await pool.query(`SELECT ${keyFields} FROM integrations.api_key
      WHERE (tenant_id,location_id)=($1,$2) ORDER BY created_at DESC,id`, scope)).rows;
  }

  @Post('api-keys')
  createKey(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(keyInput, raw);
    return transaction(async db => {
      const row = await insertKey(db, user.id, input);
      await audit(db, user.id, 'integration.api_key.created', row.id, { subjectType: 'api_key', metadata: { scopes: row.scopes } });
      return row;
    });
  }

  @Post('api-keys/:id/rotate')
  rotateKey(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const keyId = parse(id, rawId);
    return transaction(async db => {
      const { rows } = await db.query<{ name: string; description: string; scopes: ApiKeyScope[]; expires_at: Date | null }>(`
        UPDATE integrations.api_key SET revoked_at=now(),revoked_by=$4,revoked_reason='Rotated'
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())
        RETURNING name,description,scopes,expires_at`, [...scope, keyId, user.id]);
      const old = found(rows[0], 'Active API key');
      const row = await insertKey(db, user.id, { ...old, expires_at: old.expires_at?.toISOString() }, keyId);
      await audit(db, user.id, 'integration.api_key.rotated', keyId, { subjectType: 'api_key', metadata: { replacement_id: row.id } });
      return row;
    });
  }

  @Post('api-keys/:id/revoke')
  revokeKey(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const keyId = parse(id, rawId), { reason } = parse(revokeInput, raw ?? {});
    return transaction(async db => {
      const { rows } = await db.query(`UPDATE integrations.api_key SET revoked_at=now(),revoked_by=$4,revoked_reason=$5
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND revoked_at IS NULL RETURNING ${keyFields}`,
      [...scope, keyId, user.id, reason ?? null]);
      const row = found(rows[0], 'Unrevoked API key');
      await audit(db, user.id, 'integration.api_key.revoked', keyId, { subjectType: 'api_key', reason });
      return row;
    });
  }

  @Get('webhooks')
  async subscriptions() {
    return (await pool.query(`SELECT ${subscriptionFields} FROM integrations.webhook_subscription
      WHERE (tenant_id,location_id)=($1,$2) ORDER BY created_at DESC,id`, scope)).rows;
  }

  @Post('webhooks')
  createSubscription(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(webhookCreate, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO integrations.webhook_subscription
        (tenant_id,location_id,name,target_url,signing_secret,events,active,max_retries,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${subscriptionFields},signing_secret`,
      [...scope, input.name, input.target_url, signingSecret(), [...new Set(input.events)], input.active, input.max_retries, user.id]);
      await audit(db, user.id, 'integration.webhook.created', row.id, { subjectType: 'webhook_subscription' });
      return row;
    });
  }

  @Patch('webhooks/:id')
  updateSubscription(@CurrentUser() user: AuthUser, @Param('id') rawId: string, @Body() raw: unknown) {
    const subscriptionId = parse(id, rawId), input = parse(webhookPatch, raw);
    return transaction(async db => {
      const { rows } = await db.query(`UPDATE integrations.webhook_subscription SET name=COALESCE($4,name),
        target_url=COALESCE($5,target_url),events=COALESCE($6,events),active=COALESCE($7,active),
        max_retries=COALESCE($8,max_retries),updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${subscriptionFields}`,
      [...scope, subscriptionId, input.name, input.target_url, input.events && [...new Set(input.events)], input.active, input.max_retries]);
      const row = found(rows[0], 'Webhook subscription');
      await audit(db, user.id, 'integration.webhook.updated', subscriptionId, { subjectType: 'webhook_subscription' });
      return row;
    });
  }

  @Post('webhooks/:id/rotate-secret')
  rotateSecret(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const subscriptionId = parse(id, rawId);
    return transaction(async db => {
      const { rows } = await db.query(`UPDATE integrations.webhook_subscription SET signing_secret=$4,updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${subscriptionFields},signing_secret`, [...scope, subscriptionId, signingSecret()]);
      const row = found(rows[0], 'Webhook subscription');
      await audit(db, user.id, 'integration.webhook.secret_rotated', subscriptionId, { subjectType: 'webhook_subscription' });
      return row;
    });
  }

  @Delete('webhooks/:id')
  deleteSubscription(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const subscriptionId = parse(id, rawId);
    return transaction(async db => {
      const { rows } = await db.query(`DELETE FROM integrations.webhook_subscription
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING id`, [...scope, subscriptionId]);
      const row = found(rows[0], 'Webhook subscription');
      await audit(db, user.id, 'integration.webhook.deleted', subscriptionId, { subjectType: 'webhook_subscription' });
      return row;
    });
  }

  @Post('webhooks/:id/test')
  async test(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const subscriptionId = parse(id, rawId), eventId = randomUUID();
    const row = await transaction(async db => {
      const { rows } = await db.query(`INSERT INTO integrations.webhook_delivery
        (tenant_id,location_id,subscription_id,event_id,event_type,payload,max_attempts)
        SELECT $1,$2,id,$4,'webhook.test',$5,max_retries+1 FROM integrations.webhook_subscription
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${deliveryFields}`,
      [...scope, subscriptionId, eventId, { id: eventId, type: 'webhook.test', occurred_at: new Date().toISOString(), data: { test: true } }]);
      const delivery = found(rows[0], 'Webhook subscription');
      await audit(db, user.id, 'integration.webhook.test_queued', subscriptionId, { subjectType: 'webhook_subscription',
        metadata: { delivery_id: delivery.id } });
      return delivery;
    });
    void deliverWebhookById(row.id).catch(reportDeliveryError);
    return row;
  }

  @Get('webhooks/deliveries')
  async deliveries() {
    return (await pool.query(`SELECT ${deliveryFields} FROM integrations.webhook_delivery
      WHERE (tenant_id,location_id)=($1,$2) ORDER BY created_at DESC,id LIMIT 100`, scope)).rows;
  }

  @Post('webhooks/deliveries/:id/retry')
  async retry(@CurrentUser() user: AuthUser, @Param('id') rawId: string) {
    const deliveryId = parse(id, rawId);
    const row = await transaction(async db => {
      const { rows } = await db.query(`SELECT status,claim_until>now() AS in_flight FROM integrations.webhook_delivery
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, deliveryId]);
      const delivery = found(rows[0], 'Webhook delivery');
      if (delivery.in_flight || !['failed', 'retrying'].includes(delivery.status)) {
        throw new BadRequestException('Only failed or scheduled retries can be retried.');
      }
      const { rows: [updated] } = await db.query(`UPDATE integrations.webhook_delivery
        SET status='retrying',attempt_count=CASE WHEN status='failed' THEN 0 ELSE attempt_count END,
          next_attempt_at=now(),claim_until=NULL,updated_at=now()
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${deliveryFields}`, [...scope, deliveryId]);
      await audit(db, user.id, 'integration.webhook.delivery_retried', deliveryId, { subjectType: 'webhook_delivery' });
      return updated;
    });
    void deliverWebhookById(deliveryId).catch(reportDeliveryError);
    return row;
  }

  @Post('webhooks/deliveries/process')
  async process(@CurrentUser() user: AuthUser) {
    await audit(pool, user.id, 'integration.webhook.processing_requested', scope[1], { subjectType: 'location' });
    return { processed: await processDueWebhookDeliveries() };
  }
}
