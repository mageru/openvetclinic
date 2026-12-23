INSERT INTO identity.tenant VALUES ('00000000-0000-4000-8000-000000000001', 'Willow Creek Veterinary')
ON CONFLICT DO NOTHING;
INSERT INTO identity.location VALUES (
  '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  'Main Clinic', 'America/Chicago', 'USD'
) ON CONFLICT DO NOTHING;
INSERT INTO identity.branding (tenant_id)
VALUES ('00000000-0000-4000-8000-000000000001')
ON CONFLICT DO NOTHING;
INSERT INTO grooming.service (tenant_id,id,name,description,default_duration_min,price_minor,species_allowed,notes)
VALUES
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000701',
    'Bath & brush','Shampoo, blow dry and brush out',45,4500,'Dog','Confirm shampoo sensitivity at check-in.'),
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000702',
    'Full groom','Bath, dry, haircut and finishing',90,8500,'Dog','Confirm coat length and style at check-in.'),
  ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000703',
    'Cat coat care','Brush out and coat maintenance',30,4000,'Cat','Use a quiet workspace.')
ON CONFLICT DO NOTHING;
INSERT INTO billing.catalog_item (tenant_id,location_id,code,description,kind,category,unit)
SELECT l.tenant_id,l.id,s.code,s.description,s.kind,s.category,s.unit
FROM identity.location l CROSS JOIN (VALUES
  ('EXAM', 'Wellness examination', 'service', 'Preventive care', 'visit'),
  ('LAB-CBC', 'Complete blood count', 'service', 'Diagnostics', 'test'),
  ('FLEA', 'Flea prevention', 'product', 'Pharmacy', 'dose'),
  ('RABIES-1Y', 'Rabies vaccine (1 year)', 'product', 'Vaccines', 'dose'),
  ('RABIES-3Y', 'Rabies vaccine (3 years)', 'product', 'Vaccines', 'dose'),
  ('DHPP', 'Canine DHPP vaccine', 'product', 'Vaccines', 'dose'),
  ('DENTAL-CLEAN', 'Dental cleaning', 'service', 'Dental', 'procedure'),
  ('IP-FLUIDS', 'Inpatient fluid therapy', 'service', 'Inpatient', 'treatment')
) s(code,description,kind,category,unit)
WHERE l.id='00000000-0000-4000-8000-000000000002'
ON CONFLICT DO NOTHING;
INSERT INTO billing.fee (tenant_id,location_id,item_id,level,effective_on,unit_price_minor,minimum_minor,dispensing_minor,discount_bps,tax_bps)
SELECT i.tenant_id,i.location_id,i.id,s.level,DATE '2025-01-01',s.price,0,s.dispensing,s.discount,s.tax
FROM billing.catalog_item i JOIN (VALUES
  ('EXAM','standard',6500,0,0,0),
  ('EXAM','after_hours',9000,0,0,0),
  ('EXAM','shelter',6500,0,1000,0),
  ('LAB-CBC','standard',4200,0,0,0),
  ('FLEA','standard',2400,300,0,750),
  ('RABIES-1Y','standard',3200,0,0,0),
  ('RABIES-3Y','standard',5200,0,0,0),
  ('DHPP','standard',3800,0,0,0),
  ('DENTAL-CLEAN','standard',34900,0,0,0),
  ('IP-FLUIDS','standard',1800,0,0,0)
) s(code,level,price,dispensing,discount,tax) USING (code)
WHERE i.tenant_id='00000000-0000-4000-8000-000000000001'
  AND i.location_id='00000000-0000-4000-8000-000000000002'
ON CONFLICT DO NOTHING;
INSERT INTO identity.staff (tenant_id, location_id, id, name, role, email, password_hash)
SELECT l.tenant_id, l.id, ('00000000-0000-4000-8000-00000000000' || n)::uuid, s.name, s.role, s.email,
  'scrypt$6f76632d64656d6f2d73616c742d3031$80d03f3bef897d72a39ae1477a060d5a2b3abacf3c2ec066ec9ac4e42d859045df56fe8af85075fb022fdde18dfeba57cf40f900eabcff8ea07605d435295483'
