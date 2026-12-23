CREATE TABLE identity.staff_credential (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL,
  credential_type text NOT NULL CHECK (credential_type IN ('license', 'dea', 'ce', 'certification')),
  title text NOT NULL,
  credential_number text NOT NULL DEFAULT '',
  issuing_authority text NOT NULL DEFAULT '',
  issued_on date,
  expires_on date,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  CHECK (expires_on >= issued_on)
);

CREATE TABLE identity.staff_skill (
  tenant_id uuid,
  location_id uuid,
  staff_id uuid,
  skill text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, staff_id, skill),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id)
);

CREATE TABLE scheduling.time_off_request (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date >= start_date),
  start_time time NOT NULL DEFAULT '08:00',
  end_time time NOT NULL DEFAULT '18:00' CHECK (end_time > start_time),
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff (tenant_id, location_id, id)
);

CREATE TABLE scheduling.shift_swap_request (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  requester_id uuid NOT NULL,
  target_staff_id uuid NOT NULL CHECK (requester_id <> target_staff_id),
  requester_shift_id uuid,
  target_shift_id uuid,
  target_shift_required boolean NOT NULL,
  requester_shift_date date NOT NULL,
  requester_start_time time NOT NULL,
  requester_end_time time NOT NULL CHECK (requester_end_time > requester_start_time),
  target_shift_date date,
  target_start_time time,
  target_end_time time CHECK (target_end_time > target_start_time),
  CHECK (num_nonnulls(target_shift_date, target_start_time, target_end_time) = CASE WHEN target_shift_required THEN 3 ELSE 0 END),
  reason text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, requester_id) REFERENCES identity.staff (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, target_staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, requester_shift_id) REFERENCES scheduling.staff_shift (tenant_id, location_id, id)
    ON DELETE SET NULL (requester_shift_id),
  FOREIGN KEY (tenant_id, location_id, target_shift_id) REFERENCES scheduling.staff_shift (tenant_id, location_id, id)
    ON DELETE SET NULL (target_shift_id)
);

ALTER TABLE scheduling.staff_shift
  DROP CONSTRAINT staff_shift_tenant_id_location_id_staff_id_tsrange_excl,
  ADD CONSTRAINT staff_shift_work_overlap EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    staff_id WITH =,
    tsrange(shift_date + start_time, shift_date + end_time) WITH &&
  ) WHERE (kind IN ('shift', 'on_call')) DEFERRABLE INITIALLY IMMEDIATE;

CREATE TABLE scheduling.time_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL,
  clock_in_at timestamptz NOT NULL DEFAULT now(),
  clock_out_at timestamptz CHECK (clock_out_at >= clock_in_at),
  break_start_at timestamptz,
  break_seconds integer NOT NULL DEFAULT 0 CHECK (break_seconds >= 0),
  break_minutes integer GENERATED ALWAYS AS (break_seconds / 60) STORED,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id)
);
CREATE UNIQUE INDEX time_entry_one_open ON scheduling.time_entry (tenant_id, location_id, staff_id)
  WHERE clock_out_at IS NULL;
