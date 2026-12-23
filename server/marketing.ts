import { Body, ConflictException, Controller, Get, Param, Post, Res } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, Public, RequirePermission, type AuthUser } from './auth.js';
import { deliveryChannel } from './communications.js';
import { audit, pool, scope, tenant, transaction } from './db.js';
import { feedbackLink, feedbackPage, feedbackToken, validFeedbackToken } from './owner-feedback-links.js';
import { reminderProviders } from './reminder-providers.js';
import { lockSmsNumber } from './sms-inbox.js';
import { found, id, parse, required, text } from './validation.js';

export const marketingUnsubscribePath = '/api/v1/marketing/unsubscribe';
const days = z.number().int().min(1).max(36500).optional();
const segment = z.object({ species: required(50).optional(), has_open_recall: z.boolean().optional(),
  visited_within_days: days, not_visited_in_days: days }).strict();
const preview = z.object({ channel: deliveryChannel, segment_filter: segment.default({}) });
const campaignInput = preview.extend({ name: required(120), subject: text(160).default(''), body: required(1500) })
  .refine(input => input.channel !== 'email' || (input.subject && !/[\r\n]/.test(input.subject)), 'Enter a single-line email subject.');
type Channel = z.infer<typeof deliveryChannel>;
type Segment = z.infer<typeof segment>;
type Campaign = z.infer<typeof campaignInput> & { id: string; status: string };
type Recipient = { client_id: string; patient_id: string; client_name: string; patient_name: string;
  contact_value: string; suppression_reason: string | null; deceased: boolean; marketing_email_changed_at: string | null };

async function audience(db: Pick<PoolClient, 'query'>, channel: Channel, filter: Segment, onlyClient?: string) {
  const { rows } = await db.query<Recipient>(`
    WITH matching AS (
      SELECT DISTINCT ON (p.client_id) p.client_id,p.id,p.name,p.deceased
      FROM registry.patient p
      LEFT JOIN LATERAL (SELECT max(v.opened_at) AS last_visit
        FROM clinical.visit v JOIN scheduling.appointment a
          ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        WHERE (v.tenant_id,v.location_id,v.patient_id)=(p.tenant_id,$2,p.id)
          AND a.status='checked_out') visits ON true
      WHERE p.tenant_id=$1 AND ($8::uuid IS NULL OR p.client_id=$8)
        AND ($4::text IS NULL OR lower(p.species)=lower($4))
        AND ($5::boolean IS NULL OR $5=EXISTS (SELECT FROM scheduling.patient_recall r
          WHERE (r.tenant_id,r.location_id,r.patient_id)=(p.tenant_id,$2,p.id) AND r.status='open'))
        AND ($6::integer IS NULL OR visits.last_visit>=now()-make_interval(days=>$6))
        AND ($7::integer IS NULL OR visits.last_visit IS NULL OR visits.last_visit<now()-make_interval(days=>$7))
      ORDER BY p.client_id,p.deceased,p.id
    )
    SELECT c.id AS client_id,p.id AS patient_id,c.name AS client_name,p.name AS patient_name,p.deceased,
      c.marketing_email_changed_at::text, CASE WHEN $3='email' THEN c.email ELSE c.phone END AS contact_value,
      CASE WHEN p.deceased THEN 'deceased_patient'
        WHEN $3='email' AND NOT c.marketing_email OR $3='sms' AND NOT c.marketing_sms THEN 'no_marketing_consent'
        WHEN $3='email' AND c.email='' THEN 'missing_email'
        WHEN $3='sms' AND c.phone !~ '^[+][1-9][0-9]{7,14}$' THEN 'invalid_phone'
        WHEN $3='sms' AND EXISTS (SELECT FROM scheduling.sms_opt_out o WHERE (o.tenant_id,o.phone)=(c.tenant_id,c.phone))
          THEN 'sms_opted_out' END AS suppression_reason
    FROM matching p JOIN registry.client c ON (c.tenant_id,c.id)=($1,p.client_id)
    ORDER BY c.id`, [...scope, channel, filter.species, filter.has_open_recall,
    filter.visited_within_days, filter.not_visited_in_days, onlyClient]);
  return rows;
}