FROM identity.location l CROSS JOIN (VALUES
  (3, 'Dr. Maya Chen', 'veterinarian', 'maya@willowcreek.vet'),
  (4, 'Dr. Ellis Morgan', 'veterinarian', 'ellis@willowcreek.vet'),
  (5, 'Jamie Rivera', 'technician', 'jamie@willowcreek.vet'),
  (6, 'Avery Brooks', 'receptionist', 'avery@willowcreek.vet'),
  (7, 'Alex Rivera', 'admin', 'admin@willowcreek.vet'),
  (8, 'Jordan Kim', 'manager', 'manager@willowcreek.vet'),
  (9, 'Sam Patel', 'kennel', 'sam@willowcreek.vet')
) s(n, name, role, email)
WHERE l.id='00000000-0000-4000-8000-000000000002'
  AND NOT EXISTS (
    SELECT 1 FROM identity.staff existing
    WHERE existing.tenant_id = l.tenant_id
      AND lower(existing.email) = lower(s.email)
      AND existing.id <> ('00000000-0000-4000-8000-00000000000' || n)::uuid
  )
ON CONFLICT (tenant_id, location_id, id) DO UPDATE SET
  email = CASE WHEN identity.staff.email LIKE '%@clinic.local' THEN EXCLUDED.email ELSE identity.staff.email END,
  password_hash = CASE WHEN identity.staff.password_hash = '' THEN EXCLUDED.password_hash ELSE identity.staff.password_hash END;
INSERT INTO identity.staff_credential (tenant_id, location_id, id, staff_id, credential_type, title, credential_number, expires_on)
SELECT s.tenant_id, s.location_id, d.id::uuid, s.id, d.kind, d.title, d.number,
  (now() AT TIME ZONE l.time_zone)::date + d.offset_days
