import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AA_TEXT_CONTRAST,
  DEFAULT_BRANDING,
  HEX_COLOR_RE,
  LOGO_DATA_URL_RE,
  MAX_LOGO_BYTES,
  MAX_LOGO_DATA_URL_LENGTH,
  THEME_PRESET_IDS,
  validateBrandingContrast,
  type ClinicBranding,
} from '../shared/branding.js';
import { dateFormats, supportedCurrency, supportedLocale, supportedTimeZone, timeFormats, weightUnits } from '../shared/localization.js';
import { canManageStaffRole, PERMISSIONS, ROLES, type Role } from '../shared/rbac.js';
import { activeSessionCondition, clearStaffMfa, CurrentUser, hashPassword, hashToken, invalidateMfaChallenges, invalidateStaffTokens, loadPermissionGrants,
  Public, RequirePermission, sessionRevocations, type AuthUser } from './auth.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { found, id, parse, required, text } from './validation.js';

const roleSchema = z.enum(ROLES);

const localizationSchema = z.object({
  locale: z.string().trim().max(64).refine(supportedLocale, 'Choose a supported locale, such as en-US.'),
  currency: z.string().trim().toUpperCase().refine(supportedCurrency, 'Choose an ISO currency with two decimal places, such as USD.'),
  time_zone: z.string().trim().max(100).refine(supportedTimeZone, 'Enter a valid IANA time zone, such as America/New_York.'),
  date_format: z.enum(dateFormats),
  time_format: z.enum(timeFormats),
  weight_unit: z.enum(weightUnits),
});
const localeFields = 'locale, currency, time_zone, date_format, time_format, weight_unit';

const createStaffSchema = z.object({
  name: required(100),
  email: z.string().trim().email().max(254),
  role: roleSchema,
  password: z.string().min(8).max(200).optional(),
});

const updateStaffSchema = z.object({
  name: required(100),
  email: z.string().trim().email().max(254),
  role: roleSchema,
  active: z.boolean(),
  password: z.union([z.literal(''), z.string().min(8).max(200)]).optional(),
});

const brandingSchema = z.object({
  clinic_name: required(100),
  location_name: required(100),
  tagline: required(60),
  logo_data_url: z.string().max(MAX_LOGO_DATA_URL_LENGTH).nullable(),
  theme_preset: z.enum(THEME_PRESET_IDS),
  primary_color: z.string().regex(HEX_COLOR_RE),
  sidebar_color: z.string().regex(HEX_COLOR_RE),
  accent_color: z.string().regex(HEX_COLOR_RE),
}).superRefine((value, ctx) => {
  if (value.logo_data_url !== null) {
    if (!LOGO_DATA_URL_RE.test(value.logo_data_url)) {
      ctx.addIssue({
        code: 'custom',
        path: ['logo_data_url'],
        message: 'Logo must be a PNG, JPEG, WebP, or GIF image.',
      });
      return;
    }
    const base64 = value.logo_data_url.slice(value.logo_data_url.indexOf(',') + 1);
    const decodedBytes = Buffer.byteLength(base64, 'base64');
    if (decodedBytes > MAX_LOGO_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['logo_data_url'],
        message: 'Logo image must be 512 KB or smaller.',
      });
    }
  }
});

const staffFields = 'id, name, email, role, active, created_at, mfa_enabled, mfa_required, mfa_enrolled_at';
const grantsSchema = z.object({
  grants: z.array(z.object({ permission: z.enum(PERMISSIONS), effect: z.enum(['grant', 'revoke']),
    reason: text(300).default('') })).max(PERMISSIONS.length)
    .refine(grants => new Set(grants.map(grant => grant.permission)).size === grants.length,
      'Each permission can only appear once.'),
});
const purposeSchema = z.object({ purpose: z.enum(['invite', 'recovery']) });

async function lockStaff(db: PoolClient, staffId: string) {
  const { rows: [target] } = await db.query<{ id: string; role: Role; active: boolean; email: string }>(
    'SELECT id, role, active, email FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND id=$3 FOR UPDATE',
    [...scope, staffId],
  );
  return found(target, 'Staff member');
}

