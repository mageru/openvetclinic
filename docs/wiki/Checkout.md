# Checkout

## Post the invoice

When the visit is in **Ready to pay**, select **Checkout**. You need billing write access to post the invoice or record payments. Complete or cancel all pending clinical orders and discharge any active inpatient admission before posting the final invoice.

Staff with billing read access can also find an invoice in [workspace search](Getting-Started#search-the-workspace). Enter the exact invoice number with or without `#`, then select the invoice to open that visit's checkout. Finding an invoice does not grant permission to record a payment.

For an [inpatient admission](Inpatient), review the draft visit charges from completed catalog-linked treatments; do not add the same work again. Draft charges do not count toward the 50 custom-line limit. A linked deposit is a reference on the admission, not an automatic payment or credit application. Discharge the patient in **Inpatient** before posting the final invoice; moving the appointment to **Ready to pay** does not discharge the patient or release the cage.

1. Under **Completed work**, record catalog items directly or from the current approved estimate. Bundles show their components under the charge; the invoice itemizes them at their frozen prices. Eligible completed inpatient treatments already add draft charges, so review them instead of adding them again. Custom charges require billing override access and a reason. Review any estimate variance and confirm overages before posting. Staff without estimate access need someone with that access to complete checkout when there is an overage. The total reflects applicable taxes and the client's tax exemption.
2. Review [Charge reconciliation](#missed-charge-check). Resolve pending orders, capture missing charges or acknowledge intentional omissions, and review exclusions and possible duplicates.
3. For a single full payment, select its method. To record less than the total or split it by method or payer, select **Split or partial payment**, enter the amount and method for each payment, and use **Add payment** for more entries. Payer names and processor-issued references are optional.
4. To use an available [client deposit or other account credit](Clients-and-Pets#account--ledger), select **Apply credit**. Credit applied cannot exceed the available credit, and total payments cannot exceed the invoice total. To post without collecting anything, remove all rows in split-payment mode and select **Post invoice**. A zero-total invoice can be closed with **Close without payment**.
5. If prompted about an unsigned SOAP note, return to **Visit notes** or confirm that you want to continue. Posting the invoice moves the visit to **Checked out**, even if a balance remains.

Review catalog charges from [one-step clinical actions](Visit-Notes#record-one-step-clinical-actions) under **Completed work**; do not add them again. A matching unclaimed converted estimate charge can be linked to a treatment without another charge or stock movement. Tracked products are deducted when you record completed work, including tracked components of bundles. When a charge matches a tracked vaccination already recorded for the visit, the corresponding dose is not deducted again. Excluding a mistaken charge before checkout reverses only stock deducted by that charge; it does not reverse a vaccination. Reviewing or posting the invoice does not use stock again, and manual invoice lines do not draw from [Inventory](Inventory).

Finalizing checkout with a catalog item that has an active [recall rule](Vaccines-and-Recalls#set-up-catalog-linked-rules) can schedule preventive care follow-up. For bundles, checkout evaluates rules for the bundle and its component items. A qualifying vaccination already recorded for the visit can supply the recall instead of checkout creating a duplicate. Deceased patients do not receive recall messages.

After an [ownership transfer](Clients-and-Pets#transfer-ownership), past visits and billing stay with the original owner. For an appointment moved to the new owner, obtain a new approval before using an estimate; the old approval remains in estimate history but cannot authorize the new owner's charges.

Record cash, check, external terminal or card payments, and gift cards only after receiving them outside OpenVetClinic. When the clinic configures [optional BYO Stripe Checkout](Client-Portal#pay-an-invoice-or-save-a-card), clients can pay open invoices online from the [Client portal](Client-Portal) or via a staff-generated [Text-to-pay link](#text-to-pay-links), and signed Stripe webhooks reconcile those `card_not_present` payments into the ledger automatically. External refunds must still be issued in Stripe or your payment processor and recorded in the clinic ledger. Never enter card numbers or other card details.

## Text-to-pay links

On any posted invoice with an open balance, staff with `billing.write` can choose **Text-to-pay link** to generate a tokenized payment URL (`/#pay/<token>`) that expires after 24 hours. Use **Copy link** to paste the URL manually into a text message to the client; OpenVetClinic does not send text-to-pay SMS messages automatically.

- Anyone with an active link can view the invoice number, amount due, and clinic branding and complete Stripe Checkout without signing in, but cannot see household details or use the household's saved cards.
- If the invoice balance changes, is paid, or is voided, or if less than 31 minutes remain before link expiry, the public link cannot start a new checkout.
- Staff with `billing.write` can choose **Revoke link** before payment to invalidate the link and expire any open Stripe Checkout session for it. Staff with `billing.read` or `billing.write` can view generated link statuses (`Expires …`, `Paid`, `Expired`, `Revoked`).
- Online payments are disabled by default until Stripe is configured; see [Admin deployment](Admin-Deployment#configure-stripe-checkout) for BYO Stripe keys and local mock mode.

## Share an estimate for approval

In the visit estimate, choose **Share remote approval link** for the current draft and send it privately to the authorized client. The link lets the client approve or decline that exact revision without a portal account. It expires after at most seven days and no later than the estimate's expiry day in clinic time. Review the recorded decision before [creating orders from the estimate](Visit-Notes#prospective-clinical-orders). See [deployment configuration](Admin-Deployment#configuration-reference) for the public origin and signing key.

## Apply wellness benefits

After adding completed work and before entering payment amounts, review **Wellness benefits** for an eligible enrollment. The enrollment must be valid on the visit date and belong to the current owner on the visit. Select **Apply wellness benefits** to discount eligible catalog service units up to the remaining quantity, including eligible bundle components. The uncovered units are billed normally; custom lines are not eligible. Review the revised total before posting. If the benefits or charges change, review the updated selection before applying it again.

The posted receipt shows included units and savings on each discounted line. Voiding the invoice restores its benefit units without erasing the original receipt; issuing a refund or credit note alone does not restore them. The [plan payment ledger](Clients-and-Pets#wellness-plans) is separate from the visit invoice.

## Review the receipt or correct a posted invoice

Select **Receipt** on the checked-out visit, or open the invoice from the client's **Account & Ledger**. It shows the posted charges, the balance due, and payment and correction entries. Use **Record additional payment** if the client pays the remaining balance later.

![A paid invoice showing the bundle's separate exam and vaccine lines and recorded payment](images/checkout.jpg)

- **Issue refund** reverses part or all of a net payment without lowering the invoice total, so it can restore a balance due. Record a refund already made outside the app, or return the amount as account credit. You can select an original payment; payments made with account credit can only be returned as account credit.
- **Issue credit note** reduces what the client owes. Any portion above the balance due becomes account credit rather than an external refund.
- **Void invoice** closes an invoice, for example after a cancellation. Refund any remaining net payment first. The void clears the outstanding balance but preserves the invoice and its entries.

All three actions require billing correction permission and a reason.

![A checkout receipt with split payments and the invoice ledger](images/checkout-ledger.jpg)

Open [Reports → Accounts Receivable](Accounts-Receivable) to review balances left after checkout or restored by a refund, download or email a client statement, and track collections. Record any later payment on the posted invoice, not in the collections log.

## Pet insurance claims

Open a posted invoice and find **Pet insurance claims**. With billing write access, select a policy that covers the patient on the visit date and choose **Create claim** to start a draft. If needed, use **Pet insurance policies** on the invoice to add or correct coverage. A voided invoice cannot start a new claim.

Use **Update claim** to track what happened with the insurer: **Draft → Submitted → Approved → Paid**, or **Submitted → Denied → Submitted**. You can record a claim reference and notes. With clinical export, clinical read, and billing read access, use **Download claim form** to get a PDF with invoice lines, the signed SOAP note and its structured exam, and signed addenda, if available. Draft clinical notes are not included. Review the PDF before sharing it through an approved channel; OpenVetClinic does not submit it to an insurer.

Marking a claim **Paid** does not change the invoice balance or create a payment. Record money actually received on the invoice separately.

## Reconcile the day

With reconciliation permission, open **End-of-day reconciliation** from **Price catalog** and choose a business date. Compare invoice and wellness plan payments, client deposits, and refunds by method with external receipts. Expected cash is cash payments (including plan payments) plus cash client deposits minus cash refunds (including plan refunds), before bank deposits. Enter the cash drawer count and bank deposit total to record the reconciliation.

## Missed-charge check

The **Charge reconciliation** panel in **Checkout** and **Visit notes** shows pending clinical orders, missed charges (including missing catalog mappings), excluded charges with reasons, and possible duplicate charges. A duplicate flag means more than one included charge shares an item or source action; verify whether the lines are separate work and exclude only mistakes. Use **Export reconciliation CSV** in [Prospective Clinical Orders](Visit-Notes#prospective-clinical-orders) or on the posted receipt to download the review. Keep order and reconciliation files private.

The missed-charge check includes completed clinical orders without an included charge and compares included draft charges with dental procedures, anesthesia activity, and vaccinations. Findings-only dental entries, an ASA-only anesthesia record, and free-text SOAP notes do not trigger it. Charted care matching considers source records, catalog items, and available quantities in charge lines and bundles.

For a completed order, use **Map & capture charge** or **Add charge** as shown. This captures the order's quantity and provider; approved estimate orders retain their price snapshot. For other charted care, choose **Add charge** with a priced catalog item to record one standard-price unit using the charted provider or the appointment provider. See [Dental and Anesthesia](Dental-and-Anesthesia) for linking items while charting.

If misses remain, staff posting checkout must select **Acknowledge missed charges** before posting the invoice. The server rechecks at posting and records `invoice.missed_charges_acknowledged` with the unmatched source IDs if checkout proceeds with misses. Acknowledgement does not add invoice lines or bypass the pending-order guard.

## Production provider

Select a **Production provider** for completed work or, with billing override access, for custom invoice lines. You can change the provider of an included draft charge before checkout. The visit provider is the default, and each posted bundle component inherits its draft charge's provider. The receipt shows the provider on each attributed line.

In **Reports → Financial report**, **Revenue by provider** groups net revenue by invoice-line provider. Older lines without attribution fall back to the appointment provider; lines without either are **Unassigned**. Invoice credits are allocated in proportion to pre-tax line amounts.
