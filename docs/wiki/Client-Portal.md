# Client portal

Open **Client portal** from the staff sign-in page, or go to `/#portal`. The mobile-friendly portal does not require a staff account.

## Sign in

1. Enter the primary or an additional email on your clinic account, or the email of a household member marked **Primary contact**. Pickup or treatment authorization alone does not grant access. If the same email belongs to multiple active households, contact the clinic to resolve it.
2. Choose **Send sign-in link**. Open the emailed link and select **Continue to portal**. The link works once and expires after 30 minutes. Request another link if it expires or was already used. A portal sign-in lasts up to eight hours and is separate from staff sign-in.
3. For the local demo without SMTP, use the fictional address `olivia@example.test` and open the demo link shown on the screen. Use **Sign out** when finished, especially on a shared device.

## View household records

- **Pets** lists the household's pets.
- **Appointments** shows upcoming visits, all pets on a shared booking, video links for telemedicine, and the status of appointment requests.
- **Vaccines** shows vaccination history. Choose **Download certificate PDF** when a signed certificate is available for this household. Certificates signed before a transfer are not shared with the new owner.
- **Prescriptions & Refills** lists prescriptions, remaining refills, and request decisions.
- **Invoices & Receipts** shows invoices, recorded payments and balances due.

## Pay an invoice or save a card

When the clinic enables Stripe, choose **Pay online** on an unpaid invoice. Stripe collects your card details on its own checkout page. Your receipt will appear in the portal after the clinic receives confirmation. Choose **Add card** under **Saved payment methods** to save a card with Stripe, or **Remove** to detach it. The clinic stores a Stripe token and card descriptors, not your full card number or security code.

Staff can choose **Text-to-pay link** on an outstanding invoice, generate a link, and manually copy it into a text to the client (automatic SMS dispatch is not included). Anyone with the link can pay that invoice without signing in, but cannot see household details or use its saved cards. The link expires after 24 hours and can be revoked before payment. See [Text-to-pay links](Checkout#text-to-pay-links), [Stripe Checkout deployment](Admin-Deployment#configure-stripe-checkout), and [Stripe Checkout API](API#stripe-checkout-and-text-to-pay).

### Configure Stripe

Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_CHECKOUT_ORIGIN` (the clinic’s public HTTPS origin; falls back to `PORTAL_ORIGIN` or `APPOINTMENT_MESSAGE_ORIGIN`). In the same Stripe account, register `POST /api/v1/webhooks/stripe` for `checkout.session.completed` and `checkout.session.expired`. The signing secret must belong to that endpoint, and the webhook must receive the unmodified JSON body. Refunds must still be handled separately in Stripe and recorded in the clinic ledger.

With no key, online payments are off by default. Set `STRIPE_MOCK_MODE=true` only on a disposable local demo or test database to exercise local checkout without Stripe, card details or real money. Do not use mock mode on a production clinic database.

Stripe test keys are disabled in production unless `STRIPE_ALLOW_TEST_MODE=true` is explicitly set on a disposable environment. Sandbox customers and cards are separate from live ones. After merging duplicate households that both have Stripe customers, cards saved under the discarded customer may still be removed, but must be added again to appear in Checkout.

## Book a visit online

Choose **Book a visit online** to confirm an available time directly. While signed in, choose pets from your household without a separate guest code. The portal displays visit dates and times using your clinic's time zone and format settings. See [Online booking and video visits](Online-Booking) for slot checks, deposits, and how to join a video visit.

## Request an appointment or refill

On **Appointments**, choose a pet and visit type. Enter a preferred date, time window, and reason, then choose **Send appointment request**. The request does not hold a time or book a visit. Staff review it and can link a matching booking or decline it.

On **Prescriptions & Refills**, choose **Request refill** for an eligible prescription. You can add a note for the vet. Only one request per prescription can be pending at a time; an approval uses one authorized refill. Approval does not dispense the medication or mean it is ready to pick up.

You can cancel either kind of request while it is pending. After a pet changes owners, its pending requests are cancelled and the new household can submit its own.

Clinic staff process requests from the [Refill queue](Prescriptions-and-Controlled-Drugs#review-refill-requests) and [Portal appointment requests](Schedule#review-portal-appointment-requests).

## Message the clinic or upload a document

- In **Messages**, write a non-urgent message and optionally select a pet. Choose **Send message**, then use **Refresh messages** to check for a reply. Call the clinic for urgent concerns.
- In **Documents**, select a pet and upload a JPEG, PNG, WebP, or PDF up to 4 MB. The file appears in the pet's clinical attachments for staff. The portal lists uploads from your household; it does not show staff-uploaded files.
