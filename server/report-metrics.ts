import type { PoolClient } from 'pg';
import type { Report, ReportColumn, ReportRow, ReportSection, ReportValue } from '../shared/reporting.js';

type ReportContext = Pick<Report, 'from' | 'to' | 'today' | 'time_zone'>;
const metricColumn = { key: 'metric', label: 'Metric' };
const valueColumn = { key: 'value', label: 'Value' };
const money = (key: string, label: string): ReportColumn => ({ key, label, format: 'money' });
const percent = (key: string, label: string): ReportColumn => ({ key, label, format: 'percent' });
const metric = (name: string, value: ReportValue): ReportRow => ({ metric: name, value });
const metrics = (title: string, rows: ReportRow[], description?: string): ReportSection =>
  ({ title, description, columns: [metricColumn, valueColumn], rows });

const invoiceRevenue = `(i.total_minor - COALESCE((SELECT sum(l.tax_minor)
  FROM billing.invoice_line l WHERE (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)),0)
  - i.credit_note_minor + i.credit_tax_minor)`;

export async function dailyMetrics(db: PoolClient, scope: string[], ctx: ReportContext,
  access: { appointments: boolean; revenue: boolean; tasks: boolean }): Promise<ReportSection[]> {
  const sections: ReportSection[] = [];
  if (access.appointments) {
    const { rows: [counts] } = await db.query(`
      SELECT count(*) FILTER (WHERE status NOT IN ('cancelled','no_show'))::int AS appointments,
        count(*) FILTER (WHERE status='no_show')::int AS no_shows,
        count(*) FILTER (WHERE status='ready_for_checkout')::int AS ready_for_checkout,
        count(*) FILTER (WHERE status='checked_out')::int AS checked_out,
        (SELECT count(*)::int FROM (
          SELECT patient_id FROM scheduling.appointment WHERE (tenant_id,location_id)=($1,$2)
            AND status IN ('checked_in','in_room','with_doctor','ready_for_checkout')
          UNION SELECT patient_id FROM boarding.reservation WHERE (tenant_id,location_id)=($1,$2) AND status='checked_in'
        ) on_site) AS patients_on_site
      FROM scheduling.appointment WHERE (tenant_id,location_id)=($1,$2)
        AND starts_at >= $3::date::timestamp AT TIME ZONE $4
        AND starts_at < ($3::date + 1)::timestamp AT TIME ZONE $4`, [...scope, ctx.from, ctx.time_zone]);
    sections.push(metrics('Appointments & patients', [
      metric('Appointments', counts.appointments), metric('No-shows', counts.no_shows),
      ...(ctx.from === ctx.today ? [metric('Patients on site', counts.patients_on_site)] : []),
      metric('Ready for checkout', counts.ready_for_checkout), metric('Checked out', counts.checked_out),
    ], 'Appointments exclude cancellations and no-shows. Patients on site is a live count, including boarding.'));
  }
  if (access.revenue) {
    const { rows } = await db.query(`SELECT 'Revenue' AS metric, COALESCE(sum(${invoiceRevenue}),0)::text AS value
      FROM billing.invoice_account i WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.voided_at IS NULL
        AND i.posted_at >= $3::date::timestamp AT TIME ZONE $4
        AND i.posted_at < ($3::date + 1)::timestamp AT TIME ZONE $4`, [...scope, ctx.from, ctx.time_zone]);
    sections.push({ title: 'Revenue', description: 'Posted invoices net of credits, excluding tax and voids.',
      columns: [metricColumn, money('value', 'Revenue')], rows });
  }
  if (access.tasks && ctx.from === ctx.today) {
    const { rows: [{ count }] } = await db.query(`SELECT count(*)::int FROM clinical.staff_task
      WHERE (tenant_id,location_id)=($1,$2) AND completed_at IS NULL AND due_on < $3::date`, [...scope, ctx.today]);
    sections.push(metrics('Work queue', [metric('Overdue tasks', count)], 'Current open tasks past their clinic-local due date.'));
  }
  return sections;
}

