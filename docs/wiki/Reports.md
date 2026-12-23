# Reports

Open **Overview** for today's clinic-local dashboard cards. Open **Reports** in the sidebar to see the corresponding **Daily overview** report or another tab. The sidebar, tabs, metrics and export actions depend on your [permissions](Roles-and-Permissions#reporting-permissions).

| Tab | What it shows |
| --- | --- |
| **Daily overview** | Today's appointments (excluding cancellations and no-shows), no-shows, ready-for-checkout and checked-out counts, plus a live count of unique patients on site, including checked-in boarders. Revenue is posted invoices net of credits, excluding sales tax and voids. Overdue staff tasks are open tasks past their clinic-local due date. |
| **Financial** | Revenue by day, category and provider; average transaction value (original non-void invoice totals including tax); discounts; payments, deposits and refunds by method; and current accounts receivable aging. Invoice credits appear separately in the category breakdown. |
| **Operations** | Appointment outcomes, average booking lead time, no-show rate for appointments with a known outcome, provider utilization, new versus returning client households, and living patients seen in the preceding 18 months through the earlier of today and the range end. Utilization includes primary and assisting technician bookings within shifts and on-call blocks, excluding breaks, time off, cancellations and no-shows. |
| **Clinical & compliance** | Confirmations and cancellations after a sent reminder, counted once per appointment booking across channels, and current visits open for more than 24 hours without a signed note. |

Vaccine compliance uses the latest recorded dose per living patient and vaccine through the selected end date (or today, if earlier). Doses without a due date are excluded from the rate. Controlled-drug totals count receipts by receipt date and dispensing and waste by witness date; open discrepancies reflect the latest witnessed count. For the non-daily tabs, pick **From** and **Through**, then select **Apply dates**. Both dates are included, in clinic time; a range can cover up to 366 days. Accounts receivable aging and the unsigned-record list show current state regardless of the selected dates. For stock reports, see [Inventory](Inventory#stock-report).

## Download a CSV

Open a report you can access, apply dates if applicable, then select **Export CSV**. The file includes the report's metrics, units and date range. The Clinical & compliance download can contain patient names and visit details; handle it as clinical data.

## Schedule a daily email

1. On the report, open **Schedule daily email**. You can have one schedule per report, sent to your own staff email address.
2. Set **Send time** in the displayed clinic time zone and select **Schedule email**. The panel shows the next date and, after an attempt, its status.
3. To change the time, select **Update schedule**. To stop receiving the report, choose **Remove schedule**.

The Daily overview email captures today's snapshot at send time. The other emails cover the previous clinic day rather than your current screen filter, with the same current-state exceptions noted above. The clinical attachment includes aggregate counts but omits patient-level unsigned-record rows.

The worker checks that the recipient is still active and has both report and export access before each send. A schedule requires a running reminder worker configured for SMTP; see [Development](Development#local-report-email). A **sent** status means SMTP accepted the message, not that it reached the inbox.

## Screenshots

[PR #17](https://github.com/mageru/openvetclinic/pull/17) shows the original daily and date-filtered reports, a CSV download, the email schedule form and local Mailpit delivery, all using fictional clinic data. These screenshots predate the overdue-task count.