function totals(rows: Recipient[]) {
  const suppressed = rows.filter(row => row.suppression_reason);
  return { audience_count: rows.length, eligible_count: rows.length - suppressed.length, suppressed_count: suppressed.length,
    deceased_count: suppressed.filter(row => row.deceased).length };
}

@Controller('marketing')
@RequirePermission('reminders.manage')
export class MarketingController {
  @Post('preview')
  async preview(@Body() raw: unknown) {
    const input = parse(preview, raw);
    const recipients = await audience(pool, input.channel, input.segment_filter);
    return { ...totals(recipients), recipients: recipients.map(({ contact_value, marketing_email_changed_at, ...row }) => row) };
  }

  @Get('campaigns')
  async list() {
    return (await pool.query('SELECT * FROM clinical.marketing_campaigns WHERE (tenant_id,location_id)=($1,$2) ORDER BY created_at DESC,id', scope)).rows;
  }

  @Get('campaigns/:id')
  async detail(@Param('id') raw: string) {
    const campaignId = parse(id, raw);
    const campaign = found((await pool.query('SELECT * FROM clinical.marketing_campaigns WHERE (tenant_id,location_id,id)=($1,$2,$3)',
      [...scope, campaignId])).rows[0], 'Campaign');
    const { rows: recipients } = await pool.query(`SELECT r.*,c.name AS client_name,p.name AS patient_name
      FROM clinical.marketing_campaign_recipients r
      LEFT JOIN registry.client c ON (c.tenant_id,c.id)=(r.tenant_id,r.client_id)
      LEFT JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      WHERE (r.tenant_id,r.location_id,r.campaign_id)=($1,$2,$3) ORDER BY c.name,r.id`, [...scope, campaignId]);
    return { campaign, recipients };
  }

