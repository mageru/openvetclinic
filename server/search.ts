import { Controller, Get, Query } from '@nestjs/common';
import { patientRegistryPermissions } from '../shared/rbac.js';
import { CurrentUser, type AuthUser } from './auth.js';
import { pool, scope } from './db.js';
import { id, parse, text } from './validation.js';

export function billingContactsOnly(user: AuthUser) {
  return user.role === 'accounting' && !patientRegistryPermissions.some(permission => user.permissions.includes(permission));
}

export function searchTerms(raw: unknown) {
  const query = parse(text(100).default(''), raw);
  const pattern = '%' + query.replace(/[\\%_]/g, '\\$&') + '%';
  const phone = /^[\d()+ .-]+$/.test(query) ? query.replace(/\D/g, '') : '';
  const number = query.replace(/^#\s*/, '');
  const invoice = /^\d{1,19}$/.test(number) && BigInt(number) <= 9223372036854775807n ? number : null;
  return { query, pattern, phone, invoice };
}

// Each branch is a separate UNION arm so that it can use its own index; an OR across them scans every row.
// Parameters: $1 tenant, $2 pattern, $3 phone digits.
export const contactIds = `SELECT id FROM registry.client WHERE tenant_id=$1 AND name ILIKE $2
  UNION SELECT id FROM registry.client WHERE tenant_id=$1 AND email ILIKE $2
  UNION SELECT id FROM registry.client WHERE tenant_id=$1 AND $3 <> '' AND phone_digits LIKE '%' || $3 || '%'`;
export const clientIds = `${contactIds}
  UNION SELECT c.id FROM registry.client c WHERE c.tenant_id=$1
    AND (cardinality(c.additional_emails) > 0 OR cardinality(c.additional_phones) > 0 OR cardinality(c.tags) > 0)
    AND (EXISTS (SELECT FROM unnest(c.additional_emails || c.tags) v WHERE v ILIKE $2)
      OR ($3 <> '' AND EXISTS (SELECT FROM unnest(c.additional_phones) v
        WHERE regexp_replace(v,'[^0-9]','','g') LIKE '%' || $3 || '%')))
  UNION SELECT h.client_id FROM registry.household_member h WHERE h.tenant_id=$1
    AND (h.name ILIKE $2 OR h.email ILIKE $2
      OR ($3 <> '' AND regexp_replace(h.phone,'[^0-9]','','g') LIKE '%' || $3 || '%'))`;

export const invoiceAppointmentJoin = `FROM billing.invoice i
  JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(i.tenant_id,i.location_id,i.visit_id)
  JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)`;

// Parameters: $1 tenant, $2 location.
function invoiceIdsFor(owner: 'client' | 'patient', pattern: string) {
  return `SELECT i.id FROM registry.${owner} named
    JOIN scheduling.appointment a ON (a.tenant_id,a.${owner}_id)=(named.tenant_id,named.id) AND a.location_id=$2
    JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.appointment_id)=(a.tenant_id,a.location_id,a.id)
    JOIN billing.invoice i ON (i.tenant_id,i.location_id,i.visit_id)=(v.tenant_id,v.location_id,v.id)
    WHERE named.tenant_id=$1 AND named.name ILIKE ${pattern}
    ORDER BY i.invoice_number DESC LIMIT 8`;
}

@Controller('search')
export class SearchController {
  @Get()
  async search(@CurrentUser() user: AuthUser, @Query('q') raw?: string) {
    const { query, pattern, phone, invoice } = searchTerms(raw);
    if (!query) return { clients: [], pets: [], invoices: [] };
    const invoiceId = id.safeParse(query).data ?? null;
    const [tenant, location] = scope;
    const contactsOnly = billingContactsOnly(user);
    const clientsAllowed = user.permissions.includes('clients.read');
    const [clients, pets, invoices] = await Promise.all([
      clientsAllowed ? pool.query(`SELECT c.id, c.name, c.phone, c.email
        FROM registry.client c WHERE c.tenant_id=$1 AND c.id IN (${contactsOnly ? contactIds : clientIds})
        ORDER BY (lower(c.name)=lower($4)) DESC, c.name, c.id LIMIT 8`, [tenant, pattern, phone, query]) : null,
      clientsAllowed && !contactsOnly ? pool.query(`SELECT p.id, p.client_id, p.name, p.species, p.microchip,
        p.rabies_tag, c.name AS client_name
        FROM registry.patient p JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        WHERE p.tenant_id=$1 AND p.id IN (
          SELECT id FROM registry.patient WHERE tenant_id=$1 AND (name ILIKE $2 OR microchip ILIKE $2 OR rabies_tag ILIKE $2)
          UNION SELECT owned.id FROM registry.client owner JOIN registry.patient owned
            ON (owned.tenant_id,owned.client_id)=(owner.tenant_id,owner.id)
            WHERE owner.tenant_id=$1 AND owner.name ILIKE $2)
        ORDER BY (lower(p.microchip)=lower($3) OR lower(p.rabies_tag)=lower($3)) DESC,
          (lower(p.name)=lower($3)) DESC, p.name, p.id LIMIT 8`, [tenant, pattern, query]) : null,
      user.permissions.includes('billing.read') ? pool.query(`WITH matches AS MATERIALIZED (
        SELECT i.id, a.id AS appointment_id, i.invoice_number, c.name AS client_name,
          ${contactsOnly ? 'NULL::text' : 'p.name'} AS pet_name, i.invoice_number=$3::bigint AS number_match
        ${invoiceAppointmentJoin}
        JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
        ${contactsOnly ? '' : 'JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)'}
        WHERE i.tenant_id=$1 AND i.location_id=$2 AND i.id IN (
          SELECT id FROM billing.invoice WHERE tenant_id=$1 AND location_id=$2 AND invoice_number=$3::bigint
          UNION SELECT $5::uuid
          UNION (${invoiceIdsFor('client', '$4')})
          ${contactsOnly ? '' : `UNION (${invoiceIdsFor('patient', '$4')})`})
        ORDER BY number_match DESC NULLS LAST, i.invoice_number DESC LIMIT 8
      )
      SELECT m.id, m.appointment_id, m.invoice_number, m.client_name, m.pet_name, i.currency, i.total_minor, i.status
      FROM matches m CROSS JOIN LATERAL (SELECT currency, total_minor, status FROM billing.invoice_account
        WHERE tenant_id=$1 AND location_id=$2 AND id=m.id OFFSET 0) i -- OFFSET keeps the view to one lookup per match
      ORDER BY m.number_match DESC NULLS LAST, m.invoice_number DESC`, [tenant, location, invoice, pattern, invoiceId]) : null,
    ]);
    return { clients: clients?.rows ?? [], pets: pets?.rows ?? [], invoices: invoices?.rows ?? [] };
  }
}
