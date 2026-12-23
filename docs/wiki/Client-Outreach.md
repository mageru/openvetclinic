# Client outreach

Use **SMS Inbox** for clinic conversations, **Surveys** for feedback after a visit, and **Marketing** for opt-in campaigns. These are staff workflows, separate from the [client portal](Client-Portal).

## Two-way SMS inbox

Incoming texts to the clinic's Twilio number appear in threads. The inbox links a thread when the number identifies a unique client; staff can review an unlinked thread, link a client and optionally a pet, assign it to a teammate, and close or reopen it. To start a conversation from a client record, choose **New thread** in the inbox. Use **Manage templates** to save reusable replies; staff can edit a template's text before sending.

Before sending a reply, the inbox checks that the number is not opted out. For a linked client, it also checks that the number still belongs to that client and that they opted into appointment SMS. It blocks replies about a linked deceased pet. A client's **STOP** blocks SMS to that number, disables appointment and marketing SMS consent for clients with that primary number, and suppresses queued appointment texts. **START** removes the number block but does not re-enable either consent setting.

## Post-visit surveys

In **Surveys**, find a checked-out appointment and choose **Copy link**, **Email**, or **SMS**. Email and SMS use the owner's appointment-message consent and contact details. Share a copied link only with the intended owner. Links default to seven days, can be revoked before use, and accept only one submission.

The owner opens a public form without signing in. They choose a rating from 1 to 5 and can optionally add a recommendation score from 0 to 10 and a comment. After submission, the form can offer a Google review link if the clinic configured one and the rating meets the threshold. The staff view shows response counts, response rate, average rating, recommendation metrics, rating distribution, and recent comments. Staff with reminder-management access can edit the invitation and review settings or disable new surveys.

## Segmented marketing

Record separate **Marketing email** and **Marketing SMS** opt-ins under **Clients & pets**. Both default off and neither is implied by reminder consent. Marketing uses the client's primary email or phone.

In **Marketing**, select a channel and filter the audience by species, open recalls, or how recently a pet had a checked-out appointment. Preview the eligible and suppressed counts, then save a draft and send it from **Campaign delivery**. The app selects at most one matching pet per client, prefers a living match, and never sends on the basis of a deceased pet. Eligibility is checked again at send time.

Campaign delivery records sent, suppressed, and failed recipients, with suppression reasons or errors where available. If a send is interrupted, resume it from the campaign without resending to already recorded recipients. **Sent** means accepted by the provider, not confirmed delivery. Marketing email includes an unsubscribe form that changes only marketing email consent, not appointment email; SMS opt-out applies to both reminder and marketing texts.

See [Admin deployment](Admin-Deployment#client-outreach) for provider and public-link configuration and [Roles and permissions](Roles-and-Permissions#client-outreach) for access.
