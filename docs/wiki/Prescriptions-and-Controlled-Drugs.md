# Prescriptions and controlled drugs

## Prescribe from the patient chart

1. In **Clients & pets**, choose **Chart** for the patient and open **Prescriptions**. Review the patient's identity and active allergies.
2. Select **Write prescription** (signing permission required). Enter the drug, active ingredients, strength, dose per administration, route, frequency, duration, quantity to dispense, and refills. Select the controlled-substance schedule when applicable. Schedule II prescriptions cannot authorize refills; the API also enforces this when the drug and strength match a registered Schedule II bottle.
3. Review the final dose, ingredients, and applicable alerts against a current veterinary reference. Resolve any hard stops and give a reason if you override an interruptive warning, then select **Issue prescription**. The server checks the final directions again. An issued prescription records the prescriber and cannot be edited in place.
4. Select **Print label** from the prescription list to open the printable PDF. Issued prescriptions also appear on the chart timeline. Staff authorized to use **Export record** get issued prescriptions in both the PDF and JSON downloads, filtered by the clinic-local issue date.

Issuing a prescription does not dispense the medication or send it to an outside pharmacy. For a controlled dispense, record a separate entry in the bottle log.

## Review refill requests

Open **Refill queue** and select **Refill requests** if both queues are visible. Use **Status** to include past decisions and cancellations. Review the prescription, household, client note, eligibility, and remaining refills.

Staff with clinical signing permission can choose **Approve** or **Deny** on a pending [client portal](Client-Portal) request. Approval requires a living patient still in the requesting household and at least one remaining authorized refill. Approval uses one refill; denial requires a decision note and does not use a refill. Decisions record the reviewer and are visible in the portal. Approval does not issue a new prescription, dispense medication, or update the controlled-drug log.

## Calculate and review a dose

Open **Dose calculator** in **Prescriptions**, or use **Calculate dose** while writing a prescription. Enter the drug and active ingredients, route and frequency, weight in kg, and intended dose rate in mg/kg. The chart's latest recorded weight is prefilled when available; verify it. The calculator multiplies weight by the rate to return mg per administration and, where available, compares the rate with a reference range for that drug, species, route and frequency. **Use calculated dose** can copy the result into the prescription in mg when it fits the entry field.

- Active chart allergy matches and selected species contraindications block calculation and issuance. The checks recognize some brand, ingredient and drug-class names, but are not a complete allergy or interaction screen.
- A dose above a verified reference maximum is blocked; a dose below the minimum warns by default. Unsupported drug/species/route/frequency combinations are flagged as having no verified range, not assigned a default. The starter references are not a formulary.
- At issuance, the server checks the final dose against weight-based references when it can convert the dose to mg. For liquid strengths entered as **% (weight/volume)**, 1% w/v is 10 mg/mL. Some safety rules, such as the feline enrofloxacin daily limit, require a weight and a verifiable dose in mg or units that can be converted to mg.
- Medication amounts use ISMP-style notation: a leading zero for amounts below one (`0.5 mL`, not `.5 mL`), no trailing zeros (`5 mg`, not `5.0 mg`), explicit units, and spelled-out routes and frequencies. Recognized look-alike names use Tall Man lettering, such as **hydrALAZINE** and **hydrOXYzine**.

See [Visit notes](Visit-Notes) for SOAP rectal temperature advisories.

## Review clinical alerts

The patient chart and [one-step visit prescriptions](Visit-Notes#record-one-step-clinical-actions) use the same three alert tiers:

| Tier | What you do |
| --- | --- |
| **Hard stop** | Correct the issue before issuing. Examples include an active chart allergy or a dose above a verified maximum. A hard stop cannot be overridden or retired. |
| **Interruptive warning** | Correct the issue or record why it is safe to proceed. The override reason is audited. |
| **Passive info** | Read the inline guidance. No action or acknowledgment is required. |

Alerts explain what happened, why it matters, and what to do. Some offer a one-click correction, such as setting the draft dose to the verified reference maximum. Review the changed directions; applying a fix does not issue the prescription, and the server runs the checks again. Use [Clinical alert overrides](Reports#clinical-alert-overrides) to review what staff override.

## Record controlled-drug activity

1. Open **Controlled drug log** in the sidebar. An authorized signer selects **Register bottle** and enters a unique bottle identifier, drug, strength, schedule (II–V), lot, inventory unit and opening quantity, receipt date and reference, and supplier and registrant details.
2. Select the bottle. Record a dispense, waste, or physical count in the bottle's inventory unit. For a dispense, select an issued prescription matching the drug and strength and enter the client address and dispensing reference. The prescription quantity unit must match the bottle unit, and the dispense cannot exceed the authorization or the bottle balance. For waste, enter the reason or method; for counts, enter the observed amount and a reference or note.
3. Select **Send for witness**. Only one entry per bottle can be pending. A different authorized staff member signs in, reviews the entry, and selects **Witness entry** and **Confirm witness**. The recorder or another authorized staff member with signing permission can cancel a pending entry instead.
4. The recorded balance starts at the receipt quantity and decreases by the exact amounts of witnessed dispensing and waste. Pending or cancelled entries do not change it. A witnessed count compares the observed amount to the ledger balance without changing the balance. A mismatch shows an alert for the bottle until a later witnessed count agrees with the ledger; the earlier discrepancy remains in the history. Verify any discrepancy and follow your clinic's procedure.

Choose **Export bottle report** to download a per-bottle inspection CSV. It includes the receipt, dispensing, waste and counts; entry status (including pending or cancelled), amounts and balances, discrepancies, prescription and client details when applicable, and recorder and witness information. Protect this file as you would other records containing client and clinical information.

Controlled-substance compliance support is partial. The log and CSV support inspection preparation but do not certify DEA or state compliance or file reports. Validate clinic-specific recordkeeping, retention, reconciliation, and filing procedures before using the log operationally.

See [Roles and permissions](Roles-and-Permissions) for who can issue, record, witness and export. [PR #24](https://github.com/openvetclinic/openvetclinic/pull/24) shows prescription entry, an allergy block, and the witnessed bottle ledger.