export async function financialMetrics(db: PoolClient, scope: string[], ctx: ReportContext): Promise<ReportSection[]> {
  const args = [...scope, ctx.from, ctx.to, ctx.time_zone];
  const { rows: [sales] } = await db.query(`
    WITH invoices AS (
      SELECT i.*, ${invoiceRevenue} AS revenue,
        (i.posted_at AT TIME ZONE $5)::date AS business_date, a.provider_id
      FROM billing.invoice_account i JOIN scheduling.appointment a
        ON (a.tenant_id,a.location_id,a.id)=(i.tenant_id,i.location_id,i.appointment_id)
      WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.voided_at IS NULL
        AND i.posted_at >= $3::date::timestamp AT TIME ZONE $5
        AND i.posted_at < ($4::date + 1)::timestamp AT TIME ZONE $5
    ), sales_lines AS (
      SELECT COALESCE(l.report_category, c.category,
          CASE WHEN l.charge_id IS NULL THEN 'Custom / legacy' ELSE 'Uncategorized' END) AS label,
        l.amount_minor - l.tax_minor AS revenue, l.discount_minor AS discount
      FROM invoices i JOIN billing.invoice_line l
        ON (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)
      LEFT JOIN billing.charge ch ON (ch.tenant_id,ch.location_id,ch.id)=(l.tenant_id,l.location_id,l.charge_id)
      LEFT JOIN billing.catalog_item c ON (c.tenant_id,c.location_id,c.id)=(ch.tenant_id,ch.location_id,ch.item_id)
      UNION ALL
      SELECT 'Invoice credits (unallocated)', -sum(credit_note_minor-credit_tax_minor), 0 FROM invoices
      HAVING sum(credit_note_minor-credit_tax_minor) > 0
    ), period AS (
      SELECT business_date::text AS label, sum(revenue)::text AS revenue
      FROM invoices GROUP BY business_date ORDER BY business_date
    ), categories AS (
      SELECT label, sum(revenue)::text AS revenue, sum(discount)::text AS discount
      FROM sales_lines GROUP BY label ORDER BY label
    ), production_lines AS (
      SELECT i.tenant_id,i.location_id,COALESCE(l.provider_id,i.provider_id) AS provider_id,
        i.revenue AS invoice_net, COALESCE(l.amount_minor-l.tax_minor,0)::numeric AS line_net,
        sum(COALESCE(l.amount_minor-l.tax_minor,0)) OVER (PARTITION BY i.id) AS subtotal,
        sum(COALESCE(l.amount_minor-l.tax_minor,0)) OVER (PARTITION BY i.id ORDER BY l.position) AS running,
        row_number() OVER (PARTITION BY i.id ORDER BY l.position) AS position
      FROM invoices i LEFT JOIN billing.invoice_line l
        ON (l.tenant_id,l.location_id,l.invoice_id)=(i.tenant_id,i.location_id,i.id)
    ), providers AS (
      SELECT COALESCE(s.name,'Unassigned') AS label, sum(CASE
        WHEN l.subtotal<>0 THEN round(l.invoice_net*l.running/l.subtotal)-round(l.invoice_net*(l.running-l.line_net)/l.subtotal)
        WHEN l.position=1 THEN l.invoice_net ELSE 0 END)::text AS revenue
      FROM production_lines l LEFT JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(l.tenant_id,l.location_id,l.provider_id)
      GROUP BY s.id,s.name ORDER BY s.name,s.id
    )
    SELECT COALESCE(sum(revenue),0)::text AS revenue, count(*)::int AS invoice_count,
      round(avg(total_minor))::text AS average,
      COALESCE((SELECT sum(discount) FROM sales_lines),0)::text AS discount,
      COALESCE((SELECT json_agg(period) FROM period),'[]') AS period,
      COALESCE((SELECT json_agg(categories) FROM categories),'[]') AS categories,
      COALESCE((SELECT json_agg(providers) FROM providers),'[]') AS providers
    FROM invoices`, args);
  const { rows: aging } = await db.query(`
    WITH outstanding AS (
      SELECT i.balance_due_minor, CASE
        WHEN $3::date - (i.posted_at AT TIME ZONE $4)::date <= 30 THEN 1
        WHEN $3::date - (i.posted_at AT TIME ZONE $4)::date <= 60 THEN 2
        WHEN $3::date - (i.posted_at AT TIME ZONE $4)::date <= 90 THEN 3
        ELSE 4 END AS bucket
      FROM billing.invoice_account i WHERE (i.tenant_id,i.location_id)=($1,$2) AND i.balance_due_minor > 0
    )
    SELECT b.label, count(o.bucket)::int AS invoices, COALESCE(sum(o.balance_due_minor),0)::text AS balance
    FROM (VALUES (1,'0–30 days'),(2,'31–60 days'),(3,'61–90 days'),(4,'91+ days')) b(bucket,label)
    LEFT JOIN outstanding o USING (bucket) GROUP BY b.bucket,b.label ORDER BY b.bucket`, [...scope, ctx.today, ctx.time_zone]);
  const { rows: payments } = await db.query(`
    WITH movements AS (
      SELECT method, recorded_at, amount_minor AS payment, 0 AS deposit, 0 AS refund
      FROM billing.payment WHERE (tenant_id,location_id)=($1,$2)
      UNION ALL SELECT method, recorded_at, 0, amount_minor, 0
      FROM billing.deposit WHERE (tenant_id,location_id)=($1,$2)
      UNION ALL SELECT method, recorded_at, 0, 0, amount_minor
      FROM billing.refund WHERE (tenant_id,location_id)=($1,$2)
    )
    SELECT method, sum(payment)::text AS payments, sum(deposit)::text AS deposits, sum(refund)::text AS refunds,
      sum(payment+deposit-refund)::text AS net
    FROM movements WHERE recorded_at >= $3::date::timestamp AT TIME ZONE $5
      AND recorded_at < ($4::date + 1)::timestamp AT TIME ZONE $5
    GROUP BY method ORDER BY method`, args);
  return [
    { title: 'Sales summary', description: 'Revenue is net of recorded invoice credits and excludes sales tax and voids. Average uses original non-void invoice totals including tax.',
      columns: [{ key: 'invoice_count', label: 'Invoices' }, money('revenue', 'Net revenue'),
        money('average', 'Average transaction value'), money('discount', 'Discounts given')],
      rows: [{ invoice_count: sales.invoice_count, revenue: sales.revenue, average: sales.average, discount: sales.discount }] },
    { title: 'Revenue by day', columns: [{ key: 'label', label: 'Day', format: 'date' }, money('revenue', 'Net revenue')], rows: sales.period },
    { title: 'Revenue by category', columns: [{ key: 'label', label: 'Category' }, money('revenue', 'Net revenue'),
      money('discount', 'Discounts given')], rows: sales.categories },
    { title: 'Revenue by provider', description: 'Based on invoice line providers. Invoice credits are allocated in proportion to pre-tax line amounts.',
      columns: [{ key: 'label', label: 'Provider' }, money('revenue', 'Net revenue')], rows: sales.providers },
    { title: 'Payments by method', description: 'Ledger activity recorded in the period. Account credit is internal and not new cash.',
      columns: [{ key: 'method', label: 'Method' }, money('payments', 'Payments'), money('deposits', 'Deposits'),
        money('refunds', 'Refunds'), money('net', 'Net movements')],
      rows: payments.map(row => ({ ...row, method: row.method.replaceAll('_', ' ') })) },
    { title: 'Accounts receivable aging', description: 'Current open balances, aged from the original invoice date regardless of the selected reporting period.',
      columns: [{ key: 'label', label: 'Age' }, { key: 'invoices', label: 'Open invoices' }, money('balance', 'Balance due')], rows: aging },
  ];
}

