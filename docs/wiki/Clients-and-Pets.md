# Clients & pets

Choose **Clients & pets** in the sidebar. Search by client or pet name, email, phone, microchip, household member contact details, or tag. Use **Filter by tag…** or click a tag badge to show only clients with that exact tag. Check for an existing record before adding another one.

With billing read access, enter an exact invoice number (for example, `123` or `#123`) to find the billed client. An exact invoice match appears before ordinary matches such as phone numbers. To open the invoice itself, use [workspace search](Getting-Started#search-the-workspace) instead.

## Client profiles and households

Choose **New client** or **Edit client** to enter the client's name and primary phone and email. Under **Contact details, notes & flags**, enter each additional phone, email, mailing address, and tag on its own line. You can also record a preferred contact method, marketing consent, notes, alerts, and the referral source, clinic, and veterinarian. Tags and flags use the same lowercase tags; alerts are separate and appear on the client card. **Client details** shows the saved profile and household.

The general contact preference and marketing consent do not control appointment messages. Record appointment email and SMS consent and the appointment message channel separately. Appointment messages use the primary phone or email, not additional or household contacts.

Record [marketing consent](Client-Outreach#segmented-marketing) separately for email and SMS. An email unsubscribe turns off marketing email only. An SMS STOP blocks that number for both appointment and marketing texts.

Under **Household members**, add each person's name and optional phone and email. Assign at least one role: **Primary contact** (`primary`), **Can approve treatment** (`authorized_treatment`), or **Can pick up** (`authorized_pickup`). These labels document the household's arrangements; they do not grant a staff role or automatically approve treatment.

![Client details showing additional contacts, a mailing address, consent and referral information, and household roles](images/clients-and-pets.jpg)

## Attendance and no-shows

With appointment read access, open **Client details** and find **Attendance & No-shows**. The profile shows no-show and late-cancellation counts, the total currently assessed, and the ten most recent events. A fee recorded here is not a posted invoice or payment. Staff with appointment status and billing override access can waive an assessed fee and record a reason. See [Schedule](Schedule#attendance-and-no-shows) for the clinic policy and event list.

## Patient records

- **Add pet**: On the owner's card, enter the patient's name and species. Add breed, sex, birth date, microchip, and patient alerts as known, then select **Save pet**. Use **Edit** on the pet row to make corrections.
- **Book**: Open the booking dialog with the pet already selected. See [Schedule](Schedule).
- **Chart**: With clinical read access, review allergies and [Vaccines & Recalls](Vaccines-and-Recalls). Recording a tagged rabies vaccination can also update the patient's rabies tag. Use the dose calculator, view issued prescriptions and print their PDF labels; staff with signing permission can issue prescriptions. See [Prescriptions and controlled drugs](Prescriptions-and-Controlled-Drugs).

In the patient chart, authorized staff can use **Export record** to download a PDF or structured JSON file, or [share a summary PDF and selected files](Clinical-Workflows#share-a-patient-record) with an expiring link. See [Export a patient record](Clinical-Workflows#export-a-patient-record) for the date filters and what the file includes.

A nonempty microchip cannot be shared by two patient records, regardless of lifecycle status. If a chip is already in use or was cleared for review in an older database, verify the chip against the patient before making corrections.

With clinical read access, open a patient's **Chart** to see recent labs, the **Labs** and **Attachments** tabs, and attachments in the timeline. See [Labs and attachments](Labs-and-Attachments).

In **Edit client**, record email and SMS opt-ins only after the client agrees to receive appointment messages and care recalls. Under **Edit → Patient lifecycle**, setting **Status** to **Deceased** suppresses appointment reminders, open preventive care recalls, and queued recall notices, and cancels future booked or confirmed appointments.

When recording a vaccination in the patient's chart, select its catalog item and, for a stock-tracked product, an available **Stock lot**. Saving records the lot number and expiry in vaccination history and deducts one dose from that lot. See [Inventory](Inventory#stock-used-in-a-visit) for how the visit charge avoids a second deduction.

### Species and breeds

The patient form suggests active species and the active breeds for the entered species. Species is required and breed is optional; both accept typed values that aren't in the lists. Existing values remain editable even if a suggestion is renamed or deactivated.

In **Clinic settings → Species and breeds**, staff with `branding.manage` can add a species or select one under **Species to manage**. Set the name, category, **Display order**, and **Active** flag. Add or edit breeds under that species. The starting lists include companion species, birds, reptiles, small mammals, and horses. Deactivate an option to hide it from suggestions; changing a list does not rewrite patient records or expand clinical reference rules.

## Portal messages

Open **Client details → Portal Messages** to read the household conversation. With clinical write access, enter a reply, optionally select a pet, and choose **Send reply**. Replies appear in the [client portal](Client-Portal#message-the-clinic-or-upload-a-document), not in the SMS inbox. Portal uploads appear under **Attachments** in the patient's chart.

## Communication log

In **Chart → Communications & intake**, filter by channel or select **Log communication** to record a call, SMS, email, or in-person conversation. Choose a direction, enter the details and optional subject, and either select a visit or leave it as **Patient only**. Logging records the contact without sending a message. Owner updates and intake invitations also appear in the log, and communication entries appear in the chart timeline.

The same chart tab shows submitted pre-visit intake answers. To work with just one appointment's log and forms, use [Visit notes → Communications & intake](Visit-Notes#communications-and-intake).

## Wellness plans

In the sidebar, open **Wellness plans** to see tiers. Staff with catalog management access can create a tier with a price, term in days, optional species restriction, renewal and cancellation terms, and quantities of active catalog services. Archive a tier to stop new enrollments without ending existing benefits. Renewal terms are recorded for staff; the app does not renew or collect fees automatically.

On the patient's row, choose **More… → Wellness plan**. Select an eligible tier for an active patient, verify the current owner, record the consenting owner's name, confirm agreement to the terms, and choose **Enroll patient**. Enrollment starts on the clinic's current date. Overlapping enrollments are blocked.

The dialog shows remaining service units, plan balance and transaction history. Use **Record plan payment** or, with refund access, **Record plan refund** for money already exchanged outside the app; enter the method and a receipt reference or reason, never card details. **Cancel enrollment** requires a reason and stops benefits without refunding automatically. Plan payments and refunds are separate from invoice payments. See [Checkout](Checkout#apply-wellness-benefits) for how to redeem benefits.

## Pet insurance policies

On the patient's row, choose **More… → Pet insurance policies**. With billing write access, choose **Add policy** or **Edit policy** and enter the insurer, policy number, optional holder and coverage dates. For clinical readers, **Chart → Demographics** shows recorded insurers and policy numbers. To create or track a claim for a particular visit, open the [posted invoice](Checkout#pet-insurance-claims).

## CSV clinic import

Open **CSV clinic import** from the sidebar with [the required permissions](Roles-and-Permissions#clinic-cutover-csv-import-and-export). Enter a stable **Source name**, choose the UTF-8 files you want to import (clients, pets, pricing catalog, opening balances, appointments, or reminders), and map any different headers. Select **Preview import** to see **Ready**, **Duplicate**, **Rejected**, and **Already imported** rows without writing records. Fix duplicates and rejected rows before choosing **Apply import**. Previously imported IDs are skipped; no existing record is updated.

Use **Clinic CSV export** on the same page to download an audited snapshot of any of the six datasets. Keep the files private; they are not complete backups. See the [clinic cutover CSV runbook](https://github.com/openvetclinic/openvetclinic/blob/main/documentation/clinic-csv-import.md) for headers, cross-file references, and cutover and recovery steps.

Bulk import does not emit `client.created` or `patient.created` [webhooks](Integrations#set-up-webhooks) for imported rows.

## Merge duplicate records

Start from the duplicate you want to remove: choose **Merge client** on its client card or **More… → Merge patient** on its pet row. Select the record to keep and enter a reason. A merge moves linked records, removes the source, and keeps an audit trail. It cannot be undone. See [Roles and permissions](Roles-and-Permissions) for who can merge.

Client merges move linked legal holds and privacy requests to the surviving client. Patient merges preserve holds on the surviving patient. See [Compliance & Privacy](Compliance-and-Privacy#legal-holds).

- **Client merge:** moves patients, household members, bookings, and linked billing records, including imported opening balances, to the retained client. It combines notes, alerts, tags, addresses, and additional contacts without changing the retained client's primary contact details or consent. If the combined profile exceeds a field limit, edit the records before retrying.
- **Patient merge:** both records must belong to the same client and agree on deceased status. If both have a microchip, the numbers must match. The retained record can inherit a missing microchip, and gets the linked clinical and booking history, including one-step visit actions and clinical alert events. The merge relinks those events without changing their outcomes or override reasons. Resolve any conflicting active stays or booking overlaps before retrying.

Both kinds of merge preserve communication history and intake records on the retained record. A client merge revokes outstanding intake links issued to the source client and record-share links for patients moved from that client. A patient merge revokes links for both charts.

Merges also preserve CSV source-ID links and wellness enrollment history; conflicting enrollments must be resolved first. A patient merge moves insurance policies to the retained chart and keeps existing invoice claims.

## Transfer ownership

An ownership transfer revokes existing [clinical record links](Clinical-Workflows#share-a-patient-record) for that patient.

On the pet row choose **More… → Transfer ownership**, select the new owner, and enter a reason. The patient keeps the same chart and is listed under the new owner as **Transferred**. Booked and confirmed medical appointments, upcoming reserved boarding stays, and future scheduled grooming bookings move to the new owner. Past visits, billing, boarding, and grooming history keep the original owner; any prior estimate approvals for moved appointments remain available as history but cannot be used for the new owner. Eligible appointment messages are queued for the new owner after the old jobs are suppressed. **More… → Ownership & bereavement** shows who transferred from and to, when, and why.

## Patient lifecycle and bereavement

On a shared medical appointment, transferring or marking a pet deceased removes it from the visit when eligible pets remain with the original household. The app can promote another pet to primary so the visit can go ahead. See [Schedule](Schedule#multi-pet-and-video-visits).

Use **Edit → Patient lifecycle** to review or change **Active**, **Inactive**, **Deceased**, or **Transferred** status. To record a death, choose **Deceased**, enter the date and cause if known, and select **Save pet**. A newly recorded death without a date uses the clinic's current date. Saving cancels upcoming booked or confirmed medical appointments and future scheduled grooming bookings, suppresses pending appointment messages and open recalls, and keeps past records. A deceased patient cannot be booked for medical care, grooming, or boarding, or transferred. Changing the status back does not restore cancelled bookings or suppressed jobs.

For a deceased patient, open **More… → Ownership & bereavement** to log a card sent outside the app or email a message to the current owner's primary email when they have opted in to email reminders and SMTP is configured. The history shows the message, method, and time. If delivery could not be confirmed, check with the client before trying again.

## Account & Ledger

Choose **Account & Ledger** on the client's card with billing read access. Review the balance due, available credit, total recorded deposits, and tax status. The invoice list links to receipts; payment history includes deposits, payments, refunds, credit notes, and voids.

- **Record deposit** requires billing write access. Enter the amount and method of a deposit already received, with an optional payer name, processor-issued reference, or note. Never enter card details. A deposit increases available account credit; it does not pay an invoice until applied in [Checkout](Checkout).
- **Edit tax exemption** requires billing override access. Enter a reason when marking a client tax-exempt. Estimate revisions and posted invoices retain their own exemption snapshot; changing the client's setting does not change those records.

For aging, statements and collections follow-ups, open [Reports → Accounts Receivable](Accounts-Receivable). An audited client merge moves the source account's invoices, ledger entries, statement history, and collections follow-ups to the surviving account. If either account was flagged for collections at the location, the surviving account stays flagged there. A patient ownership transfer does not move historical invoices or account credit; it moves booked and confirmed appointments and supersedes their prior estimates without deleting the approval history.

![The client account ledger with a deposit, available credit, and an outstanding invoice balance](images/client-account-ledger.jpg)
