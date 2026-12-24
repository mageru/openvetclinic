import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Param, Post, Req, Res } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { catalogKinds, feeLevels, taxCategories } from '../shared/billing.js';
import { importFields, importFiles, importRecordKinds, type ImportFile, type ImportMapping, type ImportReport, type ImportRow } from '../shared/clinic-import.js';
import type { Permission } from '../shared/rbac.js';
import { auditPermissionDenied, CurrentUser, RequirePermission, type AuthedRequest, type AuthUser } from './auth.js';
import { emailField } from './client-profile.js';
import { clinicCsv, csvDateTime, decodeCsvCell } from './clinic-export.js';
import { audit, scope, tenant, transaction } from './db.js';
import { readCsv } from './import-csv.js';
import { generatedVideoLink } from './scheduling.js';
import { date, parse, required, text } from './validation.js';

const mapping = z.record(required(80), required(120));
const writePermissions: Record<ImportFile, readonly Permission[]> = {
  clients: ['clients.write'], patients: ['clients.write'], catalog: ['catalog.manage'],
  opening_balances: ['billing.write'], appointments: ['appointments.book', 'appointments.status'], reminders: ['reminders.manage'],
};
const readPermissions: Record<ImportFile, Permission> = {
  clients: 'clients.read', patients: 'clients.read', catalog: 'catalog.read', opening_balances: 'billing.read',
  appointments: 'appointments.read', reminders: 'appointments.read',
};

async function requireDatasetPermissions(user: AuthUser, req: AuthedRequest, permissions: readonly Permission[]) {
  const missing = permissions.find(permission => !user.permissions.includes(permission));
  if (missing) {
    await auditPermissionDenied(user, missing, req.method, req.path);
    throw new ForbiddenException('You do not have permission to perform this action.');
  }
}

const csv = z.string().max(500000).default('');
const inputSchema = z.object({
  source: required(80).transform(value => value.toLowerCase()),
  clients: csv, patients: csv, catalog: csv, opening_balances: csv, appointments: csv, reminders: csv,
  mapping: z.partialRecord(z.enum(importFiles), mapping).default({}),
});
const optional = <T>(schema: z.ZodType<T>) => z.preprocess(value => value === '' ? undefined : value, schema.optional());
const integer = (min: number, max: number) => z.string().regex(/^-?\d+$/, 'Enter a whole number.')
  .transform(Number).pipe(z.int().min(min).max(max));
