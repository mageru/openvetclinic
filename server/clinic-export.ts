import { randomUUID } from 'node:crypto';
import { importFields, type ImportFile } from '../shared/clinic-import.js';
import { audit, scope, transaction } from './db.js';
import { csvCell } from './reporting.js';

function formulaRisk(value: string) {
  const unquoted = value.replace(/^'+/, '');
  return csvCell(unquoted) !== csvCell(unquoted, true);
}

export function decodeCsvCell(value: string) {
  return value.startsWith("'") && formulaRisk(value) ? value.slice(1) : value;
}

function encodeCsvCell(value: string | number | null) {
  if (typeof value === 'number') return csvCell(value, true);
  return csvCell(value?.startsWith("'") && formulaRisk(value) ? "'" + value : value);
}

export const csvDateTime = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const idAliases = `
  WITH scoped AS (
    SELECT kind,record_id,source_id FROM registry.csv_import_record
    WHERE tenant_id=$1 AND (location_id=$2 OR kind IN ('client','patient'))
      AND (source_id=record_id::text OR source_id !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
  ), unambiguous AS (
    SELECT kind,source_id FROM scoped GROUP BY kind,source_id HAVING count(DISTINCT record_id)=1
  ), alias AS (
    SELECT DISTINCT ON (s.kind,s.record_id) s.kind,s.record_id,s.source_id
    FROM scoped s JOIN unambiguous u USING (kind,source_id)
    ORDER BY s.kind,s.record_id,s.source_id
  )`;

const queries: Record<ImportFile, string> = {
  clients: `SELECT COALESCE(a.source_id,c.id::text) AS source_id,c.name,c.email,c.phone
    FROM registry.client c LEFT JOIN alias a ON a.kind='client' AND a.record_id=c.id
    WHERE c.tenant_id=$1 ORDER BY source_id`,
  patients: `SELECT COALESCE(a.source_id,p.id::text) AS source_id,COALESCE(c.source_id,p.client_id::text) AS client_source_id,
      p.name,p.species,p.breed,p.sex,to_char(p.birth_date,'YYYY-MM-DD') AS birth_date,p.microchip
    FROM registry.patient p LEFT JOIN alias a ON a.kind='patient' AND a.record_id=p.id
    LEFT JOIN alias c ON c.kind='client' AND c.record_id=p.client_id
    WHERE p.tenant_id=$1 ORDER BY source_id`,
  catalog: `SELECT COALESCE(a.source_id,i.id::text) AS source_id,i.code,i.description,i.kind,i.category,i.unit,i.active::text,
      f.unit_price_minor,f.level,to_char(f.effective_on,'YYYY-MM-DD') AS effective_on,
      f.minimum_minor,f.dispensing_minor,f.discount_bps,f.tax_bps,i.tax_category,
      (SELECT jsonb_agg(jsonb_build_object('code',p.code,'quantity',b.quantity) ORDER BY p.code)::text
        FROM billing.bundle_component b
        JOIN billing.catalog_item p ON (p.tenant_id,p.location_id,p.id)=(b.tenant_id,b.location_id,b.item_id)
        WHERE (b.tenant_id,b.location_id,b.bundle_id)=(i.tenant_id,i.location_id,i.id)) AS bundle_components
    FROM billing.catalog_item i JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)
    LEFT JOIN alias a ON a.kind='catalog' AND a.record_id=i.id
    LEFT JOIN LATERAL (
      SELECT f.* FROM billing.fee f WHERE (f.tenant_id,f.location_id,f.item_id)=(i.tenant_id,i.location_id,i.id)
      ORDER BY (f.effective_on<=(now() AT TIME ZONE l.time_zone)::date) DESC, (f.level='standard') DESC,
        CASE WHEN f.effective_on<=(now() AT TIME ZONE l.time_zone)::date THEN f.effective_on END DESC NULLS LAST,
        f.effective_on,f.level LIMIT 1
    ) f ON true
    WHERE (i.tenant_id,i.location_id)=($1,$2) ORDER BY source_id`,
  opening_balances: `SELECT COALESCE(a.source_id,b.id::text) AS source_id,COALESCE(c.source_id,b.client_id::text) AS client_source_id,
      to_char(b.as_of_date,'YYYY-MM-DD') AS as_of_date,b.amount_minor,b.currency,b.reference,b.notes
    FROM billing.opening_balance b LEFT JOIN alias a ON a.kind='opening_balance' AND a.record_id=b.id
    LEFT JOIN alias c ON c.kind='client' AND c.record_id=b.client_id
    WHERE (b.tenant_id,b.location_id)=($1,$2) ORDER BY source_id`,
  appointments: `SELECT COALESCE(a.source_id,b.id::text) AS source_id,COALESCE(p.source_id,b.patient_id::text) AS patient_source_id,
      s.email AS provider_email,b.type_id,${csvDateTime('b.starts_at')} AS starts_at,${csvDateTime('b.ends_at')} AS ends_at,
      b.reason,b.status::text
    FROM scheduling.appointment b JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(b.tenant_id,b.location_id,b.provider_id)
    LEFT JOIN alias a ON a.kind='appointment' AND a.record_id=b.id LEFT JOIN alias p ON p.kind='patient' AND p.record_id=b.patient_id
    WHERE (b.tenant_id,b.location_id)=($1,$2) ORDER BY source_id`,
  reminders: `SELECT COALESCE(a.source_id,r.id::text) AS source_id,
      COALESCE(b.source_id,r.appointment_id::text) AS appointment_source_id,r.channel,
      ${csvDateTime('r.scheduled_at')} AS scheduled_at,r.template,r.status
    FROM (
      SELECT DISTINCT ON (appointment_id,channel) id,appointment_id,channel,scheduled_at,template,status
      FROM scheduling.reminder WHERE (tenant_id,location_id)=($1,$2) AND kind='reminder'
      ORDER BY appointment_id,channel,booking_version DESC
    ) r
    LEFT JOIN alias a ON a.kind='reminder' AND a.record_id=r.id
    LEFT JOIN alias b ON b.kind='appointment' AND b.record_id=r.appointment_id
    ORDER BY source_id`,
};

export async function clinicCsv(actor: string, kind: ImportFile) {
  const { required, optional } = importFields[kind];
  const headers = [...required, ...optional];
  return transaction(async db => {
    const { rows } = await db.query<Record<string, string | number | null>>(idAliases + queries[kind], scope);
    const csv = [headers.map(header => csvCell(header)).join(','),
      ...rows.map(row => headers.map(field => encodeCsvCell(row[field])).join(','))].join('\r\n') + '\r\n';
    await audit(db, actor, 'registry.csv_export_downloaded', randomUUID(),
      { subjectType: 'csv_export', metadata: { kind, rows: rows.length } });
    return csv;
  });
}
