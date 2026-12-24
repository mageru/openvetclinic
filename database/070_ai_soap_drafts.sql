CREATE TABLE integrations.ai_scribe_config (
  tenant_id uuid,
  location_id uuid,
  enabled boolean NOT NULL DEFAULT false,
  provider text NOT NULL DEFAULT 'openai' CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  base_url text NOT NULL DEFAULT 'https://api.openai.com/v1',
  model text NOT NULL DEFAULT 'gpt-4o-mini',
  api_key_encrypted text,
  api_key_hint text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, location_id, updated_by) REFERENCES identity.staff
);

CREATE TABLE clinical.ai_soap_draft (
  tenant_id uuid,
  location_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  visit_id uuid NOT NULL,
  author_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  model text NOT NULL,
  transcript text NOT NULL CHECK (length(btrim(transcript)) BETWEEN 1 AND 24000),
  generated_subjective text NOT NULL DEFAULT '' CHECK (length(generated_subjective) <= 12000),
  generated_objective text NOT NULL DEFAULT '' CHECK (length(generated_objective) <= 12000),
  generated_assessment text NOT NULL DEFAULT '' CHECK (length(generated_assessment) <= 12000),
  generated_plan text NOT NULL DEFAULT '' CHECK (length(generated_plan) <= 12000),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'accepted', 'discarded')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  edited_before_accept boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.visit,
  FOREIGN KEY (tenant_id, location_id, author_id) REFERENCES identity.staff,
  FOREIGN KEY (tenant_id, location_id, reviewed_by) REFERENCES identity.staff
);

CREATE INDEX ai_soap_draft_visit_idx
  ON clinical.ai_soap_draft (tenant_id, location_id, visit_id, created_at DESC);
