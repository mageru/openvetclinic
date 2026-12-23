# Checkout

## Post the invoice

When the visit is in **Ready to pay**, select **Checkout**. You need billing write access to post the invoice or record payments.

1. Record completed catalog items, including items from the approved estimate, if applicable. Custom charges require billing override access and a reason. Review any estimate variance and confirm overages before posting. Staff without estimate access need someone with that access to complete checkout when there is an overage. The total reflects applicable taxes and the client's tax exemption.
2. For a single full payment, select its method. To record less than the total or split it by method or payer, select **Split or partial payment**, enter the amount and method for each payment, and use **Add payment** for more entries. Payer names and processor-issued references are optional.
3. To use an available [client deposit or other account credit](Clients-and-Pets#account--ledger), select **Apply credit**. Credit applied cannot exceed the available credit, and total payments cannot exceed the invoice total. To post without collecting anything, remove all rows in split-payment mode and select **Post invoice**. A zero-total invoice can be closed with **Close without payment**.
4. If prompted about an unsigned SOAP note, return to **Visit notes** or confirm that you want to continue. Posting the invoice moves the visit to **Checked out**, even if a balance remains.

Configured bundles appear as separate component lines on the receipt. Tracked stock is deducted when you record a draft charge, not when you post its invoice. If a vaccine charge matches an administration that already used tracked stock for the visit, the app does not deduct that stock again.

Record cash, check, external terminal or hosted card payments, and gift cards only after receiving them outside OpenVetClinic. The app does not process payments or external refunds. Never enter card numbers or other card details.

## Review the receipt or correct a posted invoice

Select **Receipt** on the checked-out visit, or open the invoice from the client's **Account & Ledger**. It shows the posted charges, the balance due, and payment and correction entries. Use **Record additional payment** if the client pays the remaining balance later.

- **Issue refund** reverses part or all of a net payment without lowering the invoice total, so it can restore a balance due. Record a refund already made outside the app, or return the amount as account credit. You can select an original payment; payments made with account credit can only be returned as account credit.
- **Issue credit note** reduces what the client owes. Any portion above the balance due becomes account credit rather than an external refund.
- **Void invoice** closes an invoice, for example after a cancellation. Refund any remaining net payment first. The void clears the outstanding balance but preserves the invoice and its entries.

All three actions require billing correction permission and a reason.

![A checkout receipt with split payments and the invoice ledger](images/checkout.jpg)

## Reconcile the day

With reconciliation permission, open **End-of-day reconciliation** from **Price catalog** and choose a business date. Compare invoice payments, client deposits, and refunds by method with external receipts. Expected cash is cash payments plus cash client deposits minus cash refunds, before bank deposits. Enter the cash drawer count and bank deposit total to record the reconciliation.