  @Post('campaigns')
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(campaignInput, raw);
    return transaction(async db => {
      const { rows: [campaign] } = await db.query(`INSERT INTO clinical.marketing_campaigns
        (tenant_id,location_id,name,channel,subject,body,segment_filter,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [...scope, input.name, input.channel, input.subject, input.body, input.segment_filter, user.id]);
      await audit(db, user.id, 'marketing.campaign_created', campaign.id, { subjectType: 'marketing_campaign' });
      return campaign;
    });
  }

  @Post('campaigns/:id/send')
  send(@CurrentUser() user: AuthUser, @Param('id') raw: string) {
    const campaignId = parse(id, raw);
    return transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope.join(':') + ':marketing']);
      const campaign = found((await db.query<Campaign>(`SELECT * FROM clinical.marketing_campaigns
        WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR UPDATE`, [...scope, campaignId])).rows[0], 'Campaign');
      if (campaign.status !== 'draft') throw new ConflictException('This campaign has already been sent.');
      const recipients = await audience(db, campaign.channel, campaign.segment_filter);
      const providers = reminderProviders(process.env);
      const { rows: [brand] } = await db.query(`SELECT t.name AS clinic,b.logo_data_url AS logo,b.primary_color AS primary,
        b.sidebar_color AS sidebar,b.accent_color AS accent FROM identity.tenant t
        LEFT JOIN identity.branding b ON b.tenant_id=t.id WHERE t.id=$1`, [tenant]);
      const expiry = new Date(Date.now() + 10 * 365 * 86400_000);
      if (campaign.channel === 'email' && recipients.some(row => !row.suppression_reason)) {
        feedbackLink(marketingUnsubscribePath, campaignId, expiry);
      }
      const counts = { sent: 0, suppressed: 0, failed: 0 };
      for (const snapshot of recipients) {
        if (campaign.channel === 'sms' && !snapshot.suppression_reason) await lockSmsNumber(db, snapshot.contact_value);
        const { rows: [client] } = await db.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR SHARE',
          [tenant, snapshot.client_id]);
        if (!client) continue;
        await db.query('SELECT id FROM registry.patient WHERE (tenant_id,client_id)=($1,$2) ORDER BY id FOR SHARE',
          [tenant, snapshot.client_id]);
        const [current] = await audience(db, campaign.channel, campaign.segment_filter, snapshot.client_id);
        const row = current ?? snapshot;
        const reason = snapshot.suppression_reason ?? (current ? current.suppression_reason ??
          (current.contact_value !== snapshot.contact_value ? 'contact_changed' : null) : 'segment_changed');
        const recipientId = randomUUID();
        let status: keyof typeof counts = 'suppressed';
        let error: string | undefined;
        if (!reason) {
          const unsubscribe = campaign.channel === 'email'
            ? feedbackLink(marketingUnsubscribePath, recipientId, expiry, row.marketing_email_changed_at) : undefined;
          try {
            await providers[campaign.channel]({ ...brand, id: recipientId, to: row.contact_value, kind: 'marketing',
              body: campaign.body, subject: campaign.subject, unsubscribe });
            status = 'sent';
          } catch {
            status = 'failed';
            error = 'Delivery could not be confirmed.';
          }
        }
        counts[status]++;
        await db.query(`INSERT INTO clinical.marketing_campaign_recipients
          (tenant_id,location_id,id,campaign_id,client_id,patient_id,contact_value,status,suppression_reason,delivery_error,sent_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $8='sent' THEN clock_timestamp() END)`,
        [...scope, recipientId, campaignId, row.client_id, current?.patient_id ?? null,
          reason ? null : row.contact_value, status, reason, error]);
      }
      const { rows: [result] } = await db.query(`UPDATE clinical.marketing_campaigns SET status='sent',sent_by=$4,sent_at=clock_timestamp(),
        audience_count=$5,sent_count=$6,suppressed_count=$7,failed_count=$8
        WHERE (tenant_id,location_id,id)=($1,$2,$3) RETURNING *`,
      [...scope, campaignId, user.id, counts.sent + counts.suppressed + counts.failed, counts.sent, counts.suppressed, counts.failed]);
      await audit(db, user.id, 'marketing.campaign_sent', campaignId, { subjectType: 'marketing_campaign', metadata: counts });
      return result;
    });
  }

  @Public()
  @Get('unsubscribe/:token')
  async unsubscribePage(@Param('token') token: string, @Res() res: Response) {
    if (!await transaction(db => unsubscribeClient(db, token))) return unavailable(res);
    return feedbackPage(res, 'Unsubscribe from marketing emails',
      '<p>Appointment reminders will not change.</p><form method="post"><button type="submit">Unsubscribe</button></form>');
  }

  @Public()
  @Post('unsubscribe/:token')
  async unsubscribe(@Param('token') token: string, @Res() res: Response) {
    const applied = await transaction(async db => {
      const client = await unsubscribeClient(db, token, true);
      if (!client) return false;
      await db.query(`UPDATE registry.client SET marketing_email=false,marketing_email_changed_at=clock_timestamp(),
        marketing_consent_source='unsubscribe',version=version+1 WHERE (tenant_id,id)=($1,$2)`, [tenant, client.id]);
      await audit(db, null, 'client.marketing_email.opt_out.unsubscribe', client.id);
      return true;
    });
    return applied ? feedbackPage(res, 'You are unsubscribed',
      '<p>You will no longer receive clinic marketing emails. Appointment reminders have not changed.</p>') : unavailable(res);
  }
}

async function unsubscribeClient(db: PoolClient, token: string, lock = false) {
  const signed = feedbackToken(token);
  if (!signed) return;
  const { rows: [client] } = await db.query<{ id: string; revision: string | null }>(`SELECT c.id,c.marketing_email_changed_at::text AS revision
    FROM clinical.marketing_campaign_recipients r
    JOIN clinical.marketing_campaigns m ON (m.tenant_id,m.location_id,m.id)=(r.tenant_id,r.location_id,r.campaign_id)
    JOIN registry.client c ON (c.tenant_id,c.id,c.email)=(r.tenant_id,r.client_id,r.contact_value)
    WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3) AND r.status='sent' AND m.channel='email' AND c.marketing_email
    ${lock ? 'FOR UPDATE OF c' : ''}`, [...scope, signed.id]);
  if (client && validFeedbackToken(marketingUnsubscribePath, signed, client.revision)) return client;
}

function unavailable(res: Response) {
  return feedbackPage(res, 'Unsubscribe link unavailable', '<p>This link may already have been used.</p>', 404);
}