export async function operationalMetrics(db: PoolClient, scope: string[], ctx: ReportContext): Promise<ReportSection[]> {
  const args = [...scope, ctx.from, ctx.to, ctx.time_zone];
  const { rows: providers } = await db.query(`
    WITH shift_ranges AS (
      SELECT s.staff_id, tstzrange((s.shift_date+s.start_time) AT TIME ZONE $5,
        (s.shift_date+s.end_time) AT TIME ZONE $5) AS hours, s.kind
      FROM scheduling.staff_shift s WHERE (s.tenant_id,s.location_id)=($1,$2)
        AND s.shift_date BETWEEN $3 AND $4
        AND (s.shift_date+s.end_time) AT TIME ZONE $5 > (s.shift_date+s.start_time) AT TIME ZONE $5
    ), availability AS (
      SELECT staff_id, COALESCE(range_agg(hours) FILTER (WHERE kind IN ('shift','on_call')),'{}'::tstzmultirange)
        - COALESCE(range_agg(hours) FILTER (WHERE kind IN ('break','time_off')),'{}'::tstzmultirange) AS hours
      FROM shift_ranges GROUP BY staff_id
    ), booked AS (
      SELECT assigned.staff_id, range_agg(tstzrange(a.starts_at,a.ends_at)) AS hours
      FROM scheduling.appointment a
      CROSS JOIN LATERAL (VALUES (a.provider_id),(a.technician_id)) assigned(staff_id)
      WHERE (a.tenant_id,a.location_id)=($1,$2) AND assigned.staff_id IS NOT NULL
        AND a.status NOT IN ('no_show','cancelled')
        AND a.starts_at < ($4::date + 1)::timestamp AT TIME ZONE $5
        AND a.ends_at > $3::date::timestamp AT TIME ZONE $5 GROUP BY assigned.staff_id
    ), provider_minutes AS (
      SELECT s.id, s.name AS provider,
        (SELECT sum(EXTRACT(EPOCH FROM upper(r)-lower(r))/60) FROM unnest(v.hours) r) AS available,
        (SELECT sum(EXTRACT(EPOCH FROM upper(r)-lower(r))/60) FROM unnest(v.hours * b.hours) r) AS used
      FROM identity.staff s LEFT JOIN availability v ON s.id=v.staff_id LEFT JOIN booked b ON s.id=b.staff_id
      WHERE (s.tenant_id,s.location_id)=($1,$2) AND (b.staff_id IS NOT NULL OR
        (v.staff_id IS NOT NULL AND s.role IN ('veterinarian','technician')))
    )
    SELECT provider, round(COALESCE(available,0),1)::float AS available,
      round(COALESCE(used,0),1)::float AS booked,
      round(100*COALESCE(used,0)/NULLIF(available,0),1)::float AS utilization
    FROM provider_minutes ORDER BY provider,id`, args);
  const { rows: [appointments] } = await db.query(`
    SELECT count(*) FILTER (WHERE a.status='no_show')::int AS no_shows,
      count(*) FILTER (WHERE a.status IN ('checked_in','in_room','with_doctor','ready_for_checkout','checked_out','no_show'))::int AS outcomes,
      round(avg(EXTRACT(EPOCH FROM a.starts_at-t.occurred_at)/3600)
        FILTER (WHERE a.status <> 'cancelled' AND t.occurred_at <= a.starts_at),1)::float AS lead_hours
    FROM scheduling.appointment a LEFT JOIN scheduling.transition t
      ON (t.tenant_id,t.location_id,t.appointment_id,t.version)=(a.tenant_id,a.location_id,a.id,1)
      AND t.status='booked'
    WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.starts_at >= $3::date::timestamp AT TIME ZONE $5
      AND a.starts_at < ($4::date + 1)::timestamp AT TIME ZONE $5`, args);
  const { rows: [patients] } = await db.query(`
    WITH boundary AS (
      SELECT $3::date::timestamp AT TIME ZONE $5 AS starts_at,
        ($4::date + 1)::timestamp AT TIME ZONE $5 AS ends_at, LEAST($4::date,$6::date) AS active_day
    ), visits AS (
      SELECT a.client_id,v.patient_id,v.opened_at
      FROM clinical.visit v JOIN scheduling.appointment a
        ON (a.tenant_id,a.location_id,a.id)=(v.tenant_id,v.location_id,v.appointment_id)
      WHERE (v.tenant_id,v.location_id)=($1,$2)
    ), clients AS (
      SELECT client_id, min(opened_at) AS first_visit
      FROM visits,boundary WHERE opened_at < ends_at GROUP BY client_id HAVING max(opened_at) >= min(starts_at)
    )
    SELECT count(*) FILTER (WHERE first_visit >= starts_at)::int AS new_clients,
      count(*) FILTER (WHERE first_visit < starts_at)::int AS returning_clients,
      (SELECT count(DISTINCT v.patient_id)::int FROM visits v JOIN registry.patient p
        ON (p.tenant_id,p.id)=($1,v.patient_id) WHERE NOT p.deceased
        AND v.opened_at >= (b.active_day - interval '18 months') AT TIME ZONE $5
        AND v.opened_at < (b.active_day + 1)::timestamp AT TIME ZONE $5) AS active_patients
    FROM boundary b LEFT JOIN clients ON true GROUP BY b.starts_at,b.active_day`, [...args, ctx.today]);
  return [
    { title: 'Appointment outcomes', description: 'Lead time is from initial booking to the scheduled start. No-show rate uses appointments with a known outcome (arrived or marked no-show).',
      columns: [{ key: 'lead_hours', label: 'Average booking lead time (hours)', format: 'decimal' },
        { key: 'no_shows', label: 'No-shows' }, { key: 'outcomes', label: 'Known outcomes' }, percent('rate', 'No-show rate')],
      rows: [{ ...appointments, rate: appointments.outcomes ? 100 * appointments.no_shows / appointments.outcomes : null }] },
    { title: 'Provider utilization', description: 'Minutes booked as primary provider or assisting technician within shifts and on-call blocks, excluding breaks, time off, cancellations and no-shows.',
      columns: [{ key: 'provider', label: 'Provider' }, { key: 'available', label: 'Available minutes', format: 'decimal' },
        { key: 'booked', label: 'Booked minutes', format: 'decimal' }, percent('utilization', 'Utilization')], rows: providers },
    { title: 'Clients & patients', description: 'New and returning clients are distinct households with a visit opened in the period. Active patients are living patients seen in the preceding 18 months, through the earlier of today and the period end.',
      columns: [{ key: 'new_clients', label: 'New clients' }, { key: 'returning_clients', label: 'Returning clients' },
        { key: 'active_patients', label: 'Active patients' }], rows: [patients] },
  ];
}