async function requireStaffManager(db: PoolClient, user: AuthUser, target: { id: string; role: Role }) {
  const grants = await loadPermissionGrants(db, target.id);
  if (!canManageStaffRole(user, target.role, grants)) {
    throw new ForbiddenException('You cannot manage an account with permissions you do not have.');
  }
  return grants;
}

export async function loadBranding(): Promise<ClinicBranding> {
  const { rows: [row] } = await pool.query<ClinicBranding>(`
    SELECT t.name AS clinic_name,
      l.name AS location_name,
      COALESCE(b.tagline, $3) AS tagline,
      b.logo_data_url,
      COALESCE(b.theme_preset, $4) AS theme_preset,
      COALESCE(b.primary_color, $5) AS primary_color,
      COALESCE(b.sidebar_color, $6) AS sidebar_color,
      COALESCE(b.accent_color, $7) AS accent_color
    FROM identity.location l
    JOIN identity.tenant t ON t.id = l.tenant_id
    LEFT JOIN identity.branding b ON b.tenant_id = t.id
    WHERE l.tenant_id = $1 AND l.id = $2
  `, [
    ...scope,
    DEFAULT_BRANDING.tagline,
    DEFAULT_BRANDING.theme_preset,
    DEFAULT_BRANDING.primary_color,
    DEFAULT_BRANDING.sidebar_color,
    DEFAULT_BRANDING.accent_color,
  ]);
  return found(row, 'Clinic branding');
}

function handleStaffError(error: unknown): never {
  const pgError = error as { code?: string; constraint?: string };
  if (pgError.code === '23505' || pgError.constraint === 'staff_tenant_email') {
    throw new ConflictException('A staff account with this email already exists.');
  }
  throw error;
}

