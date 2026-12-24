# Clinical workflows

After check-in, open [Visit notes](Visit-Notes) and select **Consent forms**, **Discharge instructions**, or **Staff tasks**. Switching sections keeps the open forms in place. What you can do depends on your [permissions](Roles-and-Permissions).

For calls and messages, use **Communications & intake** in Visit notes or the [patient communication log](Clients-and-Pets#communication-log). [Pre-visit intake forms](Schedule#pre-visit-intake-forms) collect owner-provided history before arrival; they are not signed treatment consent. Submitted answers are reviewed separately from SOAP notes.

## Consent forms

1. Choose the anesthesia, surgery, or euthanasia template. Review the language, fill in the procedure details for this patient, and select **Prepare consent form**.
2. Select **Collect signature** and review the exact form with the owner or authorized representative in clinic. Have them enter their full name, choose their signing capacity, and check the electronic-signature agreement. Select **Sign and archive** while signed in as the staff witness.
3. Select **Download archived PDF**. The system stores the exact signed text, signer, capacity, signing time, and witness in the PDF. The signed form and its PDF cannot be changed or deleted; later edits to a template do not change it.

Use clinic-approved consent wording. Clients do not sign remotely.

![Signed consent form in Visit notes with signer details and a Download archived PDF button](images/signed-consent.jpg)

## Discharge instructions

1. Choose the discharge template. Edit the title and home care instructions for the patient and select **Save instructions**. The saved copy cannot be edited; save a new one to make a correction.
2. Select **Email to client**, confirm the address from the client profile, then select **Send email**. Add or correct the address in [Clients & pets](Clients-and-Pets) before sending if needed.

The email contains the instructions. If the API has a public message origin configured, the email also includes a link valid for 30 days. Anyone with the link can read that saved copy without signing in; it is not a client portal. The API must have SMTP configured to send email. **Email sent** means the provider accepted the message, not that the client received it. Each saved copy gets one attempt: if delivery is not confirmed, verify with the client before saving and sending a fresh copy.

![Saved discharge instructions marked Email sent with the confirmed recipient](images/discharge-instructions.jpg)

## Staff tasks

From a visit's **Staff tasks** section, enter a task title, choose an active staff member with task access, set a **Due date**, and add optional **Internal notes**. Select **Create task**. From the sidebar **Staff tasks** queue, filter by **Open**, **Overdue**, or **Completed**, or choose **Only tasks assigned to me**. Select **Mark complete** to close an open task.

For staff with task access who can view daily metrics, **Overview** links to the queue from **Overdue tasks**, which counts incomplete tasks due before today in the clinic's time zone. A task due today is not overdue. Staff with task access but no clinical record access can use the **Staff tasks** action on the checked-in appointment in [Schedule](Schedule) or follow the patient link from the queue. These links open the visit's tasks, not the SOAP note or patient chart.

![Receptionist's task-only visit screen with an assignment form and an overdue follow-up](images/staff-tasks.jpg)

## Clinical templates

Open **Clinical templates** from the sidebar without opening a visit. Staff with template management access can use this editor even without permission to read or write visits. Choose one of the three consent templates or the discharge template, edit **Title** and **Template text**, and select **Save template**. Keep this location's shared templates generic and add patient-specific details at the visit. Changes do not affect existing forms or instructions. SOAP templates are still managed separately from [Visit notes](Visit-Notes).

![Standalone Clinical templates editor with the anesthesia template selected](images/clinical-templates.jpg)

## Export a patient record

In **Patient chart**, select **Export record**, choose **PDF** or **Structured JSON**, and select **Download record**. Set **From date** and/or **Through date** to limit the export, including the dates selected, or leave both blank for all available history.

The export includes patient details, visit summaries, signed SOAP notes and addenda, signed consent text, discharge instructions, vaccinations, issued prescriptions, structured lab orders and results, and chart entries other than communications. Consent and discharge entries use the clinic-local appointment date, while lab results use their clinic-local observation date. The export excludes SOAP and consent drafts, billing, staff tasks, communications, and attachment files, including separate consent PDFs. Check the patient and contents before sharing the downloaded file through an approved channel.

![Export clinical record dialog with From date, Through date, and Format fields](images/clinical-record-export.jpg)

## Share a patient record

With clinical read and export access, open **Patient chart → Export record → Share via email**. Set the same optional date filters, then enter a recipient email and optionally a name, recipient type, and note. **Use owner email** fills in the current owner's details when available. Select only the clinical attachments you want to share, choose an expiry of 1–30 days (default 7), and select **Share clinical record**.

The link opens a saved summary PDF and only the selected files; it is not a portal invitation and does not require sign-in. Anyone with the link can use it until expiry or revocation, so verify the recipient and tell them not to forward it. If SMTP is not configured, use **Copy share link** and send it through an approved secure channel. If email delivery could not be confirmed, check with the recipient before sending it manually.

**Recent shares** shows delivery status, expiry, and views of the share page. Use **Revoke** to block future access; this does not recall previously downloaded copies. Ownership transfers also revoke existing links. Creation and revocation are audited, and the delivery outcome appears in the patient's [communication log](Clients-and-Pets#communication-log).