async function vaccineCompliance(db: PoolClient, scope: string[], asOf: string): Promise<ReportSection> {
  const { rows: [counts] } = await db.query<{ up_to_date: number; overdue: number; unknown: number }>(`
    WITH history AS (
      SELECT v.*,lower(COALESCE(NULLIF(btrim(v.antigen),''),btrim(v.vaccine_name))) AS vaccine
      FROM clinical.vaccination v JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
      WHERE (v.tenant_id,v.location_id)=($1,$2) AND NOT p.deceased AND v.administered_on<=$3::date
    ), latest AS (
      SELECT DISTINCT ON (patient_id,vaccine) due_on FROM history
      ORDER BY patient_id,vaccine,administered_on DESC,created_at DESC,id DESC
    )
    SELECT count(*) FILTER (WHERE due_on>=$3::date)::int AS up_to_date,
      count(*) FILTER (WHERE due_on<$3::date)::int AS overdue,
      count(*) FILTER (WHERE due_on IS NULL)::int AS unknown FROM latest`, [...scope, asOf]);
  const eligible = counts.up_to_date + counts.overdue;
  return {
    title: 'Vaccine compliance',
    description: 'Through ' + asOf + ': latest recorded dose per living patient and antigen (or vaccine name). Records without a due date are excluded from the compliance rate.',
    columns: [{ key: 'up_to_date', label: 'Up to date' }, { key: 'overdue', label: 'Overdue' },
      { key: 'unknown', label: 'No due date' }, percent('rate', 'Compliance rate')],
    rows: [{ ...counts, rate: eligible ? 100 * counts.up_to_date / eligible : null }],
  };
}

