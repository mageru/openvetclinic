# Labs and attachments

Open the **Patient chart** from **Clients & pets** or a checked-in visit. The **Labs** tab shows lab orders, analyte results, review status, and trends. The chart summary shows up to three recent lab orders, with returned results ahead of orders that have no results yet.

## Place an order and enter results

Patient-specific lab dialogs show the patient identity summary. Check it before placing an order, saving results, or signing off.

1. In **Labs**, select **New lab order**. Choose **In-house** or **Reference lab**. Provider suggestions include **In-House Analyzer**, **IDEXX**, **Antech**, and **Zoetis**; you can also type a custom provider. Pick a preset panel or enter a custom panel code and name, assign an active doctor, and add the specimen, accession number, and notes as needed.
2. The order starts as **Ordered**. Use **Mark collected** or **Mark in progress** as work proceeds. A collected order can move to **In progress**. You can cancel from any of these three states, but not after results are entered.
3. Select **Enter results**. Enter a numeric value, a text observation, or both for each analyte. Add units, numeric limits or reference text, and the observation time if known. Saving results moves the order to **Resulted**; you can add another batch until it is reviewed. Cancelled and reviewed orders don't accept new results.

Staff enter results manually for both destinations. Creating an order does not transmit it to a provider or analyzer, import results, or create a charge.

The default flag compares the numeric value with any supplied numeric limits and marks out-of-range values **Low** or **High**. Select a flag explicitly to record a lab-reported **Critical low** (CRIT LOW), **Critical high** (CRIT HIGH), **Abnormal**, or another reported flag. Non-normal results show a warning icon and text, not color alone. **Lab trends** displays an inline chart when at least two numeric results share an analyte code and unit. The chart shades the latest numeric reference range, when available; **Trend values** lists individual observations and flags.

![Creatinine trend with a shaded reference range, flagged values, and the expanded Trend values list](images/lab-trends.png)

## Review results and log client follow-up

1. In the staff sidebar, select **Lab results** (`#labs`). The queue opens to **Pending review**. Staff who can sign off start in **My queue**; other staff start in **All doctors**. Use **All doctors** for the clinic-wide queue, **Abnormal only** to narrow the results, or **Needs client follow-up** to find reviewed orders with no contact logged.
2. An Admin or veterinarian with `clinical.sign` can select **Review & sign off** from the queue or the chart's **Labs** tab. Check the results, add optional review notes, and select **Sign off**. The app records who reviewed the order and when; if new results arrived after the dialog opened, refresh and review them before signing.
3. After sign-off, staff with `clinical.write` can select **Log client follow-up**. Choose phone, SMS, email, in person, or portal, and enter a summary of the contact. This records communication already made; it does not send a message. The first entry removes the order from **Needs client follow-up**. Later entries are retained, and the order shows the most recent.
4. An Admin or veterinarian with `clinical.write` can also choose **Send email** or **Send SMS** in the queue after sign-off. Check the recipient, enter a message, and send. The API needs the matching provider configured and an eligible contact. Accepted sends count as follow-up; an unconfirmed send appears in the communication log but does not mark follow-up complete. Check with the owner before retrying.

![Lab results queue filtered to My queue and Pending review, with abnormal results and a Review and sign off button](images/lab-results-queue.png)

## Add a clinical attachment

- Open **Attachments** in a checked-in visit to upload or view files for that appointment. Open **Attachments** in the patient chart for all of the patient's files at the clinic, including files not tied to a visit. Attachments also appear in the chart timeline.
- Select **Upload attachment**, enter a title, choose a category (Photo, PDF, Lab report, Radiograph, Consent, or Other), and add optional notes. Choose a file or select **Capture from camera** on a supported device to request its rear camera.
- Upload JPEG, PNG, WebP, or PDF files up to **4 MB** each (4,194,304 file bytes). The server checks that the file matches its declared type. Radiographs can be attached in a supported format; this is not a DICOM viewer or PACS integration.
- Use **Preview** or **Download** to access the file. Uploading and deleting require `clinical.write`; viewing the list or file requires `clinical.read`.

![Upload clinical attachment dialog with file picker and Capture from camera control](images/clinical-attachments.png)

See [Roles and permissions](Roles-and-Permissions) and the [API reference](API#lab-orders-and-results).
