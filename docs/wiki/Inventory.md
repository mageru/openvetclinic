# Inventory

Use **Inventory** to check stock by lot and location, or **Reports → Stock report** to review stock over a date range. Inventory management requires `catalog.manage`; the report requires `reports.financial`. The demo starts with one clinic location. If other locations are configured, the selector shows stock from the active catalog held at the selected location.

The Inventory tabs are **Stock on hand**, **Reorder & par levels**, **Purchase orders**, and **Vendors**. Select the **Stock location** before checking balances, configuring reorder rules, or working with an order. Vendors are shared across the clinic; their product mappings belong to the active catalog.

## Set up a product or bundle

- In [Price catalog](Price-Catalog), choose **New item** for a new product, or open an existing product and choose **Item details**. Enable **Track inventory** under **Inventory & cost**. Enter its **Dispense unit** (for example, dose), optional barcode and purchase unit (for example, box), and the number of dispense units in each purchase unit. A box of ten doses adds ten doses when received. Barcodes must be unique within the catalog location.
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

## Vendors and vendor catalogs

Open **Vendors → New vendor** and enter the supplier name and any account number, contact details, or notes. To stop using a supplier, choose **Edit vendor**, clear **Active vendor**, and save. Inactive vendors remain visible for reference and cannot be selected for new orders.

On an existing vendor, use **Vendor catalog** to map an active stock-tracked clinic product to a **Vendor SKU** and **Purchase cost (minor units)** per purchase unit (for example, cents per box). Choose **Save catalog item** to add or update a mapping, or **Remove item** to delete it. Existing order lines retain their saved purchasing details.

## Reorder and par levels

1. Choose the stock location, open **Reorder & par levels**, and select **Configure** beside a product. Enter a **Reorder point** and a **Par level** (target), both in dispense units. Par must be at least the reorder point. You can set a preferred vendor and override its SKU for this location.
2. A product is **Low stock** when its nonexpired on-hand quantity is at or below the reorder point. To suggest a purchase quantity, the app subtracts usable on-hand stock and the remaining quantities on ordered or partially received POs from par, then rounds any positive shortfall up to whole purchase units. Draft and canceled orders don't count as incoming stock.
3. If the suggestion is positive and the preferred vendor is active, choose **Create draft PO** to prefill a single-product draft. Review it before ordering. The action caps the quantity at 10,000 purchase units per line and does not place an order automatically.

For example, with a reorder point of 10 doses and par of 30 doses, 8 usable doses on hand and 10 on order leave a shortage of 12 doses. If the product comes in boxes of 10, the suggestion is 2 boxes.

## Purchase orders

1. Choose **New purchase order** in **Purchase orders**, or open the draft created from a reorder suggestion. Select an active vendor, add each tracked product once, and enter quantities in purchase units. Check the vendor SKUs and costs, add an expected date or notes if needed, and choose **Save draft**.
2. In **Draft**, use **Edit draft** to change details. Once you've placed the order with the supplier, choose **Mark ordered**. OpenVetClinic records **Ordered** but does not send the order to the supplier. If the product's purchase-unit conversion changed while the order was a draft, review and save the draft again before marking it ordered.
3. In **Ordered** or **Partially received**, choose **Receive stock**. Select the order line, enter the lot number, optional expiry, and the quantity delivered in purchase units. Use **Add receipt lot** to split a line across lots or receive multiple lines together. Choose **Receive into stock**. The app converts the quantities using each line's saved conversion and records the lot movements at the order's stock location. It rejects over-receipts, expired lots, and inconsistent lot expiries without posting any part of that receipt.
4. The order stays **Partially received** until all quantities arrive, then becomes **Received**. Use **Cancel order** and enter a reason to mark a draft or an ordered PO **Cancelled** before any stock is received. You cannot cancel an order after a receipt.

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
