export const entryKinds = {
  allergy: 'Allergy',
  problem: 'Problem',
  diagnosis: 'Diagnosis',
  medication: 'Current medication',
  alert: 'Safety alert',
  lab: 'Lab result',
  image: 'Imaging record',
  prescription: 'Prescription record',
  vaccine: 'Vaccination',
  communication: 'Communication',
} as const;

export type EntryKind = keyof typeof entryKinds;
export const safetyKinds = ['allergy', 'problem', 'medication', 'alert'] as const;
export const vitalsFields = {
  temperature_c: { label: 'Temperature (°C)', min: 0, max: 60, step: 0.1 },
  heart_rate: { label: 'Heart rate (bpm)', min: 1, max: 1500, step: 1 },
  respiratory_rate: { label: 'Respiratory rate (breaths/min)', min: 1, max: 600, step: 1 },
  crt_seconds: { label: 'Capillary refill time (s)', min: 0, max: 60, step: 0.1 },
  pain_score: { label: 'Pain score (0–10)', min: 0, max: 10, step: 1 },
  body_condition_score: { label: 'Body condition score (1–9)', min: 1, max: 9, step: 1 },
} as const;
export type VitalKey = keyof typeof vitalsFields;
export type Vitals = Partial<Record<VitalKey, number> & { mucous_membranes: string }>;

export const soapSections = ['subjective', 'objective', 'assessment', 'plan'] as const;
export type SoapSection = (typeof soapSections)[number];
export type SoapText = Record<SoapSection, string>;

export const examSystems = {
  general: 'General appearance',
  eyes_ears: 'Eyes & ears',
  oral: 'Oral & dental',
  cardiovascular: 'Cardiovascular',
  respiratory: 'Respiratory',
  abdomen: 'Abdomen',
  skin_coat: 'Skin & coat',
  musculoskeletal: 'Musculoskeletal',
  neurologic: 'Neurologic',
  urogenital: 'Urogenital',
} as const;
export const examStatuses = ['normal', 'abnormal', 'not_examined'] as const;
export type ExamStatus = (typeof examStatuses)[number];
export type Exam = Record<keyof typeof examSystems, ExamStatus>;
export const defaultExam = Object.fromEntries(Object.keys(examSystems).map(key => [key, 'normal'])) as Exam;

export function hasExamExceptions(exam?: Partial<Exam> | null) {
  return Object.values(exam ?? {}).some(status => status === 'abnormal' || status === 'not_examined');
}

export interface NoteAddendum {
  id: string;
  author_id: string;
  author_name: string;
  body: string;
  signed_at: string;
}

export const photoDataUrl = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
