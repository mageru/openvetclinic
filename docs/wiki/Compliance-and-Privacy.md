# Compliance & Privacy

Open **Compliance & Privacy** from the staff navigation or search for it in the command palette. Admins and Practice Managers can view and manage this workspace by default. See [Roles and permissions](Roles-and-Permissions#compliance-and-privacy) for the permission split and [API](API#compliance-and-privacy) for routes.

## Checklist

Before entering live data, use the seeded checklist to review medical retention, controlled-substance logs, consent, access control, privacy and records requests, and incident response for your jurisdiction. Use **Review item** to record a status, supporting evidence, and jurisdiction notes. Use **Add checklist item** for local requirements. The checklist records the clinic’s decisions; it does not certify legal compliance.

Review speech and AI provider data handling before using [dictation or AI SOAP drafts](Visit-Notes#dictation-and-ai-soap-drafts) with live records. Browser speech recognition may send audio to the browser vendor. Optional AI generation sends the transcript and limited visit context to the configured model provider, and the database retains generated drafts and their transcripts after acceptance or discard.

## Retention policies

Enter the clinic’s jurisdiction, retention periods, and policy notes in **Retention Policies**, then choose **Save retention policy**. The starting jurisdiction is **Unconfigured**.

| Record type | Allowed years | Default years |
| --- | ---: | ---: |
| Medical | 3–25 | 7 |
| Controlled drugs | 2–25 | 2 |
| Billing | 3–25 | 7 |

The two-year controlled-drug minimum reflects the US DEA floor; local rules may require longer periods. The policy informs deletion review, including medical retention based on the record date or a later visit. It does not schedule automatic purges. Signed and otherwise immutable records remain protected even after a configured period expires.

## Legal holds

Use **Place legal hold** with a case reference, reason, and **Client**, **Patient**, or **Clinic** scope. An applicable active hold blocks anonymization, including a patient hold tied to a previous booking or ownership history. Client and patient merges preserve holds on the surviving records and keep privacy requests linked to the surviving client.

When the clinic authorizes release, choose **Release hold** and record the release reason. This retains the hold history and does not automatically run any blocked request.

## Incident log

Choose **Report incident** to record the category, severity, discovery time, summary, and affected scope. Use **Review incident** to record investigation status, root cause, remediation, and whether and when a regulatory notice was sent. Notification fields record the clinic’s own actions; the app does not send regulatory notices.

## Privacy requests

1. Verify the requester’s identity and authority. Choose **New privacy request**, identify the client, select **Export** or **Deletion**, and record the applicable regulation, due date, and any necessary notes.
2. For an export, choose **Download JSON export**. The app marks the request fulfilled when it generates the file, not when the client receives it. Verify the intended recipient and deliver the file securely outside the app.
3. For a deletion request, confirm the client and choose **Execute anonymization**. An active hold leaves the request **In review** with a reason. Revisit it only after the applicable holds have been released.
4. Review **Retained exceptions** after processing. The app redacts client contact and household data, removes portal access, and preserves required clinical, controlled-drug, and billing records. **Partially fulfilled** means there are reported retention exceptions; **Fulfilled** means none were reported, not that the entire client record was erased.

Anonymization also revokes owner-type clinical record links issued under that client and redacts those shares' recipient details and message.
