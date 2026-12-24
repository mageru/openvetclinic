# Dental and Anesthesia

Open **Visit notes** on a checked-in appointment, then choose **Dental chart** or **Anesthesia**. Staff with clinical read access can review the records. Changing them requires clinical write access and an open appointment. See [Roles and permissions](Roles-and-Permissions).

## Dental chart

1. Verify **Chart species**. The adult Modified Triadan chart has 42 teeth for a canine and 30 for a feline, labeled from the patient's right and left. The app infers the chart from dog/canine or cat/feline in the patient record. If it cannot infer the species, select **Canine** or **Feline** and choose **Save dental chart** before adding entries. Use the same button to save chart-wide notes. You cannot switch to a chart that omits teeth with recorded entries.
2. Select a tooth. Record a finding, a procedure, or tooth notes, and optionally select a catalog item and provider. Choose **Add tooth entry**. A tooth can have multiple entries.
3. Review **Recorded tooth entries**. If you delete an entry, the app also excludes any still-included draft charge sourced from that entry and reverses any stock deducted by that charge.

![Adult Modified Triadan dental chart with a selected tooth and recorded entries](images/dental-chart.png)

## Anesthesia record

Set **ASA status** (1–5) if recorded. Add separate drug rows under **Pre-medication**, **Induction**, and **Maintenance**; each row has a drug, dose, route, and time. Record airway notes, fluid rate in mL/hr, recovery status, extubation time, and recovery notes. You can also link a catalog item and provider.

Choose **Save anesthesia record** to save these fields separately from SOAP and the monitoring entries. The editor sends the last loaded timestamp as `expected_updated_at`. If another save changed the record, the API returns 409 rather than overwriting it; reopen the record and review the latest version before reapplying your edits.

## Timed monitoring log

Choose **Add monitoring entry** to save an observation with at least one vital, an anesthetic plane, or a note. The log can record heart rate, respiratory rate, SpO₂, EtCO₂, temperature (°C), systolic/diastolic/mean blood pressure, vaporizer (%), oxygen flow (L/min), plane, and notes. Use **Delete** beside an incorrect entry.

Enter observation, drug, and extubation times in your device's local time. Leave **Observed at** blank to use the current time when saving. The monitoring log lists observations chronologically in clinic time.

![Anesthesia timed monitoring log with timestamped vitals and observations](images/anesthesia-log.png)

Charting alone does not post charges. Use **Charge reconciliation** below the visit's **SOAP note** or in [Checkout](Checkout#missed-charge-check) to review and capture unbilled procedures.
