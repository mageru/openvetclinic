import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode,
  NotFoundException, Param, Post, Put, Req, Res,
} from '@nestjs/common';
import {
  constants, createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, timingSafeEqual, verify,
  type JsonWebKey,
} from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { canManageStaffRole } from '../shared/rbac.js';
import {
  createSession, createStaffMfaChallenge, CurrentUser, hashToken, invalidateMfaChallenges, loadPermissionGrants, Public, RequirePermission,
  setOidcMfaCookie, setSessionCookie, type AuthUser,
} from './auth.js';
import { audit, location, pool, scope, transaction } from './db.js';
import { id, parse, required, text } from './validation.js';
import { resolvePublicDestination } from './webhooks.js';

const stateCookie = 'ovc_oidc_state';
const startPath = '/api/v1/auth/oidc/start';
const callbackPath = '/api/v1/auth/oidc/callback';
const stateTtlMs = 600_000;
const mfaMethods = new Set(['mfa', 'otp', 'hwk', 'swk', 'fido', 'webauthn']);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const shortToken = () => randomBytes(32).toString('base64url');
const allowLoopback = (url: URL) => process.env.NODE_ENV !== 'production' &&
  ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
const configDefaults = {
  enabled: false, provider_name: 'Single Sign-On', issuer_url: '', client_id: '', client_secret_encrypted: null,
  scopes: 'openid email profile', auto_link_by_email: true,
};
type Provider = Omit<typeof configDefaults, 'client_secret_encrypted'> & { client_secret_encrypted: string | null; version: string };
type Staff = Omit<AuthUser, 'permissions'> & { active: boolean };
type AuthState = { nonce_hash: string; code_verifier: string; redirect_uri: string; created_at: string };
const staffFields = 's.id, s.tenant_id, s.location_id, s.name, s.email, s.role, s.theme_preference AS "themePreference", s.mfa_enabled, s.mfa_required, s.active';
const configSchema = z.object({
  enabled: z.boolean(),
  provider_name: required(100),
  issuer_url: text(2048),
  client_id: text(512),
  client_secret: z.string().max(4096).optional(),
  clear_client_secret: z.boolean().optional(),
  scopes: required(512).refine(value => value.split(/ +/).includes('openid') &&
    /^[\x21\x23-\x5b\x5d-\x7e]+(?: +[\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value), 'Scopes must include openid.'),
  auto_link_by_email: z.boolean(),
});
const discoverySchema = z.object({
  issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(), jwks_uri: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});
type Discovery = z.infer<typeof discoverySchema>;
const jwtHeader = z.object({ alg: z.enum(['RS256', 'PS256', 'ES256']), kid: z.string().optional(), crit: z.never().optional() });
const jwtClaims = z.object({
  iss: z.string(), sub: z.string().min(1).max(255).regex(/^[\x21-\x7e]+$/),
  aud: z.union([z.string(), z.array(z.string()).nonempty()]), azp: z.string().optional(),
  exp: z.number(), iat: z.number(), nbf: z.number().optional(), nonce: z.string(),
  email: z.string().max(320).optional(), email_verified: z.boolean().optional(),
  amr: z.array(z.string()).optional(),
});

function oidcUrl(value: string, issuer = false) {
  const url = new URL(value);
  if (url.username || url.password || url.href.includes('#') || (issuer && url.href.includes('?')) ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowLoopback(url)))) {
    throw new Error('OIDC requires HTTPS and URLs without credentials or fragments.');
  }
  return url;
}

function validatedIssuer(value: string) {
  try { oidcUrl(value, true); return value; }
  catch { throw new BadRequestException('Enter an HTTPS issuer URL without credentials, query parameters, or a fragment.'); }
}

function callbackUrl(req: Request) {
  try {
    const configured = process.env.OIDC_CALLBACK_ORIGIN || process.env.APPOINTMENT_MESSAGE_ORIGIN;
    const url = oidcUrl(configured || `http://${req.get('host')}`, true);
    if ((!configured && !allowLoopback(url)) || url.pathname !== '/') return null;
    return url.origin + callbackPath;
  } catch { return null; }
}