FROM (VALUES
  ('03400000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'license', 'Veterinary license', 'DEMO-VET-001', 25),
  ('03400000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000004', 'ce', 'Continuing education renewal', '', -7)
) d(id, staff_id, kind, title, number, offset_days)
JOIN identity.staff s ON s.id=d.staff_id::uuid AND s.location_id='00000000-0000-4000-8000-000000000002'
JOIN identity.location l ON (l.tenant_id,l.id)=(s.tenant_id,s.location_id)
ON CONFLICT DO NOTHING;
INSERT INTO identity.staff_skill (tenant_id, location_id, staff_id, skill)
SELECT s.tenant_id, s.location_id, s.id, d.skill
FROM (VALUES
  ('00000000-0000-4000-8000-000000000003', 'dental'),
  ('00000000-0000-4000-8000-000000000003', 'ultrasound'),
  ('00000000-0000-4000-8000-000000000004', 'exotics')
) d(staff_id, skill)
JOIN identity.staff s ON s.id=d.staff_id::uuid AND s.location_id='00000000-0000-4000-8000-000000000002'
ON CONFLICT DO NOTHING;
INSERT INTO scheduling.clinic_hours (tenant_id, location_id, weekday, open_time, close_time)
SELECT tenant_id, id, weekday, time '08:00', CASE WHEN weekday IN (0, 6) THEN time '19:00' ELSE time '20:00' END
FROM identity.location CROSS JOIN generate_series(0, 6) weekday
WHERE id='00000000-0000-4000-8000-000000000002' ON CONFLICT DO NOTHING;

INSERT INTO scheduling.clinic_closure (tenant_id, location_id, id, closure_date, reason)
SELECT tenant_id, id, '00000000-0000-4000-8000-000000000410',
  (now() AT TIME ZONE time_zone)::date + 120, 'Clinic holiday'
FROM identity.location WHERE id='00000000-0000-4000-8000-000000000002' ON CONFLICT DO NOTHING;

INSERT INTO scheduling.resource (tenant_id, location_id, id, name, kind, category)
SELECT l.tenant_id, l.id, ('00000000-0000-4000-8000-00000000040' || r.n)::uuid, r.name, r.kind, r.category
FROM identity.location l CROSS JOIN (VALUES
  (1, 'Exam Room 1', 'room', 'exam'), (2, 'Exam Room 2', 'room', 'exam'),
  (3, 'Surgery Suite', 'room', 'surgery'), (4, 'Dental Suite', 'room', 'dental'),
  (5, 'Digital X-Ray', 'equipment', 'imaging'), (6, 'Ultrasound', 'equipment', 'imaging'),
  (7, 'Dental Unit', 'equipment', 'dental')
) r(n, name, kind, category)
WHERE l.id='00000000-0000-4000-8000-000000000002' ON CONFLICT DO NOTHING;

INSERT INTO scheduling.appointment_type (tenant_id,id,name,duration_minutes,provider_role,online_bookable,is_telemedicine) VALUES
  ('00000000-0000-4000-8000-000000000001', 'wellness', 'Wellness exam', 30, 'veterinarian', true, false),
  ('00000000-0000-4000-8000-000000000001', 'telemedicine', 'Telemedicine Video Consult', 20, 'veterinarian', true, true)
ON CONFLICT DO NOTHING;

INSERT INTO scheduling.appointment_type (tenant_id, id, name, duration_minutes, provider_role, requires_technician, color, is_procedure, required_room_category) VALUES
  ('00000000-0000-4000-8000-000000000001', 'wellness', 'Wellness exam', 30, 'veterinarian', false, '#286348', false, NULL),
  ('00000000-0000-4000-8000-000000000001', 'sick', 'Sick visit', 45, 'veterinarian', false, '#2e6f95', false, NULL),
  ('00000000-0000-4000-8000-000000000001', 'recheck', 'Recheck', 20, 'veterinarian', false, '#5c6f82', false, NULL),
  ('00000000-0000-4000-8000-000000000001', 'vaccines', 'Vaccination', 20, 'veterinarian', false, '#3a7d5c', false, NULL),
  ('00000000-0000-4000-8000-000000000001', 'tech_visit', 'Technician visit', 20, 'technician', false, '#1c7c72', false, NULL),
  ('00000000-0000-4000-8000-000000000001', 'dental', 'Dental / procedure', 60, 'veterinarian', true, '#7c4d96', true, 'dental'),
  ('00000000-0000-4000-8000-000000000001', 'surgery', 'Surgery', 90, 'veterinarian', true, '#8b4535', true, 'surgery')
ON CONFLICT (tenant_id, id) DO UPDATE SET
  provider_role = EXCLUDED.provider_role,
  requires_technician = EXCLUDED.requires_technician,
  color = EXCLUDED.color,
  required_room_category = EXCLUDED.required_room_category;
INSERT INTO scheduling.appointment_type_equipment (tenant_id, location_id, type_id, resource_id)
VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  'dental', '00000000-0000-4000-8000-000000000407') ON CONFLICT DO NOTHING;
INSERT INTO registry.client (tenant_id, id, name, email, phone)
SELECT '00000000-0000-4000-8000-000000000001',
  ('00000000-0000-4000-8000-00000000001' || n)::uuid, name, email, phone
FROM (VALUES
  (1, 'Olivia Bennett', 'olivia@example.test', '(312) 555-0101'),
  (2, 'Marcus Lee', 'marcus@example.test', '(312) 555-0102'),
  (3, 'Sofia Patel', 'sofia@example.test', '(312) 555-0103'),
  (4, 'Nina Torres', 'nina@example.test', '(312) 555-0104'),
  (5, 'Elliot James', 'elliot@example.test', '(312) 555-0105')
) c(n, name, email, phone)
ON CONFLICT DO NOTHING;
INSERT INTO registry.patient (tenant_id, id, client_id, name, species, breed, sex, microchip, alerts)
SELECT '00000000-0000-4000-8000-000000000001',
  ('00000000-0000-4000-8000-00000000002' || n)::uuid,
  ('00000000-0000-4000-8000-00000000001' || n)::uuid, name, species, breed, sex, chip, alert