const price = integer(0, 2147483647);
const bps = integer(0, 10000);
const sourceId = required(100);
const cutoverDate = date.refine(value => !value.startsWith('0000'), 'Enter a year from 0001 to 9999.');
const timestamp = z.iso.datetime({ offset: true }).refine(value => !/\.\d{7}/.test(value) && Number.isFinite(Date.parse(value)),
  'Enter a timestamp with a time zone and up to six fractional digits.').transform(value => {
  const fraction = (/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(6, '0');
  return new Date(value).toISOString().replace(/Z$/, fraction.slice(3) + 'Z');
}).refine(value => /^\d{4}-/.test(value) && !value.startsWith('0000'), 'Enter a UTC year from 0001 to 9999.');
const appointmentStatus = z.enum(['booked', 'confirmed', 'checked_in', 'in_room', 'with_doctor', 'ready_for_checkout',
  'checked_out', 'no_show', 'cancelled']);
const visitStatuses = new Set(['checked_in', 'in_room', 'with_doctor', 'ready_for_checkout', 'checked_out']);
const bundleComponents = optional(z.string().transform((value, ctx): unknown => {
  try { return JSON.parse(value); }
  catch {
    ctx.addIssue({ code: 'custom', message: 'Enter a JSON array of component codes and quantities.' });
    return z.NEVER;
  }
}).pipe(z.array(z.object({ code: required(32), quantity: z.int().min(1).max(999) })).max(20)));
const schemas = {
  clients: z.object({ source_id: sourceId, name: required(100), email: emailField.default(''), phone: text(40).default('') }),
  patients: z.object({ source_id: sourceId, client_source_id: sourceId, name: required(100), species: required(50),
    breed: text(80).default(''), sex: text(30).default('Unknown'), birth_date: optional(cutoverDate), microchip: text(50).default('') }),
  catalog: z.object({ source_id: sourceId, code: required(32), description: required(160), kind: z.enum(catalogKinds),
    category: required(60), unit: required(40), unit_price_minor: optional(price), active: optional(z.enum(['true', 'false'])),
    level: optional(z.enum(feeLevels)), effective_on: optional(cutoverDate), minimum_minor: optional(price), dispensing_minor: optional(price),
    discount_bps: optional(bps), tax_bps: optional(bps), tax_category: optional(z.enum(taxCategories)), bundle_components: bundleComponents,
  }).refine(data => data.unit_price_minor !== undefined || (data.kind === 'bundle' && data.bundle_components?.length),
    { path: ['unit_price_minor'], message: 'A price is required unless the bundle has components.' }),
  opening_balances: z.object({ source_id: sourceId, client_source_id: sourceId, as_of_date: cutoverDate,
    amount_minor: integer(-2147483648, 2147483647).refine(value => value !== 0, 'Opening balance must not be zero.'),
    currency: optional(z.string().toUpperCase().regex(/^[A-Z]{3}$/)), reference: text(160).default(''), notes: text(2000).default('') }),
  appointments: z.object({ source_id: sourceId, patient_source_id: sourceId, provider_email: z.email().max(254), type_id: required(40),
    starts_at: timestamp, ends_at: timestamp, reason: required(500), status: optional(appointmentStatus) }),
  reminders: z.object({ source_id: sourceId, appointment_source_id: sourceId, channel: z.enum(['email', 'sms']),
    scheduled_at: timestamp, template: required(320),
    status: optional(z.enum(['queued', 'sending', 'sent', 'delivered', 'failed', 'suppressed'])) }),
};
type Data<K extends ImportFile> = z.output<typeof schemas[K]>;
type PatientRef = { id: string; client_id: string };
type AppointmentRef = { id: string; starts_at: string; version: number; message_revision: number };
type Booking = PatientRef & { provider_id: string; patient_id: string; starts_at: string; ends_at: string; is_telemedicine: boolean };
type Links = { patients: string; catalog: { item_id: string; quantity: number }[];
  opening_balances: string; appointments: Booking; reminders: AppointmentRef };
type Candidate<T, Link> = ImportRow & { data?: T; id: string; link?: Link };
type Cutover = { [K in ImportFile]: Candidate<Data<K>, K extends keyof Links ? Links[K] : never>[] };

function candidates<T>(csv: string, file: ImportFile, fields: ImportMapping, schema: z.ZodType<T>): Candidate<T, never>[] {
  if (!csv.trim()) return [];
  const [header, ...rows] = readCsv(csv, file);
  if (!header) return [];
  const columns = header.cells;
  if (columns.some(column => !column) || new Set(columns).size !== columns.length) {
    throw new BadRequestException(file + ': CSV headers must be unique and nonblank.');
  }
  const { required, optional } = importFields[file];
  const overrides = fields[file] ?? {};
  const supported: readonly string[] = [...required, ...optional];
  if (Object.keys(overrides).some(field => !supported.includes(field))) {
    throw new BadRequestException(file + ': an unknown destination field was mapped.');
  }
  const mapped = supported.map(field => [field, columns.indexOf(overrides[field] ?? field)] as const);
  for (const [field, index] of mapped) {
    if (index === -1 && (Object.hasOwn(overrides, field) || (required as readonly string[]).includes(field))) {
      throw new BadRequestException(file + ': missing CSV column for ' + field + '.');
    }
  }
  const indexes = mapped.filter(([, index]) => index >= 0);
  if (new Set(indexes.map(([, index]) => index)).size !== indexes.length) {
    throw new BadRequestException(file + ': assign each source column to only one destination field.');
  }
  return rows.map(({ line, cells }) => {
    const values = Object.fromEntries(indexes.map(([field, index]) => [field, decodeCsvCell(cells[index] ?? '')]));
    const result = schema.safeParse(values);
    const messages = cells.length !== columns.length ? ['Column count does not match the header.'] :
      result.success ? [] : result.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message);
    const label = values.name ?? values.description ?? values.reference ?? values.reason ?? values.template ?? '';
    return { line, id: randomUUID(), source_id: (values.source_id ?? '').slice(0, 100), name: label.slice(0, 100),
      data: !messages.length && result.success ? result.data : undefined, status: messages.length ? 'rejected' : 'ready', messages };
  });
}

