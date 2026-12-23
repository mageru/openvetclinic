import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, StreamableFile } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { amountText, doseUnits, drugDisplay, frequencies, quantityUnits, routes, speciesKey, strengthUnits } from '../shared/medication.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, tenant, transaction } from './db.js';
import { certificatePdf } from './pdf.js';
import { found, id, parse, required } from './validation.js';

export const decimal = z.string().trim().regex(/^(?:\d{1,8}(?:\.\d{1,6})?|\.\d{1,6})$/);
export const positiveAmount = decimal.refine(value => Number(value) > 0, 'Amount must be greater than zero.');
const medication = z.object({ drug: required(100), ingredients: required(160),
  route: z.enum(routes), frequency: z.enum(frequencies) });
const calculation = medication.extend({ weight_kg: positiveAmount, rate_mg_kg: positiveAmount });
const prescription = medication.extend({
  strength: positiveAmount, strength_unit: z.enum(strengthUnits),
  dose: positiveAmount, dose_unit: z.enum(doseUnits), weight_kg: positiveAmount.optional(),
  duration_days: z.number().int().min(1).max(3650),
  quantity: positiveAmount, quantity_unit: z.enum(quantityUnits),
  schedule: z.enum(['II', 'III', 'IV', 'V']).optional(),
  refills: z.number().int().min(0).max(99), review_warnings: z.boolean().default(false),
});

type Medication = z.infer<typeof medication>;
type Prescription = z.infer<typeof prescription>;
type Patient = { name: string; species: string; deceased: boolean };
const normalize = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
  .replace(/\bnon steroidal\b/g, 'nonsteroidal').trim();
