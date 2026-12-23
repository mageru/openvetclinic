# Clients & pets

Choose **Clients & pets** in the sidebar. Search by client or pet name, email, phone, microchip, household member contact details, or tag. Use **Filter by tag…** or click a tag badge to show only clients with that exact tag. Check for an existing record before adding another one.

With billing read access, enter an exact invoice number (for example, `123` or `#123`) to find the billed client. An exact invoice match appears before ordinary matches such as phone numbers. To open the invoice itself, use [workspace search](Getting-Started#search-the-workspace) instead.

## Client profiles and households

Choose **New client** or **Edit client** to enter the client's name and primary phone and email. Under **Contact details, notes & flags**, enter each additional phone, email, mailing address, and tag on its own line. You can also record a preferred contact method, marketing consent, notes, alerts, and the referral source, clinic, and veterinarian. Tags and flags use the same lowercase tags; alerts are separate and appear on the client card. **Client details** shows the saved profile and household.

The general contact preference and marketing consent do not control appointment messages. Record appointment email and SMS consent and the appointment message channel separately. Appointment messages use the primary phone or email, not additional or household contacts.

Under **Household members**, add each person's name and optional phone and email. Assign at least one role: **Primary contact** (`primary`), **Can approve treatment** (`authorized_treatment`), or **Can pick up** (`authorized_pickup`). These labels document the household's arrangements; they do not grant a staff role or automatically approve treatment.

![Client details showing additional contacts, a mailing address, consent and referral information, and household roles](images/clients-and-pets.jpg)

## Patient records

- **Add pet**: On the owner's card, enter the patient's name and species. Add breed, sex, birth date, microchip, and patient alerts as known, then select **Save pet**. Use **Edit** on the pet row to make corrections.
- **Book**: Open the booking dialog with the pet already selected. See [Schedule](Schedule).

A nonempty microchip cannot be shared by two patient records, regardless of lifecycle status. If a chip is already in use or was cleared for review in an older database, verify the chip against the patient before making corrections.

With clinical read access, open a patient's **Chart** to see recent labs, the **Labs** and **Attachments** tabs, and attachments in the timeline. See [Labs and attachments](Labs-and-Attachments).

When recording a vaccination in the patient's chart, select its catalog item and, for a stock-tracked product, an available **Stock lot**. Saving records the lot number and expiry in vaccination history and deducts one dose from that lot. See [Inventory](Inventory#stock-used-in-a-visit) for how the visit charge avoids a second deduction.

## Merge duplicate records

Start from the duplicate you want to remove: choose **Merge client** on its client card or **More… → Merge patient** on its pet row. Select the record to keep and enter a reason. A merge moves linked records, removes the source, and keeps an audit trail. It cannot be undone. See [Roles and permissions](Roles-and-Permissions) for who can merge.

- **Client merge:** moves patients, household members, bookings, and linked billing records to the retained client. It combines notes, alerts, tags, addresses, and additional contacts without changing the retained client's primary contact details or consent. If the combined profile exceeds a field limit, edit the records before retrying.
- **Patient merge:** both records must belong to the same client and agree on deceased status. If both have a microchip, the numbers must match. The retained record can inherit a missing microchip, and gets the linked clinical and booking history. Resolve any conflicting active stays or booking overlaps before retrying.

## Transfer ownership

On the pet row choose **More… → Transfer ownership**, select the new owner, and enter a reason. The patient keeps the same chart and is listed under the new owner as **Transferred**. Booked and confirmed appointments and upcoming reserved boarding stays move to the new owner. Past visits, billing, and boarding history keep the original owner; any prior estimate approvals for moved appointments remain available as history but cannot be used for the new owner. Eligible appointment messages are queued for the new owner after the old jobs are suppressed. **More… → Ownership & bereavement** shows who transferred from and to, when, and why.

## Patient lifecycle and bereavement

Use **Edit → Patient lifecycle** to review or change **Active**, **Inactive**, **Deceased**, or **Transferred** status. To record a death, choose **Deceased**, enter the date and cause if known, and select **Save pet**. A newly recorded death without a date uses the clinic's current date. Saving cancels upcoming booked or confirmed appointments, suppresses pending appointment messages and open recalls, and keeps past visits. A deceased patient cannot be booked, reserved for boarding, or transferred. Changing the status back does not restore cancelled bookings or suppressed jobs.

For a deceased patient, open **More… → Ownership & bereavement** to log a card sent outside the app or email a message to the current owner's primary email when they have opted in to email reminders and SMTP is configured. The history shows the message, method, and time. If delivery could not be confirmed, check with the client before trying again.
