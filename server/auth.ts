import {
  Body,
  CanActivate,
  Controller,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Patch,
  Post,
  Query,
  Req,
  Res,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Subject } from 'rxjs';
import { z } from 'zod';
import { resolvePermissions, type Permission, type PermissionGrant, type Role } from '../shared/rbac.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { parse } from './validation.js';

const scrypt = promisify(scryptCallback);

export const SESSION_COOKIE = 'ovc_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24;
const configuredIdleTimeout = Number(process.env.SESSION_IDLE_TIMEOUT_SECONDS ?? 1800);
const SESSION_IDLE_TIMEOUT_SECONDS = Number.isSafeInteger(configuredIdleTimeout) && configuredIdleTimeout > 0 &&
  configuredIdleTimeout <= SESSION_TTL_SECONDS ? configuredIdleTimeout : 1800;
export const activeSessionCondition = `revoked_at IS NULL AND expires_at > now()
  AND last_activity_at > now() - interval '${SESSION_IDLE_TIMEOUT_SECONDS} seconds'`;
const idleMessage = 'Your session timed out due to inactivity. Sign in again.';
const PUBLIC_KEY = 'ovc:public';
const PERMISSIONS_KEY = 'ovc:permissions';
const ANY_PERMISSION_KEY = 'ovc:any-permission';

export interface AuthUser {
  id: string;
  tenant_id: string;
  location_id: string;
  name: string;
  email: string;
  role: Role;
  themePreference: 'light' | 'dark';
  permissions: readonly Permission[];
}

export interface SessionRevocation {
  staffId?: string;
  tokenHash?: string;
  keepTokenHash?: string;
}

export const sessionRevocations = new Subject<SessionRevocation>();

export interface AuthedRequest extends Request {
  user?: AuthUser;
  sessionTokenHash?: string;
  sessionExpiresAt?: number;
}

export const Public = () => SetMetadata(PUBLIC_KEY, true);
export const RequirePermission = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);
export const RequireAnyPermission = (...permissions: Permission[]) => SetMetadata(ANY_PERMISSION_KEY, permissions);

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.user) throw new UnauthorizedException('Sign in to continue.');
  return req.user;
});

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const hash = (await scrypt(password, salt, 64) as Buffer).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function readSessionToken(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE) {
      const value = part.slice(idx + 1).trim();
      try {
        return value ? decodeURIComponent(value) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function cookieAttributes(req: Request, maxAge: number): string {
  const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
  const parts = [
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function setSessionCookie(req: Request, res: Response, token: string) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieAttributes(req, SESSION_TTL_SECONDS)}`);
}

function clearSessionCookie(req: Request, res: Response) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${cookieAttributes(req, 0)}`);
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = readSessionToken(req);
    if (!token) throw new UnauthorizedException('Sign in to continue.');

    const tokenHash = hashToken(token);
    const { user, expires_at } = await checkSession(tokenHash,
      req.get('x-ovc-passive') !== '1' && !req.get('accept')?.includes('text/event-stream'));
    const expectedStaff = req.get('x-ovc-expected-staff');
    if (expectedStaff && expectedStaff !== user.id) throw new UnauthorizedException('The active staff account changed. Sign in again.');
    req.user = user;
    req.sessionTokenHash = tokenHash;
    req.sessionExpiresAt = new Date(expires_at).getTime();

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, targets);
    if (required && required.length > 0) {
      for (const permission of required) {
        if (!user.permissions.includes(permission)) {
          await auditPermissionDenied(user, permission, req.method, req.path);
          throw new ForbiddenException('You do not have permission to perform this action.');
        }
      }
    }
    const alternatives = this.reflector.getAllAndOverride<Permission[]>(ANY_PERMISSION_KEY, targets);
    if (alternatives && !alternatives.some(permission => user.permissions.includes(permission))) {
      await auditPermissionDenied(user, alternatives, req.method, req.path);
      throw new ForbiddenException('You do not have permission to perform this action.');
    }
    return true;
  }
}

export function auditPermissionDenied(user: AuthUser, permission: Permission | readonly Permission[], method: string, path: string) {
  return audit(pool, user.id, 'auth.permission_denied', user.id, {
    outcome: 'denied', subjectType: 'staff', metadata: { permission, method, path },
  });
}

export function loadPermissionGrants(db: PoolClient, staffId: string) {
  return db.query<PermissionGrant>(`SELECT permission, effect, reason FROM identity.staff_permission_grant
    WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 ORDER BY permission`, [...scope, staffId]).then(result => result.rows);
}