FROM (VALUES
  (1, 'Maple', 'Dog', 'Golden Retriever', 'Female', '985141000000001', ''),
  (2, 'Fig', 'Cat', 'Domestic Shorthair', 'Male', '985141000000002', 'Prefers a quiet room'),
  (3, 'Juniper', 'Dog', 'Border Collie', 'Female', '985141000000003', ''),
  (4, 'Clover', 'Rabbit', 'Mini Lop', 'Female', '', ''),
  (5, 'Biscuit', 'Dog', 'Corgi', 'Male', '985141000000005', '')
) p(n, name, species, breed, sex, chip, alert)
ON CONFLICT DO NOTHING;
WITH demo AS (
  SELECT l.*, (now() AT TIME ZONE time_zone)::date AS today
  FROM identity.location l WHERE id='00000000-0000-4000-8000-000000000002'
), booked AS (
  INSERT INTO scheduling.appointment (tenant_id, location_id, id, client_id, patient_id, provider_id, type_id, starts_at, ends_at, reason, status, room_id)
  SELECT d.tenant_id, d.id, md5(d.today::text || ':ovc-demo:' || n)::uuid, p.client_id, p.id,
    ('00000000-0000-4000-8000-00000000000' || provider)::uuid, a.kind,
    (d.today + a.slot) AT TIME ZONE d.time_zone,
    (d.today + a.slot + make_interval(mins => t.duration_minutes)) AT TIME ZONE d.time_zone,
    a.reason, a.status::scheduling.status, ('00000000-0000-4000-8000-00000000040' || (provider - 2))::uuid
  FROM demo d CROSS JOIN (VALUES
    (1, 3, 'wellness', time '09:00', 'Annual wellness exam', 'checked_in'),
    (2, 4, 'sick', time '09:30', 'Reduced appetite', 'with_doctor'),
    (3, 3, 'recheck', time '10:00', 'Follow-up exam', 'ready_for_checkout'),
    (4, 4, 'wellness', time '11:30', 'New patient exam', 'confirmed'),
    (5, 3, 'vaccines', time '14:00', 'Vaccination visit', 'booked')
  ) a(n, provider, kind, slot, reason, status)
  JOIN registry.patient p ON p.id=('00000000-0000-4000-8000-00000000002' || a.n)::uuid
  JOIN scheduling.appointment_type t ON t.id=a.kind AND t.tenant_id=p.tenant_id
  WHERE p.tenant_id=d.tenant_id
  ON CONFLICT DO NOTHING
  RETURNING *
), transitions AS (
  INSERT INTO scheduling.transition (tenant_id, location_id, appointment_id, version, actor_id, status)
  SELECT tenant_id, location_id, id, version, '00000000-0000-4000-8000-000000000003', status FROM booked
)
INSERT INTO clinical.visit (tenant_id, location_id, appointment_id, patient_id)
SELECT tenant_id, location_id, id, patient_id FROM booked
WHERE status IN ('checked_in', 'with_doctor', 'ready_for_checkout');

WITH demo AS (
  SELECT l.*, (now() AT TIME ZONE time_zone)::date AS today
  FROM identity.location l WHERE id='00000000-0000-4000-8000-000000000002'
)
INSERT INTO scheduling.staff_shift (tenant_id, location_id, id, staff_id, shift_date, start_time, end_time, kind, notes)
SELECT d.tenant_id, d.id,
  md5(d.today::text || ':ovc-shift:' || s.n || ':' || day_offset)::uuid,
  ('00000000-0000-4000-8000-00000000000' || s.n)::uuid,
  d.today + day_offset,
  s.start_t,
  s.end_t,
  'shift',
  s.note
