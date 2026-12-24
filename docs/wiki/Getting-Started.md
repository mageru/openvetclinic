# Getting started

To try the local demo, install Node.js 22.12+ and Docker with the Compose plugin, then run this from a checkout of [the repository](https://github.com/openvetclinic/openvetclinic):

```sh
npm ci
npm run demo
```

Open [http://localhost:3000](http://localhost:3000). Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the full walkthrough.

To try the [client portal](Client-Portal), open **Client portal** on the sign-in page. In the local demo without SMTP, use `olivia@example.test` and follow the demo sign-in link.

## Use a keyboard or touch screen

On the staff workspace, sign-in, client portal, and online booking screens, press **Tab** to reveal **Skip to main content** before moving through navigation. Use it to jump to the main screen area. Focus indicators show the active control, and shared dialogs expose their titles and any instructions to assistive technology. Appointment badges pair symbols with written statuses so color is not the only cue.

On tablets and devices with coarse touch pointers, controls such as compact actions, board handles, and flowsheet cells have targets at least 44 by 44 CSS pixels.

## Search the workspace

Select **Search** in the header or press **Ctrl+K** (**Cmd+K** on Mac). Do this from any signed-in workspace screen to find permitted screens, quick actions, clients, pets, and invoices. Type part of a name, phone number, microchip, or an invoice number, or try an action such as **Book appointment**. Available results depend on your [permissions](Roles-and-Permissions#workspace-search).

Use **↑** and **↓** to move through results and **Enter** to open the highlighted item. Press **Escape** to close the palette and return focus to the previous control. If leaving a chart would discard an unsaved entry, the app asks before navigating; cancel to stay on the chart.

![Command palette showing a pet match and a highlighted invoice result](images/command-palette.png)

## Demo walkthrough

1. In [Clients & pets](Clients-and-Pets), find or create a client and an active pet. In **Edit client**, add a fictional household member and tag, then try **Client details** and **Filter by tag…**.
2. Use **Book** or go to [Schedule](Schedule) and select **Book appointment**. Book for the current clinic-local date so the appointment appears on the board.
3. On the [Status board](Status-Board), choose **Check in**, then **Move to room** and **With doctor**. In [Visit notes](Visit-Notes), insert the visit-type template, review the default exam findings, and watch the draft autosave. Select **Sign note**, then **Sign and lock**; try **Add addendum** to record a correction without changing the original.
4. Try the [clinical workflows](Clinical-Workflows) for the same visit: prepare and sign a fictional consent, download the archived PDF, save discharge instructions, and assign a **Staff tasks** follow-up. Sending discharge email requires SMTP; use fictional addresses with a local mail catcher.
5. In **Clients & pets**, open the client's **Account & Ledger** and record a small fictional deposit. Back on the board, select **Ready for checkout**, then open [Checkout](Checkout). Add a charge, apply the deposit as credit, and record a second fictional payment or leave a balance due. Review the entries on the receipt. Open **Search** and enter its invoice number (for example, `#123`) to return to checkout for that visit. In **Patient chart**, try **Export record**.
6. Find **Maple** in **Clients & pets** and open **Chart → Vaccines & Recalls**. Sign the sample rabies vaccination and download its PDF. See [Vaccines and recalls](Vaccines-and-Recalls) to try the follow-up queue and postcard export.

To see what pet owners can do, watch the [client portal walkthrough](https://github.com/openvetclinic/openvetclinic#client-portal). It covers magic-link sign-in, household records, appointment requests, and how a veterinarian approves a refill in the staff queue.

For inpatient care, open [Inpatient](Inpatient) and choose **Open flowsheet** for a seeded admission. To try a new admission, check a patient in and admit them before checkout. Select **Wall TV view** to see the [read-only board](Status-Board#wall-tv-view).

To try [labs and attachments](Labs-and-Attachments), open the same patient's chart, place a fictional lab order, and enter a result. Assign the order to Alex Rivera to find it in **Lab results** under **My queue**. You can also upload a sample file from the chart or checked-in visit.

To try [Inventory](Inventory), open a demo product's **Item details** in [Price catalog](Price-Catalog) and enable **Track inventory**, then receive a fictional lot before recording the product as completed work. Check **Stock on hand** before and after recording the charge.

In **Staff roster**, open [My roster](Schedule#view-your-personal-roster) to see your own upcoming shifts and unread schedule changes. As the demo Admin, try a [multi-week rotation](Schedule#apply-a-multi-week-rotation) or [on-call assignment](Schedule#plan-and-hand-off-on-call-duty) for a demo staff member, then view the notice from that staff member's account.

Use separate fictional records to try [duplicate merges, ownership transfers, and bereavement](Clients-and-Pets#merge-duplicate-records). Merges remove the source record, and marking a pet deceased cancels upcoming booked or confirmed appointments. To try a sympathy card without SMTP, choose **Log a card sent outside the app** under **More… → Ownership & bereavement**.

The seed clinic uses America/Chicago time and USD. **Overview** shows today's appointments and permission-filtered metrics. Open [Reports](Reports) to see the clinic's daily snapshot, review a date range on another tab, or try **Export CSV** as the demo Admin. With staff task access, the **Overdue tasks** card opens the clinic task queue. Different [roles](Roles-and-Permissions) see different reports and actions.

To try the overnight theme, select **Dark mode** at the bottom of the sidebar, or choose **Switch to dark mode** in the palette. See [Account](Account#appearance) for how the preference is saved.

After leaving part of a fictional invoice unpaid in [Checkout](Checkout), open [Reports → Accounts Receivable](Accounts-Receivable) to see its balance in **0–30 days** and download a statement PDF. To try the accounting exports as the demo Admin, open **Reports → Financial**, apply a range that includes the invoice date, and choose **Export QuickBooks CSV** or **Export Xero CSV**.

As the demo Admin, open [Clinic settings](Schedule#clinic-settings) to review the seeded hours, closure, rooms and equipment, and dental or surgery requirements. In Schedule, try **Week** to see hours and closures, then **Day (Rooms)** to see assigned visits and equipment usage. Book a fictional patient during open hours, then open **Reschedule** to change the duration and verify the new time range.

With a separate fictional patient, choose [Send intake form](Schedule#pre-visit-intake-forms) in Schedule, select **Link only**, and open the copied link to submit sample answers. Check the patient in and review the submission under **Visit notes → Communications & intake**. On the Status board, try [Owner update](Status-Board#send-an-owner-update) using an opted-in fictional contact and an unconfigured delivery channel so no real message is sent. Review the result in the [communication log](Clients-and-Pets#communication-log).

To try [wellness plans](Clients-and-Pets#wellness-plans), create a tier with one catalog service, enroll a fictional active patient with consent, and add that service as completed work. Select **Apply wellness benefits** in checkout and verify the savings on the receipt. Add a fictional policy from the patient's **More…** menu, then create a [draft insurance claim](Checkout#pet-insurance-claims) on the posted invoice and download its form. Nothing is sent to an insurer.

As the demo Admin, open [CSV clinic import](Clients-and-Pets#csv-clinic-import). For a quick rehearsal, preview small fictional client and pet files, apply the clean preview, then preview the same source and IDs again to see them marked **Already imported**. Use **Clinic CSV export** on the same page to download an audited snapshot. The tool also supports pricing catalog, opening balances, appointments, and reminders.

Press Ctrl+C in the terminal to stop the app and run `docker compose stop` to stop PostgreSQL without deleting the demo data. See [Development](Development) for separate setup and test commands.
