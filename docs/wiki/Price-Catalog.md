# Price catalog

Open **Price catalog** (`#catalog`) to find services, products, and bundles. Staff with `catalog.read` can view pricing; `catalog.manage` is required to create items, edit details, and schedule fees.

For migration, use [clinic cutover CSVs](Clients-and-Pets#csv-clinic-import). The catalog snapshot includes tax categories and bundle components, including retired components, but exports at most one fee per item, not fee history.

## Find an item

**Search catalog** matches code, description, category, or barcode. Narrow the results with **Item kind** and **Status**. The list starts on **Active**; choose **Retired** or **All statuses** to find retired items.

The **Standard fee** column shows the current fixed unit price, a product's calculated markup price if no fixed Standard fee is effective, or the one-bundle total for a bundle with priced components. If the app cannot calculate a price, the row says **No price set**.

## Create an item

1. Choose **New item**. Select **Service**, **Product**, or **Bundle** and enter a code, description, and category. **Category** suggests existing names as you type, but you can enter a new one. The default **Dispense unit** is `visit`, `each`, or `bundle`, respectively; you can edit it.
2. For a service or product, optionally enter a **Unit price** under **Standard pricing** to save the item and its first fixed Standard fee together. Once you enter a price, **Advanced pricing** lets you set the effective date (today in the clinic's time zone by default), minimum charge, dispensing fee, discount, and tax. Leave the price blank to use configured product markup or to add fees later, including items priced only at another level.
3. For a product, use **Inventory & cost** to configure purchase units, cost, markup, or stock tracking as needed. For a bundle, use **Add component** to select products and services and set their quantities. Each component needs an active Standard price for the bundle's Standard total to appear. See [Inventory](Inventory#set-up-a-product-or-bundle) for stock and bundle setup.
4. Choose **Create item**.

## Review and update prices

Open a row or choose **Manage** to see the **Pricing** and **Item details** tabs. Staff with read-only access choose **View** to see pricing. Use **Item details** to edit an item's settings or to **Retire item** or **Reactivate item**.

- **Current prices** shows four cards: **Standard**, **After hours**, **Staff**, and **Shelter / rescue**. A card shows **Not set** if the level has no current price. For a bundle with components, **Pricing** instead shows the Standard component breakdown and total; change prices on the component items.
- To set or change a fee, select a price card and use **Update price**. The unit price and adjustments are prefilled from the price that applies on the selected effective date, if one exists. The date defaults to today in the clinic's time zone, or tomorrow if that level already has a fee dated today. Choose a different date if the selected level already has a fee on that date.
- Review the live total for one dispense unit as you edit the price and adjustments, then choose **Save price change**. **Fee history** shows **Current** for the latest effective fee at each level, **Scheduled** for future fees, and **Historical** for older fees. Saving a new fee keeps the previous fee records.
