# Status board

The **Status board** shows visits in five lanes: **Expected**, **Checked in**, **In care**, **Ready to pay**, and **Checked out**. A visit carried over from a different clinic-local date displays its date.

1. Select **Check in** when the patient arrives.
2. Use **Move to room** and **With doctor** as care progresses. Select **Visit notes** to chart if your role allows it.
3. Select **Ready for checkout** to move the visit into **Ready to pay**. Use **Checkout** to record payment. A completed payment moves the visit to **Checked out**, where you can open **Receipt**.

For an admitted patient, [discharge from Inpatient](Inpatient#discharge) before posting the final invoice or canceling the appointment.

The board shows a primary action. Use the appointment's **Change status** menu in [Schedule](Schedule) for other available transitions. The connection indicator reports when updates are live or reconnecting; if updates are delayed, check that your connection is back before relying on the displayed state.

![The five status board lanes, with a patient in care](images/status-board.jpg)

## Wall TV view

Sign in with an account that can view the status board, then choose **Wall TV view** from **Status board** or [Inpatient](Inpatient), or open `#wall` directly. This is a read-only display for a staff-area TV, not the interactive board. It shows a clinic-local clock and the **Waiting**, **In Exam**, **Treatment**, and **Ready for Checkout** lanes. Admitted patients appear in **Treatment** rather than a visit lane and also appear in **Inpatient Ward**, with their ward, cage, care team, and any overdue treatment count. If there are more cards than fit, the pages rotate every eight seconds.

Server-sent events (SSE) trigger immediate refreshes. The display also polls every 15 seconds, including when the live connection drops. If a refresh fails, the board flags that it is showing the last update when one is available. Choose **Exit wall view** to return to the interactive board. The TV view uses a normal staff session, so be prepared to sign in again if it expires.

![Wall TV view with four visit lanes and an inpatient ward card highlighting overdue treatments](images/wall-board.jpg)
