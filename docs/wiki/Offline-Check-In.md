# Offline schedule and check-in

Open the built staff workspace while connected and signed in. Load the schedule or status board you need and open any patient charts you may need to reference. If the clinic server becomes unreachable, the **Offline** banner tells you that the workspace is showing previously loaded data.

## Read the last loaded view

Use [Schedule](Schedule#offline-schedule-and-check-in) or [Status board](Status-Board) to see the last loaded appointments for that date or view. Open **Patient summary** where available to read a previously loaded summary. A date, view, or patient you have not loaded may be unavailable. The app does not offer full charts, lab results, attachments, new bookings, signing, prescribing, or checkout offline.

Cached reads are limited to the current staff account, clinic and location, and to the browser tab's cached session. They expire no later than the session's absolute or idle limit. Use a trusted clinic device: the app stores snapshots in browser session storage, not in an encrypted offline database.

## Queue an arrival

1. Choose **Check in** on an eligible cached appointment in the schedule or board. You need the usual appointment status permission. Confirm an early arrival if prompted.
2. **Queued offline** means the arrival is saved on this browser, not confirmed at the clinic server. The local board can show the arrival before the visit exists on the server. Check-in is the only queued change.
3. On reconnect the same staff account syncs automatically once authenticated, or you can choose **Sync now** while connected. If the appointment already has a visit, sync can reconcile the existing visit rather than create another. Cancellations, no-shows, or other conflicts can appear next to the failed entry while other queued check-ins continue.
4. Review a failed entry against the live schedule. Choose **Dismiss failed check-in** after resolving it. Dismissing removes only the local queue entry; it does not change the server appointment.

Queued arrivals can survive reloads and tab close in the same browser. Deliberate sign-out clears the staff account's queued check-ins and snapshots, so sync before signing out if you need to keep them. If you sign out offline, reconnect to finish signing out of the server. See the [deployment checklist](Admin-Deployment#verify-offline-operation) for shared-device and outage testing.