@Controller()
export class AdminController {
  @RequirePermission('branding.manage')
  @Get('clinic/localization')
  async getLocalization() {
    const { rows: [row] } = await pool.query(`SELECT ${localeFields} FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
    return found(row, 'Clinic');
  }

  @RequirePermission('branding.manage')
  @Put('clinic/localization')
  async updateLocalization(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(localizationSchema, raw);
    return transaction(async db => {
      const { rows: [zone] } = await db.query('SELECT name FROM pg_timezone_names WHERE name=$1', [input.time_zone]);
      if (!zone) throw new BadRequestException('Enter a time zone supported by the clinic database.');
      const { rows: [current] } = await db.query('SELECT currency FROM identity.location WHERE (tenant_id,id)=($1,$2) FOR UPDATE', scope);
      if (input.currency !== found(current, 'Clinic').currency) {
        const { rows: [records] } = await db.query(`SELECT
          EXISTS (SELECT 1 FROM billing.invoice WHERE tenant_id=$1) OR
          EXISTS (SELECT 1 FROM billing.payment WHERE tenant_id=$1) OR
          EXISTS (SELECT 1 FROM billing.credit_note WHERE tenant_id=$1) OR
          EXISTS (SELECT 1 FROM billing.deposit WHERE tenant_id=$1) OR
          EXISTS (SELECT 1 FROM billing.estimate_revision WHERE tenant_id=$1) OR
          EXISTS (SELECT 1 FROM billing.charge WHERE tenant_id=$1) AS has_billing`, [tenant]);
        if (records.has_billing) throw new BadRequestException('Clinic currency cannot be changed once billing records exist.');
      }
      const { rows: [row] } = await db.query(`UPDATE identity.location
        SET locale=$3, currency=$4, time_zone=$5, date_format=$6, time_format=$7, weight_unit=$8
        WHERE (tenant_id,id)=($1,$2) RETURNING ${localeFields}`,
      [...scope, input.locale, input.currency, input.time_zone, input.date_format, input.time_format, input.weight_unit]);
      await audit(db, user.id, 'clinic.localization_updated', scope[1], { metadata: input });
      return found(row, 'Clinic');
    });
  }

  @Public()
  @Get('branding')
  getBranding() {
    return loadBranding();
  }

  @RequirePermission('branding.manage')
  @Put('branding')
  async updateBranding(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(brandingSchema, raw);
    const failures = validateBrandingContrast(input).filter(pair => !pair.passes);
    if (failures.length) throw new BadRequestException('Increase contrast: ' +
      failures.map(({ label, ratio }) => `${label} is ${ratio.toFixed(3)}:1`).join('; ') +
      `. WCAG AA requires at least ${AA_TEXT_CONTRAST}:1 for each pair.`);
    await transaction(async (db) => {
      await db.query('UPDATE identity.tenant SET name=$2 WHERE id=$1', [tenant, input.clinic_name]);
      await db.query('UPDATE identity.location SET name=$3 WHERE tenant_id=$1 AND id=$2', [...scope, input.location_name]);
      await db.query(`
        INSERT INTO identity.branding (tenant_id, tagline, logo_data_url, theme_preset, primary_color, sidebar_color, accent_color, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, now())
        ON CONFLICT (tenant_id) DO UPDATE SET
          tagline = EXCLUDED.tagline,
          logo_data_url = EXCLUDED.logo_data_url,
          theme_preset = EXCLUDED.theme_preset,
          primary_color = EXCLUDED.primary_color,
          sidebar_color = EXCLUDED.sidebar_color,
          accent_color = EXCLUDED.accent_color,
          updated_at = now()
      `, [
        tenant,
        input.tagline,
        input.logo_data_url,
        input.theme_preset,
        input.primary_color.toLowerCase(),
        input.sidebar_color.toLowerCase(),
        input.accent_color.toLowerCase(),
      ]);
      await audit(db, user.id, 'branding.updated', tenant);
    });
    return loadBranding();
  }

  @RequirePermission('staff.read')
  @Get(['staff', 'admin/staff'])
  async listStaff() {
    return (await pool.query(`
      SELECT ${staffFields},
        COALESCE((SELECT json_agg(g ORDER BY g.permission) FROM (
          SELECT permission, effect, reason FROM identity.staff_permission_grant
          WHERE (tenant_id,location_id,staff_id)=(s.tenant_id,s.location_id,s.id)
        ) g), '[]') AS grants,
        (SELECT count(*)::int FROM identity.session
          WHERE (tenant_id,location_id,staff_id)=(s.tenant_id,s.location_id,s.id)
            AND ${activeSessionCondition}) AS active_session_count
      FROM identity.staff s
      WHERE s.tenant_id=$1 AND s.location_id=$2
      ORDER BY CASE role
        WHEN 'admin' THEN 1
        WHEN 'manager' THEN 2
        WHEN 'veterinarian' THEN 3
        WHEN 'technician' THEN 4
        WHEN 'receptionist' THEN 5
        WHEN 'kennel' THEN 6
        ELSE 7
      END, name, id
    `, scope)).rows;
  }

  @RequirePermission('staff.manage')
  @Post('staff')
  async createStaff(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(createStaffSchema, raw);
    if (!canManageStaffRole(user, input.role)) {
      throw new ForbiddenException('You cannot assign a role with permissions you do not have.');
    }
    const passwordHash = input.password ? await hashPassword(input.password) : '';
    return transaction(async (db) => {
      const { rows: [created] } = await db.query(`
        INSERT INTO identity.staff (tenant_id, location_id, name, email, role, password_hash, active)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING ${staffFields}
      `, [...scope, input.name, input.email.toLowerCase(), input.role, passwordHash, Boolean(input.password)]);
      await audit(db, user.id, 'staff.created', created.id, { subjectType: 'staff',
        metadata: { role: created.role, active: created.active } });
      return created;
    }).catch(handleStaffError);
  }

  @RequirePermission('staff.manage')
  @Put('staff/:staffId')
  async updateStaff(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string, @Body() raw: unknown) {
    const staffId = parse(id, rawId);
    const input = parse(updateStaffSchema, raw);
    const newPassword = input.password && input.password.length > 0 ? await hashPassword(input.password) : null;
    const result = await transaction(async (db) => {
      const { rows: activeAdmins } = !input.active || input.role !== 'admin'
        ? await db.query<{ id: string }>(
            "SELECT id FROM identity.staff WHERE tenant_id=$1 AND location_id=$2 AND role='admin' AND active=true ORDER BY id FOR UPDATE",
            scope,
          )
        : { rows: [] as { id: string }[] };
      const target = await lockStaff(db, staffId);
      const grants = await requireStaffManager(db, user, target);

      if (!canManageStaffRole(user, input.role, grants)) {
        throw new ForbiddenException('You cannot assign a role with permissions you do not have.');
      }

      const removingAdmin = target.role === 'admin' && target.active && (input.role !== 'admin' || !input.active);
      if (removingAdmin && activeAdmins.length <= 1) {
        throw new ConflictException('At least one active Admin account is required.');
      }

      if (staffId === user.id && !input.active) {
        throw new BadRequestException('You cannot deactivate your own account while signed in.');
      }
      if (input.active && !target.active && !newPassword) {
        const { rowCount } = await db.query(`SELECT 1 FROM identity.staff
          WHERE tenant_id=$1 AND location_id=$2 AND id=$3 AND password_hash <> ''`, [...scope, staffId]);
        if (!rowCount) throw new ConflictException('Set an initial password or use an invitation to activate this account.');
      }

      const { rows: [updated] } = await db.query(`
        UPDATE identity.staff
        SET name=$4, email=$5, role=$6, active=$7,
          password_hash = COALESCE($8, password_hash)
        WHERE tenant_id=$1 AND location_id=$2 AND id=$3
        RETURNING ${staffFields}
      `, [...scope, staffId, input.name, input.email.toLowerCase(), input.role, input.active, newPassword]);

      if (!input.active || newPassword !== null) {
        await db.query(
          'UPDATE identity.session SET revoked_at=now() WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND revoked_at IS NULL',
          [...scope, staffId],
        );
      }

      if (target.active !== input.active || target.role !== input.role ||
          target.email.toLowerCase() !== input.email.toLowerCase() || newPassword !== null) {
        await invalidateStaffTokens(db, staffId);
        await invalidateMfaChallenges(db, staffId);
      }
      if (input.role === 'admin' && target.role !== 'admin') {
        await db.query('DELETE FROM identity.staff_permission_grant WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3',
          [...scope, staffId]);
      }
      await audit(db, user.id, 'staff.updated', staffId, {
        subjectType: 'staff',
        actor: { name: user.name, email: user.email, role: user.role },
        metadata: {
          before: { role: target.role, active: target.active }, after: { role: updated.role, active: updated.active },
          password_changed: newPassword !== null,
        },
      });
      return updated;
    }).catch(handleStaffError);
    sessionRevocations.next({ staffId });
    return result;
  }

  @RequirePermission('staff.manage')
  @Put('staff/:staffId/grants')
  async updateGrants(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string, @Body() raw: unknown) {
    if (user.role !== 'admin') throw new ForbiddenException('Only an Admin can update permission grants.');
    const staffId = parse(id, rawId);
    const { grants } = parse(grantsSchema, raw);
    const result = await transaction(async db => {
      const target = await lockStaff(db, staffId);
      if (target.role === 'admin') throw new ForbiddenException('Admins always have all permissions.');
      const before = await loadPermissionGrants(db, staffId);
      await db.query('DELETE FROM identity.staff_permission_grant WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3',
        [...scope, staffId]);
      await db.query(`INSERT INTO identity.staff_permission_grant
        (tenant_id,location_id,staff_id,granted_by,permission,effect,reason)
        SELECT $1,$2,$3,$4,permission,effect,reason
        FROM jsonb_to_recordset($5::jsonb) AS g(permission text,effect text,reason text)`,
      [...scope, staffId, user.id, JSON.stringify(grants)]);
      const after = await loadPermissionGrants(db, staffId);
      await invalidateStaffTokens(db, staffId);
      await audit(db, user.id, 'staff.grants_updated', staffId, { subjectType: 'staff', metadata: { before, after } });
      return { grants: after };
    });
    sessionRevocations.next({ staffId });
    return result;
  }

  @RequirePermission('staff.manage')
  @Post('staff/:staffId/tokens')
  async issueToken(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string, @Body() raw: unknown) {
    const staffId = parse(id, rawId);
    const { purpose } = parse(purposeSchema, raw);
    const token = randomBytes(32).toString('base64url');
    return transaction(async db => {
      const target = await lockStaff(db, staffId);
      await requireStaffManager(db, user, target);
      if (target.active !== (purpose === 'recovery')) {
        throw new ConflictException('Invite links are for inactive accounts; recovery links are for active accounts.');
      }
      await invalidateStaffTokens(db, staffId);
      const { rows: [{ expires_at }] } = await db.query(`INSERT INTO identity.staff_token
        (token_hash,tenant_id,location_id,staff_id,purpose,created_by,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,now() + interval '24 hours') RETURNING expires_at`,
      [hashToken(token), ...scope, staffId, purpose, user.id]);
      await audit(db, user.id, purpose === 'invite' ? 'staff.invited' : 'auth.recovery_issued', staffId, { subjectType: 'staff' });
      return { token, purpose, expires_at, path: '#token/' + token };
    });
  }

  @RequirePermission('staff.manage')
  @Post('admin/staff/:staffId/mfa/reset')
  @HttpCode(200)
  async resetMfa(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string) {
    const staffId = parse(id, rawId);
    const updated = await transaction(async db => {
      const target = await lockStaff(db, staffId);
      await requireStaffManager(db, user, target);
      await clearStaffMfa(db, staffId);
      await db.query(`UPDATE identity.session SET revoked_at=now()
        WHERE (tenant_id,location_id,staff_id)=($1,$2,$3) AND revoked_at IS NULL`, [...scope, staffId]);
      await audit(db, user.id, 'staff.mfa_reset', staffId, { subjectType: 'staff' });
      return (await db.query(`SELECT ${staffFields} FROM identity.staff
        WHERE (tenant_id,location_id,id)=($1,$2,$3)`, [...scope, staffId])).rows[0];
    });
    sessionRevocations.next({ staffId });
    return updated;
  }

  @RequirePermission('staff.manage')
  @Patch('admin/staff/:staffId/mfa/policy')
  async setMfaPolicy(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string, @Body() raw: unknown) {
    const staffId = parse(id, rawId);
    const { mfa_required } = parse(z.object({ mfa_required: z.boolean() }), raw);
    return transaction(async db => {
      const target = await lockStaff(db, staffId);
      await requireStaffManager(db, user, target);
      const { rows: [updated] } = await db.query(`UPDATE identity.staff SET mfa_required=$4
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING ${staffFields}`, [...scope, staffId, mfa_required]);
      await audit(db, user.id, 'staff.mfa_policy_updated', staffId, { subjectType: 'staff', metadata: { mfa_required } });
      return updated;
    });
  }

  @RequirePermission('staff.manage')
  @Post('staff/:staffId/sessions/revoke')
  @HttpCode(200)
  async revokeStaffSessions(@CurrentUser() user: AuthUser, @Param('staffId') rawId: string) {
    const staffId = parse(id, rawId);
    const revoked = await transaction(async db => {
      const target = await lockStaff(db, staffId);
      await requireStaffManager(db, user, target);
      const { rowCount } = await db.query(`UPDATE identity.session SET revoked_at=now()
        WHERE tenant_id=$1 AND location_id=$2 AND staff_id=$3 AND revoked_at IS NULL`, [...scope, staffId]);
      await audit(db, user.id, 'staff.sessions_revoked', staffId, { subjectType: 'staff', metadata: { count: rowCount } });
      return rowCount;
    });
    sessionRevocations.next({ staffId });
    return { revoked };
  }
}
