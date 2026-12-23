ALTER TABLE clinical.visit_action
  ALTER CONSTRAINT visit_action_tenant_id_location_id_appointment_id_patient__fkey DEFERRABLE;
ALTER TABLE clinical.alert_event
  ALTER CONSTRAINT alert_event_tenant_id_location_id_appointment_id_patient_i_fkey DEFERRABLE;

DROP TRIGGER immutable_alert_event ON clinical.alert_event;
CREATE TRIGGER immutable_alert_event BEFORE UPDATE OR DELETE ON clinical.alert_event
  FOR EACH ROW EXECUTE FUNCTION registry.protect_merged_record('patient','patient_id');
