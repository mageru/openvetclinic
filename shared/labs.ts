export const labDestinations = ['in_house', 'reference'] as const;
export const labProviders = { in_house: ['In-House Analyzer'], reference: ['IDEXX', 'Antech', 'Zoetis'] };
export const labStatuses = {
  ordered: 'Ordered', collected: 'Collected', in_progress: 'In progress',
  resulted: 'Resulted', reviewed: 'Reviewed', cancelled: 'Cancelled',
} as const;
export const labFlags = {
  normal: 'Normal', low: 'Low', high: 'High', critical_low: 'Critical low',
  critical_high: 'Critical high', abnormal: 'Abnormal',
} as const;
export type LabFlag = keyof typeof labFlags;
export const followupChannels = {
  phone: 'Phone', sms: 'SMS', email: 'Email', in_person: 'In person', portal: 'Portal',
} as const;

export type PanelAnalyte = [code: string, name: string, unit: string];
export const labPanels: Record<string, { name: string; analytes: PanelAnalyte[] }> = {
  CBC: { name: 'Complete blood count', analytes: [
    ['WBC', 'White blood cells', '10³/µL'], ['RBC', 'Red blood cells', '10⁶/µL'],
    ['HGB', 'Hemoglobin', 'g/dL'], ['HCT', 'Hematocrit', '%'], ['PLT', 'Platelets', '10³/µL'],
  ] },
  CHEM10: { name: 'Chemistry 10', analytes: [
    ['GLU', 'Glucose', 'mg/dL'], ['BUN', 'Blood urea nitrogen', 'mg/dL'], ['CREA', 'Creatinine', 'mg/dL'],
    ['PHOS', 'Phosphorus', 'mg/dL'], ['CA', 'Calcium', 'mg/dL'], ['TP', 'Total protein', 'g/dL'],
    ['ALB', 'Albumin', 'g/dL'], ['GLOB', 'Globulin', 'g/dL'], ['ALT', 'ALT', 'U/L'], ['ALP', 'ALP', 'U/L'],
  ] },
  T4: { name: 'Total T4', analytes: [['T4', 'Total T4', 'µg/dL']] },
  UA: { name: 'Urinalysis', analytes: [['USG', 'Specific gravity', ''], ['PH', 'Urine pH', '']] },
};

export function computeLabFlag(value: number | null, low: number | null, high: number | null, reported?: LabFlag): LabFlag {
  if (reported && reported !== 'normal') return reported;
  if (value !== null && low !== null && value < low) return 'low';
  if (value !== null && high !== null && value > high) return 'high';
  return 'normal';
}

export function labMeasurement(value: number | null, text: string, unit: string) {
  const suffix = unit ? ' ' + unit : '';
  if (value === null) return text + suffix;
  const number = String(value);
  const comment = text && text !== number ? ' (' + text + ')' : '';
  return number + suffix + comment;
}

export const attachmentCategories = {
  photo: 'Photo', pdf: 'PDF', lab_report: 'Lab report', radiograph: 'Radiograph', consent: 'Consent', other: 'Other',
} as const;
export const attachmentMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export const attachmentMaxBytes = 4 * 1024 * 1024;
export const dicomMimeType = 'application/dicom';
export const dicomMaxBytes = 32 * 1024 * 1024;
export const clinicalMimeTypes = [...attachmentMimeTypes, dicomMimeType] as const;
