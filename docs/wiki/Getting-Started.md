# Getting started

To try the local demo, install Node.js 22.12+ and Docker with the Compose plugin, then run this from a checkout of [the repository](https://github.com/mageru/openvetclinic):

```sh
npm ci
npm run demo
```

Open [http://localhost:3000](http://localhost:3000). Choose **Alex Rivera** (Admin) under **Demo clinic quick sign-in** to try the full walkthrough.

1. In [Clients & pets](Clients-and-Pets), find or create a client and pet.
2. Use **Book** or go to [Schedule](Schedule) and select **Book appointment**. Book for the current clinic-local date so the appointment appears on the board.
3. On the [Status board](Status-Board), choose **Check in**, then **Move to room** and **With doctor**. In [Visit notes](Visit-Notes), insert the visit-type template, review the default exam findings, and watch the draft autosave. Select **Sign note**, then **Sign and lock**; try **Add addendum** to record a correction without changing the original.
4. In **Clients & pets**, open the client's **Account & Ledger** and record a small fictional deposit. Back on the board, select **Ready for checkout**, then open [Checkout](Checkout). Add a charge, apply the deposit as credit, and record a second fictional payment or leave a balance due. Review the entries on the receipt.

To try [labs and attachments](Labs-and-Attachments), open the same patient's chart, place a fictional lab order, and enter a result. Assign the order to Alex Rivera to find it in **Lab results** under **My queue**. You can also upload a sample file from the chart or checked-in visit.

To try [Inventory](Inventory), enable **Track inventory** on a demo product in **Price catalog**, then receive a fictional lot before recording the product as completed work. Check **Stock on hand** before and after recording the charge.

The seed clinic uses America/Chicago time and USD. **Overview** shows today's appointments and the clinic's daily activity at a glance. Different [roles](Roles-and-Permissions) see different actions.

Press Ctrl+C in the terminal to stop the app and run `docker compose stop` to stop PostgreSQL without deleting the demo data. See [Development](Development) for separate setup and test commands.
