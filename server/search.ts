import { Controller, Get, Query } from '@nestjs/common';
import type { ScanResult } from '../shared/hardware.js';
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

export const contactMatch = `c.name ILIKE $2 OR c.email ILIKE $2 OR ($3 <> '' AND c.phone_digits LIKE '%' || $3 || '%')`;
export const clientMatch = `${contactMatch}
  OR EXISTS (SELECT FROM unnest(c.additional_emails || c.tags) v WHERE v ILIKE $2)
  OR ($3 <> '' AND EXISTS (SELECT FROM unnest(c.additional_phones) v
    WHERE regexp_replace(v,'[^0-9]','','g') LIKE '%' || $3 || '%'))
  OR EXISTS (SELECT FROM registry.household_member h WHERE (h.tenant_id,h.client_id)=(c.tenant_id,c.id)
    AND (h.name ILIKE $2 OR h.email ILIKE $2
      OR ($3 <> '' AND regexp_replace(h.phone,'[^0-9]','','g') LIKE '%' || $3 || '%')))`;

export const invoiceAppointmentJoin = `FROM billing.invoice i
  JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(i.tenant_id,i.location_id,i.visit_id)
  JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)`;

@Controller('search')
export class SearchController {
  @Get('scan')
  async scan(@CurrentUser() user: AuthUser, @Query('code') raw?: string): Promise<ScanResult> {
    const code = parse(text(100).default(''), raw);
    const [tenant, location] = scope;
    if (!code) return { code, patients: [], inventory_items: [] };
    const canSeeAppointments = user.permissions.includes('appointments.read') || user.permissions.includes('appointments.status');
    const [patients, items] = await Promise.all([
      user.permissions.includes('clients.read') && !billingContactsOnly(user)
        ? pool.query<ScanResult['patients'][number]>(`SELECT p.id,p.client_id,p.name,p.species,p.microchip,p.rabies_tag,c.name AS client_name,
            CASE WHEN appointment.id IS NOT NULL THEN row_to_json(appointment) END AS check_in_appointment
          FROM registry.patient p JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
          LEFT JOIN LATERAL (
            SELECT a.id,a.version,a.starts_at,a.status,a.reason,primary_pet.name AS primary_patient_name,
              a.patient_id<>p.id AS is_shared_booking
            FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
            JOIN registry.patient primary_pet ON (primary_pet.tenant_id,primary_pet.id)=(a.tenant_id,a.patient_id)
            WHERE $4 AND (a.tenant_id,a.location_id)=(p.tenant_id,$3)
              AND (a.patient_id=p.id OR EXISTS (
                SELECT 1 FROM scheduling.appointment_patient ap
                WHERE (ap.tenant_id,ap.location_id,ap.appointment_id,ap.patient_id)=(a.tenant_id,a.location_id,a.id,p.id)
              ))
              AND a.status IN ('booked','confirmed')
              AND (a.starts_at AT TIME ZONE l.time_zone)::date=(now() AT TIME ZONE l.time_zone)::date
            ORDER BY (a.patient_id=p.id) DESC,a.starts_at,a.id LIMIT 1
          ) appointment ON true
          WHERE p.tenant_id=$1 AND ((btrim(p.microchip) <> '' AND lower(btrim(p.microchip))=lower($2))
            OR lower(btrim(p.rabies_tag))=lower($2))
          ORDER BY (lower(btrim(p.microchip))=lower($2)) DESC,p.name,p.id LIMIT 10`, [tenant, code, location, canSeeAppointments]) : null,
      user.permissions.includes('catalog.manage')
        ? pool.query<ScanResult['inventory_items'][number]>(`SELECT i.id,i.code,i.description AS name,i.category,i.track_stock,
          stock.on_hand, CASE WHEN matched.id IS NOT NULL THEN row_to_json(matched) END AS lot
          FROM billing.catalog_item i
          LEFT JOIN LATERAL (
            SELECT l.id,l.lot_number,l.expires_on,COALESCE(sum(m.quantity),0)::int AS on_hand
            FROM inventory.lot l LEFT JOIN inventory.movement m
              ON (m.tenant_id,m.catalog_location_id,m.location_id,m.lot_id)=(l.tenant_id,l.catalog_location_id,$2,l.id)
            WHERE (l.tenant_id,l.catalog_location_id,l.item_id)=(i.tenant_id,i.location_id,i.id)
              AND lower(btrim(l.lot_number))=lower($3)
            GROUP BY l.tenant_id,l.id ORDER BY on_hand DESC,l.id LIMIT 1
          ) matched ON true
          CROSS JOIN LATERAL (
            SELECT COALESCE(sum(m.quantity),0)::int AS on_hand FROM inventory.lot l JOIN inventory.movement m
              ON (m.tenant_id,m.catalog_location_id,m.location_id,m.lot_id)=(l.tenant_id,l.catalog_location_id,$2,l.id)
            WHERE (l.tenant_id,l.catalog_location_id,l.item_id)=(i.tenant_id,i.location_id,i.id)
          ) stock
          WHERE (i.tenant_id,i.location_id)=($1,$2)
            AND (lower(btrim(i.code))=lower($3) OR lower(btrim(i.barcode))=lower($3) OR matched.id IS NOT NULL)
          ORDER BY (lower(btrim(i.code))=lower($3)) DESC,
            (lower(btrim(i.barcode))=lower($3)) DESC NULLS LAST,matched.on_hand DESC NULLS LAST,i.code,i.id LIMIT 10`, [tenant, location, code]) : null,
    ]);
    return { code, patients: patients?.rows ?? [], inventory_items: items?.rows ?? [] };
  }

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
        FROM registry.client c WHERE c.tenant_id=$1 AND (${contactsOnly ? contactMatch : clientMatch})
        ORDER BY (lower(c.name)=lower($4)) DESC, c.name, c.id LIMIT 8`, [tenant, pattern, phone, query]) : null,
      clientsAllowed && !contactsOnly ? pool.query(`SELECT p.id, p.client_id, p.name, p.species, p.microchip,
        p.rabies_tag, c.name AS client_name
        FROM registry.patient p JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        WHERE p.tenant_id=$1 AND (p.name ILIKE $2 OR p.microchip ILIKE $2 OR p.rabies_tag ILIKE $2 OR c.name ILIKE $2)
        ORDER BY (lower(p.microchip)=lower($3) OR lower(p.rabies_tag)=lower($3)) DESC,
          (lower(p.name)=lower($3)) DESC, p.name, p.id LIMIT 8`, [tenant, pattern, query]) : null,
      user.permissions.includes('billing.read') ? pool.query(`WITH matches AS MATERIALIZED (
        SELECT i.id, a.id AS appointment_id, i.invoice_number, c.name AS client_name,
          ${contactsOnly ? 'NULL::text' : 'p.name'} AS pet_name, i.invoice_number=$3::bigint AS number_match
        ${invoiceAppointmentJoin}
        JOIN registry.client c ON (c.tenant_id,c.id)=(a.tenant_id,a.client_id)
        ${contactsOnly ? '' : 'JOIN registry.patient p ON (p.tenant_id,p.id)=(a.tenant_id,a.patient_id)'}
        WHERE i.tenant_id=$1 AND i.location_id=$2 AND
          (i.invoice_number=$3::bigint OR i.id=$5::uuid OR c.name ILIKE $4 ${contactsOnly ? '' : 'OR p.name ILIKE $4'})
        ORDER BY number_match DESC NULLS LAST, i.invoice_number DESC LIMIT 8
      )
      SELECT m.id, m.appointment_id, m.invoice_number, m.client_name, m.pet_name, i.currency, i.total_minor, i.status
      FROM matches m JOIN billing.invoice_account i ON i.tenant_id=$1 AND i.location_id=$2 AND i.id=m.id
      ORDER BY m.number_match DESC NULLS LAST, m.invoice_number DESC`, [tenant, location, invoice, pattern, invoiceId]) : null,
    ]);
    return { clients: clients?.rows ?? [], pets: pets?.rows ?? [], invoices: invoices?.rows ?? [] };
  }
}
