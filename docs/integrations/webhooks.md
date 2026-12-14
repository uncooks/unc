---
description: "Connect unc to any system with webhooks. Incoming webhooks start tasks. Outgoing webhooks send a task's progress and Result."
---

# Webhooks

Webhooks connect unc to systems that have no integration of their own. An incoming webhook starts a task when another system sends unc a request. An outgoing webhook sends a task's progress and Result to another system.

## Incoming webhooks

An incoming webhook is a [loop](/concepts/loops) with the **Webhook** trigger. Each loop gets its own endpoint and secret.

### Create the endpoint

1. In **Project → Loops**, create a loop with the **Webhook** trigger.
2. Paste a **Sample payload**: a typical JSON body the sender posts. The editor suggests placeholders such as `{payload.alert.title}` from it and checks the paths you write.
3. Pick the **Auth**:
   - **HMAC signature**: the sender signs the raw body with HMAC-SHA256 and sends the hex digest, optionally prefixed with `sha256=`. The signature header defaults to `x-unc-signature`. Change it under **Advanced → Signature header**.
   - **Static header**: the sender puts the secret in a header. Name it in **Header name**.
4. Set up the task and save. unc shows the **Endpoint** and the **Secret** once. Copy the secret now. The endpoint stays on the loop.

**Rotate secret** replaces the secret. The old one stops working at once. unc shows the new one once.

To protect HMAC requests against replay, set **Advanced → Timestamp header**. The sender then signs `<timestamp>.<body>`, where the timestamp is Unix seconds. unc refuses a request more than 5 minutes off its clock.

The task runs as the loop's **Run as** member.

### Send a request

POST a JSON body to the endpoint. The body can be up to 256 KiB, 32 levels deep, with at most 10,000 keys.

| Status | Body                                            | Meaning                                                            |
| ------ | ----------------------------------------------- | ------------------------------------------------------------------ |
| `202`  | `{ "occurrenceId": "…", "duplicate": false }`   | unc stored the request. The loop handles it next.                  |
| `400`  | `{ "error": "invalid_payload" }`                | The body isn't valid JSON, or it is too deep or has too many keys. |
| `400`  | `{ "error": "invalid_body" }`                   | unc couldn't read the body within 10 seconds.                      |
| `401`  | `{ "error": "unauthorized" }`                   | The signature or the header is wrong.                              |
| `404`  | `{ "error": "not_found" }`                      | No such endpoint, or its loop was deleted.                         |
| `409`  | `{ "error": "occurrence_conflict" }`            | The occurrence id was seen before with a different body.           |
| `413`  | `{ "error": "invalid_body" }`                   | The body exceeds 256 KiB.                                          |
| `429`  | `{ "error": "rate_limited" }` or `backlog_full` | Too many requests. Retry after the `Retry-After` delay.            |

A `202` means unc stored the request. It doesn't mean a task was created. To see what happened, open the loop's **Events**. A request that matches no condition, or fails to render, shows its reason there.

Each endpoint takes a burst of 20 requests, then one per second.

### Retries and repeats

unc gives each request an occurrence id. A request with an id it has seen returns `202` with `duplicate: true` and does nothing else, so a sender can retry safely. By default, the id is a hash of the body. To use the sender's own delivery id, set **Advanced → Occurrence id** to a **Header** or to a **Payload template**, such as `{payload.delivery_id}`.

An occurrence id catches the same request sent twice. To group separate requests about the same thing, such as one alert firing again, use the loop's **Dedupe key**. See [Repeats, replies and closed tasks](/concepts/loops#repeats-replies-and-closed-tasks).

## Outgoing webhooks

An outgoing webhook is a saved destination that a loop attaches to its tasks as a channel.

### Add a destination

In **Project → Integrations → Outgoing webhooks**, click **Add outgoing webhook**:

