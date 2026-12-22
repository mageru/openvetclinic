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
  Post,
  Req,
  Res,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Subject } from 'rxjs';
import { z } from 'zod';
import { hasPermission, permissionsForRole, type Permission, type Role } from '../shared/rbac.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { parse } from './validation.js';

const scrypt = promisify(scryptCallback);

export const SESSION_COOKIE = 'ovc_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24;
const PUBLIC_KEY = 'ovc:public';
const PERMISSIONS_KEY = 'ovc:permissions';

export interface AuthUser {
  id: string;
  tenant_id: string;
  location_id: string;
  name: string;
  email: string;
  role: Role;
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
      return value ? decodeURIComponent(value) : null;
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
    const { rows: [row] } = await pool.query<{
      id: string;
      tenant_id: string;
      location_id: string;
      name: string;
      email: string;
      role: Role;
      expires_at: string;
    }>(`
      SELECT st.id, st.tenant_id, st.location_id, st.name, st.email, st.role, se.expires_at
      FROM identity.session se
      JOIN identity.staff st
        ON (st.tenant_id, st.location_id, st.id) = (se.tenant_id, se.location_id, se.staff_id)
      WHERE se.token_hash = $1
        AND se.tenant_id = $2
        AND se.location_id = $3
        AND se.revoked_at IS NULL
        AND se.expires_at > now()
        AND st.active = true
    `, [tokenHash, ...scope]);

    if (!row) throw new UnauthorizedException('Your session expired. Sign in again.');

    const { expires_at, ...staffRow } = row;
    const user: AuthUser = {
      ...staffRow,
      permissions: permissionsForRole(staffRow.role),
    };
    req.user = user;
    req.sessionTokenHash = tokenHash;
    req.sessionExpiresAt = new Date(expires_at).getTime();

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, targets);
    if (required && required.length > 0) {
      for (const permission of required) {
        if (!hasPermission(user.role, permission)) {
          throw new ForbiddenException('You do not have permission to perform this action.');
        }
      }
    }
    return true;
  }
}

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1).max(200),
  new_password: z.string().min(8).max(200),
});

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
      throw new UnauthorizedException('Invalid email or password.');
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    await transaction(async (db) => {
      const { rows: [current] } = await db.query<{ active: boolean; password_hash: string }>(
        'SELECT active, password_hash FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
        [tenant, staff.location_id, staff.id],
      );
      if (!current || !current.active || current.password_hash !== staff.password_hash) {
        throw new UnauthorizedException('Invalid email or password.');
      }
      await db.query(`
        INSERT INTO identity.session (token_hash, tenant_id, location_id, staff_id, expires_at)
        VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)
      `, [tokenHash, tenant, staff.location_id, staff.id, String(SESSION_TTL_SECONDS)]);
      await audit(db, staff.id, 'auth.login', staff.id);
    });

    setSessionCookie(req, res, token);
    const user: AuthUser = {
      id: staff.id,
      tenant_id: staff.tenant_id,
      location_id: staff.location_id,
      name: staff.name,
      email: staff.email,
      role: staff.role,
      permissions: permissionsForRole(staff.role),
    };
    return { user };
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
  me(@CurrentUser() user: AuthUser) {
    return { user };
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