FROM demo d
CROSS JOIN generate_series(0, 4) AS day_offset
CROSS JOIN (VALUES
  (3, time '08:00', time '18:00', 'Clinic doctor shift'),
  (4, time '08:00', time '18:00', 'Clinic doctor shift'),
  (5, time '08:00', time '18:00', 'Treatment & surgery tech shift'),
  (9, time '07:30', time '17:30', 'Boarding & kennel care shift')
) s(n, start_t, end_t, note)
WHERE NOT EXISTS (
  SELECT 1 FROM scheduling.staff_shift sh
  WHERE sh.tenant_id='00000000-0000-4000-8000-000000000001' AND sh.location_id='00000000-0000-4000-8000-000000000002'
    AND sh.staff_id=('00000000-0000-4000-8000-00000000000' || s.n)::uuid
    AND sh.shift_date=d.today + day_offset AND sh.kind IN ('shift', 'on_call')
    AND sh.start_time < s.end_t AND sh.end_time > s.start_t
)
ON CONFLICT (tenant_id, location_id, id) DO NOTHING;

INSERT INTO boarding.kennel (tenant_id, location_id, id, code, name, size, species_allowed, daily_rate_minor, notes)
SELECT '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
  ('00000000-0000-4000-8000-00000000010' || k.n)::uuid,
  k.code, k.name, k.size, k.species, k.rate, k.notes
FROM (VALUES
  (1, 'K-1', 'Small Kennel 1', 'small', 'any', 4500, 'Quiet lower bank for small pets'),
  (2, 'K-2', 'Medium Kennel 1', 'medium', 'dog', 5500, 'Standard dog kennel'),
  (3, 'R-1', 'Large Run 1', 'large', 'dog', 6800, 'Walk-in run with raised cot'),
  (4, 'R-2', 'Large Run 2', 'large', 'dog', 6800, 'Walk-in run near yard door'),
  (5, 'CAT-1', 'Cat Condo 1', 'cat_condo', 'cat', 4200, 'Two-tier feline suite away from dogs'),
  (6, 'ISO-1', 'Isolation Suite 1', 'isolation', 'any', 7500, 'Negative-pressure isolation / inpatient overflow')
) k(n, code, name, size, species, rate, notes)
ON CONFLICT DO NOTHING;

WITH demo AS (
  SELECT l.*, (now() AT TIME ZONE time_zone)::date AS today
  FROM identity.location l WHERE id='00000000-0000-4000-8000-000000000002'
), res AS (
  INSERT INTO boarding.reservation (
    tenant_id, location_id, id, client_id, patient_id, kennel_id, assigned_staff_id,
    check_in_date, check_out_date, status, feeding_instructions, medication_instructions,
    belongings, emergency_contact, vaccines_verified, notes, checked_in_at
  )
  SELECT d.tenant_id, d.id,
    md5(d.today::text || ':ovc-board:' || b.n)::uuid,
    p.client_id, p.id,
    ('00000000-0000-4000-8000-00000000010' || b.kennel_n)::uuid,
    '00000000-0000-4000-8000-000000000009'::uuid,
    d.today + b.in_offset,
    d.today + b.out_offset,
    b.status, b.feeding, b.meds, b.belongings, b.emergency, b.vax, b.notes,
    CASE WHEN b.status = 'checked_in' THEN now() - interval '1 day' ELSE NULL END
  FROM demo d
  CROSS JOIN (VALUES
    (1, 1, 3, -1, 2, 'checked_in', '1.5 cups kibble AM & PM', 'Joint chew with breakfast', 'Blue leash, favorite plush duck', 'Olivia Bennett (312) 555-0101', true, 'Friendly, enjoys morning yard time'),
    (2, 2, 5, 1, 4, 'reserved', '1/2 can wet food AM & PM', '', 'Carrying crate, fleece blanket', 'Marcus Lee (312) 555-0102', true, 'Prefers quiet condo')
  ) b(n, patient_n, kennel_n, in_offset, out_offset, status, feeding, meds, belongings, emergency, vax, notes)
  JOIN registry.patient p ON p.id = ('00000000-0000-4000-8000-00000000002' || b.patient_n)::uuid AND p.tenant_id = d.tenant_id
  ON CONFLICT DO NOTHING
  RETURNING *
)
INSERT INTO boarding.care_log (tenant_id, location_id, reservation_id, category, status, notes, recorded_by)
SELECT tenant_id, location_id, id, 'feeding', 'completed', 'Ate full breakfast with joint chew.', '00000000-0000-4000-8000-000000000009'::uuid
FROM res WHERE status = 'checked_in';

