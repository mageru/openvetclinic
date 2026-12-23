# Visit notes

Open **Visit notes** on a checked-in appointment. Record **Subjective**, **Objective**, **Assessment**, and **Plan**, plus weight if known.

Use **Dental chart** to record findings and procedures by tooth and **Anesthesia** to save the anesthesia record and log timed observations. These tabs save separately from the SOAP note. See [Dental and Anesthesia](Dental-and-Anesthesia).

Below the **SOAP note**, staff with charge write access can use **Production provider** under **Completed work** to attribute charges and **Missed-charge check** to review and capture unmatched charted procedures. See [Checkout](Checkout).

## Write a draft

- **Insert [visit type] template** appends starter text to the matching SOAP sections without replacing what you wrote. Templates are specific to the clinic location and visit type. A built-in starter is used if no custom template exists. Admins can use **Manage template** to change it without altering existing notes.
- In **Body-system exam**, each system starts at **Normal**. Review the defaults and mark any exceptions as **Abnormal** or **Not examined**.
- Under **Quick text**, append patient details to **Subjective**, recorded weight and vitals to **Objective**, or follow-up prompts to **Plan**. Review the inserted text before signing.

## Autosave and recovery

Edits autosave to the visit after a short pause. **Save draft** is still available. Until synced, changes are kept in this browser when local storage is available; they are not visible to other staff. If the connection drops, the open editor retries when it reconnects. If you close the tab or your session expires, reconnect and reopen the visit in the same browser with the same staff account. If multiple local drafts are available, use **Open recovered draft** to select one.

If someone else has saved or signed the note in the meantime, the editor stops syncing rather than overwriting their changes. Copy any local text you still need before selecting **Open saved note**, which discards the selected local draft. If the browser cannot store changes, save before leaving. Deliberately [signing out](Account) discards unsynced local drafts for your account.

## Sign and correct the record

By default, Admins and veterinarians can choose **Sign note**, confirm the patient and exam findings, then select **Sign and lock**. Signing requires some SOAP text or a recorded exam exception. Technicians can draft but cannot sign. A signed note shows the signer's name and signing time and cannot be edited.

To correct a signed note, select **Add addendum** under **Legal addenda**, enter the correction, and choose **Sign addendum**. This requires the same permissions as signing the note. The correction is appended with its own author's name and signing time; neither the original nor a signed addendum can be changed or deleted. A local correction can be reopened with **Resume addendum draft**. Signing either record requires a connection.

Checkout displays an advisory if a note is unsigned. For an admitted patient, record hourly care and discharge in [Inpatient](Inpatient); the discharge action there is separate from visit notes and discharge instructions. See [Checkout](Checkout).

Use the visit's **Attachments** tab to add photos, lab reports, PDFs, and other supported files without editing the SOAP note. Use the **Patient chart** link to place lab orders, enter results, or view trends. See [Labs and attachments](Labs-and-Attachments).

![Signed and locked SOAP note with read-only exam findings and an attributed correction in Legal addenda](images/visit-notes.jpg)