export async function checkSession(tokenHash: string, touch: boolean) {
  const result = await transaction(async db => {
    const { rows: [row] } = await db.query<Omit<AuthUser, 'permissions'> & {
      expires_at: Date; absolute_active: boolean; active: boolean; idle_expired: boolean; revoked_at: Date | null;
    }>(`
      SELECT st.id, st.tenant_id, st.location_id, st.name, st.email, st.role, st.theme_preference AS "themePreference",
        se.expires_at, se.expires_at > now() AS absolute_active, st.active, se.revoked_at,
        se.idle_expired OR (se.revoked_at IS NULL AND
          se.last_activity_at <= clock_timestamp() - interval '${SESSION_IDLE_TIMEOUT_SECONDS} seconds') AS idle_expired
      FROM identity.session se
      JOIN identity.staff st
        ON (st.tenant_id, st.location_id, st.id) = (se.tenant_id, se.location_id, se.staff_id)
      WHERE se.token_hash=$1 AND se.tenant_id=$2 AND se.location_id=$3
      FOR UPDATE OF se
    `, [tokenHash, ...scope]);
    if (!row || !row.active || !row.absolute_active || (row.revoked_at && !row.idle_expired)) return null;
    if (row.idle_expired) {
      if (!row.revoked_at) {
        await db.query('UPDATE identity.session SET revoked_at=now(), idle_expired=true WHERE token_hash=$1', [tokenHash]);
        await audit(db, row.id, 'auth.session_idle_expired', row.id, { outcome: 'failure', subjectType: 'staff' });
        return { idle: true, revoked: true } as const;
      }
      return { idle: true, revoked: false } as const;
    }
    if (touch) await db.query('UPDATE identity.session SET last_activity_at=now() WHERE token_hash=$1', [tokenHash]);
    const { expires_at, absolute_active, active, idle_expired, revoked_at, ...staff } = row;
    const permissions = resolvePermissions(staff.role, await loadPermissionGrants(db, staff.id));
    return { user: { ...staff, permissions }, expires_at };
  });
  if (!result) throw new UnauthorizedException('Your session expired. Sign in again.');
  if ('idle' in result) {
    if (result.revoked) sessionRevocations.next({ tokenHash });
    throw new UnauthorizedException(idleMessage);
  }
  return result;
}

const sessionInfo = (expires_at: Date) => ({ expires_at, idle_timeout_seconds: SESSION_IDLE_TIMEOUT_SECONDS });
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const completeTokenSchema = z.object({ token: tokenSchema, password: z.string().min(8).max(200) });
const invalidToken = () => new UnauthorizedException('This link is invalid, expired, or already used.');

export async function invalidateStaffTokens(db: PoolClient, staffId: string) {
  await db.query(`UPDATE identity.staff_token SET used_at=now()
    WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND used_at IS NULL`, [...scope, staffId]);
}

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1).max(200),
  new_password: z.string().min(8).max(200),
});

const preferencesSchema = z.strictObject({ themePreference: z.enum(['light', 'dark']) });

@Controller('auth')
export class AuthController {
  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() raw: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { email, password } = parse(loginSchema, raw);
    const { rows: [staff] } = await pool.query<{
      id: string;
      tenant_id: string;
      location_id: string;
      name: string;
      email: string;
      role: Role;
      password_hash: string;
      active: boolean;
    }>(`
      SELECT id, tenant_id, location_id, name, email, role, password_hash, active
      FROM identity.staff
      WHERE tenant_id = $1 AND location_id = $2 AND lower(email) = lower($3)
    `, [...scope, email]);

    if (!staff || !staff.active || !(await verifyPassword(password, staff.password_hash))) {
      await audit(pool, null, 'auth.login_failed', staff?.id ?? tenant, {
        outcome: 'failure', subjectType: staff ? 'staff' : 'tenant', metadata: { email },
      });
      throw new UnauthorizedException('Invalid email or password.');
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const result = await transaction(async (db) => {
      const { rows: [current] } = await db.query<AuthUser & { active: boolean; password_hash: string }>(
        'SELECT id, tenant_id, location_id, name, email, role, theme_preference AS "themePreference", active, password_hash FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [tenant, staff.location_id, staff.id],
      );
      if (!current || !current.active || current.password_hash !== staff.password_hash ||
          current.email.toLowerCase() !== email.toLowerCase()) {
        await audit(db, null, 'auth.login_failed', staff.id, {
          outcome: 'failure', subjectType: 'staff', metadata: { email },
        });
        return null;
      }
      const { rows: [{ expires_at }] } = await db.query<{ expires_at: Date }>(`
        INSERT INTO identity.session (token_hash, tenant_id, location_id, staff_id, expires_at)
        VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)
        RETURNING expires_at
      `, [tokenHash, tenant, staff.location_id, staff.id, String(SESSION_TTL_SECONDS)]);
      await audit(db, staff.id, 'auth.login', staff.id);
      const { active, password_hash, ...identity } = current;
      return { user: { ...identity, permissions: resolvePermissions(current.role, await loadPermissionGrants(db, staff.id)) },
        session: sessionInfo(expires_at) };
    });

    if (!result) throw new UnauthorizedException('Invalid email or password.');
    setSessionCookie(req, res, token);
    return result;
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    if (req.sessionTokenHash) {
      await transaction(async (db) => {
        await db.query('UPDATE identity.session SET revoked_at = now() WHERE token_hash = $1', [req.sessionTokenHash]);
        await audit(db, user.id, 'auth.logout', user.id);
      });
      sessionRevocations.next({ tokenHash: req.sessionTokenHash });
    }
    clearSessionCookie(req, res);
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest) {
    return { user, session: sessionInfo(new Date(req.sessionExpiresAt!)) };
  }

