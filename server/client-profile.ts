import type { PoolClient } from 'pg';
import { z } from 'zod';
import { audit, tenant } from './db.js';
import { required, text } from './validation.js';

export const emailField = z.union([z.email().max(254), z.literal('')]);
export const profileLimits = { contacts: 25, tags: 40, notes: 4000, alerts: 1000, household: 30 };
export const profileFields = z.object({
  additional_phones: z.array(required(40)).max(profileLimits.contacts),
  additional_emails: z.array(z.email().max(254)).max(profileLimits.contacts),
  addresses: z.array(required(300)).max(profileLimits.contacts),
  preferred_contact: z.enum(['none', 'phone', 'email', 'sms', 'mail']),
  marketing_consent: z.boolean(),
  notes: text(profileLimits.notes),
  alerts: text(profileLimits.alerts),
  referral_source: text(160),
  referring_clinic: text(160),
  referring_vet: text(160),
  tags: z.array(required(40).transform(tag => tag.toLowerCase())).max(profileLimits.tags).transform(tags => [...new Set(tags)]),
}).partial();

export const householdField = z.array(z.object({
  name: required(100),
  phone: text(40).default(''),
  email: emailField.default(''),
  roles: z.array(z.enum(['primary', 'authorized_treatment', 'authorized_pickup'])).min(1).max(3)
    .transform(roles => [...new Set(roles)]),
})).max(profileLimits.household);

export const profileColumns = Object.keys(profileFields.shape);
export const householdSelect = (client: string) => `COALESCE((SELECT json_agg(json_build_object(
  'name', m.name, 'phone', m.phone, 'email', m.email, 'roles', m.roles) ORDER BY m.name, m.id)
  FROM registry.household_member m WHERE (m.tenant_id,m.client_id)=(${client}.tenant_id,${client}.id)), '[]') AS household`;

export async function saveClientProfile(db: PoolClient, actor: string, clientId: string,
  input: z.infer<typeof profileFields> & { household?: z.infer<typeof householdField> }) {
  const { household, ...profile } = input;
  const columns = profileColumns.filter(key => Object.hasOwn(profile, key));
  if (columns.length) {
    const { rows: [previous] } = await db.query<{ marketing_consent: boolean }>(
      'SELECT marketing_consent FROM registry.client WHERE (tenant_id,id)=($1,$2)', [tenant, clientId]);
    await db.query(`UPDATE registry.client c SET ${columns.map(key => `${key}=next.${key}`).join(',')}
      FROM jsonb_populate_record(NULL::registry.client,$3::jsonb) next WHERE (c.tenant_id,c.id)=($1,$2)`,
    [tenant, clientId, profile]);
    if (profile.marketing_consent !== undefined && profile.marketing_consent !== previous.marketing_consent) {
      await audit(db, actor, 'client.marketing.' + (profile.marketing_consent ? 'opted_in' : 'opted_out'), clientId);
    }
  }
  if (household !== undefined) {
    await db.query('DELETE FROM registry.household_member WHERE (tenant_id,client_id)=($1,$2)', [tenant, clientId]);
    await db.query(`INSERT INTO registry.household_member (tenant_id,client_id,name,phone,email,roles)
      SELECT $1,$2,name,phone,email,roles FROM jsonb_to_recordset($3::jsonb) AS m(name text,phone text,email text,roles text[])`,
    [tenant, clientId, JSON.stringify(household)]);
    await audit(db, actor, 'client.household.updated', clientId, { metadata: { member_count: household.length } });
  }
}

export async function getClientProfile(db: PoolClient, clientId: string) {
  return (await db.query(`SELECT ${profileColumns.map(key => 'c.' + key).join(',')}, ${householdSelect('c')}
    FROM registry.client c WHERE (c.tenant_id,c.id)=($1,$2)`, [tenant, clientId])).rows[0];
}
