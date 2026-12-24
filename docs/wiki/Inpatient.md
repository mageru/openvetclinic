# Inpatient

Open **Inpatient** (`#inpatient`) for the current census. Each admission shows the patient, ward and cage, care team, expected discharge, and overdue treatment count. Select **Include discharged** to find past admissions and review their read-only flowsheets.

## Admit a patient

1. Check the patient in from the [Status board](Status-Board) or [Schedule](Schedule), then choose **Admit patient** in **Inpatient**.
2. Select the active appointment and expected discharge date. Enter the ward and admission reason, select an available cage compatible with the patient's species and an attending veterinarian, and optionally assign a technician.
3. Optionally select an estimate revision from that visit. After an ownership transfer, use an appointment for the current owner and an estimate issued after the transfer. Depending on your [permissions](Roles-and-Permissions#inpatient-and-wall-tv-view), you can link an existing deposit for the client or record a new deposit. Linking does not approve the estimate or apply the deposit to the invoice.
4. Select **Admit patient** to open the flowsheet. Admission blocks the kennel on the boarding calendar through the expected discharge date, inclusive. A patient or cage cannot have two active admissions, and a conflicting boarding reservation or kennel block prevents admission. Boarding cannot check in an active inpatient or put another patient in their cage, even if the stay runs past the expected discharge date. Staff can still edit future boarding reservations outside the blocked dates.

## Chart hourly care

The patient banner stays visible as you scroll the flowsheet. Confirm the patient's identity before documenting treatment.

- Choose **Open flowsheet** and select a **Treatment date**. The 24-hour grid uses clinic-local time and labels entries **Scheduled**, **Overdue**, **Done**, or **Skipped**. Due slots that have not been documented are highlighted once their scheduled hour starts. The census overdue count includes open slots from earlier days of the admission.
- Select **Add treatment order**, choose a category (medication, fluids, feeding, walk, vitals, or procedure), and enter a title, any instructions, and one or more hours to repeat each day. To bill the treatment, select a catalog item and quantity. The order is labeled **Auto-charge**.
- Open a slot once its hour starts, choose **Done** or **Skipped**, and add notes or, on a vitals order, readings. Select **Save treatment**. A catalog-linked **Done** slot with the required permissions creates one draft visit charge and shows **Charged**. Saving the same slot again does not add another charge. **Skipped** does not charge; you cannot mark an already charged slot **Skipped**.
- Choose **Stop** on an order to remove pending slots and overdue alerts while retaining recorded treatments and charges.

![Hourly treatment grid with overdue slots and a fluid therapy slot marked Done and Charged](images/inpatient-flowsheet.jpg)

## Send an owner update

On an active patient's **Flowsheet**, staff with clinical write access can select **Owner update** and send a short SMS or email. The same [consent and deceased-patient checks](Status-Board#send-an-owner-update) apply as on the Status board. **Recent updates** here is specific to the admission; those messages are excluded from the Status board's appointment update history but remain in the patient's communication log.

## Discharge

Choose **Discharge** on the census card or flowsheet, add discharge notes if needed, and confirm. This ends the admission, releases the kennel block, and makes the flowsheet read-only. Discharge is separate from canceling an appointment or completing [checkout](Checkout); both cancellation and final invoice posting are blocked while the patient is still admitted.

For a read-only team display, choose [Wall TV view](Status-Board#wall-tv-view).