function cookieOptions(req: Request) {
  return { path: callbackPath, httpOnly: true, sameSite: 'lax' as const, secure: callbackUrl(req)?.startsWith('https:') ?? false };
}

function oidcEncryptionKey() {
  const key = process.env.OIDC_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!key && process.env.NODE_ENV === 'production') throw new Error('Configure OIDC_ENCRYPTION_KEY or SESSION_SECRET.');
  return createHash('sha256').update('openvetclinic:staff-oidc:').update(key || 'ovc-dev-oidc-key').digest();
}

function encryptSecret(secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', oidcEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return 'enc:v1:' + [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join(':');
}

function decryptSecret(secret: string) {
  const envelope = /^enc:v1:([\w-]{16}):([\w-]{22}):([\w-]+)$/.exec(secret);
  if (!envelope) throw new Error('Invalid OIDC secret envelope.');
  const [, iv, tag, ciphertext] = envelope.map(part => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', oidcEncryptionKey(), iv!, { authTagLength: 16 });
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString('utf8');
}

class OidcResponseError extends Error {
  constructor(readonly status: number | undefined) {
    super('OIDC endpoint returned an unsuccessful status.');
  }
}

async function requestJson(url: URL, post?: { body: URLSearchParams; authorization?: string }): Promise<unknown> {
  const signal = AbortSignal.timeout(8_000);
  const destinations = await resolvePublicDestination(url, signal, allowLoopback(url));
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = post?.body.toString();
  for (const [index, destination] of destinations.entries()) {
    const result = await new Promise<string | undefined>((resolve, reject) => {
      const req = request(url, {
        method: post ? 'POST' : 'GET', agent: false, signal, family: destination.family,
        lookup: (_hostname, _options, callback) => callback(null, destination.address, destination.family),
        headers: {
          Accept: 'application/json',
          ...(body && { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }),
          ...(post?.authorization && { Authorization: post.authorization }),
        },
      }, response => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          response.destroy();
          reject(new OidcResponseError(response.statusCode));
          return;
        }
        let length = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > 256_000) {
            reject(new Error('OIDC response is too large.'));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        response.on('error', reject);
      });
      let connected = false;
      req.on('socket', socket => socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true; }));
      req.on('error', error => {
        if (connected || signal.aborted || index === destinations.length - 1) reject(error);
        else resolve(undefined);
      });
      req.end(body);
    });
    if (result !== undefined) return JSON.parse(result);
  }
  throw new Error('OIDC endpoint is unavailable.');
}

async function discover(issuer: string) {
  const url = oidcUrl(issuer, true);
  url.pathname = url.pathname.replace(/\/$/, '') + '/.well-known/openid-configuration';
  const metadata = discoverySchema.parse(await requestJson(url));
  if (metadata.issuer !== issuer ||
    (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256'))) {
    throw new Error('The discovered issuer or PKCE methods do not match.');
  }
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) oidcUrl(endpoint);
  return metadata;
}

async function exchange(provider: Provider, metadata: Discovery, state: AuthState, code: string) {
  const endpoint = oidcUrl(metadata.token_endpoint);
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: state.redirect_uri, code_verifier: state.code_verifier,
  });
  const readIdToken = async (authorization?: string) => z.object({ id_token: z.string().max(32_768) })
    .parse(await requestJson(endpoint, { body, authorization })).id_token;
  if (provider.client_secret_encrypted) {
    const secret = decryptSecret(provider.client_secret_encrypted);
    const methods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const supportsPost = methods.includes('client_secret_post');
    if (methods.includes('client_secret_basic')) {
      const encode = (value: string) => new URLSearchParams([['', value]]).toString().slice(1);
      const authorization = 'Basic ' + Buffer.from(encode(provider.client_id) + ':' + encode(secret)).toString('base64');
      try { return await readIdToken(authorization); }
      catch (error) {
        if (!supportsPost || !(error instanceof OidcResponseError) || (error.status !== 400 && error.status !== 401)) throw error;
      }
    }
    if (!supportsPost) throw new Error('No supported OIDC client authentication method.');
    body.set('client_secret', secret);
  }
  body.set('client_id', provider.client_id);
  return readIdToken();
}

