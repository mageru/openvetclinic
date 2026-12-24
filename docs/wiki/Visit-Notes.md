# Visit notes

Open **Visit notes** on a checked-in appointment. Record **Subjective**, **Objective**, **Assessment**, and **Plan**, plus weight if known.

The **SOAP note** section is open by default. Use **Consent forms**, **Discharge instructions**, or **Staff tasks** for the other [visit workflows](Clinical-Workflows). Switching sections does not close your open SOAP editor.

Use **Dental chart** to record findings and procedures by tooth and **Anesthesia** to save the anesthesia record and log timed observations. These tabs save separately from the SOAP note. See [Dental and Anesthesia](Dental-and-Anesthesia).

Below the **SOAP note**, staff with charge write access can use **Production provider** under **Completed work** to attribute charges and **Charge reconciliation** to review and capture missed charges. See [Checkout](Checkout#missed-charge-check).

## Prospective clinical orders

After check-in, use **Prospective Clinical Orders** in **Visit notes** to plan a lab, procedure, prescription, or service. With [charge write access](Roles-and-Permissions#dental-anesthesia-and-charge-capture), choose **Add a clinical order** or select lines of the current approved revision under **Completed work** and choose **Create clinical orders**. Estimate bundles expand to separate component orders with frozen prices. Assign the production provider per order or keep the appointment provider. An order tracks planned work; it does not itself issue a prescription, send a lab request, or create a charge.

Choose **Start** to mark an order in progress, **Complete & capture charge** after mapped work is performed, or **Cancel** with a reason if work will not be performed. Start is optional. Cancelled orders create no charge. For an unmapped order, choose **Complete without charge** if the work was performed, then choose a priced item and **Map & capture charge** if it should be billed. Repeating completion does not charge again.

Use **Export orders CSV** or **Export reconciliation CSV** from the orders panel. Only staff with clinical read access can see order notes in the list or order export. Pending orders must be completed or cancelled before posting checkout.

## Record one-step clinical actions

On a checked-in visit, open **One-step clinical actions** and save any pending SOAP edits first. Choose a treatment, vaccination, or prescription. The action uses the primary patient on a multi-pet visit.

- **Treatment:** Choose a catalog item or bundle and quantity. The action adds a line to **Plan**, captures the draft charge, and records any tracked stock used. If an eligible converted estimate charge already exists for the item, the action links it instead of charging or deducting stock again.
- **Vaccination:** Record the vaccine, including a selected stock lot for a tracked catalog item and a tag for a rabies vaccine when applicable. The action enters the vaccination in the patient's chart and adds a line to **Objective**. The selected lot loses one dose, not a second dose when the draft charge is added. Signing the vaccination for a certificate remains a separate step.
- **Prescription:** Review the [prescription safety alerts](Prescriptions-and-Controlled-Drugs#review-clinical-alerts), then issue the prescription and add its directions to **Plan**. A catalog charge is optional. Issuing does not send a prescription to a pharmacy or record controlled dispensing.

An action saves its clinical record, SOAP entry, any charge, and stock changes together. The history shows the note entry, charge status, and stock lots used. If the SOAP note is signed, staff with signing permission add a signed addendum instead of changing the original. If a safety check blocks a prescription, no clinical action is saved; the alert can still appear in the audit history. Review recorded charges in [Checkout](Checkout).

## Communications and intake

Open **Communications & intake** to review this appointment's communication log and submitted pre-visit forms. If you can write clinical records, **Log communication** adds a visit-linked entry without sending anything. Open the [patient chart](Clients-and-Pets#communication-log) to see patient-only entries and history from other visits.

Intake requests are attached to the visit at check-in. Answers remain separate from the SOAP note and do not overwrite the client profile. Staff with booking access can use **Send intake form** at the top of Visit notes to create a request or revoke an active link. See [Schedule](Schedule#pre-visit-intake-forms) for delivery and expiry.

## Write a draft

- **Insert [visit type] template** appends starter text to the matching SOAP sections without replacing what you wrote. Templates are specific to the clinic location and visit type. A built-in starter is used if no custom template exists. Admins can use **Manage template** to change it without altering existing notes.
- In **Body-system exam**, each system starts at **Normal**. Review the defaults and mark any exceptions as **Abnormal** or **Not examined**.
- Under **Quick text**, append patient details to **Subjective**, recorded weight and vitals to **Objective**, or follow-up prompts to **Plan**. Review the inserted text before signing.

Under **Vitals**, the temperature field shows the normal rectal reference range for dogs (37.5–39.2 °C), cats (38.1–39.2 °C), and rabbits (38.6–40.1 °C). A recorded value above or below the range shows an advisory; it does not prevent signing. Other species do not get a reference range.

To issue a prescription or calculate a dose, open the patient chart rather than the SOAP note. See [Prescriptions and controlled drugs](Prescriptions-and-Controlled-Drugs).

## Dictation and AI SOAP drafts

In a browser that supports the Web Speech API, focus a visible editable text field and choose **Dictate** in the top bar. Use the inline dictation buttons to speak directly into a SOAP section, an addendum, or the **Visit dictation / transcript** field. Grant microphone access when prompted and stop dictation when finished. Check the inserted text. If browser support or microphone access is unavailable, type or paste instead.

Dictation does not need an AI key. OpenVetClinic uses the browser's speech recognition service, which may send audio to the browser vendor. Use dictation only if the clinic permits that processing.

If your clinic has enabled the [AI SOAP Scribe](Integrations#configure-ai-soap-scribe), dictate or paste encounter notes into **Visit dictation / transcript**, then choose **Generate AI SOAP draft**. Only generate for an unsigned visit. This sends the transcript and limited visit context to the configured model provider; it does not send microphone audio to that provider. If AI generation is unavailable or fails, continue charting manually.

The review panel is marked **AI-GENERATED DRAFT · UNREVIEWED**. Review and correct each section marked **AI draft**, then choose **Accept & replace SOAP**, **Accept & append to SOAP**, or **Discard draft**. Acceptance saves reviewed text as an unsigned note, not a signature. Resolve every pending AI draft before signing; saving manual edits does not clear pending review.

## Autosave and recovery

Edits autosave to the visit after a short pause. **Save draft** is still available. Until synced, changes are kept in this browser when local storage is available; they are not visible to other staff. If the connection drops, the open editor retries when it reconnects. If you close the tab or your session expires, reconnect and reopen the visit in the same browser with the same staff account. If multiple local drafts are available, use **Open recovered draft** to select one.

If someone else has saved or signed the note in the meantime, the editor stops syncing rather than overwriting their changes. Copy any local text you still need before selecting **Open saved note**, which discards the selected local draft. If the browser cannot store changes, save before leaving. Deliberately [signing out](Account) discards unsynced local drafts for your account.

## Sign and correct the record

By default, Admins and veterinarians can choose **Sign note**, confirm the patient and exam findings, then select **Sign and lock**. Signing requires some SOAP text or a recorded exam exception. Technicians can draft but cannot sign. A signed note shows the signer's name and signing time and cannot be edited.

To correct a signed note, select **Add addendum** under **Legal addenda**, enter the correction, and choose **Sign addendum**. This requires the same permissions as signing the note. The correction is appended with its own author's name and signing time; neither the original nor a signed addendum can be changed or deleted. A local correction can be reopened with **Resume addendum draft**. Signing either record requires a connection.

Checkout displays an advisory if a note is unsigned. For an admitted patient, record hourly care and discharge in [Inpatient](Inpatient); the discharge action there is separate from visit notes and discharge instructions. See [Checkout](Checkout).

Use the visit's **Attachments** tab to add photos, lab reports, PDFs, and other supported files without editing the SOAP note. Use the **Patient chart** link to place lab orders, enter results, or view trends. See [Labs and attachments](Labs-and-Attachments).

Record vaccinations in the patient's **Chart → Vaccines & Recalls**, not in the SOAP editor. Signing a note does not sign the vaccination or make its certificate available; see [Vaccines and recalls](Vaccines-and-Recalls).

![Signed and locked SOAP note with an attributed Legal addendum and visit navigation for consent, discharge, and staff tasks](images/visit-notes.jpg)
