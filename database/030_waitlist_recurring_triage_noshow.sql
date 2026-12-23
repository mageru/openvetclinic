CREATE TABLE scheduling.appointment_series (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  technician_id uuid,
  type_id text NOT NULL,
  reason text NOT NULL,
  frequency text NOT NULL CHECK (frequency IN ('daily', 'weekly', 'biweekly', 'monthly')),
  occurrences integer NOT NULL CHECK (occurrences BETWEEN 2 AND 52),
  local_time time NOT NULL,
  start_date date NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, technician_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type
);

ALTER TABLE scheduling.appointment_type ADD COLUMN is_procedure boolean NOT NULL DEFAULT false;
UPDATE scheduling.appointment_type SET is_procedure=true
  WHERE concat_ws(' ', id, name) ~* '\m(surgery|surgical|dental|dentistry|procedure)\M';

ALTER TABLE scheduling.appointment
  ADD COLUMN series_id uuid,
  ADD COLUMN occurrence_index integer,
  ADD COLUMN drop_off_at timestamptz,
  ADD COLUMN pick_up_at timestamptz,
  ADD COLUMN pre_op_instructions text NOT NULL DEFAULT '',
  ADD COLUMN fasting_hours integer CHECK (fasting_hours BETWEEN 1 AND 72),
  ADD FOREIGN KEY (tenant_id, location_id, series_id) REFERENCES scheduling.appointment_series,
  ADD UNIQUE (tenant_id, location_id, series_id, occurrence_index),
  ADD CHECK ((series_id IS NULL) = (occurrence_index IS NULL) AND occurrence_index BETWEEN 1 AND 52),
  ADD CHECK (drop_off_at <= starts_at),
  ADD CHECK (pick_up_at >= ends_at);

ALTER TABLE scheduling.reminder_rule
  ADD COLUMN pre_op_email boolean NOT NULL DEFAULT false,
  ADD COLUMN pre_op_sms boolean NOT NULL DEFAULT false,
  ADD COLUMN pre_op_lead_minutes integer NOT NULL DEFAULT 1440 CHECK (pre_op_lead_minutes BETWEEN 1 AND 10080),
  ADD COLUMN pre_op_template text NOT NULL DEFAULT '' CHECK (length(pre_op_template) <= 320),
  ADD COLUMN fasting_email boolean NOT NULL DEFAULT false,
  ADD COLUMN fasting_sms boolean NOT NULL DEFAULT false,
  ADD COLUMN fasting_lead_minutes integer NOT NULL DEFAULT 720 CHECK (fasting_lead_minutes BETWEEN 1 AND 10080),
  ADD COLUMN fasting_template text NOT NULL DEFAULT '' CHECK (length(fasting_template) <= 320);

ALTER TABLE scheduling.reminder DROP CONSTRAINT reminder_kind_check,
  ADD CHECK (kind IN ('confirmation', 'reminder', 'pre_op', 'fasting'));

CREATE TABLE scheduling.waitlist_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  type_id text NOT NULL,
  preferred_provider_id uuid,
  current_appointment_id uuid,
  earliest_date date NOT NULL,
  latest_date date NOT NULL CHECK (latest_date >= earliest_date),
  preferred_time_window text NOT NULL DEFAULT 'any' CHECK (preferred_time_window IN ('any', 'morning', 'afternoon')),
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'offered', 'booked', 'expired', 'cancelled')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, preferred_provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, current_appointment_id) REFERENCES scheduling.appointment
);
CREATE INDEX waitlist_match ON scheduling.waitlist_entry (tenant_id, location_id, type_id, created_at) WHERE status='waiting';

CREATE TABLE scheduling.waitlist_offer (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  waitlist_entry_id uuid NOT NULL,
  slot_starts_at timestamptz NOT NULL,
  slot_ends_at timestamptz NOT NULL CHECK (slot_ends_at > slot_starts_at),
  provider_id uuid NOT NULL,
  technician_id uuid,
  channel text NOT NULL CHECK (channel IN ('sms', 'email')),
  recipient text NOT NULL,
  message_body text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'accepted', 'declined', 'expired', 'failed')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  responded_at timestamptz,
  booked_appointment_id uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, waitlist_entry_id) REFERENCES scheduling.waitlist_entry,
  FOREIGN KEY (tenant_id, location_id, provider_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, technician_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, booked_appointment_id) REFERENCES scheduling.appointment
);
CREATE INDEX waitlist_offers_by_entry ON scheduling.waitlist_offer (tenant_id, location_id, waitlist_entry_id, created_at DESC);
CREATE UNIQUE INDEX waitlist_one_open_offer ON scheduling.waitlist_offer (tenant_id, location_id, waitlist_entry_id)
  WHERE status IN ('queued', 'sent');
CREATE INDEX waitlist_delivery_queue ON scheduling.waitlist_offer (created_at, id) WHERE status='queued';

CREATE TABLE scheduling.triage_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  appointment_id uuid,
  priority text NOT NULL CHECK (priority IN ('critical', 'urgent', 'stable')),
  chief_complaint text NOT NULL,
  vitals_summary text NOT NULL DEFAULT '',
  triage_notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'in_treatment', 'admitted', 'discharged', 'left')),
  triaged_by uuid,
  assigned_provider_id uuid,
  arrived_at timestamptz NOT NULL DEFAULT now(),
  triaged_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  resolved_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id, location_id, triaged_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, assigned_provider_id) REFERENCES identity.staff
);
CREATE INDEX triage_queue ON scheduling.triage_entry (tenant_id, location_id, status, arrived_at);

CREATE TABLE scheduling.attendance_policy (
  tenant_id uuid,
  location_id uuid,
  late_cancel_window_hours integer NOT NULL DEFAULT 24 CHECK (late_cancel_window_hours BETWEEN 0 AND 168),
  no_show_fee_cents integer NOT NULL DEFAULT 0 CHECK (no_show_fee_cents >= 0),
  late_cancel_fee_cents integer NOT NULL DEFAULT 0 CHECK (late_cancel_fee_cents >= 0),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);

CREATE TABLE scheduling.attendance_event (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('no_show', 'late_cancel')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  hours_before_start numeric(8,2) NOT NULL,
  fee_cents integer NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  fee_status text NOT NULL DEFAULT 'none' CHECK (fee_status IN ('none', 'assessed', 'waived', 'invoiced')),
  waive_reason text NOT NULL DEFAULT '',
  recorded_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, appointment_id, kind),
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, appointment_id) REFERENCES scheduling.appointment,
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff
);
CREATE INDEX attendance_by_client ON scheduling.attendance_event (tenant_id, location_id, client_id, occurred_at DESC);
