import { audit, location, scope, tenant, transaction } from './db.js';
import { DeliveryFailure, type ReminderChannel, type ReminderProviders } from './reminder-worker.js';

type NoticeStage = 'first_notice' | 'second_notice' | 'overdue';
const defaultTemplate = '{pet} is due for {service} on {due_date}. Contact {clinic} to schedule.';
export const deceasedReason = 'Patient marked deceased';
export const clinicToday = "(now() AT TIME ZONE l.time_zone)::date";

export const stageSql = (asOf: string) => `
  CASE WHEN NOT COALESCE(rule.active,true) OR r.status<>'open' THEN 'upcoming'
    WHEN (${asOf}) - r.due_on >= COALESCE(rule.overdue_notice_days,7) THEN 'overdue'
    WHEN r.due_on - (${asOf}) BETWEEN 0 AND COALESCE(rule.second_notice_days,7) THEN 'second_notice'
    WHEN r.due_on - (${asOf}) > COALESCE(rule.second_notice_days,7)
      AND r.due_on - (${asOf}) <= COALESCE(rule.first_notice_days,28) THEN 'first_notice'
    ELSE 'upcoming' END`;
const asOfSql = `COALESCE($3::date,${clinicToday})`;
const due = `
  SELECT r.id,r.title,r.due_on::text,p.name AS patient,p.species,c.name AS client,c.phone,c.email,t.name AS clinic,
    COALESCE(c.addresses[1],'') AS mailing_address,
    COALESCE(rule.email,true) AS send_email,COALESCE(rule.sms,true) AS send_sms,COALESCE(rule.postcard,false) AS postcard,
    ${stageSql(asOfSql)} AS stage
  FROM scheduling.patient_recall r
  JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
  JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
  JOIN identity.location l ON (l.tenant_id,l.id)=(r.tenant_id,r.location_id)
  JOIN identity.tenant t ON t.id=r.tenant_id
  LEFT JOIN scheduling.recall_rule rule ON (rule.tenant_id,rule.location_id,rule.id)=(r.tenant_id,r.location_id,r.rule_id)
  WHERE (r.tenant_id,r.location_id)=($1,$2) AND r.status='open' AND NOT p.deceased`;

interface Job { id: string; recall_id: string; stage: NoticeStage; channel: ReminderChannel }
interface Contact { client_id: string; patient_id: string }
interface DeliveryContext {
  status: string; stage: string; title: string; clinic: string; logo: string | null; primary_color: string | null;
  sidebar_color: string | null; accent_color: string | null; patient: string; client: string; template: string | null;
  due_on: string; enabled: boolean; deceased: boolean; opted_in: boolean; sms_blocked: boolean; to: string;
}
type Outcome = 'sent' | 'failed' | 'suppressed';
async function deliver(job: Job, providers: ReminderProviders, asOf?: string): Promise<Outcome> {
  return transaction(async db => {
    const { rows: [contact] } = await db.query<Contact>(`
      SELECT p.client_id,r.patient_id FROM scheduling.patient_recall r
      JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$3)`, [...scope, job.recall_id]);
    await db.query('SELECT id FROM registry.client WHERE (tenant_id,id)=($1,$2) FOR SHARE', [tenant, contact.client_id]);
    await db.query('SELECT id FROM registry.patient WHERE (tenant_id,id)=($1,$2) FOR SHARE', [tenant, contact.patient_id]);
    await db.query('SELECT id FROM scheduling.patient_recall WHERE (tenant_id,location_id,id)=($1,$2,$3) FOR SHARE',
      [...scope, job.recall_id]);
    const claim = await db.query(`
      SELECT id FROM scheduling.recall_delivery WHERE (tenant_id,location_id,id)=($1,$2,$3) AND status='queued' FOR UPDATE`,
    [...scope, job.id]);
    if (!claim.rowCount) return 'failed';
    const { rows: [context] } = await db.query<DeliveryContext>(`
      SELECT r.status,r.title,r.due_on::text,p.name AS patient,c.name AS client,t.name AS clinic,p.deceased,
        b.logo_data_url AS logo,b.primary_color,b.sidebar_color,b.accent_color,rule.template,
        ${stageSql(asOfSql)} AS stage,
        CASE WHEN $5='email' THEN c.email ELSE c.phone END AS to,
        CASE WHEN $5='email' THEN c.reminder_email ELSE c.reminder_sms END AS opted_in,
        CASE WHEN $5='email' THEN COALESCE(rule.email,true) ELSE COALESCE(rule.sms,true) END AS enabled,
        EXISTS (SELECT FROM scheduling.sms_opt_out WHERE tenant_id=c.tenant_id AND phone=c.phone) AS sms_blocked
      FROM scheduling.patient_recall r
      JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
      JOIN identity.location l ON (l.tenant_id,l.id)=(r.tenant_id,r.location_id)
      JOIN identity.tenant t ON t.id=l.tenant_id
      LEFT JOIN identity.branding b ON b.tenant_id=t.id
      LEFT JOIN scheduling.recall_rule rule ON (rule.tenant_id,rule.location_id,rule.id)=(r.tenant_id,r.location_id,r.rule_id)
      WHERE (r.tenant_id,r.location_id,r.id)=($1,$2,$4)`, [...scope, asOf ?? null, job.recall_id, job.channel]);
    const sms = job.channel === 'sms';
    let detail = context.deceased ? deceasedReason
      : context.status !== 'open' ? 'Recall is no longer open'
      : context.stage !== job.stage || !context.enabled ? 'Notice is no longer due for this channel'
      : !context.opted_in || (sms && context.sms_blocked) ? 'Client has not opted in'
      : !context.to || (sms && !/^\+[1-9]\d{7,14}$/.test(context.to)) ? 'Missing eligible contact details' : '';
    let outcome: Outcome = 'suppressed';
    if (!detail) {
      const tokens: Record<string, string> = {
        clinic: context.clinic, pet: context.patient, client: context.client, service: context.title, due_date: context.due_on,
      };
      try {
        await providers[job.channel]({
          id: job.id, to: context.to, clinic: context.clinic, logo: context.logo, kind: 'recall',
          primary: context.primary_color, sidebar: context.sidebar_color, accent: context.accent_color,
          body: (context.template ?? defaultTemplate).replace(/\{(\w+)\}/g, (match, key: string) => Object.hasOwn(tokens, key) ? tokens[key] : match),
        });
        outcome = 'sent';
      } catch (error) {
        outcome = 'failed';
        detail = error instanceof DeliveryFailure ? error.message : 'Delivery outcome unknown';
      }
    }
    await db.query(`
      UPDATE scheduling.recall_delivery SET status=$4,recipient=$5,detail=$6,attempted_at=clock_timestamp()
      WHERE (tenant_id,location_id,id)=($1,$2,$3)`,
    [...scope, job.id, outcome, outcome === 'suppressed' ? '' : context.to, detail]);
    return outcome;
  });
}

