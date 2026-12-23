import type { PoolClient } from 'pg';
import { scope } from './db.js';
import { found } from './validation.js';

// Unlinked patient records belong to the owner at the time of the record, not necessarily its current owner.
function ownerAt(patient: string, timestamp: string) {
  const clientMerges = `m.tenant_id=${patient}.tenant_id AND m.kind='client'`;
  return `(WITH RECURSIVE lineage(client_id) AS (
    SELECT COALESCE((SELECT ownership.from_client_id FROM registry.ownership_event ownership
      JOIN audit.event a ON a.id=ownership.audit_id
      WHERE (ownership.tenant_id,ownership.patient_id)=(${patient}.tenant_id,${patient}.id) AND a.occurred_at>${timestamp}
      ORDER BY a.occurred_at,a.id LIMIT 1),${patient}.client_id)
    UNION
    SELECT m.target_id FROM lineage JOIN registry.record_merge m ON ${clientMerges} AND m.source_id=lineage.client_id
  )
  SELECT client_id FROM lineage WHERE NOT EXISTS (
    SELECT 1 FROM registry.record_merge m WHERE ${clientMerges} AND m.source_id=lineage.client_id
  ))`;
}

const vaccinationOwnerAt = ownerAt('p', `CASE WHEN v.administered_on < (v.created_at AT TIME ZONE l.time_zone)::date
  THEN v.administered_on::timestamp AT TIME ZONE l.time_zone ELSE v.created_at END`);

export async function buildSubjectExport(db: PoolClient, clientId: string) {
  const args = [...scope, clientId];
  const { rows: [client] } = await db.query(`SELECT id,name,email,phone,additional_emails,additional_phones,addresses,
    preferred_contact,reminder_email,reminder_sms,appointment_contact,marketing_consent,marketing_email,marketing_sms,
    notes,alerts,referral_source,referring_clinic,referring_vet,tags
    FROM registry.client WHERE (tenant_id,id)=($1,$2)`, [scope[0], clientId]);
  found(client, 'Client');
  const { rows: household_members } = await db.query(`SELECT id,name,email,phone,roles FROM registry.household_member
    WHERE (tenant_id,client_id)=($1,$2) ORDER BY name,id`, [scope[0], clientId]);
  const { rows: patients } = await db.query(`SELECT id,name,species,breed,sex,birth_date,microchip,alerts,status
    FROM registry.patient WHERE (tenant_id,client_id)=($1,$2) ORDER BY name,id`, [scope[0], clientId]);
  const queries = {
    appointments: `SELECT id,patient_id,type_id,starts_at,ends_at,reason,status FROM scheduling.appointment
      WHERE (tenant_id,location_id,client_id)=($1,$2,$3) ORDER BY starts_at,id`,
    visits: `SELECT v.id,v.patient_id,v.appointment_id,v.opened_at,
      CASE WHEN n.visit_id IS NOT NULL THEN jsonb_build_object('subjective',n.subjective,'objective',n.objective,
        'assessment',n.assessment,'plan',n.plan,'signed_at',n.signed_at) END AS note
      FROM clinical.visit v JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      LEFT JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(v.tenant_id,v.location_id,v.id)
      WHERE (a.tenant_id,a.location_id,a.client_id)=($1,$2,$3) ORDER BY v.opened_at,v.id`,
    note_addenda: `SELECT n.id,n.visit_id,n.author_name,n.body,n.signed_at
      FROM clinical.note_addendum n JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(n.tenant_id,n.location_id,n.visit_id)
      JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE (a.tenant_id,a.location_id,a.client_id)=($1,$2,$3) ORDER BY n.signed_at,n.id`,
    prescriptions: `SELECT r.id,r.patient_id,r.drug,r.ingredients,r.strength,r.strength_unit,r.dose,r.dose_unit,
      r.route,r.frequency,r.duration_days,r.quantity,r.quantity_unit,r.refills,r.created_at
      FROM clinical.prescription r JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
      WHERE (r.tenant_id,r.location_id)=($1,$2) AND ${ownerAt('p', 'r.created_at')}=$3 ORDER BY r.created_at,r.id`,
    vaccines: `SELECT v.id,v.patient_id,v.vaccine_name,v.antigen,v.manufacturer,v.lot_number,v.administered_on,v.due_on,
      v.rabies_tag,v.notes,v.signed_at FROM clinical.vaccination v
      JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
      JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
      LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE (v.tenant_id,v.location_id)=($1,$2) AND COALESCE(a.client_id,${vaccinationOwnerAt})=$3
      ORDER BY v.administered_on,v.id`,
    communications: `SELECT id,patient_id,channel,direction,subject,body,contact_value,delivery_status,occurred_at
      FROM clinical.patient_communications WHERE (tenant_id,location_id,client_id)=($1,$2,$3) ORDER BY occurred_at,id`,
    portal_messages: `SELECT id,patient_id,sender_type,sender_name,body,created_at FROM portal.message
      WHERE (tenant_id,location_id,client_id)=($1,$2,$3) ORDER BY created_at,id`,
    invoices: `SELECT i.id,i.invoice_number,i.visit_id,i.posted_at,i.currency,i.total_minor,
      (SELECT jsonb_agg(jsonb_build_object('description',l.description,'quantity',l.quantity,
        'unit_price_minor',l.unit_price_minor,'total_minor',l.total_minor) ORDER BY l.position)
       FROM billing.invoice_line l WHERE (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)) AS lines
      FROM billing.invoice_account i WHERE (i.tenant_id,i.location_id,i.client_id)=($1,$2,$3) ORDER BY i.posted_at,i.id`,
    payments: `SELECT p.id,p.invoice_id,p.amount_minor,p.method,p.payer_name,p.recorded_at FROM billing.payment p
      JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(p.tenant_id,p.location_id,p.invoice_id)
      WHERE (p.tenant_id,p.location_id,COALESCE(p.client_id,i.client_id))=($1,$2,$3) ORDER BY p.recorded_at,p.id`,
    deposits: `SELECT id,amount_minor,method,payer_name,processor_ref,note,recorded_at FROM billing.deposit
      WHERE (tenant_id,location_id,client_id)=($1,$2,$3) ORDER BY recorded_at,id`,
    consents: `SELECT c.id,c.visit_id,c.kind,c.title,c.body,c.signer_name,c.signer_capacity,c.signed_at,c.created_at
      FROM clinical.consent_form c JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(c.tenant_id,c.location_id,c.visit_id)
      JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE (a.tenant_id,a.location_id,a.client_id)=($1,$2,$3) ORDER BY c.created_at,c.id`,
  };
  const records: Record<string, unknown[]> = {};
  for (const [key, sql] of Object.entries(queries)) records[key] = (await db.query(sql, args)).rows;
  return {
    client, contacts: { email: client.email, phone: client.phone, additional_emails: client.additional_emails,
      additional_phones: client.additional_phones, addresses: client.addresses },
    household_members, patients, ...records,
  };
}

