# Reports

Open **Overview** for today's clinic-local dashboard cards. Open **Reports** in the sidebar to see the corresponding **Daily overview** report or another tab. The sidebar, tabs, metrics and export actions depend on your [permissions](Roles-and-Permissions#reporting-permissions).

| Tab | What it shows |
| --- | --- |
| **Daily overview** | Today's appointments (excluding cancellations and no-shows), no-shows, ready-for-checkout and checked-out counts, plus a live count of unique patients on site, including checked-in boarders. Revenue is posted invoices net of credits, excluding sales tax and voids. Overdue staff tasks are open tasks past their clinic-local due date. |
| **Financial** | Revenue by day, category and provider; average transaction value (original non-void invoice totals including tax); discounts; payments, deposits and refunds by method; and current accounts receivable aging. Invoice credits appear separately in the category breakdown. |
| **Operations** | Appointment outcomes, average booking lead time, no-show rate for appointments with a known outcome, provider utilization, new versus returning client households, and living patients seen in the preceding 18 months through the earlier of today and the range end. Utilization includes primary and assisting technician bookings within shifts and on-call blocks, excluding breaks, time off, cancellations and no-shows. |
| **Clinical & compliance** | Live vaccine compliance and controlled-drug activity, confirmations and cancellations after a sent reminder (counted once per appointment booking across channels), and current visits open for more than 24 hours without a signed note. |

For the date-filtered tabs, pick **From** and **Through**, then select **Apply dates**. Both dates are included, in clinic time; a range can cover up to 366 days. Accounts receivable aging, open controlled-drug discrepancies, and the unsigned-record list show current state regardless of the selected dates. Use [Accounts Receivable](Accounts-Receivable) for client-level balances, statements and collections, or [Stock report](Inventory#stock-report) for inventory valuation and movement.

## Clinical and compliance metrics

- **Vaccine compliance:** Counts the latest recorded vaccination per living patient and antigen (or vaccine name if no antigen is recorded), through the earlier of **Through** or today. A due date on or after that cutoff counts as **Up to date**; an earlier one counts as **Overdue**. **No due date** is counted separately and excluded from the rate. The rate is up-to-date records divided by records with a due date; it is unavailable when none have one.
- **Controlled-drug totals** and **Controlled-drug quantities:** Count receipts by receipt date and witnessed dispensing and waste by witness date. The quantity table groups totals and movement counts by activity, drug and inventory unit. Pending and cancelled movements are excluded; administrations are not tracked separately. **Open discrepancies** counts bottles for which the latest witnessed physical count differed from the recorded balance at that count, regardless of the report dates.

These are operational metrics, not a regulatory filing. For the separate per-bottle inspection CSV, see [Prescriptions and controlled drugs](Prescriptions-and-Controlled-Drugs#record-controlled-drug-activity).

## Clinical alert overrides

In **Reports → Clinical & compliance**, open **Clinical alert overrides**. The panel shows all-time location totals for alerts shown, blocked, fixed, and overridden, plus up to 50 recent overrides with the patient, staff member, and reason. The report's date filters do not change these totals. Preview alerts do not enter the override-rate denominator: it counts interruptive warnings shown at submission. The report flags rules with an override rate **above 90%** for review; it does not change rules automatically.

Authorized staff can choose **Retune**, **Retire**, or **Reactivate** on a non-hard-stop rule and must provide a tuning note. Retuning can change a rule between an interruptive warning and passive information. Changes are location-specific and audited; hard stops are protected. See [Roles and permissions](Roles-and-Permissions#clinical-actions-and-alerts).

## Download a CSV

Open a report you can access, apply dates if applicable, then select **Export CSV**. The file includes the report's metrics, units and date range. The Clinical & compliance download can contain patient names and visit details; handle it as clinical data.

## Download an accounting CSV

On **Reports → Financial**, apply an inclusive date range, then select **Export QuickBooks CSV** or **Export Xero CSV**. Both actions require financial report and export permissions. These are on-demand files, not a live sync or a scheduled report attachment.

Both files include invoice lines, credit notes, and void reversals. Invoices stay in their posted period; reversals are dated when the invoice was voided. The QuickBooks Online CSV also includes payments, deposits and refunds. Use `TransactionType` to separate invoice rows from other activity before importing; don't post payments or reversals as sales. Map QuickBooks items and fill Xero's blank account codes and tax types for your organization, then review and reconcile the import. Line rates already reflect discounts before tax; don't apply the QuickBooks discount column a second time.

## Schedule a daily email

1. On the report, open **Schedule daily email**. You can have one schedule per report, sent to your own staff email address.
2. Set **Send time** in the displayed clinic time zone and select **Schedule email**. The panel shows the next date and, after an attempt, its status.
3. To change the time, select **Update schedule**. To stop receiving the report, choose **Remove schedule**.

The Daily overview email captures today's snapshot at send time. The other emails cover the previous clinic day rather than your current screen filter, with the same current-state exceptions noted above. The clinical attachment includes aggregate counts but omits patient-level unsigned-record rows.

The worker checks that the recipient is still active and has both report and export access before each send. A schedule requires a running reminder worker configured for SMTP; see [Development](Development#local-report-email). A **sent** status means SMTP accepted the message, not that it reached the inbox.

## Screenshots

[PR #17](https://github.com/openvetclinic/openvetclinic/pull/17) shows the original daily and date-filtered reports, a CSV download, the email schedule form and local Mailpit delivery, all using fictional clinic data. These screenshots predate the overdue-task count.