const fold = (value: string) => value.trim().toLowerCase();
const digits = (value: string) => value.replace(/[^0-9]/g, '');
const petsKey = (owner: string, name: string, species: string) => JSON.stringify([owner, fold(name), fold(species)]);
function counts(keys: string[]) {
  const result = new Map<string, number>();
  for (const key of keys.filter(Boolean)) result.set(key, (result.get(key) ?? 0) + 1);
  return result;
}
function flag(row: ImportRow, status: 'duplicate' | 'rejected', message: string) {
  row.status = status;
  row.messages.push(message);
}

const ready = <T extends ImportRow & { data?: unknown }>(rows: T[]) =>
  rows.filter((row): row is T & { data: NonNullable<T['data']> } => row.status === 'ready' && row.data !== undefined);

async function inspect(db: PoolClient, source: string, rows: Cutover) {
  const { rows: [{ today, currency }] } = await db.query<{ today: string; currency: string }>(`SELECT
    to_char(now() AT TIME ZONE time_zone,'YYYY-MM-DD') AS today, currency FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
  const { rows: imported } = await db.query<{
    kind: string; source_id: string; live_client: string | null; patient: PatientRef | null; appointment: AppointmentRef | null;
  }>(`
    SELECT r.kind,r.source_id,c.id AS live_client,
      CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('id',p.id,'client_id',p.client_id) END AS patient,
      CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('id',a.id,'starts_at',${csvDateTime('a.starts_at')},
        'version',a.version,'message_revision',a.message_revision) END AS appointment
    FROM registry.csv_import_record r
    LEFT JOIN registry.client c ON r.kind='client' AND (c.tenant_id,c.id)=(r.tenant_id,r.record_id)
    LEFT JOIN registry.patient p ON r.kind='patient' AND (p.tenant_id,p.id)=(r.tenant_id,r.record_id)
    LEFT JOIN scheduling.appointment a ON r.kind='appointment'
      AND (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.record_id)
    WHERE r.tenant_id=$1 AND r.source=$3 AND (r.location_id=$2 OR r.kind IN ('client','patient'))`, [...scope, source]);
  for (const kind of importFiles) {
    const ids = counts(rows[kind].map(row => row.source_id));
    const existing = new Set(imported.filter(row => row.kind === importRecordKinds[kind]).map(row => row.source_id));
    for (const row of rows[kind]) {
      if (row.status !== 'ready') continue;
      if ((ids.get(row.source_id) ?? 0) > 1) flag(row, 'duplicate', 'Source ID occurs more than once in this CSV.');
      else if (existing.has(row.source_id)) {
        row.status = 'already imported';
        row.messages.push('Source ID is already recorded. Existing records are not updated.');
      }
    }
  }
  const owners = new Map(imported.flatMap(row => row.live_client ? [[row.source_id, row.live_client] as const] : []));
  const pets = new Map(imported.flatMap(row => row.patient ? [[row.source_id, row.patient] as const] : []));
  const bookings = new Map(imported.flatMap(row => row.appointment ? [[row.source_id, row.appointment] as const] : []));
  await inspectRegistry(db, rows, today, owners, pets);
  await inspectCatalogAndBalances(db, rows, owners);
  await inspectAppointments(db, rows.appointments, pets, bookings);
  await inspectReminders(db, rows.reminders, bookings);
  return { today, currency };
}

async function inspectRegistry(db: PoolClient, rows: Cutover, today: string, owners: Map<string, string>, pets: Map<string, PatientRef>) {
  const clients = ready(rows.clients);
  const patients = ready(rows.patients);
  const emails = counts(clients.map(row => fold(row.data.email)));
  const phones = counts(clients.map(row => digits(row.data.phone)));
  const names = counts(clients.map(row => fold(row.data.name)));
  const { rows: matches } = await db.query<{ email: string; phone: string; name: string }>(`
    SELECT lower(btrim(email)) AS email,phone_digits AS phone,lower(btrim(name)) AS name FROM registry.client
    WHERE tenant_id=$1 AND (lower(btrim(email))=ANY($2::text[]) OR phone_digits=ANY($3::text[]) OR lower(btrim(name))=ANY($4::text[]))`,
  [tenant, [...emails.keys()], [...phones.keys()], [...names.keys()]]);
  const existingEmails = new Set(matches.map(row => row.email).filter(Boolean));
  const existingPhones = new Set(matches.map(row => row.phone).filter(Boolean));
  const existingNames = new Set(matches.map(row => row.name));
  for (const row of clients) {
    const { source_id, name, phone, email } = row.data;
    if (existingEmails.has(fold(email)) || existingPhones.has(digits(phone)) || existingNames.has(fold(name))) {
      flag(row, 'duplicate', 'Possible existing client: matching name, email or phone.');
    } else if ((emails.get(fold(email)) ?? 0) > 1 || (phones.get(digits(phone)) ?? 0) > 1 || (names.get(fold(name)) ?? 0) > 1) {
      flag(row, 'duplicate', 'Possible duplicate client in this CSV: matching name, email or phone.');
    } else owners.set(source_id, row.id);
  }
  const chips = counts(patients.map(row => fold(row.data.microchip)));
  const petNames = counts(patients.map(row => {
    const owner = owners.get(row.data.client_source_id);
    return owner ? petsKey(owner, row.data.name, row.data.species) : '';
  }));
  const { rows: existingPets } = await db.query<{ client_id: string; name: string; species: string; microchip: string }>(`
    SELECT client_id,name,species,microchip FROM registry.patient
    WHERE tenant_id=$1 AND (lower(btrim(microchip))=ANY($2::text[]) OR client_id=ANY($3::uuid[]))`,
  [tenant, [...chips.keys()], [...new Set(patients.flatMap(row => owners.get(row.data.client_source_id) ?? []))]]);
  const existingChips = new Set(existingPets.map(row => fold(row.microchip)).filter(Boolean));
  const existingPetNames = new Set(existingPets.map(row => petsKey(row.client_id, row.name, row.species)));
  for (const row of patients) {
    const { source_id, client_source_id, name, species, birth_date, microchip } = row.data;
    const owner = owners.get(client_source_id);
    if (!owner) flag(row, 'rejected', 'Owner source ID does not resolve to a valid client in this source.');
    else if (birth_date && birth_date > today) flag(row, 'rejected', 'Birth date must not be in the future.');
    else if (existingChips.has(fold(microchip)) || existingPetNames.has(petsKey(owner, name, species))) {
      flag(row, 'duplicate', 'Possible existing pet: matching microchip or owner, name and species.');
    } else if ((chips.get(fold(microchip)) ?? 0) > 1 || (petNames.get(petsKey(owner, name, species)) ?? 0) > 1) {
      flag(row, 'duplicate', 'Possible duplicate pet in this CSV: matching microchip or owner, name and species.');
    } else {
      row.link = owner;
      pets.set(source_id, { id: row.id, client_id: owner });
    }
  }
}

async function inspectCatalogAndBalances(db: PoolClient, rows: Cutover, owners: Map<string, string>) {
  const catalog = ready(rows.catalog);
  if (catalog.length) {
    const codes = counts(catalog.map(row => fold(row.data.code)));
    const lookupCodes = new Set([...codes.keys(), ...catalog.flatMap(row => (row.data.bundle_components ?? []).map(part => fold(part.code)))]);
    const { rows: existing } = await db.query<{ id: string; code: string; kind: string; active: boolean }>(
      `SELECT id,lower(btrim(code)) AS code,kind,active FROM billing.catalog_item
       WHERE (tenant_id,location_id)=($1,$2) AND lower(btrim(code))=ANY($3::text[])`, [...scope, [...lookupCodes]]);
    const existingCodes = counts(existing.map(row => row.code));
    const components = new Map(existing.filter(row => row.active && row.kind !== 'bundle' && existingCodes.get(row.code) === 1)
      .map(row => [row.code, row.id]));
    for (const row of catalog) {
      const code = fold(row.data.code);
      if (existingCodes.has(code)) flag(row, 'duplicate', 'Catalog code already exists at this location.');
      else if ((codes.get(code) ?? 0) > 1) flag(row, 'duplicate', 'Catalog code occurs more than once in this CSV.');
      else if (row.data.kind !== 'bundle') {
        if (row.data.bundle_components?.length) flag(row, 'rejected', 'Only bundles may contain components.');
        else if (row.data.active !== 'false') components.set(code, row.id);
      }
    }
    for (const row of ready(rows.catalog)) {
      const parts = row.data.bundle_components ?? [];
      if (!parts.length) continue;
      const keys = parts.map(part => fold(part.code));
      if (new Set(keys).size !== keys.length) flag(row, 'rejected', 'Bundle components must use distinct catalog codes.');
      const links = parts.flatMap((part, index) => {
        const item = components.get(keys[index]);
        if (item) return [{ item_id: item, quantity: part.quantity }];
        flag(row, 'rejected', 'Component must be an active service or product: ' + part.code + '.');
        return [];
      });
      if (row.status === 'ready') row.link = links;
    }
  }

  const balances = ready(rows.opening_balances).flatMap(row => {
    const owner = owners.get(row.data.client_source_id);
    if (!owner) {
      flag(row, 'rejected', 'Client source ID does not resolve to a valid client in this source.');
      return [];
    }
    row.link = owner;
    return [{ row, id: row.id, client_id: owner, as_of_date: row.data.as_of_date,
      amount_minor: row.data.amount_minor, reference: row.data.reference }];
  });
  if (!balances.length) return;
  const key = ({ client_id, as_of_date, amount_minor, reference }: typeof balances[number]) =>
    JSON.stringify([client_id, as_of_date, amount_minor, reference]);
  const keys = counts(balances.map(key));
  const { rows: existing } = await db.query<{ id: string }>(`SELECT i.id FROM
    jsonb_to_recordset($3::jsonb) i(id uuid,client_id uuid,as_of_date date,amount_minor integer,reference text)
    WHERE EXISTS (SELECT 1 FROM billing.opening_balance b WHERE (b.tenant_id,b.location_id) = ($1,$2)
      AND (b.client_id,b.as_of_date,b.amount_minor,b.reference)=(i.client_id,i.as_of_date,i.amount_minor,i.reference))`,
  [...scope, JSON.stringify(balances.map(({ row, ...value }) => value))]);
  const matched = new Set(existing.map(row => row.id));
  for (const balance of balances) {
    if (matched.has(balance.id)) flag(balance.row, 'duplicate', 'Matching opening balance already exists.');
    else if ((keys.get(key(balance)) ?? 0) > 1) flag(balance.row, 'duplicate', 'Matching opening balance occurs more than once in this CSV.');
  }
}

function instant(value: string) {
  const fraction = (/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(6, '0');
  return Date.parse(value) * 1000 + Number(fraction.slice(3));
}

async function inspectAppointments(db: PoolClient, candidates: Cutover['appointments'], pets: Map<string, PatientRef>,
  bookings: Map<string, AppointmentRef>) {
  const rows = ready(candidates);
  if (!rows.length) return;
  const { rows: staff } = await db.query<{ id: string; email: string }>(`SELECT id,lower(email) AS email FROM identity.staff
    WHERE (tenant_id,location_id)=($1,$2) AND lower(email)=ANY($3::text[])`, [...scope, rows.map(row => fold(row.data.provider_email))]);
  const { rows: types } = await db.query<{ id: string; is_telemedicine: boolean }>(`SELECT id,is_telemedicine FROM scheduling.appointment_type
    WHERE tenant_id=$1 AND id=ANY($2::text[])`, [tenant, rows.map(row => row.data.type_id)]);
  const providers = new Map(staff.map(row => [row.email, row.id]));
  const appointmentTypes = new Map(types.map(row => [row.id, row]));
  for (const row of rows) {
    const pet = pets.get(row.data.patient_source_id);
    const provider = providers.get(fold(row.data.provider_email));
    const type = appointmentTypes.get(row.data.type_id);
    if (!pet) flag(row, 'rejected', 'Pet source ID does not resolve to a valid pet in this source.');
    if (!provider) flag(row, 'rejected', 'Provider email does not match staff at this clinic location.');
    if (!type) flag(row, 'rejected', 'Appointment type was not found.');
    if (instant(row.data.starts_at) >= instant(row.data.ends_at)) flag(row, 'rejected', 'Appointment end must be after its start.');
    if (row.status === 'ready' && pet && provider && type) row.link = { id: row.id, client_id: pet.client_id, patient_id: pet.id,
      provider_id: provider, starts_at: row.data.starts_at, ends_at: row.data.ends_at, is_telemedicine: type.is_telemedicine };
  }
  const active = rows.flatMap(row => row.link && !['cancelled', 'no_show'].includes(row.data.status ?? '')
    ? [{ row, slot: row.link, start: instant(row.link.starts_at), end: instant(row.link.ends_at) }] : []);
  if (active.length) {
    const { rows: existing } = await db.query<{ id: string }>(`SELECT i.id FROM
      jsonb_to_recordset($3::jsonb) i(id uuid,patient_id uuid,provider_id uuid,starts_at timestamptz,ends_at timestamptz)
      WHERE EXISTS (SELECT 1 FROM scheduling.appointment a WHERE a.tenant_id=$1
        AND a.status NOT IN ('cancelled','no_show') AND a.starts_at<i.ends_at AND i.starts_at<a.ends_at
        AND ((a.location_id=$2 AND a.provider_id=i.provider_id) OR a.patient_id=i.patient_id OR EXISTS (
          SELECT 1 FROM scheduling.appointment_patient p
          WHERE (p.tenant_id,p.location_id,p.appointment_id,p.patient_id)=(a.tenant_id,a.location_id,a.id,i.patient_id))))`,
    [...scope, JSON.stringify(active.map(value => value.slot))]);
    const matched = new Set(existing.map(row => row.id));
    for (const { row, slot, start, end } of active) {
      if (matched.has(row.id)) flag(row, 'duplicate', 'Provider or pet overlaps an existing appointment.');
      else if (active.some(other => other.row !== row && start < other.end && other.start < end &&
        (slot.patient_id === other.slot.patient_id || slot.provider_id === other.slot.provider_id))) {
        flag(row, 'duplicate', 'Provider or pet overlaps another appointment in this CSV.');
      }
    }
  }
  for (const row of ready(candidates)) {
    bookings.set(row.source_id, { id: row.id, starts_at: row.data.starts_at, version: 1, message_revision: 1 });
  }
}

async function inspectReminders(db: PoolClient, candidates: Cutover['reminders'], bookings: Map<string, AppointmentRef>) {
  const reminders = ready(candidates).flatMap(row => {
    const booking = bookings.get(row.data.appointment_source_id);
    if (!booking) {
      flag(row, 'rejected', 'Appointment source ID does not resolve to a valid appointment in this source.');
      return [];
    }
    row.link = booking;
    return [{ row, id: row.id, appointment_id: booking.id, booking_version: booking.version, channel: row.data.channel }];
  });
  if (!reminders.length) return;
  const key = ({ appointment_id, booking_version, channel }: typeof reminders[number]) =>
    JSON.stringify([appointment_id, booking_version, channel]);
  const keys = counts(reminders.map(key));
  const { rows: existing } = await db.query<{ id: string }>(`SELECT i.id FROM
    jsonb_to_recordset($3::jsonb) i(id uuid,appointment_id uuid,booking_version integer,channel text)
    WHERE EXISTS (SELECT 1 FROM scheduling.reminder r WHERE (r.tenant_id,r.location_id)=($1,$2)
      AND (r.appointment_id,r.booking_version,r.channel)=(i.appointment_id,i.booking_version,i.channel))`,
  [...scope, JSON.stringify(reminders.map(({ row, ...value }) => value))]);
  const matched = new Set(existing.map(row => row.id));
  for (const reminder of reminders) {
    if (matched.has(reminder.id)) flag(reminder.row, 'duplicate', 'Reminder channel already exists for this appointment version.');
    else if ((keys.get(key(reminder)) ?? 0) > 1) flag(reminder.row, 'duplicate', 'Reminder channel occurs more than once for this appointment in this CSV.');
  }
}

function reportRows(rows: ImportRow[]): ImportRow[] {
  return rows.map(({ line, source_id, name, messages, status }) => ({ line, source_id, name, messages, status }));
}

async function applyImport(db: PoolClient, actor: string, source: string, rows: Cutover, created: ImportReport['created'],
  { today, currency }: { today: string; currency: string }) {
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO registry.csv_import_batch
    (tenant_id,location_id,source,imported_by,client_count,patient_count,catalog_count,opening_balance_count,
      appointment_count,reminder_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
  [...scope, source, actor, ...importFiles.map(kind => created[kind])]);
  for (const { id, data: { name, email, phone } } of ready(rows.clients)) {
    await db.query('INSERT INTO registry.client (tenant_id,id,name,email,phone) VALUES ($1,$2,$3,$4,$5)',
      [tenant, id, name, email, phone]);
  }
  for (const { id, link, data: { name, species, breed, sex, birth_date, microchip } } of ready(rows.patients)) {
    await db.query(`INSERT INTO registry.patient (tenant_id,id,client_id,name,species,breed,sex,birth_date,microchip)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [tenant, id, link, name, species, breed, sex || 'Unknown', birth_date, microchip]);
  }
  for (const { id, data } of ready(rows.catalog)) {
    await db.query(`INSERT INTO billing.catalog_item (tenant_id,location_id,id,code,description,kind,category,unit,active,tax_category)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [...scope, id, data.code, data.description, data.kind, data.category, data.unit, data.active !== 'false', data.tax_category ?? 'standard']);
    if (data.unit_price_minor !== undefined) {
      await db.query(`INSERT INTO billing.fee (tenant_id,location_id,item_id,level,effective_on,unit_price_minor,minimum_minor,
        dispensing_minor,discount_bps,tax_bps) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [...scope, id, data.level ?? 'standard', data.effective_on ?? today, data.unit_price_minor, data.minimum_minor ?? 0,
        data.dispensing_minor ?? 0, data.discount_bps ?? 0, data.tax_bps ?? 0]);
    }
  }
  for (const { id, link } of ready(rows.catalog)) {
    if (!link?.length) continue;
    await db.query(`INSERT INTO billing.bundle_component (tenant_id,location_id,bundle_id,item_id,quantity)
      SELECT $1,$2,$3,item_id,quantity FROM unnest($4::uuid[],$5::integer[]) parts(item_id,quantity)`,
    [...scope, id, link.map(part => part.item_id), link.map(part => part.quantity)]);
  }
  for (const { id, link, data } of ready(rows.opening_balances)) {
    await db.query(`INSERT INTO billing.opening_balance (tenant_id,location_id,id,client_id,as_of_date,currency,
      amount_minor,reference,notes,source,source_id,recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [...scope, id, link, data.as_of_date, data.currency ?? currency, data.amount_minor, data.reference, data.notes,
      source, data.source_id, actor]);
  }
  for (const { id, link, data } of ready(rows.appointments)) {
    const { client_id, patient_id, provider_id, is_telemedicine } = link!;
    const status = data.status ?? 'booked';
    await db.query(`INSERT INTO scheduling.appointment (tenant_id,location_id,id,client_id,patient_id,provider_id,type_id,
      starts_at,ends_at,reason,status,video_link) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [...scope, id, client_id, patient_id, provider_id, data.type_id, data.starts_at, data.ends_at, data.reason, status,
      is_telemedicine ? generatedVideoLink(id) : null]);
    if (visitStatuses.has(status)) {
      await db.query(`INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
        VALUES ($1,$2,$3,$4,$5)`, [...scope, id, patient_id, data.starts_at]);
    }
    await db.query(`INSERT INTO scheduling.transition (tenant_id,location_id,appointment_id,version,actor_id,status)
      VALUES ($1,$2,$3,1,$4,$5)`, [...scope, id, actor, status]);
  }
  if (created.appointments) await db.query("SELECT pg_notify('ovc_board', '')");
  for (const { id, link, data } of ready(rows.reminders)) {
    const booking = link!;
    await db.query(`INSERT INTO scheduling.reminder (tenant_id,location_id,id,appointment_id,appointment_start,booking_version,
      message_revision,channel,scheduled_at,next_attempt_at,template,status,claimed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,CASE WHEN $11='sending' THEN now() END)`,
    [...scope, id, booking.id, booking.starts_at, booking.version, booking.message_revision,
      data.channel, data.scheduled_at, data.template, data.status ?? 'queued']);
  }
  const records = importFiles.flatMap(kind => rows[kind].filter(row => row.status === 'ready')
    .map(row => ({ id: row.id, source_id: row.source_id, kind: importRecordKinds[kind] })));
  await db.query(`INSERT INTO registry.csv_import_record (tenant_id,location_id,batch_id,source,kind,source_id,record_id)
    SELECT $1,$2,$3,$4,kind,source_id,record_id FROM unnest($5::text[],$6::text[],$7::uuid[]) AS r(kind,source_id,record_id)`,
  [...scope, id, source, records.map(row => row.kind), records.map(row => row.source_id), records.map(row => row.id)]);
  await audit(db, actor, 'registry.csv_import_applied', id,
    { subjectType: 'csv_import_batch', metadata: { source, ...created } });
  return id;
}