async function verifyIdToken(provider: Provider, metadata: Discovery, token: string, nonceHash: string) {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid ID token.');
  const [header, payload, signature] = parts as [string, string, string];
  const decode = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  const { alg, kid } = jwtHeader.parse(decode(header));
  const { keys } = z.object({ keys: z.array(z.record(z.string(), z.unknown())).max(100) }).parse(
    await requestJson(oidcUrl(metadata.jwks_uri)),
  );
  const matches = keys.filter(key => (kid === undefined || key.kid === kid) &&
    (key.use === undefined || key.use === 'sig') && (key.alg === undefined || key.alg === alg) &&
    (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes('verify'))) &&
    (alg === 'ES256' ? key.kty === 'EC' && key.crv === 'P-256' : key.kty === 'RSA'));
  if (matches.length !== 1) throw new Error('No unique ID token signing key.');
  const key = createPublicKey({ key: matches[0] as JsonWebKey, format: 'jwk' });
  if (alg !== 'ES256' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('Invalid RSA signing key.');
  const options = alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' as const } : alg === 'PS256'
    ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : { key, padding: constants.RSA_PKCS1_PADDING };
  if (!verify('sha256', Buffer.from(header + '.' + payload), options, Buffer.from(signature, 'base64url'))) {
    throw new Error('Invalid ID token signature.');
  }
  const claims = jwtClaims.parse(decode(payload));
  const now = Date.now() / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== provider.issuer_url || !audiences.includes(provider.client_id) ||
    ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== provider.client_id) ||
    claims.exp <= now || claims.exp <= claims.iat || claims.iat > now + 60 ||
    (claims.nbf !== undefined && claims.nbf > now + 60) || hashToken(claims.nonce) !== nonceHash) {
    throw new Error('Invalid ID token claims.');
  }
  return claims;
}

async function loadProvider(db: Pool | PoolClient, lock = false) {
  return (await db.query<Provider>(`SELECT *, updated_at::text AS version FROM identity.oidc_provider
    WHERE (tenant_id,location_id)=($1,$2) ${lock ? 'FOR SHARE' : ''}`, scope)).rows[0];
}

async function adminConfig(req: Request) {
  const provider = await loadProvider(pool);
  const { enabled, provider_name, issuer_url, client_id, scopes, auto_link_by_email, client_secret_encrypted } = provider ?? configDefaults;
  const { rows: links } = await pool.query(`SELECT staff_id, issuer_url, subject, email, linked_at, last_login_at
    FROM identity.staff_oidc_identity WHERE (tenant_id,location_id,issuer_url)=($1,$2,$3) ORDER BY staff_id`, [...scope, issuer_url]);
  return { enabled, provider_name, issuer_url, client_id, scopes, auto_link_by_email,
    has_client_secret: !!client_secret_encrypted, callback_url: callbackUrl(req), links };
}

async function staffForLink(db: PoolClient, actor: AuthUser, staffId: string) {
  const { rows: [staff] } = await db.query<Staff>(
    `SELECT ${staffFields} FROM identity.staff s WHERE (s.tenant_id,s.location_id,s.id)=($1,$2,$3) FOR UPDATE`, [...scope, staffId]);
  if (!staff) throw new NotFoundException('Staff member not found.');
  if (!canManageStaffRole(actor, staff.role, await loadPermissionGrants(db, staff.id))) {
    throw new ForbiddenException('You cannot manage an account with permissions you do not have.');
  }
  return staff;
}

function oidcRedirect(req: Request, res: Response, path: string, sessionToken?: string) {
  if (sessionToken) setSessionCookie(req, res, sessionToken);
  res.clearCookie(stateCookie, cookieOptions(req));
  res.redirect(path);
}

async function loginFailure(req: Request, res: Response, reason: string) {
  await audit(pool, null, 'auth.oidc_login_failed', location, { subjectType: 'location', outcome: 'failure', reason });
  oidcRedirect(req, res, '/?sso_error=' + (reason === 'not_linked_or_inactive' ? 'account' : 'signin'));
}