WITH demo AS (
  SELECT l.*, (now() AT TIME ZONE time_zone)::date AS today
  FROM identity.location l WHERE id='00000000-0000-4000-8000-000000000002'
)
INSERT INTO boarding.kennel_block (tenant_id, location_id, id, kennel_id, starts_on, ends_on, block_type, reason, created_by)
SELECT d.tenant_id, d.id,
  md5(d.today::text || ':ovc-block:iso1')::uuid,
  '00000000-0000-4000-8000-000000000106'::uuid,
  d.today, d.today + 1, 'cleaning', 'Deep sanitization cycle',
  '00000000-0000-4000-8000-000000000009'::uuid
FROM demo d
ON CONFLICT DO NOTHING;

INSERT INTO boarding.kennel (tenant_id,location_id,id,code,name,size,species_allowed,daily_rate_minor)
VALUES ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000107','ICU-1','ICU Cage 1','medium','any',0)
ON CONFLICT DO NOTHING;

WITH added AS (
  INSERT INTO scheduling.appointment (tenant_id,location_id,id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
  SELECT l.tenant_id,l.id,'00000000-0000-4000-8000-000000000301',p.client_id,p.id,
    '00000000-0000-4000-8000-000000000003','sick',date_trunc('day',now(),l.time_zone)-interval '3 hours',
    date_trunc('day',now(),l.time_zone)-interval '2 hours 30 minutes','Overnight observation','with_doctor'
  FROM identity.location l JOIN registry.patient p ON p.tenant_id=l.tenant_id AND p.id='00000000-0000-4000-8000-000000000022'
  WHERE l.id='00000000-0000-4000-8000-000000000002' ON CONFLICT DO NOTHING RETURNING *
)
INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id)
SELECT tenant_id,location_id,id,patient_id FROM added;

WITH visit AS (
  SELECT a.*,l.time_zone,(now() AT TIME ZONE l.time_zone)::date AS today
  FROM scheduling.appointment a JOIN identity.location l ON (l.tenant_id,l.id)=(a.tenant_id,a.location_id)
  WHERE a.id='00000000-0000-4000-8000-000000000301' AND NOT EXISTS (
    SELECT FROM inpatient.admission i WHERE i.id='00000000-0000-4000-8000-000000000302')
), block AS (
  INSERT INTO boarding.kennel_block (tenant_id,location_id,id,kennel_id,starts_on,ends_on,block_type,reason,created_by)
  SELECT tenant_id,location_id,'00000000-0000-4000-8000-000000000303','00000000-0000-4000-8000-000000000107',
    (starts_at AT TIME ZONE time_zone)::date,today+1,'inpatient','Inpatient admission',provider_id
  FROM visit RETURNING *
), deposit AS (
  INSERT INTO billing.deposit (tenant_id,location_id,id,client_id,amount_minor,method,note,recorded_by,recorded_at)
  SELECT tenant_id,location_id,'00000000-0000-4000-8000-000000000304',client_id,12000,'cash','Hospitalization deposit',provider_id,starts_at
  FROM visit RETURNING id
), admitted AS (
  INSERT INTO inpatient.admission (tenant_id,location_id,id,patient_id,client_id,appointment_id,kennel_id,kennel_block_id,
    ward,reason,attending_vet_id,assigned_tech_id,deposit_id,expected_discharge_on,admitted_at,admitted_by)
  SELECT v.tenant_id,v.location_id,'00000000-0000-4000-8000-000000000302',v.patient_id,v.client_id,v.id,b.kennel_id,b.id,
    'ICU','Overnight hydration and observation',v.provider_id,'00000000-0000-4000-8000-000000000005',d.id,v.today,
    v.starts_at,v.provider_id FROM visit v CROSS JOIN block b CROSS JOIN deposit d RETURNING *
)
INSERT INTO inpatient.treatment_order (tenant_id,location_id,admission_id,category,title,instructions,catalog_item_id,scheduled_hours,created_by,created_at)
SELECT a.tenant_id,a.location_id,a.id,s.category,s.title,s.instructions,i.id,s.hours,a.admitted_by,a.admitted_at
FROM admitted a CROSS JOIN (VALUES
  ('fluids','Fluid therapy','Check the line and record administration.','IP-FLUIDS',ARRAY[0,4,8,12,16,20]),
  ('vitals','Vitals check','Record temperature, pulse and respiration.',NULL,ARRAY[0,6,12,18]),
  ('feeding','Offer food','Record appetite and intake.',NULL,ARRAY[8,17])
) s(category,title,instructions,code,hours)
LEFT JOIN billing.catalog_item i ON (i.tenant_id,i.location_id,i.code)=(a.tenant_id,a.location_id,s.code);

