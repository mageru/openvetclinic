export const importFields = {
  clients: { required: ['source_id', 'name'], optional: ['email', 'phone'] },
  patients: { required: ['source_id', 'client_source_id', 'name', 'species'],
    optional: ['breed', 'sex', 'birth_date', 'microchip'] },
  catalog: { required: ['source_id', 'code', 'description', 'kind', 'category', 'unit', 'unit_price_minor'],
    optional: ['active', 'level', 'effective_on', 'minimum_minor', 'dispensing_minor', 'discount_bps', 'tax_bps', 'tax_category',
      'bundle_components'] },
  opening_balances: { required: ['source_id', 'client_source_id', 'as_of_date', 'amount_minor'],
    optional: ['currency', 'reference', 'notes'] },
  appointments: { required: ['source_id', 'patient_source_id', 'provider_email', 'type_id', 'starts_at', 'ends_at', 'reason'],
    optional: ['status'] },
  reminders: { required: ['source_id', 'appointment_source_id', 'channel', 'scheduled_at', 'template'], optional: ['status'] },
} as const;

export type ImportFile = keyof typeof importFields;
export const importFiles = Object.keys(importFields) as ImportFile[];
export const importRecordKinds = {
  clients: 'client', patients: 'patient', catalog: 'catalog', opening_balances: 'opening_balance',
  appointments: 'appointment', reminders: 'reminder',
} as const satisfies Record<ImportFile, string>;
export type ImportMapping = Partial<Record<ImportFile, Record<string, string>>>;
export type ImportRow = { line: number; source_id: string; name: string; messages: string[];
  status: 'ready' | 'duplicate' | 'rejected' | 'already imported' };
export type ImportReport = Record<ImportFile, ImportRow[]> & {
  can_apply: boolean; batch_id: string | null; created: Record<ImportFile, number> };
