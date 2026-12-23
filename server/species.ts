import { Body, ConflictException, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, tenant, transaction } from './db.js';
import { found, id, parse, required } from './validation.js';

const listFields = {
  name: required(50),
  active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(10000).optional(),
};
const speciesSchema = z.object({
  ...listFields, category: z.enum(['companion', 'avian', 'reptile', 'small_mammal', 'equine', 'livestock', 'other']),
});
const breedSchema = z.object({ ...listFields, name: required(80) });

function duplicate(error: unknown): never {
  if ((error as { code?: string }).code === '23505') throw new ConflictException('This name already exists in the list.');
  throw error;
}

@Controller('species')
export class SpeciesController {
  @RequirePermission('clients.read')
  @Get()
  list() { return this.read(false); }

  @RequirePermission('branding.manage')
  @Get('manage')
  manage() { return this.read(true); }

  private async read(includeInactive: boolean) {
    const { rows } = await pool.query(`
      SELECT s.id,s.name,s.category,s.active,s.sort_order,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',b.id,'name',b.name,'active',b.active,'sort_order',b.sort_order)
          ORDER BY b.sort_order,b.name) FROM registry.breed b
          WHERE (b.tenant_id,b.species_id)=(s.tenant_id,s.id) AND ($2 OR b.active)), '[]') AS breeds
      FROM registry.species s WHERE s.tenant_id=$1 AND ($2 OR s.active) ORDER BY s.sort_order,s.name`, [tenant, includeInactive]);
    return rows;
  }

  @RequirePermission('branding.manage')
  @Post()
  addSpecies(@CurrentUser() user: AuthUser, @Body() raw: unknown) {
    return this.saveSpecies(user.id, raw);
  }

  @RequirePermission('branding.manage')
  @Patch(':speciesId')
  editSpecies(@CurrentUser() user: AuthUser, @Param('speciesId') species: string, @Body() raw: unknown) {
    return this.saveSpecies(user.id, raw, parse(id, species));
  }

  private saveSpecies(actor: string, raw: unknown, speciesId?: string) {
    return transaction(async db => {
      const input = speciesId ? parse(speciesSchema.partial(), raw) : parse(speciesSchema, raw);
      const args = [tenant, input.name, input.category, input.active, input.sort_order];
      const fields = 'id,name,category,active,sort_order';
      const { rows } = speciesId ? await db.query(`
        UPDATE registry.species SET name=COALESCE($2,name),category=COALESCE($3,category),
          active=COALESCE($4,active),sort_order=COALESCE($5,sort_order)
        WHERE tenant_id=$1 AND id=$6 RETURNING ${fields}`, [...args, speciesId])
        : await db.query(`INSERT INTO registry.species (tenant_id,name,category,active,sort_order)
          VALUES ($1,$2,$3,COALESCE($4,true),COALESCE($5,0)) RETURNING ${fields}`, args);
      const row = found(rows[0], 'Species');
      await audit(db, actor, speciesId ? 'species.updated' : 'species.created', row.id, { subjectType: 'species' });
      return row;
    }).catch(duplicate);
  }

  @RequirePermission('branding.manage')
  @Post(':speciesId/breeds')
  addBreed(@CurrentUser() user: AuthUser, @Param('speciesId') species: string, @Body() raw: unknown) {
    return this.saveBreed(user.id, parse(id, species), raw);
  }

  @RequirePermission('branding.manage')
  @Patch(':speciesId/breeds/:breedId')
  editBreed(@CurrentUser() user: AuthUser, @Param('speciesId') species: string, @Param('breedId') breed: string, @Body() raw: unknown) {
    return this.saveBreed(user.id, parse(id, species), raw, parse(id, breed));
  }

  private saveBreed(actor: string, speciesId: string, raw: unknown, breedId?: string) {
    return transaction(async db => {
      const input = breedId ? parse(breedSchema.partial(), raw) : parse(breedSchema, raw);
      found((await db.query('SELECT id FROM registry.species WHERE tenant_id=$1 AND id=$2', [tenant, speciesId])).rows[0], 'Species');
      const args = [tenant, speciesId, input.name, input.active, input.sort_order];
      const fields = 'id,name,active,sort_order';
      const { rows } = breedId ? await db.query(`UPDATE registry.breed SET
        name=COALESCE($3,name),active=COALESCE($4,active),sort_order=COALESCE($5,sort_order)
        WHERE (tenant_id,species_id,id)=($1,$2,$6) RETURNING ${fields}`, [...args, breedId])
        : await db.query(`INSERT INTO registry.breed (tenant_id,species_id,name,active,sort_order)
          VALUES ($1,$2,$3,COALESCE($4,true),COALESCE($5,0)) RETURNING ${fields}`, args);
      const row = found(rows[0], 'Breed');
      await audit(db, actor, breedId ? 'breed.updated' : 'breed.created', row.id, { subjectType: 'breed', metadata: { species_id: speciesId } });
      return row;
    }).catch(duplicate);
  }
}
