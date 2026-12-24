import {
  BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Param, Post, Put,
  Query, Res, StreamableFile,
} from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { dicomDate, isDicom } from '../shared/dicom.js';
import { imagingModalities } from '../shared/imaging.js';
import { dicomMaxBytes } from '../shared/labs.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { labPatient } from './labs.js';
import { found, id, parse, required, text } from './validation.js';
import { resolvePublicDestination } from './webhooks.js';

const uid = z.string().max(64).regex(/^[0-9]+(\.[0-9]+)*$/, 'Enter a valid DICOM UID.');
const configInput = z.object({
  enabled: z.boolean(),
  base_url: text(2048),
  auth_type: z.enum(['none', 'basic', 'bearer']),
  username: text(200).refine(value => !value.includes(':'), 'Usernames cannot contain a colon.').default(''),
  secret: z.string().max(4096).regex(/^[^\r\n]*$/).optional(),
});
type Config = {
  enabled: boolean; base_url: string; auth_type: 'none' | 'basic' | 'bearer'; username: string; secret_encrypted: string | null;
};
const defaults: Config = { enabled: false, base_url: '', auth_type: 'none', username: '', secret_encrypted: null };

// Clinic PACS servers usually sit on the LAN, which only the server operator may open up.
const allowPrivate = () => process.env.PACS_ALLOW_PRIVATE_NETWORK === '1';
const privateNetworks = new BlockList();
for (const [ip, bits] of [['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  privateNetworks.addSubnet(ip, bits, 'ipv4');
}
privateNetworks.addSubnet('::1', 128, 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');

function pacsUrl(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new BadRequestException('Enter the DICOMweb root URL of your PACS.'); }
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && allowPrivate()))) {
    throw new BadRequestException('Use an HTTPS DICOMweb URL without credentials, query, or fragment. HTTP needs PACS_ALLOW_PRIVATE_NETWORK=1.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/';
  return url;
}

async function destinations(url: URL, signal: AbortSignal) {
  if (allowPrivate()) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const found = await lookup(host, { all: true });
    if (found.length && found.every(({ address, family }) => privateNetworks.check(address, family === 4 ? 'ipv4' : 'ipv6'))) return found;
  }
  if (url.protocol !== 'https:') throw new BadRequestException('Plain HTTP is only allowed for a PACS on a private network. Use HTTPS.');
  return resolvePublicDestination(url, signal, false);
}

function encryptionKey() {
  const key = process.env.PACS_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!key && process.env.NODE_ENV === 'production') throw new BadRequestException('Set PACS_ENCRYPTION_KEY or SESSION_SECRET before using PACS credentials.');
  return createHash('sha256').update('openvetclinic:pacs:').update(key || 'ovc-dev-pacs-key').digest();
}

function encrypt(secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return 'enc:v1:' + [iv, cipher.getAuthTag(), data].map(part => part.toString('base64url')).join(':');
}

function decrypt(stored: string) {
  try {
    const [iv, tag, data] = stored.replace(/^enc:v1:/, '').split(':').map(part => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv!, { authTagLength: 16 });
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(data!), decipher.final()]).toString('utf8');
  } catch {
    throw new ConflictException('The stored PACS credential cannot be read. An administrator must save it again.');
  }
}

async function loadConfig(db: Pool | PoolClient = pool) {
  return (await db.query<Config>('SELECT * FROM integrations.pacs_config WHERE (tenant_id,location_id)=($1,$2)', scope)).rows[0] ?? defaults;
}

function summary({ secret_encrypted, enabled, base_url, auth_type, username }: Config) {
  return { enabled, base_url, auth_type, username, has_secret: !!secret_encrypted };
}

async function activeConfig() {
  const config = await loadConfig();
  if (!config.enabled) throw new ConflictException('No PACS is connected. Uploaded DICOM files can still be viewed.');
  return config;
}

/** GET below the configured DICOMweb root. Redirects are not followed. */
async function pacsGet(config: Config, path: string, accept: string, limit: number) {
  const url = new URL(path, pacsUrl(config.base_url));
  const headers: Record<string, string> = { Accept: accept };
  if (config.auth_type !== 'none') {
    const secret = decrypt(config.secret_encrypted ?? '');
    headers.Authorization = config.auth_type === 'bearer' ? 'Bearer ' + secret
      : 'Basic ' + Buffer.from(config.username + ':' + secret).toString('base64');
  }
  const signal = AbortSignal.timeout(20_000);
  try {
    const [destination] = await destinations(url, signal);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return await new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
      const req = request(url, {
        agent: false, signal, headers, family: destination!.family,
        lookup: (_host, _options, callback) => callback(null, destination!.address, destination!.family),
      }, response => {
        const chunks: Buffer[] = [];
        let length = 0;
        response.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > limit) { reject(new Error('response too large')); response.destroy(); } else chunks.push(chunk);
        });
        response.on('end', () => resolve({
          status: response.statusCode ?? 0, type: response.headers['content-type'] ?? '', body: Buffer.concat(chunks),
        }));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw new BadGatewayException('The PACS could not be reached. Check the address and that it is running.');
  }
}

