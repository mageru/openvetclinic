CREATE SCHEMA compliance;

CREATE TABLE compliance.retention_policy (
  tenant_id uuid,
  location_id uuid,
  jurisdiction text NOT NULL DEFAULT 'Unconfigured',
  medical_record_retention_years integer NOT NULL DEFAULT 7 CHECK (medical_record_retention_years BETWEEN 3 AND 25),
  controlled_drug_retention_years integer NOT NULL DEFAULT 2 CHECK (controlled_drug_retention_years BETWEEN 2 AND 25),
  billing_retention_years integer NOT NULL DEFAULT 7 CHECK (billing_retention_years BETWEEN 3 AND 25),
  notes text NOT NULL DEFAULT '',
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);

CREATE TABLE compliance.checklist_item (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  code text NOT NULL,
  category text NOT NULL CHECK (category IN
    ('medical_retention','controlled_substances','consent','access_control','data_handling','incident_response')),
  title text NOT NULL,
  description text NOT NULL,
  jurisdiction_note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','in_progress','complete','not_applicable')),
  evidence text NOT NULL DEFAULT '',
  reviewed_by uuid,
  reviewed_at timestamptz,
  sort_order integer NOT NULL DEFAULT 100,
  PRIMARY KEY (tenant_id, location_id, id),
  UNIQUE (tenant_id, location_id, code),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff
);

CREATE TABLE compliance.legal_hold (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  scope_type text NOT NULL CHECK (scope_type IN ('client','patient','clinic')),
  client_id uuid,
  patient_id uuid,
  case_reference text NOT NULL CHECK (btrim(case_reference) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','released')),
  placed_by uuid NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid,
  released_at timestamptz,
  release_reason text,
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, patient_id) REFERENCES registry.patient,
  FOREIGN KEY (tenant_id, location_id, placed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, released_by) REFERENCES identity.staff,
  CHECK ((scope_type='client') = (client_id IS NOT NULL) AND (scope_type='patient') = (patient_id IS NOT NULL)),
  CHECK ((status='active' AND num_nonnulls(released_by,released_at,release_reason)=0)
    OR (status='released' AND num_nonnulls(released_by,released_at,release_reason)=3))
);
CREATE INDEX legal_hold_active ON compliance.legal_hold (tenant_id, scope_type, client_id, patient_id) WHERE status='active';

CREATE TABLE compliance.incident (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  title text NOT NULL,
  category text NOT NULL CHECK (category IN ('privacy','security','controlled_substance','clinical_record','other')),
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','contained','resolved','closed')),
  summary text NOT NULL,
  affected_scope text NOT NULL DEFAULT '',
  discovered_at timestamptz NOT NULL DEFAULT now(),
  root_cause text NOT NULL DEFAULT '',
  remediation text NOT NULL DEFAULT '',
  regulatory_notification_required boolean NOT NULL DEFAULT false,
  regulatory_notified_at timestamptz,
  reported_by uuid NOT NULL,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, reported_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff
);

CREATE TABLE compliance.privacy_request (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  request_type text NOT NULL CHECK (request_type IN ('export','deletion')),
  regulation text NOT NULL CHECK (regulation IN ('ccpa','gdpr','other')),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN
    ('submitted','in_review','fulfilled','partially_fulfilled','denied')),
  requester_name text NOT NULL DEFAULT '',
  requester_email text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  due_at date,
  resolution_summary text NOT NULL DEFAULT '',
  retained_exceptions jsonb NOT NULL DEFAULT '[]',
  export_generated_at timestamptz,
  completed_by uuid,
  completed_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, client_id) REFERENCES registry.client,
  FOREIGN KEY (tenant_id, location_id, completed_by) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, created_by) REFERENCES identity.staff
);
CREATE INDEX privacy_request_client ON compliance.privacy_request (tenant_id, client_id);

CREATE FUNCTION compliance.seed_location(p_tenant uuid, p_location uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO compliance.retention_policy (tenant_id,location_id) VALUES (p_tenant,p_location);
  INSERT INTO compliance.checklist_item (tenant_id,location_id,code,category,title,description,sort_order)
  VALUES
    (p_tenant,p_location,'medical-retention','medical_retention','Confirm medical record retention',
      'Verify the jurisdiction’s required retention period after the last visit and record the policy.',10),
    (p_tenant,p_location,'controlled-substances','controlled_substances','Review controlled-substance logs',
      'Verify log retention and reconciliation requirements. In the US, DEA retention is at least two years; local rules may require longer.',20),
    (p_tenant,p_location,'consent','consent','Review consent and authorization',
      'Verify treatment consent, signature, and authorized representative requirements.',30),
    (p_tenant,p_location,'access-control','access_control','Verify staff access controls',
      'Review staff permissions, audit access, and account offboarding.',40),
    (p_tenant,p_location,'data-handling','data_handling','Validate privacy and records requests',
      'Verify identity checks, secure export delivery, and deletion exceptions including legal holds.',50),
    (p_tenant,p_location,'incident-response','incident_response','Prepare incident response',
      'Document escalation contacts, review steps, and notification obligations.',60);
$$;

SELECT compliance.seed_location(tenant_id, id) FROM identity.location;

CREATE FUNCTION compliance.seed_new_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM compliance.seed_location(NEW.tenant_id, NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER seed_compliance_location AFTER INSERT ON identity.location
  FOR EACH ROW EXECUTE FUNCTION compliance.seed_new_location();
