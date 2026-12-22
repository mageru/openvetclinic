ALTER TABLE scheduling.appointment_type
  ADD COLUMN provider_role text NOT NULL DEFAULT 'veterinarian'
    CHECK (provider_role IN ('veterinarian', 'technician')),
  ADD COLUMN requires_technician boolean NOT NULL DEFAULT false,
  ADD COLUMN color text NOT NULL DEFAULT '#286348'
    CHECK (color ~ '^#[0-9a-fA-F]{6}$');

ALTER TABLE scheduling.appointment
  ADD COLUMN technician_id uuid,
  ADD COLUMN needs_scheduling_review boolean NOT NULL DEFAULT false,
  ADD COLUMN scheduling_review_note text NOT NULL DEFAULT '',
  ADD COLUMN shift_override_reason text NOT NULL DEFAULT '',
  ADD CONSTRAINT appointment_technician_fkey
    FOREIGN KEY (tenant_id, location_id, technician_id)
    REFERENCES identity.staff (tenant_id, location_id, id),
  ADD CONSTRAINT appointment_distinct_staff
    CHECK (technician_id IS NULL OR technician_id <> provider_id),
  ADD CONSTRAINT appointment_no_tech_overlap
    EXCLUDE USING gist (
      tenant_id WITH =,
      location_id WITH =,
      technician_id WITH =,
      tstzrange(starts_at, ends_at) WITH &&
    ) WHERE (technician_id IS NOT NULL AND status NOT IN ('cancelled', 'no_show'));

CREATE TABLE scheduling.staff_shift (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL,
  shift_date date NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  kind text NOT NULL DEFAULT 'shift' CHECK (kind IN ('shift', 'break', 'time_off', 'on_call')),
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  CHECK (end_time > start_time),
  EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    staff_id WITH =,
    tsrange(shift_date + start_time, shift_date + end_time) WITH &&
  ) WHERE (kind IN ('shift', 'on_call')),
  EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    staff_id WITH =,
    tsrange(shift_date + start_time, shift_date + end_time) WITH &&
  ) WHERE (kind = 'break'),
  EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    staff_id WITH =,
    tsrange(shift_date + start_time, shift_date + end_time) WITH &&
  ) WHERE (kind = 'time_off')
);
CREATE INDEX staff_shift_lookup ON scheduling.staff_shift (tenant_id, location_id, shift_date, staff_id);

CREATE SCHEMA boarding;

CREATE TABLE boarding.kennel (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  code text NOT NULL,
  name text NOT NULL,
  size text NOT NULL CHECK (size IN ('small', 'medium', 'large', 'cat_condo', 'isolation')),
  species_allowed text NOT NULL DEFAULT 'any' CHECK (species_allowed IN ('any', 'dog', 'cat', 'exotic')),
  daily_rate_minor bigint NOT NULL DEFAULT 0 CHECK (daily_rate_minor >= 0),
  active boolean NOT NULL DEFAULT true,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, code),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location
);

CREATE TABLE boarding.reservation (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kennel_id uuid NOT NULL,
  assigned_staff_id uuid,
  check_in_date date NOT NULL,
  check_out_date date NOT NULL,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'checked_in', 'checked_out', 'cancelled')),
  feeding_instructions text NOT NULL DEFAULT '',
  medication_instructions text NOT NULL DEFAULT '',
  belongings text NOT NULL DEFAULT '',
  emergency_contact text NOT NULL DEFAULT '',
  vaccines_verified boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  cancel_reason text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_in_at timestamptz,
  checked_out_at timestamptz,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, kennel_id) REFERENCES boarding.kennel (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id, patient_id) REFERENCES registry.patient (tenant_id, client_id, id),
  FOREIGN KEY (tenant_id, location_id, assigned_staff_id) REFERENCES identity.staff (tenant_id, location_id, id),
  CHECK (check_out_date > check_in_date),
  EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    kennel_id WITH =,
    daterange(check_in_date, check_out_date, '[)') WITH &&
  ) WHERE (status IN ('reserved', 'checked_in')),
  EXCLUDE USING gist (
    tenant_id WITH =,
    patient_id WITH =,
    daterange(check_in_date, check_out_date, '[)') WITH &&
  ) WHERE (status IN ('reserved', 'checked_in'))
);
CREATE INDEX boarding_reservation_dates ON boarding.reservation (tenant_id, location_id, check_in_date, check_out_date);
CREATE UNIQUE INDEX boarding_one_checked_in_per_kennel
  ON boarding.reservation (tenant_id, location_id, kennel_id)
  WHERE status = 'checked_in';

CREATE TABLE boarding.kennel_block (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  kennel_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  block_type text NOT NULL CHECK (block_type IN ('cleaning', 'maintenance', 'inpatient')),
  reason text NOT NULL DEFAULT '',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, kennel_id) REFERENCES boarding.kennel (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff (tenant_id, location_id, id),
  CHECK (ends_on > starts_on),
  EXCLUDE USING gist (
    tenant_id WITH =,
    location_id WITH =,
    kennel_id WITH =,
    daterange(starts_on, ends_on, '[)') WITH &&
  )
);
CREATE INDEX boarding_block_dates ON boarding.kennel_block (tenant_id, location_id, starts_on, ends_on);

CREATE TABLE boarding.care_log (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('feeding', 'medication', 'walk', 'observation')),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'skipped')),
  notes text NOT NULL DEFAULT '',
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, reservation_id) REFERENCES boarding.reservation (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, recorded_by) REFERENCES identity.staff (tenant_id, location_id, id)
);
CREATE INDEX boarding_care_log_res ON boarding.care_log (tenant_id, location_id, reservation_id, recorded_at DESC);
