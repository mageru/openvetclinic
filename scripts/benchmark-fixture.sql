INSERT INTO identity.staff (tenant_id, location_id, id, name, email, role)
SELECT tenant_id, id, md5('benchmark-doctor-' || n)::uuid,
  'Dr. Benchmark ' || lpad(n::text,2,'0'), 'benchmark-doctor-' || n || '@example.test', 'veterinarian'
FROM identity.location CROSS JOIN generate_series(1,13) n;

INSERT INTO registry.client (tenant_id,id,name,email)
SELECT id, md5('benchmark-client-' || n)::uuid,
  'Benchmark Client ' || n, 'benchmark-client-' || n || '@example.test'
FROM identity.tenant CROSS JOIN generate_series(1,2500) n;

INSERT INTO registry.patient (tenant_id,id,client_id,name,species)
SELECT id, md5('benchmark-patient-' || n)::uuid, md5('benchmark-client-' || n)::uuid, 'Benchmark Pet ' || n, 'Dog'
FROM identity.tenant CROSS JOIN generate_series(1,2500) n;

WITH doctors AS (
  SELECT tenant_id,location_id,id,row_number() OVER (ORDER BY id)::int AS doctor
  FROM identity.staff WHERE active AND role='veterinarian'
), slots AS (
  SELECT d.*, (d.doctor-1)*8+s AS pet, h AS day,
    (now() AT TIME ZONE l.time_zone)::date + h + time '08:00' + (s-1)*interval '1 hour' AS start_local,
    l.time_zone
  FROM doctors d JOIN identity.location l ON (l.tenant_id,l.id)=(d.tenant_id,d.location_id)
  CROSS JOIN generate_series(1,8) s
  CROSS JOIN (SELECT -7*n AS h FROM generate_series(1,26) n UNION ALL SELECT 1) dates
)
INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
SELECT tenant_id,location_id,md5('benchmark-client-' || pet)::uuid,md5('benchmark-patient-' || pet)::uuid,
  id,'wellness',start_local AT TIME ZONE time_zone,(start_local + interval '30 minutes') AT TIME ZONE time_zone,
  'Benchmark calendar', CASE WHEN day < 0 THEN 'checked_out' ELSE 'booked' END::scheduling.status
FROM slots;

WITH appointments AS (
  INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
  SELECT l.tenant_id,l.id,md5('benchmark-client-' || (120+n))::uuid,md5('benchmark-patient-' || (120+n))::uuid,
    md5('benchmark-doctor-' || n)::uuid,'wellness',
    ((now() AT TIME ZONE l.time_zone)::date + time '10:00') AT TIME ZONE l.time_zone,
    ((now() AT TIME ZONE l.time_zone)::date + time '10:30') AT TIME ZONE l.time_zone,
    'Benchmark workflow ' || n, CASE WHEN n<=3 THEN 'booked' ELSE 'ready_for_checkout' END::scheduling.status
  FROM identity.location l CROSS JOIN generate_series(1,6) n
  RETURNING *
)
INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id)
SELECT tenant_id,location_id,id,patient_id FROM appointments WHERE status='ready_for_checkout';

ANALYZE;
