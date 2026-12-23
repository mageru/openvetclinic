# Checkout

When the visit is in **Ready to pay**, select **Checkout**. Only staff with billing write access can record payment.

1. Under **Completed work**, record catalog charges directly or record completed items from an approved estimate. A bundle shows its component quantities under the charge; the invoice and receipt itemize those components at their frozen prices. Add manual invoice lines separately if needed and review the total.
2. Review **Missed-charge check**. Add missing charges or acknowledge any items you intend to leave off the invoice.
3. Select **Cash**, **Check**, or **Card paid externally** for a payment that has already been received. Do not enter card details.
4. Select **Record payment**. If the SOAP note is unsigned, review the warning and choose whether to continue. This records a full payment, not a charge to the client.
5. Review the paid invoice and receipt. To return to it later, choose **Receipt** on the checked-out visit.

For an [inpatient admission](Inpatient), review the draft visit charges from completed catalog-linked treatments; do not add the same work again. Draft charges do not count toward the 50 custom-line limit. A linked deposit is a reference on the admission, not an automatic payment or credit application. Discharge the patient in **Inpatient** before posting the final invoice; moving the appointment to **Ready to pay** does not discharge the patient or release the cage.

An unsigned SOAP note prompts a reminder but does not block checkout. If the visit has already been paid, open the existing receipt instead of trying to record payment again.

Tracked products are deducted when you record completed work, including tracked components of bundles. When a charge matches a tracked vaccination already recorded for the visit, the corresponding dose is not deducted again. Excluding a mistaken charge before checkout reverses only stock deducted by that charge; it does not reverse a vaccination. Reviewing or posting the invoice does not use stock again, and manual invoice lines do not draw from [Inventory](Inventory).

When checkout posts a bundle, any applicable catalog recall rules are evaluated for its component items as well as the bundle itself. Deceased patients do not receive recall messages.

After an [ownership transfer](Clients-and-Pets#transfer-ownership), past visits and billing stay with the original owner. For an appointment moved to the new owner, obtain a new approval before using an estimate; the old approval remains in estimate history but cannot authorize the new owner's charges.

![A paid invoice showing the bundle's separate exam and vaccine lines and recorded payment](images/checkout.jpg)

## Missed-charge check

The check appears in **Checkout** and below the visit's **SOAP note** for staff with charge write access. It compares active draft charges with dental entries that have a procedure or catalog item, anesthesia records with at least one drug or monitoring entry, and recorded vaccinations. Findings-only dental entries, an ASA-only anesthesia record, and free-text SOAP notes do not trigger the check. Matching considers linked source records, catalog items, and available quantities in charges and bundle components.

When a linked item is already selected and has a standard price, choose **Add charge** to capture it. Otherwise, select a priced catalog item first. This records one unit as completed work at the standard fee level, using the charted provider if present and the visit provider otherwise. See [Dental and Anesthesia](Dental-and-Anesthesia) for how to link an item while charting.

If any items remain, staff posting checkout must select **Acknowledge missed charges** before recording payment. The server rechecks at posting and records `invoice.missed_charges_acknowledged` with the unmatched source IDs if checkout proceeds with misses. Acknowledgement does not add any invoice lines.

![Checkout missed-charge check with a catalog item selector, Add charge button, and acknowledgement](images/missed-charges-checkout.png)

## Production provider

Select a **Production provider** for completed work or, with billing override access, for custom invoice lines. You can change the provider of an included draft charge before checkout. The visit provider is the default, and each posted bundle component inherits its draft charge's provider. The receipt shows the provider on each attributed line.

In **Reports → Financial report**, **Revenue by provider** groups net revenue by invoice-line provider. Older lines without attribution fall back to the appointment provider; lines without either are **Unassigned**. Invoice credits are allocated in proportion to pre-tax line amounts.