  @Patch('preferences')
  async preferences(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { themePreference } = parse(preferencesSchema, raw);
    await pool.query(`UPDATE identity.staff SET theme_preference=$4
      WHERE (tenant_id, location_id, id)=($1,$2,$3)`, [user.tenant_id, user.location_id, user.id, themePreference]);
    return { themePreference };
  }

  @Get('sessions')
  async sessions(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest) {
    return (await pool.query(`SELECT created_at, expires_at, last_activity_at, token_hash=$4 AS current
      FROM identity.session WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3
        AND ${activeSessionCondition} ORDER BY current DESC, last_activity_at DESC`,
    [...scope, user.id, req.sessionTokenHash])).rows;
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  async revokeOthers(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest) {
    const revoked = await transaction(async db => {
      const { rowCount } = await db.query(`UPDATE identity.session SET revoked_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND token_hash<>$4 AND revoked_at IS NULL`,
      [...scope, user.id, req.sessionTokenHash]);
      await audit(db, user.id, 'auth.sessions_revoked', user.id, { subjectType: 'staff', metadata: { count: rowCount } });
      return rowCount;
    });
    sessionRevocations.next({ staffId: user.id, keepTokenHash: req.sessionTokenHash });
    return { revoked };
  }

  @Public()
  @Get('token-info')
  async tokenInfo(@Query('token') token: unknown) {
    const { rows: [link] } = await pool.query(`SELECT t.purpose, t.expires_at FROM identity.staff_token t
      JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(t.tenant_id,t.location_id,t.staff_id)
      WHERE t.tenant_id=$1 AND t.location_id=$2 AND t.token_hash=$3 AND t.used_at IS NULL
        AND t.expires_at > now() AND s.active = (t.purpose = 'recovery')`,
    [...scope, hashToken(parse(tokenSchema, token))]);
    if (!link) throw invalidToken();
    return link;
  }

  @Public()
  @Post('complete-token')
  @HttpCode(200)
  async completeToken(@Body() raw: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { token, password } = parse(completeTokenSchema, raw);
    const tokenHash = hashToken(token);
    await this.tokenInfo(token);
    const passwordHash = await hashPassword(password);
    const staffId = await transaction(async db => {
      const { rows: [target] } = await db.query<{ id: string; active: boolean }>(`
        SELECT s.id, s.active FROM identity.staff s
        JOIN identity.staff_token t ON (s.tenant_id,s.location_id,s.id)=(t.tenant_id,t.location_id,t.staff_id)
        WHERE s.tenant_id=$1 AND s.location_id=$2 AND t.token_hash=$3 FOR UPDATE OF s`, [...scope, tokenHash]);
      if (!target) throw invalidToken();
      const { rows: [link] } = await db.query<{ purpose: 'invite' | 'recovery' }>(`
        UPDATE identity.staff_token SET used_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND token_hash=$3 AND staff_id=$4 AND used_at IS NULL
          AND expires_at > clock_timestamp() AND $5::boolean = (purpose = 'recovery') RETURNING purpose`,
      [...scope, tokenHash, target.id, target.active]);
      if (!link) throw invalidToken();
      await db.query('UPDATE identity.staff SET password_hash=$4, active=true WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
        [...scope, target.id, passwordHash]);
      await invalidateStaffTokens(db, target.id);
      await db.query(`UPDATE identity.session SET revoked_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND revoked_at IS NULL`, [...scope, target.id]);
      await audit(db, target.id, link.purpose === 'invite' ? 'staff.invite_accepted' : 'auth.password_reset', target.id,
        { subjectType: 'staff' });
      return target.id;
    });
    sessionRevocations.next({ staffId });
    clearSessionCookie(req, res);
    return { ok: true };
  }

  @Post('password')
  @HttpCode(200)
  async changePassword(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Body() raw: unknown) {
    const { current_password, new_password } = parse(changePasswordSchema, raw);
    const { rows: [initial] } = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
      [...scope, user.id],
    );
    if (!initial || !(await verifyPassword(current_password, initial.password_hash))) {
      throw new UnauthorizedException('Current password is incorrect.');
    }
    const nextHash = await hashPassword(new_password);
    await transaction(async (db) => {
      const { rows: [staff] } = await db.query<{ password_hash: string }>(
        'SELECT password_hash FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [...scope, user.id],
      );
      if (!staff || staff.password_hash !== initial.password_hash) {
        throw new UnauthorizedException('Current password is incorrect.');
      }
      await db.query(
        'UPDATE identity.staff SET password_hash=$4 WHERE tenant_id=$1 AND location_id=$2 AND id=$3',
        [...scope, user.id, nextHash],
      );
      await invalidateStaffTokens(db, user.id);
      await db.query(
        'UPDATE identity.session SET revoked_at=now() WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND revoked_at IS NULL AND token_hash <> $4',
        [...scope, user.id, req.sessionTokenHash ?? ''],
      );
      await audit(db, user.id, 'auth.password_changed', user.id);
    });
    sessionRevocations.next({ staffId: user.id, keepTokenHash: req.sessionTokenHash });
    return { ok: true };
  }
}