INSERT INTO scheduling.recall_rule
  (tenant_id,location_id,catalog_item_id,name,interval_months,email,sms,postcard,template)
SELECT i.tenant_id,i.location_id,i.id,r.name,r.months,false,false,true,
  '{pet} is due for {service} on {due_date}. Contact {clinic} to schedule.'
FROM billing.catalog_item i JOIN (VALUES
  ('RABIES-1Y','Rabies booster (1 year)',12), ('RABIES-3Y','Rabies booster (3 years)',36),
  ('DHPP','DHPP booster',12), ('DENTAL-CLEAN','Dental cleaning follow-up',12)
) r(code,name,months) USING (code)
WHERE (i.tenant_id,i.location_id)=('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002')
ON CONFLICT (tenant_id,location_id,catalog_item_id) DO NOTHING;

INSERT INTO clinical.vaccination
  (tenant_id,location_id,id,patient_id,catalog_item_id,vaccine_name,antigen,manufacturer,lot_number,
    expiration_date,dose,route,site,administered_on,due_on,administered_by)
SELECT i.tenant_id,i.location_id,'00000000-0000-4000-8000-000000000201',
  '00000000-0000-4000-8000-000000000021',i.id,i.description,'Rabies','Example Veterinary Biologics','RB-1027',
  (d.due_on - interval '1 month')::date,'1 mL','Subcutaneous','Right hind leg',
  (d.due_on - interval '12 months')::date,d.due_on,'00000000-0000-4000-8000-000000000003'
FROM billing.catalog_item i JOIN identity.location l ON (l.tenant_id,l.id)=(i.tenant_id,i.location_id)
CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE l.time_zone)::date + 7 AS due_on) d
WHERE (i.tenant_id,i.location_id,i.code)=('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','RABIES-1Y')
ON CONFLICT DO NOTHING;

INSERT INTO scheduling.patient_recall (tenant_id,location_id,id,patient_id,rule_id,catalog_item_id,vaccination_id,title,due_on,created_by)
SELECT v.tenant_id,v.location_id,'00000000-0000-4000-8000-000000000202',
  v.patient_id,r.id,v.catalog_item_id,v.id,r.name,v.due_on,v.administered_by
FROM clinical.vaccination v
JOIN scheduling.recall_rule r ON (r.tenant_id,r.location_id,r.catalog_item_id)=(v.tenant_id,v.location_id,v.catalog_item_id)
WHERE (v.tenant_id,v.location_id,v.id)=('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000201')
ON CONFLICT DO NOTHING;
