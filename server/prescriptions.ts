import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, StreamableFile } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { clinicalAlert, type ClinicalAlert } from '../shared/clinical-alerts.js';
import { amountText, doseUnits, drugDisplay, frequencies, quantityUnits, routes, speciesKey, strengthUnits } from '../shared/medication.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { applyAlertRules, recordAlert, type AlertContext } from './clinical-alerts.js';
import { audit, scope, tenant, transaction } from './db.js';
import { certificatePdf } from './pdf.js';
import { found, id, parse, required } from './validation.js';

export const decimal = z.string().trim().regex(/^(?:\d{1,8}(?:\.\d{1,6})?|\.\d{1,6})$/);
export const positiveAmount = decimal.refine(value => Number(value) > 0, 'Amount must be greater than zero.');
const medication = z.object({ drug: required(100), ingredients: required(160),
  route: z.enum(routes), frequency: z.enum(frequencies) });
const calculation = medication.extend({ weight_kg: positiveAmount, rate_mg_kg: positiveAmount });
export const prescription = medication.extend({
  strength: positiveAmount, strength_unit: z.enum(strengthUnits),
  dose: positiveAmount, dose_unit: z.enum(doseUnits), weight_kg: positiveAmount.optional(),
  duration_days: z.number().int().min(1).max(3650),
  quantity: positiveAmount, quantity_unit: z.enum(quantityUnits),
  schedule: z.enum(['II', 'III', 'IV', 'V']).optional(),
  refills: z.number().int().min(0).max(99), review_warnings: z.boolean().default(false),
  override_reason: required(1000).optional(),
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

function doseFix(weight: string | undefined, limit: number, kind: 'min' | 'max'): ClinicalAlert['fix'] {
  if (!weight) return;
  const rate = (kind === 'max' ? Math.floor : Math.ceil)(limit * 1e6) / 1e6;
  const exact = decimalProduct(weight, String(rate));
  const [whole, fraction = ''] = exact.split('.');
  const dose = fraction.length <= 6 ? exact : kind === 'max' ? whole + '.' + fraction.slice(0, 6)
    : (Number(whole + '.' + fraction.slice(0, 6)) + 0.000001).toFixed(6);
  if (Number(dose) <= 0 || Number(dose) >= 1e8) return;
  return { label: `Use ${rate} mg/kg ${kind}: set dose`, patch: { rate_mg_kg: String(rate), dose, dose_unit: 'mg' } };
}

async function assess(db: PoolClient, patientId: string, p: Patient, input: Medication, rate?: number, weight?: string) {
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
  const alerts = allergies.map(row => clinicalAlert('allergy', 'Active chart allergy: ' + row.title + '.',
    'Exposure may trigger an allergic reaction.', 'Choose a medication that does not contain the allergen or related drugs.'));
  const contraindicated = (what: string) => alerts.push(clinicalAlert('species_contraindication', what,
    'This drug or ingredient is unsafe for this species.', 'Choose a species-appropriate alternative.'));
  if (p.deceased) alerts.push(clinicalAlert('deceased_patient', 'This patient is marked deceased.',
    'A prescription cannot be issued for a deceased patient.', 'Verify the patient record.'));
  if (species === 'cat' && (includes('permethrin') || includes('k9 advantix'))) contraindicated('Permethrin is contraindicated in cats.');
  if (species === 'cat' && matchingGroups.some(group => group.names[0] === 'acetaminophen')) contraindicated('Acetaminophen is contraindicated in cats.');
  if (species === 'dog' && includes('xylitol')) contraindicated('Xylitol-containing products are unsafe for dogs.');
  if (['dog', 'cat'].includes(species) && ['ibuprofen', 'advil', 'motrin', 'naproxen', 'aleve'].some(includes)) {
    contraindicated('Ibuprofen and naproxen are unsafe for dogs and cats.');
  }
  const carprofen = matchingGroups.some(group => group.names[0] === 'carprofen');
  const enrofloxacin = matchingGroups.some(group => group.names[0] === 'enrofloxacin');
  if (carprofen && species !== 'dog') contraindicated('This clinic reference supports carprofen only for dogs; verify a species-appropriate alternative.');
  if (matchingGroups.some(group => group.classes.includes('nsaid'))) {
    alerts.push(clinicalAlert('nsaid_review', 'This medication is an NSAID.',
      'Patient history and concurrent drugs can increase adverse effects.',
      'Review kidney and liver function, hydration, GI history and concurrent NSAIDs or steroids.'));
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
    alerts.push(clinicalAlert('feline_retinal_risk', 'This prescription contains enrofloxacin.',
      'Enrofloxacin can cause retinal toxicity in cats.', 'Do not exceed the labeled total daily dose.'));
    const dosesPerDay = ({ 'Every 12 hours': 2, 'Every 8 hours': 3, 'Every 6 hours': 4 } as Record<string, number>)[input.frequency] ?? 1;
    if (rate === undefined) alerts.push(clinicalAlert('feline_enrofloxacin_unverified',
      'A weight and a dose convertible to mg are required to check the feline enrofloxacin maximum.',
      'The daily total must be checked to reduce retinal toxicity risk.', 'Enter a current weight and a dose convertible to mg.'));
    else if (rate * dosesPerDay > 5 + 1e-9) alerts.push(clinicalAlert('feline_enrofloxacin_max',
      'Enrofloxacin exceeds the feline maximum of 5 mg/kg in 24 hours.',
      'Higher doses increase the risk of retinal toxicity.', 'Reduce the dose or select an alternative.', doseFix(weight, 5 / dosesPerDay, 'max')));
  }
  if (!range) alerts.push(clinicalAlert('no_verified_range', 'No verified dose range for this drug, species, route and frequency.',
    'The dose cannot be validated against the in-app reference.', 'Check a current veterinary reference.'));
  else if (rate === undefined) alerts.push(clinicalAlert('dose_range_unverified', 'A weight and a mass dose are required to check the species-specific dose range.',
    'The per-kilogram dose cannot be verified.', 'Enter a current weight and a dose convertible to mg.'));
  else if (rate < range.min - 1e-9) {
    alerts.push(clinicalAlert('dose_below_minimum', 'Below the reference minimum.',
      'A dose below the reference may be ineffective.', 'Verify or increase the dose.', doseFix(weight, range.min, range.min === range.max ? 'max' : 'min')));
  } else if (rate > range.max + 1e-9 && !alerts.some(alert => alert.code === 'feline_enrofloxacin_max')) {
    alerts.push(clinicalAlert('dose_above_maximum', 'Above the reference maximum.',
      'A dose above the reference may cause toxicity.', 'Reduce the dose to the reference maximum.', doseFix(weight, range.max, 'max')));
  }
  const effective = await applyAlertRules(db, alerts);
  const blocks = effective.filter(alert => alert.tier === 'hard_stop').map(alert => alert.what);
  const warnings = effective.filter(alert => alert.tier !== 'hard_stop' || alert.code === 'dose_above_maximum').map(alert => alert.what);
  return { species: p.species, blocks, warnings, range, alerts: effective };
}

async function assessPrescription(db: PoolClient, patientId: string, input: Prescription, lock = false) {
  const mass = doseInMilligrams(input);
  const rate = input.weight_kg && mass !== undefined ? mass / Number(input.weight_kg) : undefined;
  return { ...await assess(db, patientId, await patient(db, patientId, lock), input, rate, input.weight_kg),
    weight_kg: input.weight_kg ?? null, rate_mg_kg: rate ?? null };
}

async function recordFixablePreview(db: PoolClient, user: AuthUser, patientId: string, alerts: ClinicalAlert[]) {
  if (!user.permissions.includes('clinical.write')) return;
  for (const alert of alerts.filter(candidate => candidate.fix)) {
    await recordAlert(db, alert, { actor: user.id, patientId, source: 'prescription' }, 'shown', undefined, true);
  }
}

export async function issuePrescription(db: PoolClient, user: AuthUser, patientId: string, input: Prescription, appointmentId?: string) {
  const safety = await assessPrescription(db, patientId, input, true);
  const source = appointmentId ? 'visit_action' : 'prescription';
  const context: AlertContext = { actor: user.id, patientId, appointmentId, source };
  const uniqueAlerts = [...new Map(safety.alerts.map(alert => [alert.code, alert])).values()];
  for (const alert of uniqueAlerts) await recordAlert(db, alert, context, 'shown');
  if (safety.blocks.length) {
    for (const alert of uniqueAlerts.filter(alert => alert.tier === 'hard_stop')) await recordAlert(db, alert, context, 'blocked');
    return { error: new ConflictException({ message: safety.blocks.join(' '), alerts: safety.alerts }) } as const;
  }
  const warnings = uniqueAlerts.filter(alert => alert.tier === 'interruptive_warning');
  const reason = input.override_reason ?? (!appointmentId && input.review_warnings ? 'Legacy warning review acknowledged.' : undefined);
  if (warnings.length && !reason) return { error: new BadRequestException({
    message: 'Review these warnings and enter an override reason before issuing.', alerts: safety.alerts,
  }) } as const;
  if (input.refills > 0) {
    const { rowCount } = await db.query(`
      SELECT 1 FROM clinical.controlled_bottle WHERE (tenant_id,location_id)=($1,$2)
        AND lower(drug) IN (lower($3),lower($4)) AND strength=$5 AND strength_unit=$6 AND schedule='II' LIMIT 1`,
    [...scope, drugDisplay(input.drug), drugDisplay(input.ingredients), input.strength, input.strength_unit]);
    if (input.schedule === 'II' || rowCount) throw new BadRequestException('Schedule II prescriptions cannot authorize refills.');
  }
  const { rows: [row] } = await db.query<{ id: string }>(`
    INSERT INTO clinical.prescription (tenant_id,location_id,patient_id,drug,ingredients,strength,strength_unit,dose,
      dose_unit,route,frequency,duration_days,quantity,quantity_unit,refills,prescriber_id,prescriber_name,safety)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
  [...scope, patientId, drugDisplay(input.drug), drugDisplay(input.ingredients), input.strength, input.strength_unit,
    input.dose, input.dose_unit, input.route, input.frequency, input.duration_days, input.quantity, input.quantity_unit,
    input.refills, user.id, user.name, safety]);
  for (const alert of warnings) await recordAlert(db, alert, context, 'overridden', reason);
  await audit(db, user.id, 'prescription.issued', row.id, { metadata: { patient_id: patientId, schedule: input.schedule } });
  return { row } as const;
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
  calculate(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() body: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(calculation, body);
    const rate = Number(input.rate_mg_kg);
    const dose = decimalProduct(input.weight_kg, input.rate_mg_kg);
    return transaction(async db => {
      const safety = await assess(db, patientId, await patient(db, patientId), input, rate, input.weight_kg);
      await recordFixablePreview(db, user, patientId, safety.alerts);
      return { ...safety, dose_mg: safety.blocks.length ? null : dose };
    });
  }

  @RequirePermission('clinical.read')
  @Post('assess')
  preview(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() body: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(prescription, body);
    return transaction(async db => {
      const safety = await assessPrescription(db, patientId, input);
      await recordFixablePreview(db, user, patientId, safety.alerts);
      return safety;
    });
  }

  @RequirePermission('clinical.sign')
  @Post()
  async issue(@CurrentUser() user: AuthUser, @Param('patientId') rawId: string, @Body() body: unknown) {
    const patientId = parse(id, rawId);
    const input = parse(prescription, body);
    const result = await transaction(db => issuePrescription(db, user, patientId, input));
    if ('error' in result) throw result.error;
    return result.row;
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