@Controller()
export class OidcController {
  @Public()
  @Get('auth/oidc/status')
  async status(@Req() req: Request) {
    const provider = await loadProvider(pool);
    return provider?.enabled && callbackUrl(req) ? { enabled: true, provider_name: provider.provider_name } : { enabled: false };
  }

  @Public()
  @Get('auth/oidc/start')
  async start(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const provider = await loadProvider(pool);
    const redirectUri = callbackUrl(req);
    if (!provider?.enabled || !redirectUri) return loginFailure(req, res, 'not_configured');
    const callback = new URL(redirectUri);
    const protocol = req.secure || req.get('x-forwarded-proto') === 'https' ? 'https:' : 'http:';
    if (req.query.canonical !== '1' && (protocol !== callback.protocol || req.get('host')?.toLowerCase() !== callback.host)) {
      return res.redirect(callback.origin + startPath + '?canonical=1');
    }
    let metadata: Discovery;
    try { metadata = await discover(provider.issuer_url); }
    catch { return loginFailure(req, res, 'discovery_failed'); }
    const state = shortToken(), nonce = shortToken(), verifier = shortToken();
    const stateHash = hashToken(state);
    const created = await transaction(async db => {
      const current = await loadProvider(db, true);
      if (!current?.enabled || current.version !== provider.version) return false;
      await db.query('DELETE FROM identity.oidc_auth_state WHERE expires_at <= now()');
      await db.query(`INSERT INTO identity.oidc_auth_state
        (state_hash,tenant_id,location_id,nonce_hash,code_verifier,redirect_uri,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')`,
      [stateHash, ...scope, hashToken(nonce), verifier, redirectUri]);
      return true;
    });
    if (!created) return loginFailure(req, res, 'configuration_changed');
    const authorization = oidcUrl(metadata.authorization_endpoint);
    for (const [key, value] of Object.entries({
      response_type: 'code', response_mode: 'query', client_id: provider.client_id, redirect_uri: redirectUri,
      scope: provider.scopes, state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })) authorization.searchParams.set(key, value);
    res.cookie(stateCookie, stateHash, { ...cookieOptions(req), maxAge: stateTtlMs });
    res.redirect(authorization.href);
  }

