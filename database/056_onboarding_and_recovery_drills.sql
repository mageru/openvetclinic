CREATE TABLE identity.staff_tour_progress (
  tenant_id uuid,
  location_id uuid,
  staff_id uuid,
  tour_id text,
  role text NOT NULL,
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed','dismissed')),
  current_step_index integer NOT NULL DEFAULT 0 CHECK (current_step_index >= 0),
  completed_steps jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(completed_steps) = 'array'),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, staff_id, tour_id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff ON DELETE CASCADE
);

CREATE SCHEMA IF NOT EXISTS ops;

CREATE TABLE ops.backup_run (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('scheduled_daily','manual','pre_upgrade','pitr_checkpoint')),
  status text NOT NULL CHECK (status IN ('running','succeeded','failed')),
  backup_path text NOT NULL DEFAULT '',
  size_bytes bigint NOT NULL DEFAULT 0,
  sha256 text NOT NULL DEFAULT '',
  pg_version text NOT NULL DEFAULT '',
  attachment_count integer NOT NULL DEFAULT 0,
  attachment_bytes bigint NOT NULL DEFAULT 0,
  wal_lsn text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  duration_ms integer NOT NULL DEFAULT 0,
  notes text NOT NULL DEFAULT '',
  triggered_by uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, triggered_by) REFERENCES identity.staff
);
CREATE INDEX backup_run_recent ON ops.backup_run (tenant_id, location_id, started_at DESC);

CREATE TABLE ops.recovery_drill (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  backup_run_id uuid,
  status text NOT NULL CHECK (status IN ('running','passed','failed')),
  target_database text NOT NULL DEFAULT '',
  rpo_target_seconds integer NOT NULL DEFAULT 900,
  rto_target_seconds integer NOT NULL DEFAULT 14400,
  measured_rpo_seconds integer,
  measured_rto_ms integer,
  data_loss_rows integer,
  chart_integrity_ok boolean NOT NULL DEFAULT false,
  audit_integrity_ok boolean NOT NULL DEFAULT false,
  billing_integrity_ok boolean NOT NULL DEFAULT false,
  attachments_integrity_ok boolean NOT NULL DEFAULT false,
  duplicate_prevention_ok boolean NOT NULL DEFAULT false,
  integrity_report jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  notes text NOT NULL DEFAULT '',
  triggered_by uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, backup_run_id) REFERENCES ops.backup_run,
  FOREIGN KEY (tenant_id, location_id, triggered_by) REFERENCES identity.staff
);
CREATE INDEX recovery_drill_recent ON ops.recovery_drill (tenant_id, location_id, started_at DESC);

CREATE TABLE ops.recovery_fence (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  reason text NOT NULL
);

CREATE FUNCTION ops.block_unreconciled_billing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM ops.recovery_fence WHERE released_at IS NULL) THEN
    RAISE EXCEPTION 'Billing is paused until recovery reconciliation is complete' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER recovery_fence_invoice BEFORE INSERT ON billing.invoice FOR EACH ROW EXECUTE FUNCTION ops.block_unreconciled_billing();
CREATE TRIGGER recovery_fence_payment BEFORE INSERT ON billing.payment FOR EACH ROW EXECUTE FUNCTION ops.block_unreconciled_billing();
CREATE TRIGGER recovery_fence_deposit BEFORE INSERT ON billing.deposit FOR EACH ROW EXECUTE FUNCTION ops.block_unreconciled_billing();
CREATE TRIGGER recovery_fence_refund BEFORE INSERT ON billing.refund FOR EACH ROW EXECUTE FUNCTION ops.block_unreconciled_billing();

CREATE FUNCTION ops.activate_recovery_fence(fence_reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ops.recovery_fence (reason) VALUES (fence_reason)
    ON CONFLICT (singleton) DO UPDATE SET activated_at=clock_timestamp(),released_at=NULL,reason=EXCLUDED.reason;
  UPDATE scheduling.reminder SET status='suppressed',last_error='Held after recovery; reconcile with the delivery provider'
    WHERE status='sending' OR (status='queued' AND
      (attempts > 0 OR scheduled_at <= (SELECT activated_at FROM ops.recovery_fence WHERE singleton)));
  UPDATE scheduling.recall_delivery SET status='suppressed',detail='Held after recovery; reconcile with the delivery provider'
    WHERE status IN ('queued','failed');
  UPDATE ops.backup_run SET status='failed',completed_at=clock_timestamp(),notes='Interrupted by recovery'
    WHERE status='running';
  UPDATE ops.recovery_drill SET status='failed',completed_at=clock_timestamp(),notes='Interrupted by recovery'
    WHERE status='running';
END;
$$;
