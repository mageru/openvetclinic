import { BadRequestException, Body, ConflictException, Controller, Post } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { importFields, type ImportFile, type ImportMapping, type ImportReport, type ImportRow } from '../shared/clinic-import.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { emailField } from './client-profile.js';
import { audit, scope, tenant, transaction } from './db.js';
import { readCsv } from './import-csv.js';
import { date, parse, required, text } from './validation.js';

const mapping = z.record(required(80), required(120));
const inputSchema = z.object({
  source: required(80).transform(value => value.toLowerCase()),
  clients: z.string().max(500000).default(''),
  patients: z.string().max(500000).default(''),
  mapping: z.object({ clients: mapping.optional(), patients: mapping.optional() }).default({}),
});
const clientSchema = z.object({ source_id: required(100), name: required(100),
  email: emailField.default(''), phone: text(40).default('') });
const patientSchema = z.object({ source_id: required(100), client_source_id: required(100),
  name: required(100), species: required(50), breed: text(80).default(''), sex: text(30).default('Unknown'),
  birth_date: z.union([date, z.literal('')]).default(''), microchip: text(50).default('') });
type Client = z.infer<typeof clientSchema>;
type Patient = z.infer<typeof patientSchema>;
type Candidate<T> = ImportRow & { data?: T; id: string; owner?: string };

