import { Body, ConflictException, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, tenant, transaction } from './db.js';
import { date, found, id, parse, required, text } from './validation.js';

const client = z.object({
  name: required(100), phone: text(40).default(''), email: z.union([z.email().max(254), z.literal('')]).default(''),
});
const patient = z.object({
  name: required(100), species: required(50), breed: text(80).default(''), sex: text(30).default('Unknown'),
  birth_date: date.nullish(), microchip: text(50).default(''), alerts: text(500).default(''),
});
const clientFields = 'id, name, email, phone';
const patientFields = 'id, client_id, name, species, breed, sex, birth_date::text, microchip, alerts';

@Controller('clients')
export class RegistryController {
  @RequirePermission('clients.read')
  @Get()
  async list(@Query('q') raw?: string) {
    const query = parse(text(100).default(''), raw);
    const pattern = '%' + query.replace(/[\\%_]/g, '\\$&') + '%';
    const digits = query.replace(/\D/g, '');
    const phone = /^[\d()+ .-]+$/.test(query) ? digits : '';
    return (await pool.query(`
      SELECT c.id, c.name, c.email, c.phone,
        COALESCE((SELECT json_agg(p ORDER BY p.name, p.id) FROM
          (SELECT ${patientFields} FROM registry.patient WHERE tenant_id=c.tenant_id AND client_id=c.id) p), '[]') AS patients
      FROM registry.client c WHERE c.tenant_id=$1 AND (
        c.name ILIKE $2 OR ($3 <> '' AND c.phone_digits LIKE '%' || $3 || '%')
        OR EXISTS (SELECT FROM registry.patient p WHERE p.tenant_id=c.tenant_id AND p.client_id=c.id
          AND (p.name ILIKE $2 OR p.microchip ILIKE $2)))
      ORDER BY c.name, c.id LIMIT 100`, [tenant, pattern, phone])).rows;
  }

  @RequirePermission('clients.write')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    const { name, email, phone } = parse(client, raw);
    return transaction(async (db) => {
      const { rows: [row] } = await db.query(`INSERT INTO registry.client (tenant_id,name,email,phone)
        VALUES ($1,$2,$3,$4) RETURNING ${clientFields}`, [tenant, name, email, phone]);
      await audit(db, user.id, 'client.created', row.id);
      return row;
    });
  }

  @RequirePermission('clients.write')
  @Put(':clientId')
  update(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    const { name, email, phone } = parse(client, raw);
    return transaction(async (db) => {
      const { rows: [result] } = await db.query(`UPDATE registry.client SET name=$3,email=$4,phone=$5
        WHERE tenant_id=$1 AND id=$2 RETURNING ${clientFields}`, [tenant, parse(id, rawId), name, email, phone]);
      const row = found(result, 'Client');
      await audit(db, user.id, 'client.updated', row.id);
      return row;
    });
  }

  @RequirePermission('clients.write')
  @Post(':clientId/patients')
  addPatient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Body() raw: unknown) {
    return this.writePatient(user.id, rawId, raw);
  }

  @RequirePermission('clients.write')
  @Put(':clientId/patients/:patientId')
  editPatient(@CurrentUser() user: AuthUser, @Param('clientId') rawId: string, @Param('patientId') patientId: string, @Body() raw: unknown) {
    return this.writePatient(user.id, rawId, raw, parse(id, patientId));
  }

  private writePatient(actorId: string, rawId: string, raw: unknown, patientId?: string) {
    const p = parse(patient, raw);
    const values = [tenant, parse(id, rawId), p.name, p.species, p.breed, p.sex, p.birth_date, p.microchip, p.alerts];
    return transaction(async (db) => {
      const { rows: [result] } = patientId
        ? await db.query(`UPDATE registry.patient SET name=$3,species=$4,breed=$5,sex=$6,birth_date=$7,microchip=$8,alerts=$9
            WHERE tenant_id=$1 AND client_id=$2 AND id=$10 RETURNING ${patientFields}`, [...values, patientId])
        : await db.query(`INSERT INTO registry.patient (tenant_id,client_id,name,species,breed,sex,birth_date,microchip,alerts)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 FROM registry.client WHERE tenant_id=$1 AND id=$2
            RETURNING ${patientFields}`, values);
      const row = found(result, patientId ? 'Patient' : 'Client');
      await audit(db, actorId, patientId ? 'patient.updated' : 'patient.created', row.id);
      return row;
    }).catch((error: { constraint?: string }) => {
      if (error.constraint === 'unique_patient_microchip') {
        throw new ConflictException('This microchip is already registered to another patient. Verify the number before saving.');
      }
      throw error;
    });
  }
}