async function controlledDrugTotals(db: PoolClient, scope: string[], ctx: ReportContext): Promise<ReportSection[]> {
  const { rows } = await db.query<{ kind: string; label: string; unit: string; movements: number; quantity: string }>(`
    WITH movement AS (
      SELECT 'Received' AS kind,drug AS label,unit,opening_quantity AS quantity FROM clinical.controlled_bottle
      WHERE (tenant_id,location_id)=($1,$2) AND received_on BETWEEN $3::date AND $4::date
      UNION ALL
      SELECT CASE e.kind WHEN 'dispense' THEN 'Dispensed' ELSE 'Wasted' END,b.drug,b.unit,e.amount
      FROM clinical.controlled_entry e JOIN clinical.controlled_bottle b
        ON (b.tenant_id,b.location_id,b.id)=(e.tenant_id,e.location_id,e.bottle_id)
      WHERE (e.tenant_id,e.location_id)=($1,$2) AND e.kind IN ('dispense','waste') AND e.witnessed_at IS NOT NULL
        AND COALESCE(e.witnessed_at,e.created_at) >= $3::date::timestamp AT TIME ZONE $5
        AND COALESCE(e.witnessed_at,e.created_at) < ($4::date + 1)::timestamp AT TIME ZONE $5
    )
    SELECT kind,label,unit,count(*)::int AS movements,sum(quantity)::text AS quantity FROM movement
    GROUP BY kind,label,unit ORDER BY kind,label,unit`, [...scope, ctx.from, ctx.to, ctx.time_zone]);
  const { rows: [{ discrepancies }] } = await db.query<{ discrepancies: number }>(`
    WITH physical AS (
      SELECT DISTINCT ON (bottle_id) amount,balance_before
      FROM clinical.controlled_entry WHERE (tenant_id,location_id)=($1,$2) AND witnessed_at IS NOT NULL AND kind='count'
      ORDER BY bottle_id,witnessed_at DESC,id DESC
    ) SELECT count(*)::int AS discrepancies FROM physical WHERE amount<>balance_before`, scope);
  return [
    metrics('Controlled-drug totals', [
      ...['Received', 'Dispensed', 'Wasted'].map(kind => metric(kind, rows.reduce((sum, row) => sum + (row.kind === kind ? row.movements : 0), 0))),
      metric('Open discrepancies', discrepancies),
    ], 'Receipts by receipt date and dispensing and waste by witness date in the selected period. The register does not track administrations separately. Open discrepancies reflect the latest witnessed count per bottle, regardless of the period.'),
    { title: 'Controlled-drug quantities', description: 'Quantities are grouped by drug, activity and inventory unit.',
      columns: [{ key: 'kind', label: 'Activity' }, { key: 'label', label: 'Drug' }, { key: 'unit', label: 'Unit' },
        { key: 'movements', label: 'Movements' }, { key: 'quantity', label: 'Quantity' }], rows },
  ];
}