export async function retentionExceptions(db: PoolClient, clientId: string) {
  const { rows } = await db.query(`
    WITH subject_visits AS (
      SELECT v.tenant_id,v.location_id,v.id,v.patient_id,v.opened_at
      FROM clinical.visit v JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE (a.tenant_id,a.client_id)=($1,$2)
    ), subject_lab_orders AS (
      SELECT o.* FROM clinical.lab_order o
      JOIN registry.patient p ON (p.tenant_id,p.id)=(o.tenant_id,o.patient_id)
      LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(o.tenant_id,o.location_id,o.visit_id)
      LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(o.tenant_id,o.location_id,COALESCE(v.appointment_id,o.appointment_id))
      WHERE o.tenant_id=$1 AND COALESCE(a.client_id,${ownerAt('p', 'o.ordered_at')})=$2
    ), medical AS (
      SELECT v.location_id,v.patient_id,v.opened_at AS record_at,false AS immutable FROM subject_visits v
      UNION ALL SELECT v.location_id,v.patient_id,n.updated_at,n.signed_at IS NOT NULL FROM subject_visits v
        JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(v.tenant_id,v.location_id,v.id)
      UNION ALL SELECT v.location_id,v.patient_id,c.created_at,c.signed_at IS NOT NULL FROM subject_visits v
        JOIN clinical.consent_form c ON (c.tenant_id,c.location_id,c.visit_id)=(v.tenant_id,v.location_id,v.id)
      UNION ALL SELECT v.location_id,v.patient_id,v.administered_on::timestamp AT TIME ZONE l.time_zone,v.signed_at IS NOT NULL
        FROM clinical.vaccination v JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(v.tenant_id,v.location_id)
        LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
        WHERE v.tenant_id=$1 AND COALESCE(a.client_id,${vaccinationOwnerAt})=$2
      UNION ALL SELECT r.location_id,r.patient_id,r.created_at,true FROM clinical.prescription r
        JOIN registry.patient p ON (p.tenant_id,p.id)=(r.tenant_id,r.patient_id)
        WHERE r.tenant_id=$1 AND ${ownerAt('p', 'r.created_at')}=$2
      UNION ALL SELECT e.location_id,e.patient_id,e.occurred_on::timestamp AT TIME ZONE l.time_zone,false
        FROM clinical.chart_entry e
        JOIN registry.patient p ON (p.tenant_id,p.id)=(e.tenant_id,e.patient_id)
        JOIN identity.location l ON (l.tenant_id,l.id)=(e.tenant_id,e.location_id)
        LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(e.tenant_id,e.location_id,e.appointment_id)
        WHERE e.tenant_id=$1 AND COALESCE(a.client_id,
          ${ownerAt('p', 'LEAST(e.created_at,e.occurred_on::timestamp AT TIME ZONE l.time_zone)')})=$2
      UNION ALL SELECT f.location_id,f.patient_id,f.created_at,false
        FROM clinical.attachment f
        JOIN registry.patient p ON (p.tenant_id,p.id)=(f.tenant_id,f.patient_id)
        LEFT JOIN clinical.lab_order o ON (o.tenant_id,o.location_id,o.id)=(f.tenant_id,f.location_id,f.lab_order_id)
        LEFT JOIN clinical.visit v ON (v.tenant_id,v.location_id,v.id)=(f.tenant_id,f.location_id,COALESCE(f.visit_id,o.visit_id))
        LEFT JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=
          (f.tenant_id,f.location_id,COALESCE(v.appointment_id,f.appointment_id,o.appointment_id))
        WHERE f.tenant_id=$1 AND COALESCE(a.client_id,${ownerAt('p', 'COALESCE(o.ordered_at,f.created_at)')})=$2
      UNION ALL SELECT o.location_id,o.patient_id,COALESCE(o.resulted_at,o.ordered_at),false FROM subject_lab_orders o
      UNION ALL SELECT r.location_id,r.patient_id,r.observed_at,false FROM subject_lab_orders o
        JOIN clinical.lab_result r ON (r.tenant_id,r.location_id,r.order_id)=(o.tenant_id,o.location_id,o.id)
      UNION ALL SELECT f.location_id,o.patient_id,f.logged_at,false FROM subject_lab_orders o
        JOIN clinical.lab_followup f ON (f.tenant_id,f.location_id,f.order_id)=(o.tenant_id,o.location_id,o.id)
    ), last_visits AS (
      SELECT v.patient_id,max(v.opened_at) AS last_visit FROM clinical.visit v
      WHERE v.tenant_id=$1 AND v.patient_id IN (SELECT patient_id FROM medical)
      GROUP BY v.patient_id
    ), ledger AS (
      SELECT location_id,posted_at AS record_at FROM billing.invoice_account WHERE (tenant_id,client_id)=($1,$2)
      UNION ALL SELECT p.location_id,p.recorded_at FROM billing.payment p
        JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(p.tenant_id,p.location_id,p.invoice_id)
        WHERE (p.tenant_id,COALESCE(p.client_id,i.client_id))=($1,$2)
      UNION ALL SELECT location_id,recorded_at FROM billing.deposit WHERE (tenant_id,client_id)=($1,$2)
      UNION ALL SELECT location_id,recorded_at FROM billing.refund WHERE (tenant_id,client_id)=($1,$2)
      UNION ALL SELECT location_id,recorded_at FROM billing.credit_note WHERE (tenant_id,client_id)=($1,$2)
      UNION ALL SELECT v.location_id,v.recorded_at FROM billing.invoice_void v
        JOIN billing.invoice_account i ON (i.tenant_id,i.location_id,i.id)=(v.tenant_id,v.location_id,v.invoice_id)
        WHERE (i.tenant_id,i.client_id)=($1,$2)
    ), deadlines AS (
      SELECT 'medical_records' AS category,m.immutable,
        GREATEST(m.record_at,l.last_visit)+make_interval(years=>p.medical_record_retention_years) AS deadline
        FROM medical m JOIN compliance.retention_policy p ON (p.tenant_id,p.location_id)=($1,m.location_id)
        LEFT JOIN last_visits l ON l.patient_id=m.patient_id
      UNION ALL SELECT 'controlled_drug_logs',true,
        e.created_at+make_interval(years=>p.controlled_drug_retention_years)
        FROM clinical.controlled_entry e JOIN compliance.retention_policy p USING (tenant_id,location_id)
        JOIN registry.patient patient ON (patient.tenant_id,patient.id)=(e.tenant_id,e.patient_id)
        WHERE e.tenant_id=$1 AND ${ownerAt('patient', 'e.created_at')}=$2
      UNION ALL SELECT 'billing_ledger',true,
        l.record_at+make_interval(years=>p.billing_retention_years)
        FROM ledger l JOIN compliance.retention_policy p ON (p.tenant_id,p.location_id)=($1,l.location_id)
    )
    SELECT category,count(*)::int AS count,max(deadline) FILTER (WHERE deadline>now()) AS retain_until,
      (count(*) FILTER (WHERE immutable))::int AS immutable_count
    FROM deadlines WHERE immutable OR deadline>now() GROUP BY category ORDER BY category`, [scope[0], clientId]);
  return rows;
}

