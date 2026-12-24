# Online booking and video visits

Choose **Book an appointment online** on the sign-in page, **Book a visit online** in the client portal, or open `/#book`. The mobile-friendly booking page works without a staff or portal account.

## Book a visit

1. Choose a visit type, date, provider (or **First available**), and time. Times use the clinic’s time zone and [display preferences](Branding#localization-and-units). If no time is available, try another date or provider, or call the clinic.
2. Enter the reason for the visit and choose up to ten pets from the same household. Signed-in portal clients select their pets from their account. Guests enter their name and each pet’s name and species, with breed optional. The first selected or entered pet is the primary patient for notes and checkout.
3. If booking as a guest, request a six-digit code by email or SMS and confirm with that code within 15 minutes. Only the verified contact is saved for a newly created client. If the clinic cannot match the verified contact or pet unambiguously, sign in or call instead.
4. Confirm the visit. Save the booking ID and any **Join video visit** link. A required deposit is shown and recorded, not charged. Ask the clinic how to pay it.

For signed-in clients, the form warns if a selected pet already has an overlapping appointment on the account. Choose another time or change the pet selection. Guest bookings do not run this preview. The check does not reserve the slot, and availability is checked again when you confirm. On success, keyboard focus moves to **Your visit is booked**, and a status message says **Booking confirmed**.

A [portal appointment request](Client-Portal#request-an-appointment-or-refill) instead asks staff to arrange a visit and does not hold a slot. If the time is taken before confirmation, choose another time.

## Configure online availability

In **Clinic settings → Appointment Types**, use **Show in online booking** on each active type to publish it. Staff can set:

- **Allow new clients**, **Minimum notice (hours)** (0–168), and **Days available ahead** (1–180).
- **Eligible online providers**. This narrows the online primary providers who already meet the appointment type’s general **Eligible Providers** and role rules. With none selected, only the general rules apply. Providers still need working shifts and must be free for the full visit.
- **Required deposit (cents)**. A zero amount means no deposit is required. This setting never collects payment.

Open times must fit clinic hours and closures, provider and required technician availability, and room and equipment requirements. See [Clinic settings](Schedule#clinic-settings) and [deployment configuration](Admin-Deployment#configure-online-booking-and-video-visits).

## Join a video visit

A visit type marked for telemedicine gets an HTTPS meeting link. Open it from the booking confirmation or the upcoming visit in the client portal at your appointment time. Staff can open the link from Schedule and can enter an approved HTTPS link when booking or rescheduling; if none is provided for a new video visit, the app generates one. Share meeting links only with intended participants. The video provider, not OpenVetClinic, hosts the call and controls admission, media, and privacy.

See the [API reference](API#online-booking) for routes and [staff scheduling](Schedule#multi-pet-and-video-visits) for booking and editing from the clinic workspace.