type Dataset = Record<string, { Value?: unknown[] } | undefined>;

async function qido(config: Config, path: string) {
  const res = await pacsGet(config, path, 'application/dicom+json', 4 * 1024 * 1024);
  if (res.status === 204) return [];
  if (res.status !== 200) throw new BadGatewayException(`The PACS rejected the request (HTTP ${res.status}).`);
  try { return z.array(z.record(z.string(), z.any())).parse(res.body.length ? JSON.parse(res.body.toString('utf8')) : []) as Dataset[]; }
  catch { throw new BadGatewayException('The PACS did not return DICOMweb JSON. Check the DICOMweb root URL.'); }
}

function tag(data: Dataset, key: string) {
  return (data[key]?.Value ?? []).map(value => typeof value === 'object' && value
    ? String((value as { Alphabetic?: unknown }).Alphabetic ?? '') : String(value)).join(', ');
}

const studyFields = ['00080020', '00080050', '00080061', '00081030', '00100010', '00100020']
  .map(field => '&includefield=' + field).join('');

function study(data: Dataset) {
  const date = dicomDate(tag(data, '00080020'));
  return {
    study_instance_uid: tag(data, '0020000D'), accession_number: tag(data, '00080050').slice(0, 64),
    modality: (tag(data, '00080061') || tag(data, '00080060')).slice(0, 64), description: tag(data, '00081030').slice(0, 200),
    study_date: z.iso.date().safeParse(date).success ? date : null,
    patient_name: tag(data, '00100010').replaceAll('^', ' ').trim(), patient_identifier: tag(data, '00100020'),
  };
}

/** First part of a multipart/related WADO-RS response. */
function dicomPart(body: Buffer, type: string) {
  const boundary = /boundary="?([^";,]+)"?/i.exec(type)?.[1];
  if (!boundary) return body;
  const start = body.indexOf('\r\n\r\n');
  const end = body.indexOf('\r\n--' + boundary, start + 4);
  return start < 0 || end < 0 ? Buffer.alloc(0) : body.subarray(start + 4, end);
}

@RequirePermission('integrations.manage')
@Controller('integrations/pacs')
export class PacsSettingsController {
  @Get()
  async read() {
    return { ...summary(await loadConfig()), private_network_allowed: allowPrivate() };
  }

  @Put()
  async save(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(configInput, raw);
    const baseUrl = input.base_url ? pacsUrl(input.base_url).href : '';
    if (input.enabled && !baseUrl) throw new BadRequestException('Enter the DICOMweb root URL before enabling PACS.');
    if (input.enabled && input.auth_type === 'basic' && !input.username) throw new BadRequestException('Enter the PACS username.');
    return transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['pacs:' + scope.join(':')]);
      const current = await loadConfig(db);
      // A saved credential is never carried over to a different server or authentication scheme.
      const keep = current.base_url === baseUrl && current.auth_type === input.auth_type && current.username === input.username;
      const secret = input.auth_type === 'none' ? null : input.secret ? encrypt(input.secret) : keep ? current.secret_encrypted : null;
      if (input.enabled && input.auth_type !== 'none' && !secret) throw new BadRequestException('Enter the PACS password or token.');
      const { rows: [row] } = await db.query<Config>(`INSERT INTO integrations.pacs_config
        (tenant_id,location_id,enabled,base_url,auth_type,username,secret_encrypted,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,location_id) DO UPDATE SET enabled=$3,base_url=$4,
          auth_type=$5,username=$6,secret_encrypted=$7,updated_by=$8,updated_at=now() RETURNING *`,
      [...scope, input.enabled, baseUrl, input.auth_type, input.username, secret, user.id]);
      await audit(db, user.id, 'integrations.pacs.updated', scope[1]!, {
        subjectType: 'pacs_config', metadata: { enabled: input.enabled, auth_type: input.auth_type },
      });
      return { ...summary(row!), private_network_allowed: allowPrivate() };
    });
  }

  @Post('test')
  @HttpCode(200)
  async test() {
    const config = await loadConfig();
    if (!config.base_url) throw new ConflictException('Save the PACS settings first.');
    await qido(config, 'studies?limit=1');
    return { ok: true };
  }
}

