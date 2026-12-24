import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList } from 'node:net';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AI_SCRIBE_PROVIDER_META,
  AI_SCRIBE_PROVIDERS,
  type AiScribeConfigSummary,
  type AiScribeProvider,
  type AiSoapDraft,
  type VisitAiDraftsResponse,
} from '../shared/ai-scribe.js';
import type { SoapText, Vitals } from '../shared/clinical.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, scope, transaction } from './db.js';
import { found, id, parse, required, text } from './validation.js';
import { findVisit } from './visits.js';

const encryptedPrefix = 'enc:v1:';
const maxResponseBytes = 256 * 1024;
const requestTimeoutMs = 25_000;

const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function localAiEndpoint(url: URL) {
  return process.env.OVC_AI_ALLOW_LOOPBACK === '1' && ['127.0.0.1', '[::1]'].includes(url.hostname);
}

export function validateAiBaseUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException('Enter a valid HTTPS base URL without credentials, query parameters, or fragments.');
  }
  if (url.username || url.password || url.hash || url.search ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && localAiEndpoint(url)))) {
    throw new BadRequestException('Enter a valid HTTPS base URL without credentials, query parameters, or fragments.');
  }
  return url.href.replace(/\/+$/, '');
}

function encryptionKey() {
  const configured = process.env.AI_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!configured && process.env.NODE_ENV === 'production') {
    throw new Error('Configure AI_ENCRYPTION_KEY or SESSION_SECRET for BYO AI API keys.');
  }
  return createHash('sha256').update('openvetclinic:ai-scribe:').update(configured || 'ovc-dev-ai-scribe-key').digest();
}

