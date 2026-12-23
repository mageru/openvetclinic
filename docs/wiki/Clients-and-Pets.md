# Clients & pets

Choose **Clients & pets** in the sidebar. Search by client or pet name, client phone, or microchip. Check for an existing record before adding another one.

- **New client**: Enter the client's full name and optional phone and email, then select **Save client**. Use **Edit client** to update an existing record.
- **Add pet**: On the owner's card, enter the patient's name and species. Add breed, sex, birth date, microchip, and patient alerts as known, then select **Save pet**. Use **Edit** on the pet row to make corrections.
- **Book**: Open the booking dialog with the pet already selected. See [Schedule](Schedule).

A nonempty microchip cannot be shared by two active patients. If a chip is already in use or was cleared for review in an older database, verify the chip against the patient before making corrections.

With clinical read access, open a patient's **Chart** to see recent labs, the **Labs** and **Attachments** tabs, and attachments in the timeline. See [Labs and attachments](Labs-and-Attachments).

When recording a vaccination in the patient's chart, select its catalog item and, for a stock-tracked product, an available **Stock lot**. Saving records the lot number and expiry in vaccination history and deducts one dose from that lot. See [Inventory](Inventory#stock-used-in-a-visit) for how the visit charge avoids a second deduction.

## Account & Ledger

Choose **Account & Ledger** on the client's card with billing read access. Review the balance due, available credit, total recorded deposits, and tax status. The invoice list links to receipts; payment history includes deposits, payments, refunds, credit notes, and voids.

- **Record deposit** requires billing write access. Enter the amount and method of a deposit already received, with an optional payer name, processor-issued reference, or note. Never enter card details. A deposit increases available account credit; it does not pay an invoice until applied in [Checkout](Checkout).
- **Edit tax exemption** requires billing override access. Enter a reason when marking a client tax-exempt. Estimate revisions and posted invoices retain their own exemption snapshot; changing the client's setting does not change those records.

An audited client merge moves the source account's invoices and ledger entries to the surviving account. A patient ownership transfer does not move historical invoices or account credit; it moves booked and confirmed appointments and supersedes their prior estimates without deleting the approval history.

![The client account ledger with a deposit, available credit, and an outstanding invoice balance](images/clients-and-pets.jpg)