- **Name**: shown in the loop's channel picker.
- **URL**: HTTP or HTTPS. unc refuses private and loopback addresses.
- **Auth header name** and **Auth header value**: optional. unc sends the header with every request. The value is never shown again.

**Test send** posts a sample payload marked as a test. The row's menu has **Edit**, **Disable** and **Delete**.

Then attach the destination in a loop's channels. With **Result** checked, it receives progress, the Result awaiting review, and the Result at close. Unchecked, it receives only the messages that agents post to it on purpose. See [Channels and the Result checkbox](/concepts/loops#channels-and-the-result-checkbox).

### Payload

unc sends a JSON `POST` with an `Idempotency-Key` header:

```json
{
  "event": "result",
  "idempotencyKey": "…",
  "task": {
    "id": "…",
    "ref": "unc://web/task/42",
    "url": "https://unc.example.com/…",
    "title": "…"
  },
  "text": "…",
  "result": { "status": "completed", "summary": "…" },
  "seq": 7
}
```

- `event` is `lifecycle`, `result`, or `message`.
- A `lifecycle` event has `lifecycle.state`: `started`, `needs_input`, `awaiting_review`, `reopened`, or `closed`.
- A `result` event has `result.status`: `completed`, `cancelled`, or `failed`, with a `summary`.
- A `message` event is an agent's post. It has only `text`.

### Handle duplicates and order

Requests can arrive twice or out of order. Store each `Idempotency-Key` you process. Skip a request with a key you've seen. `lifecycle` and `result` events carry `seq`, which grows per task. Ignore an event whose `seq` is lower than the last one you applied for that task.

### Responses and failures

| Your response                           | What unc does                                    |
| --------------------------------------- | ------------------------------------------------ |
| `2xx`                                   | Counts the request as delivered.                 |
| `3xx`                                   | Fails the request. unc doesn't follow redirects. |
| `429`                                   | Retries, after `Retry-After` if you send one.    |
| Other `4xx`                             | Fails the request.                               |
| `5xx`, timeout, or a dropped connection | Marks the request as unconfirmed.                |

unc waits up to 10 seconds for a response. It doesn't resend an unconfirmed request on its own, since your side may have applied it. Check your receiver first, then repair the send from the loop's **Events**. See [Events and Test match](/concepts/loops#events-and-test-match).

## Example: investigate an ops alert

Your alerting system posts to unc when an alert fires. An agent investigates and posts a report with its evidence in your `#incidents` Slack channel.

The agent needs to reach your logs and metrics. Give the runtime access to them, for example through an MCP server or a CLI with its credentials in the runtime env.

1. Create a loop with the **Webhook** trigger.
2. Paste a sample of the alert body as the **Sample payload**:

   ```json
   {
     "fingerprint": "a1b2c3",
     "alert": {
       "name": "HighErrorRate",
       "service": "checkout",
       "severity": "critical",
       "summary": "5xx rate above 5% for 10 minutes",
       "startsAt": "2026-12-01T09:30:00Z"
     }
   }
   ```

3. Add the **Condition** `payload.alert.severity` `in` `critical, high`.
4. Set up the task:
   - **Title:** `{payload.alert.name} on {payload.alert.service}`.
   - **Brief:** `Investigate this alert. Find when it started, what changed around that time, and the likely cause. Quote the log lines, metrics and commits you rely on. Don't change code.` followed by `{payload.alert.summary}` on its own line.
   - **Result:** **Other**.
   - **Dedupe key:** `{payload.fingerprint}`. While the investigation is open, every request with that fingerprint goes to it, including one that reports the alert resolved.
   - **Repeats:** on, with `New notification for this alert: {payload.alert.summary}`.
5. Under **Channels**, add `#incidents` and check **Result**. The task opens a thread there and posts its progress and the report. The channel shows up once the project is added to the [Slack workspace](/integrations/slack#projects).
6. Save, then configure your alerting system with the **Endpoint** and the **Secret**.
