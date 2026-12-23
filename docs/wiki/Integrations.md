# Integrations

Use **Administration → Integrations** to grant external systems limited API access and send them event notifications. The screen and its staff API require [`integrations.manage`](Roles-and-Permissions#integration-management), granted to Admin by default. API keys and webhook subscriptions are independent: an API key is not a webhook signing secret.

## Create and maintain API keys

1. In **API keys**, choose **Create API key**, enter a name and optional description, and select only the [scopes](API#public-integrations) the system needs. Set an expiry when access is time-limited.
2. Copy the key when it appears and transfer it to the integration's secret store. OpenVetClinic stores the SHA-256 hash and a display prefix rather than the full key. Send the key only over HTTPS.
3. Use the prefix, scopes, status, expiry, and **Last used** columns to identify keys and review access. Choose **Rotate** to issue a replacement with the same scopes and expiry. The old key stops working immediately, so update the caller when you rotate. Use **Revoke** to remove access without issuing a replacement; you can record a reason.

## Set up webhooks

1. In **Webhooks**, choose **Create webhook**, enter a name and a public HTTPS receiver URL, select the events to subscribe to, and set the maximum number of automatic retries after the initial attempt.
2. Copy the signing secret when it appears and store it securely on the receiving system. Follow the [receiver contract](API#webhook-receivers) to verify the HMAC-SHA256 signature against the exact body bytes and deduplicate by event ID.
3. Select **Test** and check **Delivery logs** for the `webhook.test` event and a successful response. Tests work even when the subscription is paused.
4. Use **Edit** to change the URL, event selection, retry limit, or active state. Pausing holds previously queued operational deliveries and skips new events; missed events are not backfilled on resume. If you choose **Rotate secret**, update the receiver to use the new value. **Delete** removes the subscription and its delivery logs.

## Check and retry deliveries

**Delivery logs** shows recent events, status, HTTP status, attempts, next attempt time, and the latest error when present. A 2xx response marks the event delivered. Other responses and connection failures can trigger automatic retries starting after 30 seconds.

After fixing a receiver problem, use **Retry** on a failed or retrying row. A failed delivery starts a new attempt budget; a scheduled retry is made due immediately without resetting its attempt count. Resume a paused subscription before retrying an operational event. The receiver should handle duplicate event IDs safely: a receiver can process an event even if the response never reaches OpenVetClinic.

Bulk client and pet CSV imports do not send per-record webhook notifications. Use the [API reference](API#webhook-receivers) for the event list and protocol details.
