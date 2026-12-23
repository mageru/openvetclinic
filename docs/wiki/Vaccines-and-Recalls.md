# Vaccines and recalls

## Record and sign a vaccination

1. In **Clients & pets**, open **Chart** for the patient and select **Vaccines & Recalls**.
2. Select **Record vaccination**. Choose a catalog item or enter a vaccine name, then enter the administration date. Record the antigen, manufacturer, dose, route, site, and notes as known. For a stock-tracked vaccine, select a **Stock lot**; the record uses that lot's number and expiration and deducts one dose. Otherwise, enter the lot and expiration if known. Enter a rabies tag only for a rabies vaccine; a backdated record will not replace a tag from a later tagged rabies vaccination.
3. Set a **Due date** to override the catalog interval. If left blank, an active rule supplies the next due date based on the administration date. If neither supplies a date, saving does not schedule a recall.
4. A veterinarian or Admin with signing permission selects **Sign → Sign vaccination**. This locks the record and preserves the certificate details as they were at signing. Select **Download PDF** on the signed row for the vaccination or rabies certificate. Signing the vaccination is separate from signing a SOAP note; certificates are downloaded, not automatically emailed.

To record a vaccination and capture its note and optional charge at the same time, use [One-step clinical actions](Visit-Notes#record-one-step-clinical-actions) from a checked-in visit. This uses the same tracked-lot and rabies tag rules and does not deduct the same dose again for the linked charge.

The chart timeline includes vaccinations and open recalls. Use **Add recall** to enter a title and due date for follow-up not tied to a catalog item. Use **Complete** when care was provided or **Dismiss** when follow-up is no longer needed. Newer qualifying care can complete an older matching recall as superseded.

![Patient chart with a signed rabies vaccination and an open booster recall](images/vaccines-and-recalls.png)

## Set up catalog-linked rules

In **Reminders & Recalls → Recall rules**, select **Add recall rule** or edit an existing rule. Set one rule per catalog product or service, an interval in months, first and second notice lead times, and how many days past due the overdue notice begins. Choose email, SMS, and/or postcard and enter a message template. Available placeholders are `{pet}`, `{client}`, `{service}`, `{due_date}`, and `{clinic}`. The seeded rules use postcard only; edit a rule to try email or SMS with a fictional consenting client.

An active rule can schedule follow-up when a linked vaccination is recorded or when checkout finalizes a matching catalog charge or bundle component (for example, dental cleaning). Checkout calculates the due date from the clinic-local visit date and avoids adding a second recall when the matching vaccination already supplies one. Recording a vaccination does not itself add a billable charge.

![Recall rules with catalog links, intervals, and delivery channels](images/recall-rules.png)

## Process notices and export postcards

Open **Reminders & Recalls → Due recalls & delivery** to see recall status, stage, and delivery history. Select **Process due recalls** to run a delivery pass now, or run the standalone worker with `npm run reminders:work`. Manual processing uses the API's provider configuration; the worker uses its own environment. On a local demo without providers, email/SMS are simulated.

Stages use the clinic-local date. With the default offsets, first notice runs from 28 through 8 days before the due date, second notice from 7 days before through the due date, and overdue from 7 days after the due date. Processing uses the current stage rather than replaying missed stages. Manual recalls use those defaults and enable email and SMS only.

Email and SMS each require the channel to be enabled and the patient's current client to have opted in under **Edit client**. After an ownership transfer, recalls use the new client's contact details and consent, not the previous owner's or another household contact's. Recalls check both channels independently, not just the preferred appointment contact channel. SMS also honors the number's STOP block. Processing rechecks eligibility before sending; closed recalls do not send notices. Marking a patient **Deceased** suppresses open recalls and their queued notices. Delivery history records the outcome by stage and channel; a failed notice can be retried on a later pass while its stage is still due. **Sent** does not confirm receipt.

Select **Export postcards CSV** for due, open recalls whose rule enables postcards. This records each exported recall and stage in delivery history, so the next export does not repeat those rows. The CSV includes client name, phone, email, patient, recall, and clinic details, but does **not** include mailing addresses from the client profile. The app does not mail postcards. Keep the file private.

![Due recalls and delivery view with postcard export, notice processing, and delivery history](images/recall-delivery.png)
