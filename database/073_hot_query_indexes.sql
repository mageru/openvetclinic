-- Indexes for the hot paths measured by scripts/load-benchmark.mjs (NF-2, NF-11).

-- On-site patients are a handful of rows among years of appointments.
CREATE INDEX appointment_on_site ON scheduling.appointment (tenant_id, location_id)
  WHERE status IN ('checked_in', 'in_room', 'with_doctor', 'ready_for_checkout');
CREATE INDEX appointment_checked_out ON scheduling.appointment (tenant_id, location_id, status_at)
  WHERE status = 'checked_out';

CREATE INDEX appointment_client ON scheduling.appointment (tenant_id, location_id, client_id);
CREATE INDEX appointment_patient_history ON scheduling.appointment (tenant_id, location_id, patient_id);
CREATE INDEX invoice_posted ON billing.invoice (tenant_id, location_id, posted_at);

CREATE INDEX client_email_search ON registry.client USING gin (email gin_trgm_ops);
CREATE INDEX patient_rabies_tag_search ON registry.patient USING gin (rabies_tag gin_trgm_ops);
-- Array values cannot use a trigram index, so search only visits the clients that have any.
CREATE INDEX client_extra_contacts ON registry.client (tenant_id)
  WHERE cardinality(additional_emails) > 0 OR cardinality(additional_phones) > 0 OR cardinality(tags) > 0;