const orderInput = z.object({ modality: z.enum(Object.keys(imagingModalities) as (keyof typeof imagingModalities)[]), description: required(200) });
const linkInput = z.object({ study_instance_uid: uid, order_id: id.nullish() });
const searchInput = z.object({
  patient_name: text(100).optional(), patient_id: text(64).optional(), accession_number: text(64).optional(), study_date: z.iso.date().or(z.literal('')).optional(),
});

@Controller('imaging')
export class ImagingController {
  @RequirePermission('clinical.read')
  @Get('status')
  async status() {
    return { pacs: (await loadConfig()).enabled };
  }

  @RequirePermission('clinical.read')
  @Get('worklist')
  async worklist(@CurrentUser() user: AuthUser) {
    return transaction(async db => {
      const { rows } = await db.query(`SELECT o.*,p.name AS patient_name,c.name AS client_name,s.name AS ordered_by_name
        FROM clinical.imaging_order o
        JOIN registry.patient p ON (p.tenant_id,p.id)=(o.tenant_id,o.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(o.tenant_id,o.location_id,o.ordered_by)
        WHERE o.tenant_id=$1 AND o.location_id=$2 AND o.status='requested' ORDER BY o.created_at,o.id`, scope);
      await audit(db, user.id, 'imaging.worklist.viewed', scope[1]!);
      return rows;
    });
  }

  @RequirePermission('clinical.write')
  @Get('studies')
  async search(@CurrentUser() user: AuthUser, @Query() raw: unknown) {
    const filters = parse(searchInput, raw);
    const query = new URLSearchParams();
    // Strip DICOM matching syntax so input is matched literally.
    const literal = (value: string) => value.replace(/[*?\\]/g, '');
    if (literal(filters.patient_name ?? '')) query.set('PatientName', '*' + literal(filters.patient_name!) + '*');
    if (literal(filters.patient_id ?? '')) query.set('PatientID', literal(filters.patient_id!));
    if (literal(filters.accession_number ?? '')) query.set('AccessionNumber', literal(filters.accession_number!));
    if (filters.study_date) query.set('StudyDate', filters.study_date.replaceAll('-', ''));
    if (![...query].length) throw new BadRequestException('Enter a patient name, patient ID, accession number, or study date.');
    query.set('limit', '50');
    const rows = (await qido(await activeConfig(), 'studies?' + query + studyFields)).map(study)
      .filter(row => uid.safeParse(row.study_instance_uid).success);
    await audit(pool, user.id, 'imaging.pacs.searched', scope[1]!, { metadata: { results: rows.length } });
    return rows;
  }
}

@Controller('patients/:patientId/imaging')
export class PatientImagingController {
  @RequirePermission('clinical.read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string) {
    const patientId = parse(id, rawPatient);
    return transaction(async db => {
      await labPatient(db, patientId);
      const args = [...scope, patientId];
      const { rows: orders } = await db.query(`SELECT * FROM clinical.imaging_order
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY created_at DESC,id`, args);
      const { rows: studies } = await db.query(`SELECT *,study_date::text AS study_date FROM clinical.imaging_study
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY created_at DESC,id`, args);
      await audit(db, user.id, 'imaging.patient.viewed', patientId);
      return { orders, studies };
    });
  }