function candidates<T>(csv: string, file: ImportFile, fields: ImportMapping, schema: z.ZodType<T>): Candidate<T>[] {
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
    const values = Object.fromEntries(indexes.map(([field, index]) => [field, cells[index] ?? '']));
    const result = schema.safeParse(values);
    const messages = cells.length !== columns.length ? ['Column count does not match the header.'] :
      result.success ? [] : result.error.issues.map(issue => issue.path.join('.') + ': ' + issue.message);
    return { line, id: randomUUID(), source_id: (values.source_id ?? '').slice(0, 100), name: (values.name ?? '').slice(0, 100),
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

async function inspect(db: PoolClient, source: string, clients: Candidate<Client>[], patients: Candidate<Patient>[]) {
  const { rows: [{ today }] } = await db.query<{ today: string }>(`SELECT (now() AT TIME ZONE time_zone)::date::text AS today
    FROM identity.location WHERE (tenant_id,id)=($1,$2)`, scope);
  const imported = (await db.query<{ kind: string; source_id: string; record_id: string; live_client: string | null }>(`
    SELECT r.kind,r.source_id,r.record_id,c.id AS live_client FROM registry.csv_import_record r
    LEFT JOIN registry.client c ON r.kind='client' AND (c.tenant_id,c.id)=(r.tenant_id,r.record_id)
    WHERE r.tenant_id=$1 AND r.source=$2`, [tenant, source])).rows;
  const owners = new Map(imported.flatMap(row => row.live_client ? [[row.source_id, row.live_client] as const] : []));
  const importedClients = new Set(imported.filter(row => row.kind === 'client').map(row => row.source_id));
  const importedPets = new Set(imported.filter(row => row.kind === 'patient').map(row => row.source_id));
  const emails = counts(clients.map(row => fold(row.data?.email ?? '')));
  const phones = counts(clients.map(row => digits(row.data?.phone ?? '')));
  const names = counts(clients.map(row => fold(row.name)));
  const clientIds = counts(clients.map(row => row.source_id));
  const { rows: matches } = await db.query<{ email: string; phone: string; name: string }>(`
    SELECT lower(btrim(email)) AS email,phone_digits AS phone,lower(btrim(name)) AS name FROM registry.client
    WHERE tenant_id=$1 AND (lower(btrim(email))=ANY($2::text[]) OR phone_digits=ANY($3::text[]) OR lower(btrim(name))=ANY($4::text[]))`,
  [tenant, [...emails.keys()], [...phones.keys()], [...names.keys()]]);
  const existingEmails = new Set(matches.map(row => row.email).filter(Boolean));
  const existingPhones = new Set(matches.map(row => row.phone).filter(Boolean));
  const existingNames = new Set(matches.map(row => row.name));
  for (const row of clients) {
    if (!row.data) continue;
    const { source_id, name, phone, email } = row.data;
    if ((clientIds.get(source_id) ?? 0) > 1) flag(row, 'duplicate', 'Client source ID occurs more than once in the CSV.');
    else if (importedClients.has(source_id)) {
      row.status = 'already imported';
      row.messages.push('Source ID is already recorded. Existing records are not updated.');
    } else if (existingEmails.has(fold(email)) || existingPhones.has(digits(phone)) || existingNames.has(fold(name))) {
      flag(row, 'duplicate', 'Possible existing client: matching name, email or phone.');
    } else if ((emails.get(fold(email)) ?? 0) > 1 || (phones.get(digits(phone)) ?? 0) > 1 || (names.get(fold(name)) ?? 0) > 1) {
      flag(row, 'duplicate', 'Possible duplicate client in this CSV: matching name, email or phone.');
    } else owners.set(source_id, row.id);
  }
  const chips = counts(patients.map(row => fold(row.data?.microchip ?? '')));
  const patientIds = counts(patients.map(row => row.source_id));
  const petNames = counts(patients.map(row => {
    const owner = row.data && owners.get(row.data.client_source_id);
    return owner && row.data ? petsKey(owner, row.data.name, row.data.species) : '';
  }));
  const { rows: existingPets } = await db.query<{ client_id: string; name: string; species: string; microchip: string }>(`
    SELECT client_id,name,species,microchip FROM registry.patient
    WHERE tenant_id=$1 AND (lower(btrim(microchip))=ANY($2::text[]) OR client_id=ANY($3::uuid[]))`,
  [tenant, [...chips.keys()], [...new Set(owners.values())]]);
  const existingChips = new Set(existingPets.map(row => fold(row.microchip)).filter(Boolean));
  const existingPetNames = new Set(existingPets.map(row => petsKey(row.client_id, row.name, row.species)));
  for (const row of patients) {
    if (!row.data) continue;
    const { source_id, client_source_id, name, species, birth_date, microchip } = row.data;
    const owner = owners.get(client_source_id);
    if ((patientIds.get(source_id) ?? 0) > 1) flag(row, 'duplicate', 'Pet source ID occurs more than once in the CSV.');
    else if (importedPets.has(source_id)) {
      row.status = 'already imported';
      row.messages.push('Source ID is already recorded. Existing records are not updated.');
    } else if (!owner) flag(row, 'rejected', 'Owner source ID does not resolve to a valid client in this source.');
    else if (birth_date > today) flag(row, 'rejected', 'Birth date must not be in the future.');
    else if (existingChips.has(fold(microchip)) || existingPetNames.has(petsKey(owner, name, species))) {
      flag(row, 'duplicate', 'Possible existing pet: matching microchip or owner, name and species.');
    } else if ((chips.get(fold(microchip)) ?? 0) > 1 || (petNames.get(petsKey(owner, name, species)) ?? 0) > 1) {
      flag(row, 'duplicate', 'Possible duplicate pet in this CSV: matching microchip or owner, name and species.');
    } else row.owner = owner;
  }
}

function reportRows(rows: ImportRow[]): ImportRow[] {
  return rows.map(({ line, source_id, name, messages, status }) => ({ line, source_id, name, messages, status }));
}

async function applyImport(db: PoolClient, actor: string, source: string, clients: Candidate<Client>[], patients: Candidate<Patient>[]) {
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO registry.csv_import_batch
    (tenant_id,location_id,source,imported_by,client_count,patient_count) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
  [...scope, source, actor, clients.length, patients.length]);
  for (const row of clients) {
    const { name, email, phone } = row.data!;
    await db.query('INSERT INTO registry.client (tenant_id,id,name,email,phone) VALUES ($1,$2,$3,$4,$5)',
      [tenant, row.id, name, email, phone]);
  }
  for (const row of patients) {
    const { name, species, breed, sex, birth_date, microchip } = row.data!;
    await db.query(`INSERT INTO registry.patient (tenant_id,id,client_id,name,species,breed,sex,birth_date,microchip)
      VALUES ($1,$2,$3,$4,$5,$6,$7,NULLIF($8,'')::date,$9)`, [tenant, row.id, row.owner, name, species, breed, sex || 'Unknown', birth_date, microchip]);
  }
  const records = [...clients.map(row => ({ ...row, kind: 'client' })), ...patients.map(row => ({ ...row, kind: 'patient' }))];
  await db.query(`INSERT INTO registry.csv_import_record (tenant_id,location_id,batch_id,source,kind,source_id,record_id)
    SELECT $1,$2,$3,$4,kind,source_id,record_id FROM unnest($5::text[],$6::text[],$7::uuid[]) AS r(kind,source_id,record_id)`,
  [...scope, id, source, records.map(row => row.kind), records.map(row => row.source_id), records.map(row => row.id)]);
  await audit(db, actor, 'registry.csv_import_applied', id,
    { subjectType: 'csv_import_batch', metadata: { source, clients: clients.length, patients: patients.length } });
  return id;
}

@Controller('clinic-import')
export class ClinicImportController {
  @RequirePermission('staff.manage', 'clients.write')
  @Post('preview')
  preview(@CurrentUser() user: AuthUser, @Body() raw: unknown) { return this.run(user.id, raw, false); }

  @RequirePermission('staff.manage', 'clients.write')
  @Post('apply')
  apply(@CurrentUser() user: AuthUser, @Body() raw: unknown) { return this.run(user.id, raw, true); }

  private run(actor: string, raw: unknown, apply: boolean): Promise<ImportReport> {
    const input = parse(inputSchema, raw);
    const clients = candidates(input.clients, 'clients', input.mapping, clientSchema);
    const patients = candidates(input.patients, 'patients', input.mapping, patientSchema);
    if (!clients.length && !patients.length) throw new BadRequestException('Include at least one client or pet data row.');
    return transaction(async db => {
      if (apply) await db.query('LOCK TABLE registry.client, registry.patient IN SHARE ROW EXCLUSIVE MODE');
      else await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await inspect(db, input.source, clients, patients);
      const newClients = clients.filter(row => row.status === 'ready');
      const newPatients = patients.filter(row => row.status === 'ready');
      const canApply = ![...clients, ...patients].some(row => row.status === 'duplicate' || row.status === 'rejected');
      if (apply && !canApply) throw new ConflictException('No records were written. Preview again and resolve duplicates or rejected rows.');
      const batchId = apply && (newClients.length || newPatients.length)
        ? await applyImport(db, actor, input.source, newClients, newPatients) : null;
      return { clients: reportRows(clients), patients: reportRows(patients), can_apply: canApply, batch_id: batchId,
        created: { clients: batchId ? newClients.length : 0, patients: batchId ? newPatients.length : 0 } };
    }).catch((error: { code?: string }) => {
      if (error.code === '40P01' || error.code === '23505') {
        throw new ConflictException('Registry records changed during the import. No records were written; preview the files again.');
      }
      throw error;
    });
  }
}
