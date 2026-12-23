export const dentalSpecies = ['canine', 'feline'] as const;
export type DentalSpecies = typeof dentalSpecies[number];
export const quadrants = ['Upper right', 'Upper left', 'Lower left', 'Lower right'] as const;

const toothPositions = {
  canine: [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
  feline: [[1, 2, 3, 4, 6, 7, 8, 9], [1, 2, 3, 4, 6, 7, 8, 9], [1, 2, 3, 4, 7, 8, 9], [1, 2, 3, 4, 7, 8, 9]],
};

export function teethFor(species: DentalSpecies) {
  return toothPositions[species].flatMap((positions, index) => positions.map(position => {
    const number = (index + 1) * 100 + position;
    const type = position <= 3 ? 'Incisor' : position === 4 ? 'Canine' : position <= 8 ? 'Premolar' : 'Molar';
    return { number, quadrant: quadrants[index], type, label: `${number} · ${type}` };
  }));
}

export function dentalSpeciesFor(species: string): DentalSpecies | null {
  switch (species.trim().toLowerCase()) {
    case 'dog': case 'canine': return 'canine';
    case 'cat': case 'feline': return 'feline';
    default: return null;
  }
}

export const dentalFindings = {
  normal: 'Normal', calculus: 'Calculus', gingivitis: 'Gingivitis', periodontal_pocket: 'Periodontal pocket',
  fractured: 'Fractured', resorptive_lesion: 'Resorptive lesion', missing: 'Missing', mobile: 'Mobile',
  retained_deciduous: 'Retained deciduous', other: 'Other (see notes)',
};
export const dentalProcedures = {
  prophy: 'Prophylaxis', extraction_simple: 'Simple extraction', extraction_surgical: 'Surgical extraction',
  radiograph: 'Radiograph', gingival_flap: 'Gingival flap', nerve_block: 'Nerve block', other: 'Other (see notes)',
};

export type ClinicalBillingOptions = {
  catalog_items: { id: string; description: string; code: string }[];
  providers: { id: string; name: string }[];
};

export type DentalEntry = {
  id: string; tooth_number: number; finding: string; procedure_code: string; procedure_label: string;
  catalog_item_id: string | null; provider_id: string | null; notes: string; recorded_by: string; recorded_at: string;
};
export type DentalChart = ClinicalBillingOptions & {
  species: DentalSpecies | null; chart: { species: DentalSpecies; notes: string; recorded_by: string; updated_at: string } | null;
  entries: DentalEntry[];
};

export const anesthesiaPhases = { pre_med: 'Pre-medication', induction: 'Induction', maintenance: 'Maintenance' };
export type AnesthesiaPhase = keyof typeof anesthesiaPhases;
export type AnesthesiaDrug = { drug: string; dose: string; route: string; time: string };
export type AnesthesiaRecord = Record<AnesthesiaPhase, AnesthesiaDrug[]> & {
  asa_status: number | null; airway_notes: string; fluid_rate_ml_hr: number | null; recovery_status: string;
  extubated_at: string | null; recovery_notes: string; provider_id: string | null; catalog_item_id: string | null;
};

export const monitoringFields = {
  heart_rate: { label: 'Heart rate (bpm)', max: 999, step: 1 },
  respiratory_rate: { label: 'Respiratory rate (rpm)', max: 999, step: 1 },
  spo2: { label: 'SpO₂ (%)', max: 100, step: 'any' },
  etco2: { label: 'EtCO₂ (mmHg)', max: 999, step: 'any' },
  temp_c: { label: 'Temperature (°C)', max: 60, step: 'any' },
  systolic_bp: { label: 'Systolic BP (mmHg)', max: 999, step: 'any' },
  diastolic_bp: { label: 'Diastolic BP (mmHg)', max: 999, step: 'any' },
  mean_bp: { label: 'Mean BP (mmHg)', max: 999, step: 'any' },
  vaporizer_pct: { label: 'Vaporizer (%)', max: 100, step: 'any' },
  oxygen_l_min: { label: 'O₂ (L/min)', max: 999, step: 'any' },
} as const;
export type MonitoringField = keyof typeof monitoringFields;
export type MonitoringEntry = Record<MonitoringField, number | null> & {
  id: string; recorded_at: string; plane: string; notes: string; recorded_by: string;
};
export type AnesthesiaLog = ClinicalBillingOptions & {
  record: (AnesthesiaRecord & { updated_at: string }) | null; monitoring: MonitoringEntry[];
};
