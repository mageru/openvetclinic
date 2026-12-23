export const alertRules = {
  allergy: { title: 'Active chart allergy', tier: 'hard_stop' },
  deceased_patient: { title: 'Deceased patient', tier: 'hard_stop' },
  species_contraindication: { title: 'Species contraindication', tier: 'hard_stop' },
  feline_enrofloxacin_max: { title: 'Feline enrofloxacin maximum', tier: 'hard_stop' },
  feline_enrofloxacin_unverified: { title: 'Cannot verify feline enrofloxacin dose', tier: 'hard_stop' },
  dose_above_maximum: { title: 'Above reference maximum', tier: 'hard_stop' },
  dose_below_minimum: { title: 'Below reference minimum', tier: 'interruptive_warning' },
  nsaid_review: { title: 'NSAID safety review', tier: 'interruptive_warning' },
  no_verified_range: { title: 'No verified dose range', tier: 'interruptive_warning' },
  dose_range_unverified: { title: 'Cannot verify dose range', tier: 'interruptive_warning' },
  feline_retinal_risk: { title: 'Feline retinal toxicity', tier: 'passive_info' },
} as const;

export type AlertCode = keyof typeof alertRules;
export type AlertTier = 'hard_stop' | 'interruptive_warning' | 'passive_info';
export type AlertStatus = 'active' | 'retuned' | 'retired';
export type ClinicalAlert = {
  code: AlertCode;
  tier: AlertTier;
  title: string;
  what: string;
  why: string;
  action: string;
  fix?: { label: string; patch: Record<string, string | number> };
  status?: AlertStatus;
  tuning_note?: string;
};

export function clinicalAlert(code: AlertCode, what: string, why: string, action: string, fix?: ClinicalAlert['fix']): ClinicalAlert {
  return { code, ...alertRules[code], what, why, action, ...(fix && { fix }) };
}