export async function clinicalMetrics(db: PoolClient, scope: string[], ctx: ReportContext): Promise<ReportSection[]> {
  const { rows: [response] } = await db.query(`
    WITH sent AS (
      SELECT r.appointment_id,r.message_revision,r.appointment_start,
        min(r.booking_version) AS booking_version,min(r.sent_at) AS sent_at
      FROM scheduling.reminder r WHERE (r.tenant_id,r.location_id)=($1,$2)
        AND r.kind='reminder' AND r.status IN ('sent','delivered')
      GROUP BY r.appointment_id,r.message_revision,r.appointment_start
    )
    SELECT count(*)::int AS sent, count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM reporting.reminder_response r
      WHERE (r.tenant_id,r.location_id,r.appointment_id,r.message_revision)=($1,$2,s.appointment_id,s.message_revision)
        AND r.responded_at BETWEEN s.sent_at AND s.appointment_start
    ) OR EXISTS (
      SELECT 1 FROM scheduling.transition t
      WHERE (t.tenant_id,t.location_id,t.appointment_id)=($1,$2,s.appointment_id)
        AND t.version > s.booking_version
        AND t.actor_id IS NULL AND t.status IN ('confirmed','cancelled')
        AND t.occurred_at BETWEEN s.sent_at AND s.appointment_start
        AND NOT EXISTS (
          SELECT 1 FROM scheduling.reminder later
          WHERE (later.tenant_id,later.location_id,later.appointment_id)=($1,$2,s.appointment_id)
            AND later.message_revision > s.message_revision AND later.booking_version < t.version
        )
    ))::int AS responses
    FROM sent s WHERE s.sent_at >= $3::date::timestamp AT TIME ZONE $5
      AND s.sent_at < ($4::date + 1)::timestamp AT TIME ZONE $5`, [...scope, ctx.from, ctx.to, ctx.time_zone]);
  const { rows: unsigned } = await db.query(`
    SELECT p.name AS patient,(v.opened_at AT TIME ZONE $3)::date::text AS opened,
      floor(EXTRACT(EPOCH FROM now()-v.opened_at)/3600)::int AS hours, v.appointment_id
    FROM clinical.visit v JOIN registry.patient p ON (p.tenant_id,p.id)=(v.tenant_id,v.patient_id)
    LEFT JOIN clinical.note n ON (n.tenant_id,n.location_id,n.visit_id)=(v.tenant_id,v.location_id,v.id)
    WHERE (v.tenant_id,v.location_id)=($1,$2) AND n.signed_at IS NULL
      AND v.opened_at < now() - interval '24 hours'
    ORDER BY v.opened_at,v.id`, [...scope, ctx.time_zone]);
  const vaccines = await vaccineCompliance(db, scope, ctx.to < ctx.today ? ctx.to : ctx.today);
  const controlled = await controlledDrugTotals(db, scope, ctx);
  return [
    { title: 'Reminder response', description: 'Client confirmations or cancellations after a sent reminder, counted once per appointment booking across channels.',
      columns: [{ key: 'sent', label: 'Reminded bookings' }, { key: 'responses', label: 'Client responses' }, percent('rate', 'Response rate')],
      rows: [{ ...response, rate: response.sent ? 100 * response.responses / response.sent : null }] },
    vaccines, ...controlled,
    metrics('Compliance summary', [metric('Records unsigned > 24h', unsigned.length)]),
    { title: 'Records unsigned > 24h', description: 'Current visits opened more than 24 hours ago without a signed note.',
      columns: [{ key: 'patient', label: 'Patient' }, { key: 'opened', label: 'Visit opened', format: 'date' },
        { key: 'hours', label: 'Hours open' }, { key: 'appointment_id', label: 'Appointment ID' }],
      rows: unsigned, email: false },
  ];
}
