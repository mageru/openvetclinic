import { Body, ConflictException, Controller, Get, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { CurrentUser, Public, RequirePermission, type AuthUser } from './auth.js';
import { deliveryChannel, ownerBlock, ownerContact, recordCommunication } from './communications.js';
import { audit, pool, scope, transaction } from './db.js';
import { escapeHtml } from './message-presentation.js';
import { feedbackLink, feedbackPage, feedbackToken, validFeedbackToken } from './owner-feedback-links.js';
import { reminderProviders } from './reminder-providers.js';
import { found, id, parse, required, text } from './validation.js';

export const surveyPath = '/api/v1/surveys';
const reviewUrl = z.url({ protocol: /^https$/ }).max(2048).refine(url => {
  const parsed = new URL(url);
  return !parsed.username && !parsed.password;
});
const settings = z.object({ google_review_url: z.union([reviewUrl, z.literal('')]).nullable(),
  min_rating_for_review: z.number().int().min(1).max(5), default_message: required(650), enabled: z.boolean() });
const defaults: z.infer<typeof settings> = { google_review_url: null, min_rating_for_review: 4,
  default_message: 'Thank you for visiting. Please tell us about your experience:', enabled: true };
const send = z.object({ appointment_id: id.optional(), visit_id: id.optional(),
  channel: z.union([deliveryChannel, z.literal('link')]).default('link'),
  expires_hours: z.number().int().min(1).max(720).default(168),
}).refine(input => Boolean(input.appointment_id) !== Boolean(input.visit_id), 'Select one visit or appointment.');
const response = z.object({
  rating: z.string().regex(/^[1-5]$/).transform(Number),
  nps_score: z.union([z.literal('').transform(() => null), z.string().regex(/^(?:[0-9]|10)$/).transform(Number)]).optional(),
  comment: text(2500).default(''),
});

async function loadSettings(db: Pick<PoolClient, 'query'>) {
  return (await db.query<z.infer<typeof settings>>(`SELECT google_review_url,min_rating_for_review,default_message,enabled
    FROM clinical.survey_settings WHERE (tenant_id,location_id)=($1,$2)`, scope)).rows[0] ?? defaults;
}

async function activeSurvey(db: PoolClient, token: string, lock = false) {
  const signed = feedbackToken(token);
  if (!signed || !validFeedbackToken(surveyPath, signed)) return;
  return (await db.query<{ id: string }>(`SELECT s.id FROM clinical.visit_surveys s
    JOIN registry.patient p ON (p.tenant_id,p.id,p.client_id)=(s.tenant_id,s.patient_id,s.client_id)
    WHERE (s.tenant_id,s.location_id,s.id)=($1,$2,$3) AND s.status='sent' AND NOT p.deceased
      AND s.expires_at>clock_timestamp() AND date_trunc('second',s.expires_at)=to_timestamp($4)
    ${lock ? 'FOR UPDATE OF s FOR SHARE OF p' : ''}`, [...scope, signed.id, signed.expires])).rows[0];
}

function unavailable(res: Response) {
  return feedbackPage(res, 'Survey link unavailable',
    '<p>This link may be expired, revoked, or already used. Contact your clinic if you need another link.</p>', 404);
}

function renderSurvey(res: Response, error = false, body?: unknown) {
  const fields = z.object({ rating: z.string().optional(), nps_score: z.string().optional(), comment: z.string().optional() }).safeParse(body);
  const values = fields.success ? fields.data : {};
  const options = (min: number, max: number, selected?: string) => Array.from({ length: max - min + 1 }, (_, index) => {
    const value = min + index;
    return `<option value="${value}"${selected === String(value) ? ' selected' : ''}>${value}</option>`;
  }).join('');
  return feedbackPage(res, 'Tell us about your visit', `<p>Your feedback goes to the clinic.</p>
    ${error ? '<p role="alert">Choose a rating from 1 to 5. Recommendation and comments are optional.</p>' : ''}
    <form method="post">
    <label>Overall rating (1 = poor, 5 = excellent)
    <select name="rating" required><option value="">Select a rating</option>${options(1, 5, values.rating)}</select></label>
    <label>How likely are you to recommend us? (0–10, optional)
    <select name="nps_score"><option value="">No answer</option>${options(0, 10, values.nps_score)}</select></label>
    <label>Comments (optional)<textarea name="comment" rows="4" maxlength="2500">${escapeHtml(values.comment?.slice(0, 2500) ?? '')}</textarea></label>
    <button type="submit">Submit feedback</button></form>`, error ? 400 : 200);
}

@Controller('surveys')
export class SurveysController {
  @RequirePermission('appointments.book')
  @Get('settings')
  settings() {
    return loadSettings(pool);
  }

  @RequirePermission('reminders.manage')
  @Put('settings')
  updateSettings(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(settings, raw);
    return transaction(async db => {
      await db.query(`INSERT INTO clinical.survey_settings
        (tenant_id,location_id,google_review_url,min_rating_for_review,default_message,enabled,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (tenant_id,location_id) DO UPDATE SET google_review_url=EXCLUDED.google_review_url,
        min_rating_for_review=EXCLUDED.min_rating_for_review,default_message=EXCLUDED.default_message,
        enabled=EXCLUDED.enabled,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [...scope, input.google_review_url || null, input.min_rating_for_review, input.default_message, input.enabled, user.id]);
      await audit(db, user.id, 'survey.settings_updated', scope[1], { subjectType: 'survey_settings' });
      return loadSettings(db);
    });
  }

  @RequirePermission('appointments.book')
  @Post()
  send(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const input = parse(send, raw);
    return transaction(async db => {
      const config = await loadSettings(db);
      if (!config.enabled) throw new ConflictException('Post-visit surveys are disabled.');
      const appointmentId = input.appointment_id ?? found((await db.query<{ appointment_id: string }>(`
        SELECT appointment_id FROM clinical.visit WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
      [...scope, input.visit_id])).rows[0], 'Visit').appointment_id;
      const contact = await ownerContact(db, 'appointment', appointmentId, true);
      if (contact.appointment_status !== 'checked_out') throw new ConflictException('Send a survey after the appointment is checked out.');
      const blocked = ownerBlock(contact, input.channel === 'link' ? undefined : input.channel);
      if (blocked) throw new ConflictException(blocked);
      const to = input.channel === 'email' ? contact.email : input.channel === 'sms' ? contact.phone : null;
      const { rows: [survey] } = await db.query<{ id: string; expires_at: Date }>(`INSERT INTO clinical.visit_surveys
        (tenant_id,location_id,appointment_id,visit_id,patient_id,client_id,sent_channel,sent_to,expires_at,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,date_trunc('second',clock_timestamp())+make_interval(hours=>$9),$10)
        RETURNING *`, [...scope, appointmentId, contact.visit_id, contact.patient_id, contact.client_id,
        input.channel, to, input.expires_hours, user.id]);
      const link = feedbackLink(surveyPath, survey.id, survey.expires_at);
      let deliveryError: string | undefined;
      if (input.channel !== 'link' && to) {
        try {
          await reminderProviders(process.env)[input.channel]({ ...contact, id: survey.id, to, body: config.default_message,
            kind: 'visit_survey', manage: link });
        } catch {
          deliveryError = 'Delivery could not be confirmed. Confirm with the owner or copy the link.';
        }
        await recordCommunication(db, user.id, { ...contact, channel: input.channel, direction: 'outbound',
          category: 'general', subject: 'Post-visit survey', body: config.default_message,
          contact_value: to, delivery_status: deliveryError ? 'failed' : 'sent', delivery_error: deliveryError });
      }
      await audit(db, user.id, 'survey.created', survey.id, { subjectType: 'visit_survey',
        outcome: deliveryError ? 'failure' : 'success', metadata: { appointment_id: appointmentId, channel: input.channel } });
      return { ...survey, link, delivery_error: deliveryError };
    });
  }

  @RequirePermission('appointments.book')
  @Get()
  async list() {
    const { rows } = await pool.query<{ id: string; expires_at: Date; status: string }>(`SELECT s.*,c.name AS client_name,
      p.name AS patient_name, CASE WHEN s.status='sent' AND s.expires_at<=clock_timestamp() THEN 'expired'
      ELSE s.status END AS status FROM clinical.visit_surveys s
      JOIN registry.client c ON (c.tenant_id,c.id)=(s.tenant_id,s.client_id)
      JOIN registry.patient p ON (p.tenant_id,p.id)=(s.tenant_id,s.patient_id)
      WHERE (s.tenant_id,s.location_id)=($1,$2) ORDER BY s.sent_at DESC,s.id`, scope);
    return rows.map(row => ({ ...row, link: row.status === 'sent' ? feedbackLink(surveyPath, row.id, row.expires_at) : null }));
  }

  @RequirePermission('appointments.book')
  @Post(':id/revoke')
  revoke(@CurrentUser() user: AuthUser, @Param('id') raw: string) {
    const surveyId = parse(id, raw);
    return transaction(async db => {
      const { rows: [row] } = await db.query(`UPDATE clinical.visit_surveys SET status='revoked'
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='sent' AND expires_at>clock_timestamp()
        RETURNING id,status`, [...scope, surveyId]);
      if (!row) throw new ConflictException('Only an active survey can be revoked.');
      await audit(db, user.id, 'survey.revoked', surveyId, { subjectType: 'visit_survey' });
      return row;
    });
  }

  @RequirePermission('appointments.book')
  @Get('encounters')
  async encounters(@Query('q') raw: unknown) {
    const query = parse(text(120).default(''), raw);
    const { rows } = await pool.query(`SELECT a.id,a.starts_at,p.name AS patient_name,c.name AS client_name
      FROM scheduling.appointment a
      JOIN registry.patient p ON (p.tenant_id,p.id,p.client_id)=(a.tenant_id,a.patient_id,a.client_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
      WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.status='checked_out' AND NOT p.deceased
        AND strpos(lower(concat_ws(' ',p.name,c.name)),lower($3))>0
      ORDER BY a.starts_at DESC,a.id LIMIT 50`, [...scope, query]);
    return rows;
  }

  @RequirePermission('appointments.book')
  @Get('summary')
  async summary() {
    const { rows: [row] } = await pool.query(`WITH surveys AS (
      SELECT * FROM clinical.visit_surveys WHERE (tenant_id,location_id)=($1,$2)
    ), responses AS (SELECT * FROM surveys WHERE status='submitted')
    SELECT (SELECT count(*)::int FROM surveys) AS sent_count,count(*)::int AS response_count,
      COALESCE(round(count(*)*100.0/NULLIF((SELECT count(*) FROM surveys),0),1),0)::float AS response_rate,
      round(avg(rating),2)::float AS average_rating,round(avg(nps_score),2)::float AS average_nps,
      count(*) FILTER (WHERE review_prompted)::int AS review_prompts_count,
      (SELECT json_object_agg(score,(SELECT count(*) FROM responses WHERE rating=score))
        FROM generate_series(1,5) score) AS rating_breakdown,
      COALESCE((SELECT json_agg(recent ORDER BY submitted_at DESC,id)
        FROM (SELECT id,rating,comment,submitted_at FROM responses WHERE comment<>''
          ORDER BY submitted_at DESC,id LIMIT 10) recent),'[]') AS recent_comments FROM responses`, scope);
    return row;
  }

  @Public()
  @Get(':token')
  async form(@Param('token') token: string, @Res() res: Response) {
    return (await transaction(db => activeSurvey(db, token))) ? renderSurvey(res) : unavailable(res);
  }

  @Public()
  @Post(':token')
  async submit(@Param('token') token: string, @Body() raw: unknown, @Res() res: Response) {
    const result = await transaction(async db => {
      const survey = await activeSurvey(db, token, true);
      if (!survey) return;
      const submission = response.safeParse(raw);
      if (!submission.success) return { valid: false } as const;
      const { rating, nps_score, comment } = submission.data;
      const config = await loadSettings(db);
      const review = rating >= config.min_rating_for_review && reviewUrl.safeParse(config.google_review_url).success
        ? config.google_review_url : null;
      const { rowCount } = await db.query(`UPDATE clinical.visit_surveys
        SET status='submitted',submitted_at=clock_timestamp(),rating=$4,nps_score=$5,comment=$6,review_prompted=$7
        WHERE (tenant_id,location_id,id)=($1,$2,$3) AND expires_at>clock_timestamp()`,
      [...scope, survey.id, rating, nps_score, comment, Boolean(review)]);
      if (!rowCount) return;
      await audit(db, null, 'survey.submitted', survey.id, { subjectType: 'visit_survey' });
      return { valid: true, review } as const;
    });
    if (!result) return unavailable(res);
    if (!result.valid) return renderSurvey(res, true, raw);
    return feedbackPage(res, 'Thank you for your feedback', '<p>Your response was sent to your clinic.</p>' +
      (result.review ? `<p><a href="${escapeHtml(result.review)}" rel="noopener noreferrer">Leave a Google review</a></p>` : ''));
  }
}
