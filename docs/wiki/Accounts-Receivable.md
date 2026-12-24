# Accounts Receivable

Open **Reports → Accounts Receivable** to review current open balances, generate client statements, and track collections. Access and actions depend on your [billing and reporting permissions](Roles-and-Permissions#accounts-receivable-permissions).

## Review aging and open invoices

The summary shows open invoice balances in **0–30**, **31–60**, **61–90**, and **91+ days** as of today in the clinic's time zone. Age starts on the original invoice posting date, not a payment due date. Available account credit is shown separately and does not reduce the aging totals until applied.

Opening balances brought in through [clinic cutover CSVs](Clients-and-Pets#csv-clinic-import) are not posted invoices or available credits and do not appear in A/R aging or statements. Reconcile them separately.

In **Client balances**, use **Age bucket** to find clients with an open invoice in that bucket, or **Collections flagged only** to find flagged clients. The filters change which clients appear, not the clinic-wide totals or the balances shown for each matching client. A flagged client can appear with no open invoices when no age bucket is selected. Select **Account details** to see all of that client's open invoices.

## Download or email a statement

- **Download Statement PDF** generates a statement as of today. It shows aging, open invoices and their payments and adjustments, available account credit, and the net amount due after credit (never below zero). Generating a statement does not apply any credit or change the ledger.
- **Email Statement** attaches the same PDF to an email sent to the client's primary email address. Review the address in the confirmation before sending. Email needs a valid primary address and SMTP configured on the API; you can still download a PDF if email is unavailable.

The **Last statement** date includes both PDF downloads and SMTP-accepted sends. Acceptance does not guarantee inbox delivery.

## Track collections follow-ups

In **Account details**, choose **Flag for collections** or **Remove collections flag**. The flag is for tracking; it does not change the balance or send a message.

Under **Collections follow-up log**, choose a channel (phone, email, letter, or note), enter an outcome and note, optionally select a next follow-up date, and choose **Log follow-up**. The entry records who logged it and when. **Next follow-up** reflects the latest entry, not a scheduled reminder.

## Track payment plans and late fees

In **Account details → Payment plans**, choose an invoice or the client balance, enter the total, installment count, cadence, and first due date, then select **Create payment plan**. Use **Pay** to record a full or partial installment payment received outside the app. **Cancel plan** preserves payments already recorded. Installment records do not post invoice payments.

Use **Late fee policy** to set a grace period and a flat fee or monthly interest rate. In **Account details → Late fees & waivers**, assess a fee using the policy or enter a custom amount. Fees are assessed by staff, not automatically. Use **Mark paid** after receiving payment, or **Waive** and give a reason. Fees are tracked separately from invoice aging.

A [client merge](Clients-and-Pets#merge-duplicate-records) retains the open invoices, statement history, collections flag, and follow-up entries on the surviving account.