  @Public()
  @Get('auth/oidc/callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const { state, code, error, iss } = req.query;
    const cookie = req.headers.cookie?.split(';').map(part => part.trim())
      .filter(part => part.startsWith(stateCookie + '=')).map(part => part.slice(stateCookie.length + 1));
    if (typeof state !== 'string' || !tokenPattern.test(state) || cookie?.length !== 1 || !/^[a-f0-9]{64}$/.test(cookie[0]!)) {
      return loginFailure(req, res, 'invalid_state');
    }
    const stateHash = hashToken(state);
    if (!timingSafeEqual(Buffer.from(cookie[0]!), Buffer.from(stateHash))) return loginFailure(req, res, 'invalid_state');
    const { rows: [authState] } = await pool.query<AuthState>(`UPDATE identity.oidc_auth_state
      SET used_at=now(), code_verifier='' FROM (SELECT state_hash, code_verifier FROM identity.oidc_auth_state WHERE state_hash=$3) AS old
      WHERE (tenant_id,location_id)=($1,$2) AND identity.oidc_auth_state.state_hash=old.state_hash AND used_at IS NULL AND expires_at>now()
      RETURNING nonce_hash, old.code_verifier, redirect_uri, created_at::text`, [...scope, stateHash]);
    if (!authState || authState.redirect_uri !== callbackUrl(req)) return loginFailure(req, res, 'invalid_state');
    if (error !== undefined || typeof code !== 'string' || !code || code.length > 8192) return loginFailure(req, res, 'no_code');
    const provider = (await pool.query<Provider>(`SELECT *, updated_at::text AS version FROM identity.oidc_provider
      WHERE (tenant_id,location_id)=($1,$2) AND enabled AND updated_at <= $3::timestamptz`, [...scope, authState.created_at])).rows[0];
    if (!provider || (iss !== undefined && iss !== provider.issuer_url)) return loginFailure(req, res, 'configuration_changed');
    let claims: z.infer<typeof jwtClaims>;
    try {
      const metadata = await discover(provider.issuer_url);
      const token = await exchange(provider, metadata, authState, code);
      claims = await verifyIdToken(provider, metadata, token, authState.nonce_hash);
    } catch { return loginFailure(req, res, 'token_verification_failed'); }
    const sessionToken = shortToken();
    const outcome = await transaction(async db => {
      const current = await loadProvider(db, true);
      if (!current?.enabled || current.version !== provider.version) return 'configuration_changed';
      const identity = [...scope, provider.issuer_url, claims.sub];
      let { rows: [staff] } = await db.query<Staff>(`SELECT ${staffFields} FROM identity.staff_oidc_identity i
        JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(i.tenant_id,i.location_id,i.staff_id)
        WHERE (i.tenant_id,i.location_id,i.issuer_url,i.subject)=($1,$2,$3,$4) FOR UPDATE OF s,i`, identity);
      if (!staff && provider.auto_link_by_email && claims.email && claims.email_verified === true) {
        const { rows } = await db.query<Staff>(`SELECT ${staffFields} FROM identity.staff s
          WHERE (s.tenant_id,s.location_id)=($1,$2) AND lower(s.email)=lower($3) AND s.active FOR UPDATE`, [...scope, claims.email]);
        if (rows.length !== 1) return 'not_linked_or_inactive';
        staff = rows[0];
        const inserted = await db.query(`INSERT INTO identity.staff_oidc_identity (tenant_id,location_id,issuer_url,subject,staff_id,email)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [...identity, staff!.id, claims.email]);
        if (!inserted.rowCount) return 'not_linked_or_inactive';
        await audit(db, staff!.id, 'auth.oidc_identity_linked', staff!.id, { subjectType: 'staff' });
      }
      if (!staff?.active) return 'not_linked_or_inactive';
      if (staff.mfa_enabled && !claims.amr?.some(method => mfaMethods.has(method))) {
        await createStaffMfaChallenge(db, staff.id, sessionToken, 'auth.oidc_mfa_challenge');
        return 'mfa';
      }
      await db.query(`UPDATE identity.staff_oidc_identity SET last_login_at=now()
        WHERE (tenant_id,location_id,issuer_url,subject)=($1,$2,$3,$4)`, identity);
      await createSession(db, staff, hashToken(sessionToken));
      await audit(db, staff.id, 'auth.oidc_login', staff.id, { subjectType: 'staff' });
      return null;
    });
    if (outcome === 'mfa') {
      setOidcMfaCookie(req, res, sessionToken);
      return oidcRedirect(req, res, '/?sso_mfa=1');
    }
    if (outcome) return loginFailure(req, res, outcome);
    oidcRedirect(req, res, '/?sso_login=1', sessionToken);
  }

  @RequirePermission('staff.manage')
  @Get('admin/oidc')
  config(@Req() req: Request) {
    return adminConfig(req);
  }

  @RequirePermission('staff.manage')
  @Put('admin/oidc')
  async saveConfig(@Req() req: Request, @CurrentUser() actor: AuthUser, @Body() body: unknown) {
    if (actor.role !== 'admin') throw new ForbiddenException('Only clinic administrators can change the trusted sign-in provider.');
    const input = parse(configSchema, body);
    if (input.issuer_url) validatedIssuer(input.issuer_url);
    if (input.enabled && (!input.issuer_url || !input.client_id || !callbackUrl(req))) {
      throw new BadRequestException('Set an issuer URL, client ID, and callback origin before enabling single sign-on.');
    }
    let encrypted: string | null = null;
    if (!input.clear_client_secret && input.client_secret?.trim()) {
      try { encrypted = encryptSecret(input.client_secret); }
      catch { throw new BadRequestException('Set OIDC_ENCRYPTION_KEY or SESSION_SECRET before saving a client secret.'); }
    }
    await transaction(async db => {
      await db.query(`INSERT INTO identity.oidc_provider AS p
        (tenant_id,location_id,enabled,provider_name,issuer_url,client_id,client_secret_encrypted,scopes,auto_link_by_email,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (tenant_id,location_id) DO UPDATE SET enabled=excluded.enabled,provider_name=excluded.provider_name,
          issuer_url=excluded.issuer_url,client_id=excluded.client_id,scopes=excluded.scopes,auto_link_by_email=excluded.auto_link_by_email,
          client_secret_encrypted=CASE WHEN $11 THEN NULL WHEN excluded.client_secret_encrypted IS NOT NULL
            THEN excluded.client_secret_encrypted WHEN p.issuer_url=excluded.issuer_url AND p.client_id=excluded.client_id
            THEN p.client_secret_encrypted ELSE NULL END,updated_by=excluded.updated_by,updated_at=clock_timestamp()`,
      [...scope, input.enabled, input.provider_name, input.issuer_url, input.client_id, encrypted,
        input.scopes.replace(/ +/g, ' '), input.auto_link_by_email, actor.id, input.clear_client_secret ?? false]);
      await audit(db, actor.id, 'admin.oidc_config_updated', location,
        { subjectType: 'location', metadata: { enabled: input.enabled, auto_link_by_email: input.auto_link_by_email } });
    });
    return adminConfig(req);
  }

  @RequirePermission('staff.manage')
  @Post('admin/oidc/test')
  @HttpCode(200)
  async testDiscovery(@Body() body: unknown) {
    const input = parse(z.object({ issuer_url: text(2048).optional() }), body);
    const issuer = validatedIssuer(input.issuer_url || (await loadProvider(pool))?.issuer_url || '');
    try { return await discover(issuer); }
    catch { throw new BadRequestException('Discovery failed. Check the issuer URL and its HTTPS OIDC metadata.'); }
  }

  @RequirePermission('staff.manage')
  @Put('admin/staff/:id/oidc-link')
  async link(@CurrentUser() actor: AuthUser, @Param('id') staffId: string, @Body() body: unknown) {
    const { subject } = parse(z.object({ subject: required(255).regex(/^[\x21-\x7e]+$/) }), body);
    try {
      return await transaction(async db => {
        const provider = await loadProvider(db, true);
        if (!provider?.issuer_url) throw new BadRequestException('Save an OIDC issuer before linking staff.');
        const staff = await staffForLink(db, actor, parse(id, staffId));
        const { rows: [link] } = await db.query(`INSERT INTO identity.staff_oidc_identity AS i
          (tenant_id,location_id,issuer_url,subject,staff_id,email) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (tenant_id,location_id,staff_id,issuer_url) DO UPDATE SET subject=excluded.subject,
          email=excluded.email,linked_at=now(),last_login_at=CASE WHEN i.subject=excluded.subject THEN i.last_login_at END
          RETURNING staff_id,issuer_url,subject,email,linked_at,last_login_at`, [...scope, provider.issuer_url, subject, staff.id, staff.email]);
        await audit(db, actor.id, 'admin.oidc_identity_linked', staff.id, { subjectType: 'staff' });
        return link;
      });
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') throw new ConflictException('This OIDC subject is already linked to another staff member.');
      throw error;
    }
  }

  @RequirePermission('staff.manage')
  @Delete('admin/staff/:id/oidc-link')
  async unlink(@CurrentUser() actor: AuthUser, @Param('id') staffId: string) {
    await transaction(async db => {
      const provider = await loadProvider(db, true);
      if (!provider?.issuer_url) throw new NotFoundException('OIDC identity link not found.');
      const staff = await staffForLink(db, actor, parse(id, staffId));
      const result = await db.query(`DELETE FROM identity.staff_oidc_identity
        WHERE (tenant_id,location_id,issuer_url,staff_id)=($1,$2,$3,$4)`, [...scope, provider.issuer_url, staff.id]);
      if (!result.rowCount) throw new NotFoundException('OIDC identity link not found.');
      await invalidateMfaChallenges(db, staff.id);
      await audit(db, actor.id, 'admin.oidc_identity_unlinked', staff.id, { subjectType: 'staff' });
    });
    return { unlinked: true };
  }
}
