import { Body, Controller, ForbiddenException, Get, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from './auth.js';
import { emailField } from './client-profile.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { hashApiKey, type ApiKeyScope } from './integrations.js';
import { id, parse, required, text } from './validation.js';
import { emitWebhookEvent } from './webhooks.js';

const clientInput = z.object({ name: required(100), email: emailField.default(''), phone: text(40).default('') });
const pageSize = z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).optional();
async function authorize(req: Request, endpoint: string, requiredScope?: ApiKeyScope) {
  const authorization = req.get('authorization');
  const raw = authorization === undefined ? req.get('x-api-key') : /^Bearer (\S+)$/i.exec(authorization)?.[1];
  if (!raw || !/^ovc_live_[A-Za-z0-9_-]{43}$/.test(raw)) throw new UnauthorizedException('A valid API key is required.');
  const hash = hashApiKey(raw);
  const metadata = { method: req.method, endpoint };
  const result = await transaction(async db => {
    const { rows: [key] } = await db.query<{
      id: string; name: string; key_prefix: string; scopes: ApiKeyScope[]; expires_at: Date | null; usable: boolean;
    }>(`SELECT id,name,key_prefix,scopes,expires_at,(revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())) AS usable
      FROM integrations.api_key WHERE (tenant_id,location_id,key_hash)=($1,$2,$3) FOR UPDATE`, [...scope, hash]);
    if (!key) return { reason: 'invalid_key' };
    if (!key.usable || (requiredScope && !key.scopes.includes(requiredScope))) {
      const reason = key.usable ? 'missing_scope' : 'invalid_key';
      await audit(db, null, 'public_api.denied', key.id, {
        outcome: 'denied', subjectType: 'api_key', reason, metadata: { ...metadata, required_scope: requiredScope },
      });
      return { reason };
    }
    await db.query('UPDATE integrations.api_key SET last_used_at=now() WHERE (tenant_id,location_id,id)=($1,$2,$3)', [...scope, key.id]);
    await audit(db, null, 'public_api.request', key.id, { subjectType: 'api_key', metadata });
    const { id, name, key_prefix, scopes, expires_at } = key;
    return { key: { id, name, key_prefix, scopes, expires_at } };
  });
  if (!result.key) {
    if (result.reason === 'missing_scope') throw new ForbiddenException('API key does not grant the required scope.');
    throw new UnauthorizedException('A valid API key is required.');
  }
  return result.key;
}

function page(req: Request) {
  return [parse(id.optional(), req.query.after) ?? null, parse(pageSize, req.query.limit) ?? 100] as const;
}

@Controller('public')
@Public()
export class PublicApiController {
  @Get('me')
  me(@Req() req: Request) {
    return authorize(req, 'me');
  }

  @Get('clients')
  async clients(@Req() req: Request) {
    await authorize(req, 'clients', 'clients:read');
    return (await pool.query(`SELECT id,name,email,phone FROM registry.client
      WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`, [tenant, ...page(req)])).rows;
  }

  @Post('clients')
  async createClient(@Req() req: Request, @Body() raw: unknown) {
    const key = await authorize(req, 'clients', 'clients:write');
    const input = parse(clientInput, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`INSERT INTO registry.client (tenant_id,name,email,phone)
        VALUES ($1,$2,$3,$4) RETURNING id,name,email,phone`, [tenant, input.name, input.email, input.phone]);
      await audit(db, null, 'client.created', row.id, { subjectType: 'client', metadata: { api_key_id: key.id } });
      await emitWebhookEvent('client.created', { id: row.id }, db);
      return row;
    });
  }

  @Get('patients')
  async patients(@Req() req: Request) {
    await authorize(req, 'patients', 'patients:read');
    return (await pool.query(`SELECT id,client_id,name,species,breed,sex,birth_date::text,status FROM registry.patient
      WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`, [tenant, ...page(req)])).rows;
  }

  @Get('appointments')
  async appointments(@Req() req: Request) {
    await authorize(req, 'appointments', 'appointments:read');
    return (await pool.query(`SELECT id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,status FROM scheduling.appointment
      WHERE (tenant_id,location_id)=($1,$2) AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT $4`, [...scope, ...page(req)])).rows;
  }

  @Get('invoices')
  async invoices(@Req() req: Request) {
    await authorize(req, 'invoices', 'billing:read');
    return (await pool.query(`SELECT id,visit_id,invoice_number,currency,total_minor,posted_at FROM billing.invoice
      WHERE (tenant_id,location_id)=($1,$2) AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT $4`, [...scope, ...page(req)])).rows;
  }
}
