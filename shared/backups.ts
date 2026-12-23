export interface BackupRun {
  id: string;
  kind: 'scheduled_daily' | 'manual' | 'pre_upgrade' | 'pitr_checkpoint';
  status: 'running' | 'succeeded' | 'failed';
  backup_path: string;
  size_bytes: string;
  sha256: string;
  pg_version: string;
  attachment_count: number;
  attachment_bytes: string;
  wal_lsn: string;
  started_at: string;
  completed_at: string | null;
  duration_ms: number;
  notes: string;
}

export interface RecoveryDrill {
  id: string;
  backup_run_id: string | null;
  status: 'running' | 'passed' | 'failed';
  target_database: string;
  rpo_target_seconds: number;
  rto_target_seconds: number;
  measured_rpo_seconds: number | null;
  measured_rto_ms: number | null;
  data_loss_rows: number | null;
  chart_integrity_ok: boolean;
  audit_integrity_ok: boolean;
  billing_integrity_ok: boolean;
  attachments_integrity_ok: boolean;
  duplicate_prevention_ok: boolean;
  integrity_report: Record<string, unknown>;
  started_at: string;
  completed_at: string | null;
  notes: string;
}

export interface BackupStatus {
  rpo_target_seconds: number;
  rto_target_seconds: number;
  latest_backup: BackupRun | null;
  recent_backups: BackupRun[];
  latest_drill: RecoveryDrill | null;
  recent_drills: RecoveryDrill[];
  recovery_hold: boolean;
  counts: {
    visits: number; notes: number; audit_events: number; invoices: number; payments: number;
    attachments: number; attachment_bytes: string;
  };
}
