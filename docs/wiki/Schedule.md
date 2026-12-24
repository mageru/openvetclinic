# Schedule

Open **Schedule** and use the arrows, the date field, or **Today** to select a clinic-local date.

1. Select **Book appointment**, or start from **Book** on a pet's record.
2. Select a patient if none is preselected, then choose the provider, visit type, date, and time. Enter the reason for the visit.
3. Review **Duration (minutes)** (5–480), **Room**, and any equipment. A visit type can require a room category and equipment. Leave the room unselected to let the app assign an available room when a category is required; required equipment is included automatically. Select **Book appointment** to save.

To move or resize a **booked** or **confirmed** visit, select **Reschedule**, edit the date, time, duration, or resource assignments, and save. Appointments cannot be dragged or resized with a pointer. The **Change status** menu offers available actions such as confirming, marking a no-show, or canceling with a reason. Checking in a future appointment asks you to confirm the patient is already there.

As you fill in a booking or reschedule form, the app checks the proposed slot for conflicts with clinic hours, closures, patient appointments, staff shifts and bookings, and room or equipment availability. For an hours or closure warning, choose another slot or, with `schedules.manage`, enter a **Scheduling override reason (audited)**. Staff shift overrides also require a reason but do not require `schedules.manage`. Patient, staff, room and equipment double-bookings cannot be overridden. The check does not reserve the slot; saving rechecks availability. For a recurring series, the preview checks the first slot only and saving checks every occurrence.

An active [inpatient admission](Inpatient) blocks cancellation. Discharge the patient first, then cancel from **Change status** if needed.

When a pet changes owners, its single-pet booked and confirmed appointments follow it; checked-in or completed visits keep their original owner. On a shared visit with eligible pets remaining, the app can remove the transferred or deceased pet and keep the visit for the remaining household, replacing the primary pet if needed. Bereavement cancels future booked or confirmed visits for that pet when no eligible pet remains and suppresses pending messages for the pet. See [Clients & pets](Clients-and-Pets).

After check-in, **Visit notes** opens the clinical workspace. If you have task access but not clinical record access, the appointment instead offers **Staff tasks** to assign and complete visit follow-ups without opening the chart. See [Clinical workflows](Clinical-Workflows) for the task queue and [Status board](Status-Board) for check-in through checkout.

## Multi-pet and video visits

In **Book appointment** or **Reschedule**, choose the primary pet, then select **Additional pets** from the same client record. A visit can include up to ten pets; deceased pets and pets with overlapping appointments cannot be booked. The same selection works for recurring bookings. Schedule and the client portal list all booked pets, but visit notes and checkout still use the primary pet.

Choose a telemedicine visit type to enter an optional HTTPS **Video link**; otherwise, new telemedicine bookings receive a generated link. Use the meeting link from the schedule. The external video service hosts the call.

## Calendar views

- **Day (List)** lists visits; **Day (Providers)** groups them in provider columns.
- **Day (Rooms)** groups visits by room, includes an unassigned column when needed, and summarizes equipment usage.
- **Week** shows Monday through Sunday, with local opening hours and closures. Select a day to return to the day calendar. The arrows move by a week in this view.

These views show the current clinic location only.

## Offline schedule and check-in

If the server is unreachable, Schedule shows previously loaded appointment views when the staff session is still valid locally. **Check in** queues an eligible arrival and shows **Queued offline** until it is reconciled. Other scheduling changes require a connection. See [Offline schedule and check-in](Offline-Check-In) for sync, failures, and sign-out behavior.

## Clinic settings

Open **Clinic settings** in the sidebar with either `branding.manage` or `schedules.manage`. Changes are audited.