export function encryptAiApiKey(plain: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return encryptedPrefix + [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join(':');
}

export function decryptAiApiKey(stored: string) {
  const envelope = /^enc:v1:([\w-]{16}):([\w-]{22}):([\w-]+)$/.exec(stored);
  if (!envelope) return null;
  const [, iv, tag, ciphertext] = envelope.map(part => Buffer.from(part, 'base64url'));
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv!, { authTagLength: 16 });
    decipher.setAuthTag(tag!);
    return Buffer.concat([decipher.update(ciphertext!), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function maskApiKey(key: string) {
  const trimmed = key.trim();
  if (trimmed.length >= 10) return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  if (trimmed.length >= 4) return `••••${trimmed.slice(-2)}`;
  return '••••';
}

const configInput = z.object({
  enabled: z.boolean(),
  provider: z.enum(AI_SCRIBE_PROVIDERS),
  base_url: text(500).optional(),
  model: required(120),
  api_key: z.string().trim().max(500).optional(),
  clear_api_key: z.boolean().default(false),
});

const generateInput = z.object({
  transcript: required(24000),
});

const acceptInput = z.object({
  subjective: text(12000),
  objective: text(12000),
  assessment: text(12000),
  plan: text(12000),
  mode: z.enum(['replace', 'append']).optional().default('replace'),
  expected_note_version: z.number().int().min(0).optional(),
}).refine(value => [value.subjective, value.objective, value.assessment, value.plan].some(Boolean), {
  message: 'Include at least one SOAP section before accepting the draft.',
});

const soapOutputSchema = z.object({
  subjective: z.string().optional().default(''),
  objective: z.string().optional().default(''),
  assessment: z.string().optional().default(''),
  plan: z.string().optional().default(''),
});

type StoredConfigRow = {
  enabled: boolean;
  provider: AiScribeProvider;
  base_url: string;
  model: string;
  api_key_encrypted: string | null;
  api_key_hint: string | null;
  updated_at: Date | null;
};

type DraftRow = {
  id: string;
  visit_id: string;
  author_id: string;
  author_name: string | null;
  provider: AiScribeProvider;
  model: string;
  transcript: string;
  generated_subjective: string;
  generated_objective: string;
  generated_assessment: string;
  generated_plan: string;
  status: 'pending_review' | 'accepted' | 'discarded';
  reviewed_by: string | null;
  reviewer_name: string | null;
  reviewed_at: Date | null;
  edited_before_accept: boolean;
  created_at: Date;
};

function toConfigSummary(row?: StoredConfigRow): AiScribeConfigSummary {
  const provider: AiScribeProvider = row?.provider ?? 'openai';
  const hasKey = Boolean(row?.api_key_encrypted);
  const enabled = Boolean(row?.enabled && hasKey);
  return {
    enabled,
    configured: hasKey,
    provider,
    base_url: row?.base_url ?? AI_SCRIBE_PROVIDER_META[provider].defaultBaseUrl,
    model: row?.model ?? AI_SCRIBE_PROVIDER_META[provider].defaultModel,
    has_api_key: hasKey,
    api_key_hint: row?.api_key_hint ?? null,
    updated_at: row?.updated_at ? row.updated_at.toISOString() : null,
  };
}

function toDraft(row: DraftRow): AiSoapDraft {
  return {
    id: row.id,
    visit_id: row.visit_id,
    author_id: row.author_id,
    author_name: row.author_name,
    provider: row.provider,
    model: row.model,
    transcript: row.transcript,
    generated: {
      subjective: row.generated_subjective,
      objective: row.generated_objective,
      assessment: row.generated_assessment,
      plan: row.generated_plan,
    },
    status: row.status,
    reviewed_by: row.reviewed_by,
    reviewer_name: row.reviewer_name,
    reviewed_at: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    edited_before_accept: row.edited_before_accept,
    created_at: row.created_at.toISOString(),
  };
}

async function postJsonSafe(targetUrl: string, headers: Record<string, string>, payload: unknown) {
  const url = new URL(validateAiBaseUrl(targetUrl));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const deadline = performance.now() + requestTimeoutMs;
  const signal = AbortSignal.timeout(requestTimeoutMs);
  let onAbort: () => void;
  const destinations = await new Promise<LookupAddress[]>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void lookup(host, { all: true }).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', onAbort));

  if (!destinations.length || (!localAiEndpoint(url) && destinations.some(({ address, family }) =>
    family === 4 ? blocked.check(address, 'ipv4')
      : family !== 6 || blocked.check(address, 'ipv6') || !globalV6.check(address, 'ipv6')))) {
    throw new Error('AI provider endpoint must resolve to a public IP address.');
  }

  const body = JSON.stringify(payload);
  const requestHeaders: Record<string, string | number> = {
    ...headers,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  };

  for (const [index, destination] of destinations.entries()) {
    signal.throwIfAborted();
    const connectTimeout = Math.max(1, Math.floor((deadline - performance.now()) / (destinations.length - index)));
    const result = await sendToAddress(url, destination, requestHeaders, body, signal, connectTimeout);
    if (result) return result;
  }
  throw new Error('Could not connect to the AI provider endpoint.');
}

function sendToAddress(
  url: URL,
  destination: LookupAddress,
  headers: Record<string, string | number>,
  body: string,
  signal: AbortSignal,
  connectTimeout: number,
) {
  const secure = url.protocol === 'https:';
  const reqFn = secure ? httpsRequest : httpRequest;
  return new Promise<{ status: number; body: string } | undefined>((resolve, reject) => {
    let connected = false;
    const req = reqFn(url, {
      method: 'POST',
      agent: false,
      family: destination.family,
      lookup: (_hostname, _options, callback) => callback(null, destination.address, destination.family),
      signal,
      headers,
    }, response => {
      connected = true;
      clearTimeout(timer);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      response.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > maxResponseBytes) {
          response.destroy(new Error('AI provider response exceeded the maximum size.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('AI provider connection timed out.')), connectTimeout);
    req.on('socket', socket => socket.once(secure ? 'secureConnect' : 'connect', () => {
      connected = true;
      clearTimeout(timer);
    }));
    req.on('error', error => {
      clearTimeout(timer);
      if (connected || signal.aborted) reject(error);
      else resolve(undefined);
    });
    req.end(body);
  });
}

function extractSoapJson(rawText: string): SoapText {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('invalid_json_envelope');
  const parsed = JSON.parse(candidate.slice(start, end + 1));
  const validated = soapOutputSchema.parse(parsed);
  const result: SoapText = {
    subjective: validated.subjective.trim().slice(0, 12000),
    objective: validated.objective.trim().slice(0, 12000),
    assessment: validated.assessment.trim().slice(0, 12000),
    plan: validated.plan.trim().slice(0, 12000),
  };
  if (![result.subjective, result.objective, result.assessment, result.plan].some(Boolean)) {
    throw new Error('empty_soap_output');
  }
  return result;
}

const soapSystemPrompt = [
  'You are a veterinary clinical documentation scribe.',
  'Convert the clinician\'s dictated or typed encounter notes into a structured veterinary SOAP draft.',
  'Return ONLY a valid JSON object with four string keys: "subjective", "objective", "assessment", "plan".',
  'Rules:',
  '- Only include clinical facts present in the transcript or provided visit context.',
  '- Never fabricate exam findings, diagnoses, medication dosages, or vitals.',
  '- Leave a section as an empty string "" if no relevant information was provided.',
  '- Use concise, professional veterinary medical phrasing ready for clinician review.',
].join('\n');

async function callLlmProvider(
  config: { provider: AiScribeProvider; base_url: string; model: string; apiKey: string },
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const base = config.base_url.replace(/\/+$/, '');
  if (config.provider === 'anthropic') {
    const response = await postJsonSafe(
      `${base}/messages`,
      { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: config.model,
        max_tokens: 1800,
        temperature: 0.2,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`provider_http_${response.status}`);
    }
    const data = JSON.parse(response.body) as { content?: Array<{ type?: string; text?: string }> };
    const textBlock = data.content?.find(block => block.type === 'text' && typeof block.text === 'string');
    if (!textBlock?.text) throw new Error('empty_provider_response');
    return textBlock.text;
  }

  const body: Record<string, unknown> = {
    model: config.model,
    temperature: 0.2,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
  if (config.provider === 'openai') {
    body.response_format = { type: 'json_object' };
  }
  const response = await postJsonSafe(
    `${base}/chat/completions`,
    { Authorization: `Bearer ${config.apiKey}` },
    body,
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`provider_http_${response.status}`);
  }
  const data = JSON.parse(response.body) as { choices?: Array<{ message?: { content?: string } }> };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty_provider_response');
  return content;
}

export async function hasPendingAiDraft(db: PoolClient, visitId: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM clinical.ai_soap_draft
     WHERE (tenant_id, location_id, visit_id) = ($1, $2, $3) AND status = 'pending_review'
     LIMIT 1`,
    [...scope, visitId],
  );
  return Boolean(rowCount);
}

const draftSelect = `
  SELECT d.id, d.visit_id, d.author_id, a.name AS author_name, d.provider, d.model, d.transcript,
    d.generated_subjective, d.generated_objective, d.generated_assessment, d.generated_plan,
    d.status, d.reviewed_by, r.name AS reviewer_name, d.reviewed_at, d.edited_before_accept, d.created_at
  FROM clinical.ai_soap_draft d
  LEFT JOIN identity.staff a ON (a.tenant_id, a.location_id, a.id) = (d.tenant_id, d.location_id, d.author_id)
  LEFT JOIN identity.staff r ON (r.tenant_id, r.location_id, r.id) = (d.tenant_id, d.location_id, d.reviewed_by)
`;

@Controller('integrations/ai-scribe')
@RequirePermission('integrations.manage')
export class AiScribeSettingsController {
  @Get()
  async getConfig(): Promise<AiScribeConfigSummary> {
    const { rows: [row] } = await pool.query<StoredConfigRow>(
      `SELECT enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at
       FROM integrations.ai_scribe_config
       WHERE (tenant_id, location_id) = ($1, $2)`,
      scope,
    );
    return toConfigSummary(row);
  }

  @Put()
  updateConfig(@CurrentUser() user: AuthUser, @Body() raw: unknown): Promise<AiScribeConfigSummary> {
    const input = parse(configInput, raw);
    const meta = AI_SCRIBE_PROVIDER_META[input.provider];
    const canCustomBaseUrl = meta.customUrlEditable || process.env.OVC_AI_ALLOW_LOOPBACK === '1';
    const baseUrl = canCustomBaseUrl && input.base_url
      ? validateAiBaseUrl(input.base_url)
      : meta.defaultBaseUrl;

    return transaction(async db => {
      const { rows: [existing] } = await db.query<StoredConfigRow>(
        `SELECT enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at
         FROM integrations.ai_scribe_config
         WHERE (tenant_id, location_id) = ($1, $2) FOR UPDATE`,
        scope,
      );
      let apiKeyEncrypted = existing?.api_key_encrypted ?? null;
      let apiKeyHint = existing?.api_key_hint ?? null;
      const keyUpdated = Boolean(input.api_key);
      const endpointChanged = Boolean(
        existing && (existing.provider !== input.provider || existing.base_url !== baseUrl),
      );
      if (existing?.api_key_encrypted && endpointChanged && !input.api_key && !input.clear_api_key) {
        throw new BadRequestException(
          'Re-enter your API key when changing the AI provider or base URL so the saved key is never sent to a different endpoint.',
        );
      }
      if (input.clear_api_key) {
        apiKeyEncrypted = null;
        apiKeyHint = null;
      } else if (input.api_key) {
        apiKeyEncrypted = encryptAiApiKey(input.api_key);
        apiKeyHint = maskApiKey(input.api_key);
      }
      if (input.enabled && !apiKeyEncrypted) {
        throw new BadRequestException('Add a BYO LLM API key before enabling AI SOAP drafting.');
      }
      const { rows: [saved] } = await db.query<StoredConfigRow>(
        `INSERT INTO integrations.ai_scribe_config
           (tenant_id, location_id, enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         ON CONFLICT (tenant_id, location_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           provider = EXCLUDED.provider,
           base_url = EXCLUDED.base_url,
           model = EXCLUDED.model,
           api_key_encrypted = EXCLUDED.api_key_encrypted,
           api_key_hint = EXCLUDED.api_key_hint,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at`,
        [...scope, input.enabled, input.provider, baseUrl, input.model, apiKeyEncrypted, apiKeyHint, user.id],
      );
      await audit(db, user.id, 'integration.ai_scribe.updated', user.location_id, {
        subjectType: 'ai_scribe_config',
        metadata: {
          enabled: saved.enabled,
          provider: saved.provider,
          model: saved.model,
          key_updated: keyUpdated,
          key_cleared: input.clear_api_key,
        },
      });
      return toConfigSummary(saved);
    });
  }

  @Post('test')
  async testConfig(@CurrentUser() user: AuthUser) {
    const { rows: [row] } = await pool.query<StoredConfigRow>(
      `SELECT enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at
       FROM integrations.ai_scribe_config
       WHERE (tenant_id, location_id) = ($1, $2)`,
      scope,
    );
    if (!row?.api_key_encrypted) {
      throw new BadRequestException('Save a BYO LLM API key before testing the connection.');
    }
    const apiKey = decryptAiApiKey(row.api_key_encrypted);
    if (!apiKey) {
      throw new BadRequestException('Stored AI API key could not be decrypted. Re-enter and save your API key.');
    }
    const started = performance.now();
    try {
      await callLlmProvider(
        { provider: row.provider, base_url: row.base_url, model: row.model, apiKey },
        'Reply with JSON: {"ok": true}',
        'Connection check.',
      );
      const latencyMs = Math.round(performance.now() - started);
      await audit(pool, user.id, 'integration.ai_scribe.tested', user.location_id, {
        subjectType: 'ai_scribe_config',
        metadata: { provider: row.provider, model: row.model, latency_ms: latencyMs },
      });
      return { ok: true, provider: row.provider, model: row.model, latency_ms: latencyMs };
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 80) : 'provider_error';
      await audit(pool, user.id, 'integration.ai_scribe.tested', user.location_id, {
        outcome: 'failure',
        subjectType: 'ai_scribe_config',
        metadata: { provider: row.provider, model: row.model, error_code: code },
      });
      throw new BadGatewayException('Could not reach the configured AI provider. Check the base URL, model, and API key.');
    }
  }
}

@Controller('appointments/:appointmentId/visit/ai-drafts')
export class AiSoapDraftsController {
  @RequirePermission('clinical.read')
  @Get()
  async list(@Param('appointmentId') rawId: string): Promise<VisitAiDraftsResponse> {
    const appointmentId = parse(id, rawId);
    return transaction(async db => {
      const visit = await findVisit(db, appointmentId);
      const { rows: [config] } = await db.query<StoredConfigRow>(
        `SELECT enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at
         FROM integrations.ai_scribe_config
         WHERE (tenant_id, location_id) = ($1, $2)`,
        scope,
      );
      const summary = toConfigSummary(config);
      const { rows } = await db.query<DraftRow>(
        `${draftSelect}
         WHERE (d.tenant_id, d.location_id, d.visit_id) = ($1, $2, $3)
         ORDER BY (d.status = 'pending_review') DESC, d.created_at DESC, d.id DESC
         LIMIT 20`,
        [...scope, visit.id],
      );
      return {
        configured: summary.configured,
        enabled: summary.enabled,
        provider: summary.enabled ? summary.provider : null,
        model: summary.enabled ? summary.model : null,
        drafts: rows.map(toDraft),
      };
    });
  }

  @RequirePermission('clinical.write')
  @Post()
  async generate(@CurrentUser() user: AuthUser, @Param('appointmentId') rawId: string, @Body() raw: unknown): Promise<AiSoapDraft> {
    const appointmentId = parse(id, rawId);
    const input = parse(generateInput, raw);

    const context = await transaction(async db => {
      const visit = await findVisit(db, appointmentId);
      const { rows: [note] } = await db.query<{ signed_at: Date | null; weight_kg: string | null; vitals: Vitals | null }>(
        `SELECT signed_at, weight_kg, vitals FROM clinical.note
         WHERE (tenant_id, location_id, visit_id) = ($1, $2, $3)`,
        [...scope, visit.id],
      );
      if (note?.signed_at) {
        throw new ConflictException('This note is signed and locked. Use an addendum instead of generating an AI draft.');
      }
      const { rows: [patient] } = await db.query<{ species: string; breed: string | null }>(
        `SELECT species, breed FROM registry.patient
         WHERE (tenant_id, id) = ($1, $2)`,
        [scope[0], visit.patient_id],
      );
      const { rows: [config] } = await db.query<StoredConfigRow>(
        `SELECT enabled, provider, base_url, model, api_key_encrypted, api_key_hint, updated_at
         FROM integrations.ai_scribe_config
         WHERE (tenant_id, location_id) = ($1, $2)`,
        scope,
      );
      if (!config?.enabled || !config.api_key_encrypted) {
        throw new BadRequestException(
          'AI SOAP drafting is not configured. Browser dictation still works without an AI key; ask an administrator to configure a BYO LLM API key in Integrations.',
        );
      }
      const apiKey = decryptAiApiKey(config.api_key_encrypted);
      if (!apiKey) {
        throw new BadRequestException('Stored AI API key could not be decrypted. Ask an administrator to re-save it in Integrations.');
      }
      return {
        visitId: visit.id,
        visitType: visit.type_name,
        species: patient?.species ?? 'Unknown',
        breed: patient?.breed ?? '',
        weightKg: note?.weight_kg ?? null,
        vitals: note?.vitals ?? null,
        provider: config.provider,
        baseUrl: config.base_url,
        model: config.model,
        apiKey,
      };
    });

    const contextLines = [
      `Visit type: ${context.visitType}`,
      `Patient species: ${context.species}${context.breed ? ` (${context.breed})` : ''}`,
    ];
    if (context.weightKg) contextLines.push(`Recorded weight: ${context.weightKg} kg`);
    if (context.vitals && Object.keys(context.vitals).length > 0) {
      contextLines.push(`Recorded vitals: ${JSON.stringify(context.vitals)}`);
    }
    const userPrompt = `${contextLines.join('\n')}\n\nClinician dictation / notes:\n${input.transcript}`;

    let generated: SoapText;
    try {
      const rawContent = await callLlmProvider(
        { provider: context.provider, base_url: context.baseUrl, model: context.model, apiKey: context.apiKey },
        soapSystemPrompt,
        userPrompt,
      );
      generated = extractSoapJson(rawContent);
    } catch (error) {
      const code = error instanceof Error ? error.message.slice(0, 80) : 'provider_error';
      await audit(pool, user.id, 'clinical.ai_draft.failed', context.visitId, {
        outcome: 'failure',
        subjectType: 'visit',
        metadata: { provider: context.provider, model: context.model, error_code: code },
      });
      throw new BadGatewayException(
        'The configured AI provider could not generate a SOAP draft. Your transcript and note were preserved; try again or edit manually.',
      );
    }

    return transaction(async db => {
      await findVisit(db, appointmentId, true);
      const { rows: [currentNote] } = await db.query<{ signed_at: Date | null }>(
        `SELECT signed_at FROM clinical.note
         WHERE (tenant_id, location_id, visit_id) = ($1, $2, $3) FOR UPDATE`,
        [...scope, context.visitId],
      );
      if (currentNote?.signed_at) {
        throw new ConflictException('This note was signed while the AI draft was generating. Use an addendum instead.');
      }
      const { rows: [inserted] } = await db.query<{ id: string }>(
        `INSERT INTO clinical.ai_soap_draft
           (tenant_id, location_id, visit_id, author_id, provider, model, transcript,
            generated_subjective, generated_objective, generated_assessment, generated_plan)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          ...scope,
          context.visitId,
          user.id,
          context.provider,
          context.model,
          input.transcript,
          generated.subjective,
          generated.objective,
          generated.assessment,
          generated.plan,
        ],
      );
      await audit(db, user.id, 'clinical.ai_draft.generated', context.visitId, {
        subjectType: 'visit',
        metadata: {
          draft_id: inserted.id,
          provider: context.provider,
          model: context.model,
          transcript_length: input.transcript.length,
        },
      });
      const { rows: [draft] } = await db.query<DraftRow>(
        `${draftSelect} WHERE (d.tenant_id, d.location_id, d.id) = ($1, $2, $3)`,
        [...scope, inserted.id],
      );
      return toDraft(draft!);
    });
  }

  @RequirePermission('clinical.write')
  @Post(':draftId/accept')
  async accept(
    @CurrentUser() user: AuthUser,
    @Param('appointmentId') rawAppointmentId: string,
    @Param('draftId') rawDraftId: string,
    @Body() raw: unknown,
  ): Promise<AiSoapDraft> {
    const appointmentId = parse(id, rawAppointmentId);
    const draftId = parse(id, rawDraftId);
    const reviewed = parse(acceptInput, raw);

    return transaction(async db => {
      const visit = await findVisit(db, appointmentId, true);
      const { rows: [note] } = await db.query<{
        version: number;
        signed_at: Date | null;
        subjective: string;
        objective: string;
        assessment: string;
        plan: string;
      }>(
        `SELECT version, signed_at, subjective, objective, assessment, plan FROM clinical.note
         WHERE (tenant_id, location_id, visit_id) = ($1, $2, $3) FOR UPDATE`,
        [...scope, visit.id],
      );
      if (note?.signed_at) {
        throw new ConflictException('This note is signed and locked. An AI draft cannot be accepted into a signed note.');
      }
      const currentVersion = note?.version ?? 0;
      if (reviewed.expected_note_version !== undefined && currentVersion !== reviewed.expected_note_version) {
        throw new ConflictException('This note changed in another session. Reopen the latest note before accepting this AI draft.');
      }
      const { rows: [existing] } = await db.query<DraftRow>(
        `${draftSelect} WHERE (d.tenant_id, d.location_id, d.visit_id, d.id) = ($1, $2, $3, $4) FOR UPDATE OF d`,
        [...scope, visit.id, draftId],
      );
      const draft = found(existing, 'AI SOAP draft');
      if (draft.status !== 'pending_review') {
        throw new ConflictException('This AI SOAP draft has already been reviewed.');
      }
      const editedBeforeAccept =
        reviewed.subjective !== draft.generated_subjective ||
        reviewed.objective !== draft.generated_objective ||
        reviewed.assessment !== draft.generated_assessment ||
        reviewed.plan !== draft.generated_plan;

      const mergeSection = (current: string, incoming: string) => {
        if (reviewed.mode !== 'append') return incoming;
        if (!incoming) return current;
        const combined = current ? `${current}\n${incoming}` : incoming;
        if (combined.length > 12000) {
          throw new BadRequestException('Appending this draft would exceed the 12,000-character section limit. Shorten the section or replace instead.');
        }
        return combined;
      };
      const merged: SoapText = {
        subjective: mergeSection(note?.subjective ?? '', reviewed.subjective),
        objective: mergeSection(note?.objective ?? '', reviewed.objective),
        assessment: mergeSection(note?.assessment ?? '', reviewed.assessment),
        plan: mergeSection(note?.plan ?? '', reviewed.plan),
      };

      if (note) {
        await db.query(
          `UPDATE clinical.note
           SET subjective = $4, objective = $5, assessment = $6, plan = $7,
               author_id = $8, updated_at = now(), version = version + 1
           WHERE (tenant_id, location_id, visit_id) = ($1, $2, $3) AND signed_at IS NULL`,
          [...scope, visit.id, merged.subjective, merged.objective, merged.assessment, merged.plan, user.id],
        );
      } else {
        await db.query(
          `INSERT INTO clinical.note
             (tenant_id, location_id, visit_id, subjective, objective, assessment, plan, author_id, vitals)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}')`,
          [...scope, visit.id, merged.subjective, merged.objective, merged.assessment, merged.plan, user.id],
        );
      }

      await db.query(
        `UPDATE clinical.ai_soap_draft
         SET status = 'accepted', reviewed_by = $4, reviewed_at = now(), edited_before_accept = $5
         WHERE (tenant_id, location_id, id) = ($1, $2, $3)`,
        [...scope, draftId, user.id, editedBeforeAccept],
      );
      await audit(db, user.id, 'clinical.ai_draft.accepted', visit.id, {
        subjectType: 'visit',
        metadata: {
          draft_id: draftId,
          provider: draft.provider,
          model: draft.model,
          edited_before_accept: editedBeforeAccept,
        },
      });
      const { rows: [updated] } = await db.query<DraftRow>(
        `${draftSelect} WHERE (d.tenant_id, d.location_id, d.id) = ($1, $2, $3)`,
        [...scope, draftId],
      );
      return toDraft(updated!);
    });
  }

  @RequirePermission('clinical.write')
  @Post(':draftId/discard')
  async discard(
    @CurrentUser() user: AuthUser,
    @Param('appointmentId') rawAppointmentId: string,
    @Param('draftId') rawDraftId: string,
  ): Promise<AiSoapDraft> {
    const appointmentId = parse(id, rawAppointmentId);
    const draftId = parse(id, rawDraftId);

    return transaction(async db => {
      const visit = await findVisit(db, appointmentId, true);
      const { rows: [existing] } = await db.query<DraftRow>(
        `${draftSelect} WHERE (d.tenant_id, d.location_id, d.visit_id, d.id) = ($1, $2, $3, $4) FOR UPDATE OF d`,
        [...scope, visit.id, draftId],
      );
      const draft = found(existing, 'AI SOAP draft');
      if (draft.status !== 'pending_review') {
        throw new ConflictException('This AI SOAP draft has already been reviewed.');
      }
      await db.query(
        `UPDATE clinical.ai_soap_draft
         SET status = 'discarded', reviewed_by = $4, reviewed_at = now()
         WHERE (tenant_id, location_id, id) = ($1, $2, $3)`,
        [...scope, draftId, user.id],
      );
      await audit(db, user.id, 'clinical.ai_draft.discarded', visit.id, {
        subjectType: 'visit',
        metadata: {
          draft_id: draftId,
          provider: draft.provider,
          model: draft.model,
        },
      });
      const { rows: [updated] } = await db.query<DraftRow>(
        `${draftSelect} WHERE (d.tenant_id, d.location_id, d.id) = ($1, $2, $3)`,
        [...scope, draftId],
      );
      return toDraft(updated!);
    });
  }
}
