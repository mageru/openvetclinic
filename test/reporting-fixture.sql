WITH loc AS (
  SELECT tenant_id,id AS location_id,time_zone,(now() AT TIME ZONE time_zone)::date AS today FROM identity.location
), copies AS (
  INSERT INTO scheduling.appointment (tenant_id,location_id,client_id,patient_id,provider_id,type_id,starts_at,ends_at,reason,status)
  SELECT a.tenant_id,a.location_id,a.client_id,a.patient_id,a.provider_id,a.type_id,
    (l.today+x.day+x.start_at) AT TIME ZONE l.time_zone,
    (l.today+x.day+x.start_at+interval '20 minutes') AT TIME ZONE l.time_zone,
    x.reason,x.status::scheduling.status
  FROM loc l JOIN scheduling.appointment a USING (tenant_id,location_id)
  JOIN (VALUES
    ('Annual wellness exam',-100,time '10:00','Prior wellness visit','checked_out'),
    ('Vaccination visit',0,time '16:30','Missed follow-up','no_show'),
    ('New patient exam',2,time '12:00','Reminder follow-up','confirmed')
  ) x(source,day,start_at,reason,status) ON x.source=a.reason
  RETURNING *
), prior_visit AS (
  INSERT INTO clinical.visit (tenant_id,location_id,appointment_id,patient_id,opened_at)
  SELECT tenant_id,location_id,id,patient_id,starts_at FROM copies WHERE reason='Prior wellness visit'
  RETURNING *
), booked AS (
  INSERT INTO scheduling.transition (tenant_id,location_id,appointment_id,version,actor_id,status,occurred_at)
  SELECT tenant_id,location_id,id,1,provider_id,'booked',starts_at-interval '12 hours'
  FROM copies WHERE reason='Missed follow-up'
), prior_invoice AS (
  INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor,posted_at)
  SELECT tenant_id,location_id,id,'USD',2500,opened_at FROM prior_visit
  RETURNING *
), old_line AS (
  INSERT INTO billing.invoice_line
    (tenant_id,location_id,invoice_id,position,description,quantity,unit_price_minor,report_category)
  SELECT tenant_id,location_id,id,1,'Prior visit',1,2500,'Preventive care' FROM prior_invoice
)
INSERT INTO scheduling.reminder (tenant_id,location_id,appointment_id,appointment_start,booking_version,channel,
  kind,scheduled_at,next_attempt_at,template,status,sent_at)
SELECT tenant_id,location_id,id,starts_at,1,channel,'reminder',now(),now(),'Appointment reminder','sent',now()
FROM copies CROSS JOIN (VALUES ('email'),('sms')) c(channel) WHERE reason='Reminder follow-up';

WITH v AS (
  SELECT v.tenant_id,v.location_id,v.id,a.provider_id,a.client_id FROM clinical.visit v
  JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
  WHERE a.reason='Reduced appetite'
), invoice AS (
  INSERT INTO billing.invoice (tenant_id,location_id,visit_id,currency,total_minor)
  SELECT tenant_id,location_id,id,'USD',6250 FROM v RETURNING *
), invoice_line AS (
  INSERT INTO billing.invoice_line (tenant_id,location_id,invoice_id,position,description,quantity,
    unit_price_minor,discount_minor,tax_minor,report_category)
  SELECT tenant_id,location_id,id,1,'Diagnostic exam',1,6000,500,750,'Diagnostics' FROM invoice
), payments AS (
  INSERT INTO billing.payment (tenant_id,location_id,invoice_id,amount_minor,method)
  SELECT tenant_id,location_id,id,amount,method FROM invoice
  CROSS JOIN (VALUES (2250,'cash'),(1500,'external_card')) p(amount,method)
), credits AS (
  INSERT INTO billing.credit_note (tenant_id,location_id,invoice_id,client_id,amount_minor,credit_minor,tax_minor,reason,recorded_by)
  SELECT i.tenant_id,i.location_id,i.id,v.client_id,500,0,50,'Demo adjustment',v.provider_id
  FROM invoice i JOIN v ON i.visit_id=v.id
)
INSERT INTO billing.deposit (tenant_id,location_id,client_id,amount_minor,method,recorded_by)
SELECT tenant_id,location_id,client_id,1000,'cash',provider_id FROM v;

INSERT INTO scheduling.staff_shift (tenant_id,location_id,staff_id,shift_date,start_time,end_time,kind)
SELECT l.tenant_id,l.id,s.id,(now() AT TIME ZONE l.time_zone)::date,time '09:10',time '09:20','break'
FROM identity.staff s JOIN identity.location l ON (l.tenant_id,l.id)=(s.tenant_id,s.location_id)
WHERE s.email='maya@willowcreek.vet';