@Controller('clinic-import')
export class ClinicImportController {
  @RequirePermission('staff.manage')
  @Post('preview')
  preview(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Body() raw: unknown) { return this.run(user, req, raw, false); }

  @RequirePermission('staff.manage')
  @Post('apply')
  apply(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Body() raw: unknown) { return this.run(user, req, raw, true); }

  @RequirePermission('staff.manage')
  @Get('export/:kind')
  async export(@CurrentUser() user: AuthUser, @Req() req: AuthedRequest, @Param('kind') raw: string, @Res() response: Response) {
    const kind = parse(z.enum(importFiles), raw);
    await requireDatasetPermissions(user, req, [readPermissions[kind]]);
    const csv = await clinicCsv(user.id, kind);
    response.set('Cache-Control', 'no-store').attachment('clinic-' + kind + '-export.csv')
      .type('text/csv; charset=utf-8').send(csv);
  }

  private async run(user: AuthUser, req: AuthedRequest, raw: unknown, apply: boolean): Promise<ImportReport> {
    const input = parse(inputSchema, raw);
    await requireDatasetPermissions(user, req, importFiles.filter(kind => input[kind].trim()).flatMap(kind => writePermissions[kind]));
    const rows: Cutover = {
      clients: candidates(input.clients, 'clients', input.mapping, schemas.clients),
      patients: candidates(input.patients, 'patients', input.mapping, schemas.patients),
      catalog: candidates(input.catalog, 'catalog', input.mapping, schemas.catalog),
      opening_balances: candidates(input.opening_balances, 'opening_balances', input.mapping, schemas.opening_balances),
      appointments: candidates(input.appointments, 'appointments', input.mapping, schemas.appointments),
      reminders: candidates(input.reminders, 'reminders', input.mapping, schemas.reminders),
    };
    if (importFiles.every(kind => !rows[kind].length)) throw new BadRequestException('Include at least one CSV data row.');
    return transaction(async db => {
      if (apply) await db.query(`LOCK TABLE registry.client, registry.patient, billing.catalog_item, billing.fee, billing.bundle_component,
        billing.opening_balance, scheduling.appointment, scheduling.appointment_patient, scheduling.reminder,
        registry.csv_import_record IN SHARE ROW EXCLUSIVE MODE`);
      else await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const defaults = await inspect(db, input.source, rows);
      const canApply = importFiles.every(kind => rows[kind].every(row => row.status === 'ready' || row.status === 'already imported'));
      if (apply && !canApply) throw new ConflictException('No records were written. Preview again and resolve duplicates or rejected rows.');
      const created = Object.fromEntries(importFiles.map(kind =>
        [kind, apply ? rows[kind].filter(row => row.status === 'ready').length : 0])) as ImportReport['created'];
      const batchId = importFiles.some(kind => created[kind]) ? await applyImport(db, user.id, input.source, rows, created, defaults) : null;
      const report = Object.fromEntries(importFiles.map(kind => [kind, reportRows(rows[kind])])) as Record<ImportFile, ImportRow[]>;
      return { ...report, can_apply: canApply, batch_id: batchId, created };
    }).catch((error: { code?: string }) => {
      if (['40P01', '23503', '23505', '23P01'].includes(error.code ?? '')) {
        throw new ConflictException('Clinic records changed during the import. No records were written; preview the files again.');
      }
      throw error;
    });
  }
}