| Section | What you can set |
| --- | --- |
| **Opening Hours** | Set regular local opening and closing times or mark a weekday closed. |
| **Holidays & Closures** | Add or remove a full-day or timed closure with a reason. Adding a closure flags overlapping booked or confirmed visits without canceling or moving them. Reschedule flagged visits or use **Dismiss review** to clear a flag without changing the booking. |
| **Rooms & Equipment** | Add or edit resources, choose their kind and category, or mark them inactive to prevent new assignments. |
| **Appointment Types** | Set default duration, color, provider role, assisting technician and procedure options, required rooms and equipment, eligible staff, telemedicine, and [online booking rules](Online-Booking#configure-online-availability). |
| **Species and breeds** | With `branding.manage`, manage clinic-wide [patient form suggestions](Clients-and-Pets#species-and-breeds). |

**Eligible Providers** limits primary and assisting staff for an appointment type across staff booking, rescheduling, waitlist offers, and online booking. Leave it empty to use role and availability rules without an additional staff restriction. **Eligible online providers** is a separate filter for online primary providers.

## Review portal appointment requests

Open **Refill queue → Portal appointment requests** to review pending [client portal](Client-Portal#request-an-appointment-or-refill) requests and the family's preferred date, time window, and reason. The request does not reserve a slot.

With booking permission, arrange the visit in **Schedule**, then return to the request and choose the matching **Upcoming booking** under the same patient, household, and appointment type. Select **Approve booking** to mark it scheduled. You can also **Decline** and leave an optional note for the client. Booking a visit alone does not close the request.

## Recurring appointments

In **Book appointment**, enable **Repeat visits**. Choose daily, weekly, every two weeks, or monthly, and enter 2–52 occurrences including the first visit. The first visit must be in the future. Each occurrence uses the selected clinic-local time, patient, visit type, care team, and duration. The app checks hours, closures, and resource and staff availability for every occurrence; if any fails validation, none are booked.

To cancel only one visit, use its **Change status** menu. To stop the series, choose **Cancel remaining series** on a visit in the series and confirm. Only future **Booked** or **Confirmed** visits are canceled, and visits with active inpatient admissions are skipped. Past visits and visits already in care are unchanged.

## Waitlist and earlier-slot offers

1. Open **Schedule → Waitlist** and choose **Add to waitlist**. Pick the patient, visit type, and acceptable dates. Optionally choose a preferred provider, morning or afternoon, and the existing appointment you want to move earlier.
2. Choose **Offer slot** to suggest an available time. A future cancellation can also queue an offer for the oldest eligible entry that matches the opening; a move into an earlier slot through the waitlist can trigger an offer for the slot it frees. Offers use the client's appointment email/SMS consent and channel preference, which the worker checks again before sending.
3. The message asks the client to call the clinic; it does not hold the time. The offer expires at the slot start or 24 hours after it was queued, whichever is earlier. Once a sent offer is accepted by phone, choose **Accept offer**. The app rechecks clinic hours, closures, staff, rooms and equipment. It books a visit or moves the linked appointment in place, preserving its duration. If the slot no longer works, no appointment is changed; waitlist acceptance does not support overrides.
4. Choose **Decline offer** if the client declines. A declined, failed, or expired offer returns the entry to **Waiting** if its date range is still open. Use **Cancel entry** if the client no longer wants an offer.

```mermaid
flowchart LR
    Waiting["Waiting"] -->|"Staff offer or eligible slot opens"| Offered["Offer queued"]
    Offered -->|"Consent and preference still allow delivery"| Sent["Offer sent; slot not held"]
    Offered -->|"Delivery fails or offer expires within date range"| Waiting
    Sent -->|"Declined or offer expires within date range"| Waiting
    Sent -->|"Staff accepts and slot is still available"| Booked["Visit booked or moved in place"]
```

## Procedure windows and messages

When booking or rescheduling a procedure, enter **Drop-off time**, **Pick-up time**, **Pre-op instructions**, and, if needed, **Fasting hours** (1–72). Times are on the procedure's clinic-local date. Drop-off must be at or before the procedure starts, and pick-up at or after it ends. Schedule and the status board show these details on the visit.

In **Reminders & Recalls → Appointment reminders**, staff with reminder management access can enable **Pre-op instructions** and **Fasting reminder** independently for email or SMS and set the lead time and template for each procedure type. These messages are off by default and use the client's appointment-message consent and preferred channel. The lead time is measured from drop-off or, if none is set, the procedure start. Fasting messages require recorded fasting hours and are sent only before fasting is due to start.

Templates support `{clinic}`, `{date}`, `{time}`, `{patient}`, `{drop_off}`, `{pick_up}`, `{fasting_hours}`, and `{pre_op_instructions}`. Preview the message before choosing **Save rule**.

## Pre-visit intake forms

On the appointment in **Schedule**, choose **Send intake form**. Select **New client form** or **History questionnaire**, then choose **Link only**, **SMS**, or **Email** and set an expiry (1–168 hours; default 48). Select **Create intake link**. Use **Copy link** to share it privately with the intended owner, or let the app send the invitation to the opted-in primary contact. The app blocks requests for cancelled or no-show appointments, deceased patients, or appointments for a former owner.

The link opens a form showing the patient and appointment without requiring a sign-in. Opening it does not use it up; the owner can submit it once before expiry. Use **Previous requests** to review status or **Revoke link** to invalidate an active link. A failed invitation attempt is shown separately from the link's status; confirm with the owner before resending.

Submitted answers appear in the patient chart and are attached to the visit when staff check the patient in. Review them in [Visit notes → Communications & intake](Visit-Notes#communications-and-intake).

## Emergency triage

Open **Schedule → Emergency triage** and select **Register walk-in**. Choose an existing patient and enter a chief complaint and priority. Add vitals, triage notes, and an active veterinarian if applicable. The queue sorts **Critical**, **Urgent**, then **Stable**, with the earliest arrival first within each priority.

- Re-triage a patient or assign a provider while the case is open. Refresh and review the current entry before retrying if another staff member changed it.
- Move a waiting patient to **In treatment**, or mark them **Left**. From **In treatment**, the case can finish as **Admitted**, **Discharged**, or **Left**. Use **Include resolved** to see closed entries; they cannot be edited.
- The chief complaint is visible to staff who can open the queue. Vitals and triage notes require clinical read access. The [status board](Status-Board#emergency-triage-summary) shows counts for patients still waiting.

## Attendance and no-shows

Open **Schedule → Attendance & No-shows** to review the policy and recent events. Staff who manage reminders can change the late-cancellation window and set separate optional fees for no-shows and late cancellations. The window defaults to 24 hours, accepts 0–168 hours, and is disabled at 0. Both fees default to zero.

Mark the appointment **No-show** using **Change status**. Attendance records a no-show at or after the appointment's start. A cancellation within the configured window and no later than the scheduled start records a late cancellation, including qualifying series and client-link cancellations. Fees are tracked here, not automatically invoiced or collected at checkout.

To waive an assessed fee, choose **Waive fee** in the event list or in the [client's attendance history](Clients-and-Pets#attendance-and-no-shows), then enter a reason. Waiving requires appointment status and billing override permissions; the event and the waiver remain in the history.

## Staff roster

Open **Staff roster** in the sidebar. With schedule read access, **Weekly roster** shows shifts, breaks, on-call coverage, and approved time off. Use **Time off** and **Shift swaps** for requests, and **Time clock** for actual hours worked. Without schedule read access, the workspace starts on **My roster** and also offers **Time clock**. [Credential expiry alerts](Team-and-Roles#credentials-and-skills) appear above the weekly roster, or above the clock for staff without schedule access.

### View your personal roster

Choose **My roster** to see your upcoming shifts, breaks, leave, and on-call duties in clinic-local time. The mobile-friendly cards start with today and the next 14 days. For an assigned duty, review the tier and escalation notes, then choose **Acknowledge** when available.

The tab shows an unread count for in-app shift-change notices. These include roster edits and removals, generated shifts, on-call assignments and handoffs, approved time off, and approved swaps that change your schedule. Choose **Mark read** on a notice or **Mark all read**. These are in-app notices, not email or text messages.

### Apply a multi-week rotation

1. As a schedule manager, open **Rotations → New rotation**. Name the template and choose **Weeks per cycle** (1–8). Add slots with a cycle week, weekday, local start and end times, and **Shift** or **On call**. An on-call slot here adds a roster block, not a primary or backup assignment; use **On-call rota** for tiered duties.
2. On an active template, choose **Apply rotation**, select an active staff member and start date, and enter **Weeks to schedule** (1–12). The cycle starts from the chosen date, placing each slot on its configured weekday within the corresponding seven-day period.
3. Review the created and skipped counts. Existing shifts, on-call blocks, and time off are not overwritten. New entries generate in-app notices; affected booked or confirmed appointments are flagged for review, not canceled. Editing or deleting a template does not rewrite shifts already created.

### Set coverage rules

As a schedule manager, open **Weekly roster → Coverage rules**. Choose **New coverage rule** or **Edit rule**, select weekdays, and set minimum counts for DVMs, technicians, kennel staff, or [staff skill tags](Team-and-Roles#credentials-and-skills). Enable the rule to apply it. Alerts appear by day on the weekly grid and use location-wide coverage regardless of the visible staff or role filters.

The baseline is one DVM and one technician per day. The migration adds this rule for existing locations, and the roster uses the same thresholds as a fallback on weekdays with no active rule. Counts are distinct active staff with a shift or on-call block that is not fully covered by time off; the warnings are daily headcounts, not a guarantee of continuous coverage.

### Plan and hand off on-call duty

Open **On-call rota** to review **Primary** and **Backup** duties, escalation notes, and acknowledgement status. A schedule manager can use **Assign on-call duty** for one date, or **New on-call rotation** to set a tier, same-day time window, ordered staff list, and **Days per staff member** (1–14). Choose **Generate duties** on an active rotation and set an inclusive date range of up to 93 days. Generation skips dates already generated for that rotation and windows that overlap a roster shift, on-call block, or time off for the selected staff member.

Only the assigned staff member can **Acknowledge** their duty. The rota flags inactive assignees and duties that overlap approved time off. To transfer a duty, choose **Handoff**, select a different available staff member, confirm the escalation notes, and choose **Confirm handoff**. The duty keeps its tier and time window, the new assignee must acknowledge it, and both staff members receive a notice. Review any flagged appointments after the handoff.

### Request and approve time off

In **Time off**, select the start and end dates and the daily start and end times, then choose **Submit request**. The dates are inclusive, and the same time window applies to each day. Staff can request their own leave; staff with schedule management access can also submit for another staff member at the same location.

Requests start **Pending**. A schedule manager can **Approve** or **Deny** a request, with an optional review note. The requester or a schedule manager can cancel a pending request. Approval adds time-off blocks to the roster and flags affected booked or confirmed visits for staff review; it does not cancel them. Denying or canceling a pending request does not change the roster.

### Request a shift swap

In **Shift swaps**, choose **Your shift** and a **Colleague**. Leave **Their shift (optional)** at **Coverage only** for a one-way handoff, or select one of their shifts for a two-way exchange. The requester and colleague can see the request. The requester or a schedule manager can cancel it while pending; only a schedule manager can approve or deny it.

Approval reassigns shifts and flags affected appointments for review. If a shift has changed or disappeared, the incoming shift conflicts with approved time off, or the reassignment overlaps another working shift, approval is rejected without changing the roster.

### Use the time clock and export payroll

1. Open **Time clock**, optionally enter **Shift notes**, and choose **Clock in**. Only one time entry can be open for you at the location.
2. Choose **Start break** and **End break** as needed, then **Clock out** at the end of work. Clocking out during a break ends it and counts the elapsed break time.
3. Use **From** and **To** in **Timesheet** to filter by clinic-local work date (the date you clocked in). Net hours exclude break time. Staff normally see their own entries; authorized readers can select **All staff**.

**Download payroll CSV** exports completed entries for all staff at the location in the selected date range, regardless of the timesheet's staff filter. It requires `schedules.manage`, `staff.manage`, or both `reports.financial` and `reports.export`. The CSV records work dates in clinic time and clock timestamps in UTC. See [Roles and permissions](Roles-and-Permissions#staff-and-roster-workflows).
