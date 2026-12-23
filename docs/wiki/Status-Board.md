# Status board

The **Status board** shows visits in five lanes: **Expected**, **Checked in**, **In care**, **Ready to pay**, and **Checked out**. A visit carried over from a different clinic-local date displays its date.

1. Select **Check in** when the patient arrives.
2. Use **Move to room** and **With doctor** as care progresses. Select **Visit notes** to chart or open the [clinical workflows](Clinical-Workflows) if your role allows it. Staff with task access but no chart access can open **Staff tasks** for the visit instead.
3. Select **Ready for checkout** to move the visit into **Ready to pay**. Use [Checkout](Checkout) to post the invoice and record any payments received. Posting moves the visit to **Checked out** even if the invoice has a balance due. Open **Receipt** to review the balance or record another payment later.

For an admitted patient, [discharge from Inpatient](Inpatient#discharge) before posting the final invoice or canceling the appointment.

The board shows a primary action. Use the appointment's **Change status** menu in [Schedule](Schedule) for other available transitions. The connection indicator reports when updates are live or reconnecting; if updates are delayed, check that your connection is back before relying on the displayed state.

![The five status board lanes, with a patient in care](images/status-board.jpg)

## Send an owner update

On an appointment card, select **Owner update**, choose **SMS** or **Email**, and write a short message or edit a preset. Select **Send update**. This is separate from moving the patient between lanes; changing a visit status does not send this message automatically.

The app checks the patient's current owner, their channel opt-in and primary contact details, and any SMS opt-out. It blocks messages for deceased patients. The dialog shows recent appointment updates and any delivery error. **Sent** means the provider accepted the message (or the demo simulated it), not that the owner received it. If delivery is uncertain, check with the owner before resending. Updates also appear in the [patient communication log](Clients-and-Pets#communication-log).

## Emergency triage summary

The interactive board counts waiting walk-ins by **Critical**, **Urgent**, and **Stable**. The counts refresh every 15 seconds; patients leave the counts when they start treatment or otherwise stop waiting. Choose **Open triage queue** to register or update a walk-in in [Emergency triage](Schedule#emergency-triage).

## Wall TV view

Sign in with an account that can view the status board, then choose **Wall TV view** from **Status board** or [Inpatient](Inpatient), or open `#wall` directly. This is a read-only display for a staff-area TV, not the interactive board. It shows a clinic-local clock and the **Waiting**, **In Exam**, **Treatment**, and **Ready for Checkout** lanes. Admitted patients appear in **Treatment** rather than a visit lane and also appear in **Inpatient Ward**, with their ward, cage, care team, and any overdue treatment count. If there are more cards than fit, the pages rotate every eight seconds.

Server-sent events (SSE) trigger immediate refreshes. The display also polls every 15 seconds, including when the live connection drops. If a refresh fails, the board flags that it is showing the last update when one is available. Choose **Exit wall view** to return to the interactive board. The TV view uses a normal staff session, so be prepared to sign in again if it expires.

![Wall TV view with four visit lanes and an inpatient ward card highlighting overdue treatments](images/wall-board.jpg)