export async function anonymizeSubject(db: PoolClient, clientId: string) {
  const args = [scope[0], clientId];
  found((await db.query(`UPDATE registry.client SET name='Redacted Client',email='',phone='',
    additional_emails='{}',additional_phones='{}',addresses='{}',preferred_contact='none',
    reminder_email=false,reminder_sms=false,reminder_email_changed_at=now(),reminder_sms_changed_at=now(),
    appointment_contact='any',marketing_consent=false,marketing_email=false,marketing_sms=false,
    marketing_email_changed_at=now(),marketing_sms_changed_at=now(),marketing_consent_source=NULL,
    notes='',alerts='',referral_source='',referring_clinic='',referring_vet='',tags='{}',
    tax_exempt_reason=NULL,version=version+1 WHERE (tenant_id,id)=($1,$2) RETURNING id`, args)).rows[0], 'Client');
  const { rows: patients } = await db.query<{ id: string }>(`SELECT p.id FROM registry.patient p WHERE p.tenant_id=$1
    AND (p.client_id=$2 OR EXISTS (SELECT 1 FROM clinical.record_share s WHERE (s.tenant_id,s.patient_id)=(p.tenant_id,p.id)
      AND ${ownerAt('p', 's.created_at')}=$2))
    ORDER BY p.id FOR UPDATE OF p`, args);
  await db.query(`UPDATE clinical.record_share s SET recipient_name='Anonymized',recipient_email='',message='',
    revoked_at=COALESCE(s.revoked_at,now()) FROM registry.patient p
    WHERE (s.tenant_id,s.patient_id)=(p.tenant_id,p.id) AND s.tenant_id=$1 AND p.id=ANY($3::uuid[])
      AND (p.client_id=$2 OR ${ownerAt('p', 's.created_at')}=$2)`, [...args, patients.map(patient => patient.id)]);
  for (const sql of [
    'DELETE FROM portal.magic_link WHERE (tenant_id,client_id)=($1,$2)',
    `UPDATE portal.session SET revoked_at=now() WHERE (tenant_id,client_id)=($1,$2) AND revoked_at IS NULL`,
    `UPDATE portal.message SET sender_name='Anonymized client'
      WHERE (tenant_id,client_id)=($1,$2) AND sender_type='client'`,
    `UPDATE clinical.attachment SET uploaded_by_name='Anonymized client'
      WHERE (tenant_id,portal_client_id)=($1,$2)`,
    'DELETE FROM portal.session WHERE (tenant_id,client_id)=($1,$2)',
    'DELETE FROM registry.household_member WHERE (tenant_id,client_id)=($1,$2)',
    `UPDATE portal.appointment_request SET reason='Redacted',notes='',review_notes='',
      status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END WHERE (tenant_id,client_id)=($1,$2)`,
    `UPDATE clinical.prescription_refill_request SET requested_by_name='Redacted',requested_by_email=''
      WHERE (tenant_id,client_id)=($1,$2)`,
    `UPDATE clinical.patient_communications SET contact_value=NULL,delivery_error=NULL
      WHERE (tenant_id,client_id)=($1,$2)`,
    `UPDATE clinical.intake_form_requests SET sent_to=NULL,submitted_by_name=NULL,
      responses=responses - ARRAY['submitted_by_name','name','phone','email','address','emergency_contact'],
      summary=CASE WHEN form_type='new_client' THEN 'Reason for this visit: ' || NULLIF(responses->>'visit_reason','')
        ELSE summary END,
      status=CASE WHEN status='sent' THEN 'revoked' ELSE status END WHERE (tenant_id,client_id)=($1,$2)`,
    `UPDATE clinical.visit_surveys SET sent_to=NULL,comment=NULL,
      status=CASE WHEN status='sent' THEN 'revoked' ELSE status END WHERE (tenant_id,client_id)=($1,$2)`,
    `UPDATE clinical.marketing_campaign_recipients SET contact_value=NULL,delivery_error=NULL,
      unsubscribe_current_revision=NULL WHERE tenant_id=$1 AND $2 IN (client_id,audience_client_id)`,
    `UPDATE compliance.privacy_request SET requester_name='',requester_email='',notes='',updated_at=now()
      WHERE (tenant_id,client_id)=($1,$2)`,
  ]) await db.query(sql, args);
}