const contains = (text: string, term: string) => Boolean(term) && (' ' + text + ' ').includes(' ' + term + ' ');
const groups = [
  { names: ['carprofen', 'rimadyl', 'novox', 'vetprofen', 'quellin'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['meloxicam', 'metacam', 'loxicom', 'ostilox'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['robenacoxib', 'onsior'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['deracoxib', 'deramaxx'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['firocoxib', 'previcox'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve'], classes: ['nsaid', 'nsaids', 'nonsteroidal anti inflammatory'] },
  { names: ['amoxicillin', 'amoxil', 'clavamox', 'augmentin'], classes: ['penicillin', 'penicillins', 'beta lactam'] },
  { names: ['acetaminophen', 'paracetamol', 'tylenol'], classes: [] },
  { names: ['permethrin', 'k9 advantix'], classes: [] },
  { names: ['enrofloxacin', 'baytril'], classes: ['fluoroquinolone', 'fluoroquinolones'] },
];

function decimalProduct(a: string, b: string) {
  function scaled(value: string) {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(6, '0'));
  }
  const digits = (scaled(a) * scaled(b)).toString().padStart(13, '0');
  return (digits.slice(0, -12) + '.' + digits.slice(-12)).replace(/\.?0+$/, '');
}

const milligramsPerMassUnit: Partial<Record<Prescription['dose_unit'], number>> = {
  mg: 1, micrograms: 0.001, g: 1000,
};
const concentrationConversions: Partial<Record<Prescription['strength_unit'], { doseUnit: Prescription['dose_unit']; factor: number }>> = {
  'mg/mL': { doseUnit: 'mL', factor: 1 },
  'micrograms/mL': { doseUnit: 'mL', factor: 0.001 },
  '%': { doseUnit: 'mL', factor: 10 },
  'mg/tablet': { doseUnit: 'tablets', factor: 1 },
  'mg/capsule': { doseUnit: 'capsules', factor: 1 },
};

function doseInMilligrams(input: Prescription) {
  const dose = Number(input.dose);
  const massFactor = milligramsPerMassUnit[input.dose_unit];
  if (massFactor !== undefined) return dose * massFactor;
  const conversion = concentrationConversions[input.strength_unit];
  if (conversion?.doseUnit === input.dose_unit) return dose * (Number(input.strength) * conversion.factor);
}

async function patient(db: PoolClient, patientId: string, lock = false) {
  return found((await db.query<Patient>('SELECT name,species,deceased FROM registry.patient WHERE (tenant_id,id)=($1,$2)'
    + (lock ? ' FOR UPDATE' : ''), [tenant, patientId])).rows[0], 'Patient');
}

async function assess(db: PoolClient, patientId: string, p: Patient, input: Medication, rate?: number) {
  const { rows } = await db.query<{ title: string; detail: string }>(`
    SELECT title,detail FROM clinical.chart_entry WHERE (tenant_id,location_id,patient_id)=($1,$2,$3)
      AND kind='allergy' AND resolved_at IS NULL ORDER BY title,id`, [...scope, patientId]);
  const terms = [input.drug, ...input.ingredients.split(/[,;+\/]/)].map(normalize).filter(Boolean);
  const includes = (key: string) => terms.some(term => contains(term, key));
  const matchingGroups = groups.filter(group => group.names.some(includes));
  const allergyTerms = [...terms, ...matchingGroups.flatMap(group => [...group.names, ...group.classes])];
  const allergies = rows.filter(row => allergyTerms.some(term =>
    contains(normalize(row.title + ' ' + row.detail), term) || contains(normalize(row.title), term + 's')));
  const species = speciesKey(p.species);
  const blocks = allergies.map(row => 'Active chart allergy: ' + row.title + '.');
  const warnings: string[] = [];
  if (p.deceased) blocks.push('This patient is marked deceased.');
  if (species === 'cat' && (includes('permethrin') || includes('k9 advantix'))) blocks.push('Permethrin is contraindicated in cats.');
  if (species === 'cat' && matchingGroups.some(group => group.names[0] === 'acetaminophen')) blocks.push('Acetaminophen is contraindicated in cats.');
  if (species === 'dog' && includes('xylitol')) blocks.push('Xylitol-containing products are unsafe for dogs.');
  if (['dog', 'cat'].includes(species) && ['ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve'].some(includes)) {
    blocks.push('Ibuprofen and naproxen are unsafe for dogs and cats.');
  }
  const carprofen = matchingGroups.some(group => group.names[0] === 'carprofen');
  const enrofloxacin = matchingGroups.some(group => group.names[0] === 'enrofloxacin');
  if (carprofen && species !== 'dog') blocks.push('This clinic reference supports carprofen only for dogs; verify a species-appropriate alternative.');
  if (matchingGroups.some(group => group.classes.includes('nsaid'))) {
    warnings.push('NSAID safety: review kidney and liver function, hydration, GI history and concurrent NSAIDs or steroids.');
  }
  // FDA Rimadyl caplet label (NADA 141-053): 4.4 mg/kg daily or 2.2 mg/kg twice daily.
  const target = carprofen && species === 'dog' && input.route === 'By mouth'
    ? ({ 'Every 24 hours': 4.4, 'Every 12 hours': 2.2 } as Record<string, number>)[input.frequency] : undefined;
  // FDA Baytril tablet label (NADA 140-441); feline retinal toxicity is dose-dependent.
  const baytril = enrofloxacin && input.route === 'By mouth' && input.frequency === 'Every 24 hours';
  const range = target !== undefined ? { min: target, max: target, source: 'FDA Rimadyl caplet label (NADA 141-053)' }
    : baytril && ['dog', 'cat'].includes(species)
      ? { min: 5, max: species === 'cat' ? 5 : 20, source: 'FDA Baytril tablet label (NADA 140-441)' } : null;
  if (enrofloxacin && species === 'cat') {
    warnings.push('Enrofloxacin can cause retinal toxicity in cats. Do not exceed the labeled total daily dose.');
    const dosesPerDay = ({ 'Every 12 hours': 2, 'Every 8 hours': 3, 'Every 6 hours': 4 } as Record<string, number>)[input.frequency] ?? 1;
    if (rate === undefined) blocks.push('A weight and a dose convertible to mg are required to check the feline enrofloxacin maximum.');
    else if (rate * dosesPerDay > 5 + 1e-9) blocks.push('Enrofloxacin exceeds the feline maximum of 5 mg/kg in 24 hours.');
  }
  if (!range) warnings.push('No verified dose range for this drug, species, route and frequency. Check a current veterinary reference.');
  else if (rate === undefined) warnings.push('A weight and a mass dose are required to check the species-specific dose range.');
  else if (rate < range.min - 1e-9 || rate > range.max + 1e-9) {
    warnings.push(rate < range.min ? 'Below the reference minimum.' : 'Above the reference maximum.');
  }
  return { species: p.species, blocks, warnings, range };
}

@Controller('patients/:patientId/prescriptions')
export class PrescriptionsController {
  @RequirePermission('clinical.read')
  @Get()
  list(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string) {
    const patientId = parse(id, rawId);
    return transaction(async db => {
      await patient(db, patientId);
      const { rows } = await db.query(`SELECT id,drug,ingredients,strength,strength_unit,dose,dose_unit,route,frequency,
        duration_days,quantity,quantity_unit,refills,prescriber_name,created_at FROM clinical.prescription
        WHERE (tenant_id,location_id,patient_id)=($1,$2,$3) ORDER BY created_at DESC,id`, [...scope, patientId]);
      await audit(db, user.id, 'prescription.list_viewed', patientId);
      return rows;
    });
  }

  @RequirePermission('clinical.read')
  @Post('calculate')
  calculate(@Param('patientId') rawId: string, @Body() body: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(calculation, body);
    const rate = Number(input.rate_mg_kg);
    const dose = decimalProduct(input.weight_kg, input.rate_mg_kg);
    return transaction(async db => {
      const safety = await assess(db, patientId, await patient(db, patientId), input, rate);
      return { ...safety, dose_mg: safety.blocks.length ? null : dose };
    });
  }

  @RequirePermission('clinical.sign')
  @Post()
  issue(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() body: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(prescription, body);
    return transaction(async db => {
      const p = await patient(db, patientId, true);
      const mass = doseInMilligrams(input);
      const rate = input.weight_kg && mass !== undefined ? mass / Number(input.weight_kg) : undefined;
      const safety = await assess(db, patientId, p, input, rate);
      if (safety.blocks.length) throw new ConflictException(safety.blocks.join(' '));
      if (input.refills > 0) {
        const { rowCount } = await db.query(`
          SELECT 1 FROM clinical.controlled_bottle WHERE (tenant_id,location_id)=($1,$2)
            AND lower(drug) IN (lower($3),lower($4)) AND strength=$5 AND strength_unit=$6 AND schedule='II' LIMIT 1`,
        [...scope, drugDisplay(input.drug), drugDisplay(input.ingredients), input.strength, input.strength_unit]);
        if (input.schedule === 'II' || rowCount) throw new BadRequestException('Schedule II prescriptions cannot authorize refills.');
      }
      if (safety.warnings.length && !input.review_warnings) throw new BadRequestException(safety.warnings.join(' ') + ' Review these warnings before issuing.');
      const { rows: [row] } = await db.query(`
        INSERT INTO clinical.prescription (tenant_id,location_id,patient_id,drug,ingredients,strength,strength_unit,dose,
          dose_unit,route,frequency,duration_days,quantity,quantity_unit,refills,prescriber_id,prescriber_name,safety)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [...scope, patientId, drugDisplay(input.drug), drugDisplay(input.ingredients), input.strength, input.strength_unit,
        input.dose, input.dose_unit, input.route, input.frequency, input.duration_days, input.quantity, input.quantity_unit,
        input.refills, user.id, user.name, { ...safety, weight_kg: input.weight_kg ?? null, rate_mg_kg: rate ?? null }]);
      await audit(db, user.id, 'prescription.issued', row.id, { metadata: { patient_id: patientId, schedule: input.schedule } });
      return row;
    });
  }

  @RequirePermission('clinical.read')
  @Get(':prescriptionId/label.pdf')
  async label(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Param('prescriptionId') rawRx: string) {
    const prescriptionId = parse(id, rawRx);
    const row = await transaction(async db => {
      const result = found((await db.query(`
        SELECT r.*,p.name AS patient,c.name AS client,t.name AS clinic,
          (r.created_at AT TIME ZONE l.time_zone)::date::text AS prescribed_on
        FROM clinical.prescription r
        JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
        JOIN registry.client c ON (c.tenant_id,c.id)=(p.tenant_id,p.client_id)
        JOIN identity.tenant t ON t.id=r.tenant_id
        JOIN identity.location l ON (l.tenant_id,l.id)=(r.tenant_id,r.location_id)
        WHERE (r.tenant_id,r.location_id,r.patient_id,r.id)=($1,$2,$3,$4)`, [...scope, parse(id, rawId), prescriptionId])).rows[0], 'Prescription');
      await audit(db, user.id, 'prescription.label_printed', prescriptionId);
      return result;
    });
    const pdf = certificatePdf('Prescription label', [row.clinic, 'Prescription: ' + row.id, 'Issued: ' + row.prescribed_on,
      'Patient: ' + row.patient, 'Client: ' + row.client, row.drug, 'Ingredients: ' + row.ingredients,
      'Strength: ' + amountText(row.strength, row.strength_unit),
      'Give ' + amountText(row.dose, row.dose_unit) + ' · ' + row.route, row.frequency,
      'Duration: ' + amountText(row.duration_days, row.duration_days === 1 ? 'day' : 'days'),
      'Quantity: ' + amountText(row.quantity, row.quantity_unit),
      amountText(row.refills, row.refills === 1 ? 'refill' : 'refills'), 'Prescriber: ' + row.prescriber_name, 'For veterinary use only.']);
    return new StreamableFile(pdf, { type: 'application/pdf', disposition: 'inline; filename="prescription-label.pdf"' });
  }
}
