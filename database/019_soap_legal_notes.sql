ALTER TABLE clinical.note
  ADD COLUMN exam jsonb CHECK (jsonb_typeof(exam) = 'object'),
  ADD COLUMN signer_name text,
  ADD COLUMN draft_write_id uuid;

ALTER TABLE clinical.note DISABLE TRIGGER protect_signed_note;
WITH signatures AS (
  SELECT DISTINCT ON (tenant_id,location_id,subject_id,actor_id)
    tenant_id,location_id,subject_id,actor_id,actor_name
  FROM audit.event
  WHERE action='note.signed' AND actor_name IS NOT NULL
  ORDER BY tenant_id,location_id,subject_id,actor_id,occurred_at DESC,id DESC
)
UPDATE clinical.note n SET signer_name = s.actor_name
FROM signatures s
WHERE (s.tenant_id,s.location_id,s.subject_id,s.actor_id)=(n.tenant_id,n.location_id,n.visit_id,n.author_id)
  AND n.signed_at IS NOT NULL;
UPDATE clinical.note n SET signer_name = s.name
FROM identity.staff s
WHERE (s.tenant_id,s.location_id,s.id)=(n.tenant_id,n.location_id,n.author_id)
  AND n.signed_at IS NOT NULL AND n.signer_name IS NULL;
ALTER TABLE clinical.note ENABLE TRIGGER protect_signed_note;

CREATE TABLE clinical.soap_template (
  tenant_id uuid,
  location_id uuid,
  type_id text,
  subjective text NOT NULL,
  objective text NOT NULL,
  assessment text NOT NULL,
  plan text NOT NULL,
  PRIMARY KEY (tenant_id, location_id, type_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES identity.location,
  FOREIGN KEY (tenant_id, type_id) REFERENCES scheduling.appointment_type
);

CREATE TABLE clinical.note_addendum (
  tenant_id uuid,
  location_id uuid,
  visit_id uuid,
  id uuid DEFAULT gen_random_uuid(),
  author_id uuid NOT NULL,
  author_name text NOT NULL,
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 12000),
  signed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, location_id, visit_id, id),
  FOREIGN KEY (tenant_id, location_id, visit_id) REFERENCES clinical.note,
  FOREIGN KEY (tenant_id, location_id, author_id) REFERENCES identity.staff
);

CREATE FUNCTION clinical.require_signed_note_for_addendum() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM clinical.note
    WHERE (tenant_id,location_id,visit_id)=(NEW.tenant_id,NEW.location_id,NEW.visit_id)
      AND signed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'An addendum requires a signed note';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER require_signed_note BEFORE INSERT ON clinical.note_addendum
  FOR EACH ROW EXECUTE FUNCTION clinical.require_signed_note_for_addendum();
CREATE TRIGGER immutable_note_addendum BEFORE UPDATE OR DELETE ON clinical.note_addendum
  FOR EACH ROW EXECUTE FUNCTION audit.reject_change();
