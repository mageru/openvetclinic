# Checkout

When the visit is in **Ready to pay**, select **Checkout**. Only staff with billing write access can record payment.

1. Under **Completed work**, record catalog charges directly or record completed items from an approved estimate. A bundle shows its component quantities under the charge; the invoice and receipt itemize those components at their frozen prices. Add manual invoice lines separately if needed and review the total.
2. Select **Cash**, **Check**, or **Card paid externally** for a payment that has already been received. Do not enter card details.
3. Select **Record payment**. If the SOAP note is unsigned, review the warning and choose whether to continue. This records a full payment, not a charge to the client.
4. Review the paid invoice and receipt. To return to it later, choose **Receipt** on the checked-out visit.

Staff with billing read access can also find an invoice in [workspace search](Getting-Started#search-the-workspace). Enter the exact invoice number with or without `#`, then select the invoice to open that visit's checkout. Finding an invoice does not grant permission to record a payment.

For an [inpatient admission](Inpatient), review the draft visit charges from completed catalog-linked treatments; do not add the same work again. Draft charges do not count toward the 50 custom-line limit. A linked deposit is a reference on the admission, not an automatic payment or credit application. Discharge the patient in **Inpatient** before posting the final invoice; moving the appointment to **Ready to pay** does not discharge the patient or release the cage.

An unsigned SOAP note prompts a reminder but does not block checkout. If the visit has already been paid, open the existing receipt instead of trying to record payment again.

Tracked products are deducted when you record completed work, including tracked components of bundles. When a charge matches a tracked vaccination already recorded for the visit, the corresponding dose is not deducted again. Excluding a mistaken charge before checkout reverses only stock deducted by that charge; it does not reverse a vaccination. Reviewing or posting the invoice does not use stock again, and manual invoice lines do not draw from [Inventory](Inventory).

When checkout posts a bundle, any applicable catalog recall rules are evaluated for its component items as well as the bundle itself. Deceased patients do not receive recall messages.

After an [ownership transfer](Clients-and-Pets#transfer-ownership), past visits and billing stay with the original owner. For an appointment moved to the new owner, obtain a new approval before using an estimate; the old approval remains in estimate history but cannot authorize the new owner's charges.

![A paid invoice showing the bundle's separate exam and vaccine lines and recorded payment](images/checkout.jpg)
