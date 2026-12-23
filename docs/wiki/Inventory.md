# Inventory

Use **Inventory** to check stock by lot and location, or **Reports → Stock report** to review stock over a date range. Inventory management requires `catalog.manage`; the report requires `reports.financial`. The demo starts with one clinic location. If other locations are configured, the selector shows stock from the active catalog held at the selected location.

## Set up a product or bundle

- In **Price catalog**, add or edit a **product** and enable **Track inventory**. Enter its **Dispense unit** (for example, dose), optional barcode and purchase unit (for example, box), and the number of dispense units in each purchase unit. A box of ten doses adds ten doses when received. Barcodes must be unique within the catalog location.
- Enter **Cost per purchase unit** and, optionally, **Standard markup %**. When no standard fee is effective, the standard unit price is purchase cost divided by units per purchase, plus the markup, rounded to the currency's minor unit. An effective standard fee takes precedence; other fee levels still use scheduled fees.
- Choose **bundle** and use **Add component** to add distinct active products or services and their quantities. Bundles cannot contain other bundles. Saved estimates and completed charges snapshot component quantities and prices rather than repricing from the current catalog. The estimate shows a bundle line priced from its components; **Completed work** lists the components under the charge, and checkout expands them into individual invoice lines. A component quantity is multiplied by the number of bundles.
- A bundle with no components and an effective fee at the selected level still works as a single line.

## Receive and reconcile stock

Choose a location, then use **Record stock movement**. Enter a **Reason** for each action:

| Action | Quantity to enter |
| --- | --- |
| **Receive lot** | Whole purchase units of an active tracked product. Enter the lot number and, if known, the expiry date. You cannot receive an expired lot or change a previously received lot's expiry. |
| **Stock count** | The actual number of dispense units on hand in the selected lot, including zero. The ledger records the difference from the previous balance. |
| **Adjustment** | A signed change in dispense units. Enter a negative value to remove damaged or missing stock, or a positive value to add stock. |
| **Transfer** | The number of dispense units to move from the lot to a different location in the same clinic with matching currency. Both sides are recorded together against the same lot. |

**Stock on hand** shows balances in dispense units. Positive balances with expiry before the location's current date are marked **Expired**; those expiring today or within 30 days are marked **Expiring soon**. Select **Expired or expiring in 30 days** to show only those lots. **Recent movements** lists receipts, counts, adjustments, both sides of transfers at their respective locations, usage, and reversals. Corrections add ledger entries rather than editing past movements. Stock cannot go below zero.

![Inventory showing on-hand lot quantities, an expiry warning, and recent movements](images/inventory.png)

## Stock used in a visit

- Recording a completed charge uses tracked stock at the appointment location, including tracked bundle components. This also applies when recording completed items from an approved estimate, but creating or approving the estimate itself does not use stock. Charges draw from the earliest-expiring available lot first, then undated lots; insufficient unexpired stock prevents the charge.
- When you **Save vaccination** for a tracked catalog item, select an available **Stock lot**. Saving uses one dispense unit from that lot and records the lot number and expiry on the vaccination for traceability. If you also bill the vaccine, record the vaccination before recording its charge: a matching, not-yet-linked vaccination for the same product and patient covers one unit of the charge. The match uses the same appointment or, for a vaccination with no appointment link, the appointment's clinic-local date. Any remaining units on the charge are deducted normally.
- [Checkout](Checkout) posts prices and payments without deducting stock again. If you exclude a charge before checkout, stock used by that charge is returned to its original lots. Vaccination usage is not reversed by excluding the charge.

## Stock report

Choose a location and an inclusive **From** and **Through** date, then select **Run report**. Dates use the selected location's time zone, and **Through** cannot be in the future.

- **Closing value** is closing dispense units multiplied by current cost per dispense unit (current catalog purchase cost divided by units per purchase), not historical lot acquisition cost.
- **Turnover** is net units used (usage less charge reversals) divided by the average of opening and closing units. Opening stock is the balance before **From**; closing stock includes movements through **Through**. Turnover is blank when the average is zero.
- **Expired and expiring stock** includes lots with a positive balance as of **Through** that are expired or expire within 30 days of that date.
- **Shrinkage** counts negative stock-count and adjustment movements in the period, valued at current cost. Usage, transfers, and positive corrections are not shrinkage.

![Stock report showing closing value, turnover, shrinkage, and an expiring lot](images/stock-report.png)