  @RequirePermission('clinical.write')
  @Post('orders')
  async order(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const input = parse(orderInput, raw);
    return transaction(async db => {
      await labPatient(db, patientId);
      const { rows: [row] } = await db.query(`INSERT INTO clinical.imaging_order
        (tenant_id,location_id,patient_id,modality,description,accession_number,ordered_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [...scope, patientId, input.modality, input.description, 'OVC' + randomBytes(6).toString('hex').toUpperCase(), user.id]);
      await audit(db, user.id, 'imaging.order.created', row.id, { subjectType: 'imaging_order' });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('orders/:orderId/cancel')
  @HttpCode(200)
  async cancel(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('orderId') rawOrder: string) {
    const patientId = parse(id, rawPatient);
    const orderId = parse(id, rawOrder);
    return transaction(async db => {
      const row = found((await db.query(`UPDATE clinical.imaging_order SET status='cancelled'
        WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4) AND status='requested' RETURNING *`,
      [...scope, patientId, orderId])).rows[0], 'Open imaging order');
      await audit(db, user.id, 'imaging.order.cancelled', orderId, { subjectType: 'imaging_order' });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Post('studies')
  async link(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const input = parse(linkInput, raw);
    const config = await activeConfig();
    // Study details come from the PACS, not the browser.
    const data = (await qido(config, 'studies?StudyInstanceUID=' + input.study_instance_uid + studyFields))
      .map(study).find(row => row.study_instance_uid === input.study_instance_uid);
    const s = found(data, 'PACS study');
    return transaction(async db => {
      await labPatient(db, patientId);
      if (input.order_id) {
        found((await db.query(`UPDATE clinical.imaging_order SET status='completed'
          WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4) AND status<>'cancelled' RETURNING id`,
        [...scope, patientId, input.order_id])).rows[0], 'Patient imaging order');
      }
      const { rows: [row] } = await db.query(`INSERT INTO clinical.imaging_study
        (tenant_id,location_id,patient_id,order_id,study_instance_uid,accession_number,modality,description,study_date,linked_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant_id,location_id,study_instance_uid) DO NOTHING
        RETURNING *,study_date::text AS study_date`,
      [...scope, patientId, input.order_id ?? null, s.study_instance_uid, s.accession_number, s.modality, s.description, s.study_date, user.id]);
      if (!row) throw new ConflictException('This study is already linked to a patient. Unlink it there first.');
      await audit(db, user.id, 'imaging.study.linked', row.id, { subjectType: 'imaging_study', metadata: { patient_id: patientId } });
      return row;
    });
  }

  @RequirePermission('clinical.write')
  @Delete('studies/:studyId')
  async unlink(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('studyId') rawStudy: string) {
    const patientId = parse(id, rawPatient);
    const studyId = parse(id, rawStudy);
    return transaction(async db => {
      const row = found((await db.query<{ order_id: string | null }>(`DELETE FROM clinical.imaging_study
        WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4) RETURNING order_id`, [...scope, patientId, studyId])).rows[0], 'Linked study');
      if (row.order_id) {
        await db.query(`UPDATE clinical.imaging_order o SET status='requested'
          WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='completed' AND NOT EXISTS (
            SELECT 1 FROM clinical.imaging_study s WHERE (s.tenant_id,s.location_id,s.order_id)=(o.tenant_id,o.location_id,o.id))`,
        [...scope, row.order_id]);
      }
      await audit(db, user.id, 'imaging.study.unlinked', studyId, { subjectType: 'imaging_study', metadata: { patient_id: patientId } });
      return { id: studyId };
    });
  }

  private async linked(patientId: string, studyId: string) {
    return found((await pool.query<{ study_instance_uid: string }>(`SELECT study_instance_uid FROM clinical.imaging_study
      WHERE (tenant_id,location_id,patient_id,id)=($1,$2,$3,$4)`, [...scope, patientId, studyId])).rows[0], 'Linked study').study_instance_uid;
  }

  @RequirePermission('clinical.read')
  @Get('studies/:studyId/instances')
  async instances(@Param('patientId') rawPatient: string, @Param('studyId') rawStudy: string) {
    const studyUid = await this.linked(parse(id, rawPatient), parse(id, rawStudy));
    const rows = await qido(await activeConfig(), `studies/${studyUid}/instances?includefield=00200013`);
    return rows.map(data => ({
      series_uid: tag(data, '0020000E'), sop_uid: tag(data, '00080018'), number: Number(tag(data, '00200013')) || 0,
    })).filter(row => uid.safeParse(row.series_uid).success && uid.safeParse(row.sop_uid).success)
      .sort((a, b) => a.series_uid.localeCompare(b.series_uid) || a.number - b.number);
  }

  @RequirePermission('clinical.read')
  @Get('studies/:studyId/series/:seriesUid/instances/:sopUid')
  async instance(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('studyId') rawStudy: string,
    @Param('seriesUid') rawSeries: string, @Param('sopUid') rawSop: string, @Res({ passthrough: true }) response: Response) {
    const studyId = parse(id, rawStudy);
    const studyUid = await this.linked(parse(id, rawPatient), studyId);
    const path = `studies/${studyUid}/series/${parse(uid, rawSeries)}/instances/${parse(uid, rawSop)}`;
    const config = await activeConfig();
    const get = (syntax: string) => pacsGet(config, path,
      `multipart/related; type="application/dicom"; transfer-syntax=${syntax}`, dicomMaxBytes + 4096);
    // Ask for uncompressed pixels; fall back to the stored syntax if the PACS cannot transcode.
    let res = await get('1.2.840.10008.1.2.1');
    if (res.status === 400 || res.status === 406) res = await get('*');
    const bytes = res.status === 200 ? dicomPart(res.body, res.type) : Buffer.alloc(0);
    if (!isDicom(bytes)) throw new BadGatewayException('The PACS did not return this image.');
    await audit(pool, user.id, 'imaging.instance.viewed', studyId, { subjectType: 'imaging_study' });
    response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    return new StreamableFile(bytes, { type: 'application/dicom' });
  }
}