export async function processRecalls(providers: ReminderProviders, asOf?: string, actor: string | null = null) {
  const retryBefore = await transaction(async db => {
    await db.query(`UPDATE scheduling.patient_recall r SET status='suppressed',status_reason=$3,resolved_at=now()
      FROM registry.patient p WHERE (r.tenant_id,r.location_id)=($1,$2)
        AND r.patient_id=p.id AND r.tenant_id=p.tenant_id AND p.deceased AND r.status='open'`, [...scope, deceasedReason]);
    await db.query(`UPDATE scheduling.recall_delivery SET status='failed',detail='Delivery outcome unknown after an interrupted attempt'
      WHERE (tenant_id,location_id)=($1,$2) AND status='queued' AND attempted_at < clock_timestamp() - interval '2 minutes'`, scope);
    const { rows: [row] } = await db.query<{ cutoff: string }>('SELECT clock_timestamp()::text AS cutoff');
    return row.cutoff;
  });
  const result = { sent: 0, failed: 0, suppressed: 0 };
  while (true) {
    const job = await transaction(async db => (await db.query<Job>(`
      WITH due AS (${due})
      INSERT INTO scheduling.recall_delivery AS delivery (tenant_id,location_id,recall_id,stage,channel,status)
      SELECT $1,$2,d.id,d.stage,ch.channel,'queued'
      FROM due d CROSS JOIN LATERAL (VALUES ('email',d.send_email),('sms',d.send_sms)) ch(channel,enabled)
      WHERE d.stage<>'upcoming' AND ch.enabled AND NOT EXISTS (
        SELECT 1 FROM scheduling.recall_delivery h
        WHERE (h.tenant_id,h.location_id,h.recall_id,h.stage,h.channel)=($1,$2,d.id,d.stage,ch.channel)
          AND (h.status<>'failed' OR h.attempted_at >= $4::timestamptz))
      ORDER BY d.due_on,d.id,ch.channel LIMIT 1
      ON CONFLICT (tenant_id,location_id,recall_id,stage,channel) DO UPDATE
        SET status='queued',recipient='',detail='',attempted_at=clock_timestamp()
        WHERE delivery.status='failed' AND delivery.attempted_at < $4::timestamptz
      RETURNING id,recall_id,stage,channel`, [...scope, asOf ?? null, retryBefore])).rows[0]);
    if (!job) break;
    const outcome = await deliver(job, providers, asOf);
    result[outcome]++;
  }
  if (actor || Object.values(result).some(Boolean)) await transaction(db =>
    audit(db, actor, 'recall.delivery.processed', location, { metadata: result }));
  return result;
}

const columns = ['Client name', 'Phone', 'Email', 'Patient name', 'Species', 'Recall title', 'Due date', 'Stage', 'Clinic name', 'Mailing address'];
function csvField(value: string) {
  const safe = /^[\s\uFEFF]*[=+\-@]/u.test(value) || /^[\t\r\n]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export async function exportPostcards(asOf: string | undefined, actor: string) {
  return transaction(async db => {
    const { rows } = await db.query<{
      client: string; phone: string; email: string; patient: string; species: string;
      title: string; due_on: string; stage: NoticeStage; clinic: string; mailing_address: string;
    }>(`
      WITH due AS (${due}), exported AS (
        INSERT INTO scheduling.recall_delivery (tenant_id,location_id,recall_id,stage,channel,status)
        SELECT $1,$2,id,stage,'postcard','exported' FROM due WHERE postcard AND stage<>'upcoming' ORDER BY id
        ON CONFLICT (tenant_id,location_id,recall_id,stage,channel) DO NOTHING RETURNING recall_id
      )
      SELECT client,phone,email,patient,species,title,due_on,stage,clinic,mailing_address FROM due JOIN exported ON id=recall_id
      ORDER BY due_on,client,patient,id`, [...scope, asOf ?? null]);
    await audit(db, actor, 'recall.postcards.exported', location, { metadata: { count: rows.length } });
    return [columns, ...rows.map(r => [r.client, r.phone, r.email, r.patient, r.species, r.title, r.due_on, r.stage, r.clinic, r.mailing_address])]
      .map(record => record.map(csvField).join(',')).join('\r\n') + '\r\n';
  });
}
