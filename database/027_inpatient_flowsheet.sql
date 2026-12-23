CREATE SCHEMA inpatient;

CREATE TABLE inpatient.admission (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  client_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  kennel_id uuid NOT NULL,
  kennel_block_id uuid,
  ward text NOT NULL,
  reason text NOT NULL,
  attending_vet_id uuid NOT NULL,
  assigned_tech_id uuid,
  estimate_version integer,
  deposit_id uuid,
  status text NOT NULL DEFAULT 'admitted' CHECK (status IN ('admitted', 'discharged')),
  expected_discharge_on date NOT NULL,
  admitted_at timestamptz NOT NULL DEFAULT now(),
  discharged_at timestamptz,
  discharge_notes text,
  admitted_by uuid NOT NULL,
  discharged_by uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, client_id, patient_id) REFERENCES registry.patient (tenant_id, client_id, id),
  FOREIGN KEY (tenant_id, location_id, appointment_id, patient_id) REFERENCES scheduling.appointment (tenant_id, location_id, id, patient_id),
  FOREIGN KEY (tenant_id, location_id, kennel_id) REFERENCES boarding.kennel,
  FOREIGN KEY (tenant_id, location_id, kennel_block_id) REFERENCES boarding.kennel_block,
  FOREIGN KEY (tenant_id, location_id, attending_vet_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, assigned_tech_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, admitted_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, discharged_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, appointment_id, estimate_version) REFERENCES billing.estimate_revision,
  FOREIGN KEY (tenant_id, location_id, deposit_id) REFERENCES billing.deposit,
  UNIQUE (tenant_id, location_id, kennel_block_id),
  CHECK ((status = 'discharged') = (discharged_at IS NOT NULL AND discharged_by IS NOT NULL))
);

CREATE UNIQUE INDEX active_inpatient_patient ON inpatient.admission (tenant_id, location_id, patient_id) WHERE status='admitted';
CREATE UNIQUE INDEX active_inpatient_kennel ON inpatient.admission (tenant_id, location_id, kennel_id) WHERE status='admitted';

CREATE TABLE inpatient.treatment_order (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  admission_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('medication', 'fluids', 'feeding', 'walk', 'vitals', 'procedure')),
  title text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  catalog_item_id uuid,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 999),
  scheduled_hours integer[] NOT NULL CHECK (cardinality(scheduled_hours) BETWEEN 1 AND 24
    AND scheduled_hours <@ ARRAY[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23]),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, admission_id, id),
  FOREIGN KEY (tenant_id, location_id, admission_id) REFERENCES inpatient.admission,
  FOREIGN KEY (tenant_id, location_id, catalog_item_id) REFERENCES billing.catalog_item,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);

CREATE TABLE inpatient.treatment_entry (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  admission_id uuid NOT NULL,
  order_id uuid NOT NULL,
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('scheduled', 'done', 'skipped')),
  notes text NOT NULL DEFAULT '',
  vitals jsonb,
  completed_by uuid,
  completed_at timestamptz,
  charge_id uuid,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, order_id, scheduled_for),
  UNIQUE (tenant_id, location_id, charge_id),
  FOREIGN KEY (tenant_id, location_id, admission_id, order_id) REFERENCES inpatient.treatment_order (tenant_id, location_id, admission_id, id),
  FOREIGN KEY (tenant_id, location_id, completed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, charge_id) REFERENCES billing.charge
);
