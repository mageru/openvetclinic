export const importFields = {
  clients: { required: ['source_id', 'name'], optional: ['email', 'phone'] },
  patients: { required: ['source_id', 'client_source_id', 'name', 'species'],
    optional: ['breed', 'sex', 'birth_date', 'microchip'] },
} as const;

export type ImportFile = keyof typeof importFields;
export type ImportMapping = Partial<Record<ImportFile, Record<string, string>>>;
export type ImportRow = { line: number; source_id: string; name: string; messages: string[];
  status: 'ready' | 'duplicate' | 'rejected' | 'already imported' };
export type ImportReport = { clients: ImportRow[]; patients: ImportRow[];
  can_apply: boolean; batch_id: string | null; created: { clients: number; patients: number } };
