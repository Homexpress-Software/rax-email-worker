# RAX Cloudflare Email Worker

Cloudflare Email Routing Worker for **RAX CORPORATION** (`info@raxbd.com`).

It keeps the existing Gmail workflow and sends a signed copy of each inbound email to the RAX website so future visitor replies appear directly in the enquiry dashboard.

```text
Visitor replies to info@raxbd.com
              │
              ▼
Cloudflare Email Routing rule: Send to a Worker
              │
              ▼
       rax-email-worker
        ├── message.forward() ──▶ raxcorpbd@gmail.com   (existing team inbox + safety net)
        └── signed POST ────────▶ https://www.raxbd.com/api/inbound/email
                                        │
                                        ▼
                         RAX website /admin enquiry thread
                         + assigned-admin notification
```

## What it does

1. Reads the raw RFC 822 message once from `message.raw`.
2. Forwards the original message to `FORWARD_TO` (default `raxcorpbd@gmail.com`).
3. Posts the raw message to `INBOUND_WEBHOOK_URL` (default `https://www.raxbd.com/api/inbound/email`) with:
   - `Content-Type: message/rfc822`
   - `X-RAX-Timestamp: <unix seconds>`
   - `X-RAX-Signature: <hex HMAC-SHA256 of "<timestamp>.<raw body>">`
4. Logs the result and never stores anything itself.

The website parses only the plain-text body, ignores attachments, deduplicates retries and notifies the handling admin. If the webhook fails or is unavailable, the Gmail copy is still delivered.

## Repository contents

| Path | Purpose |
|---|---|
| `src/index.js` | Email Worker implementation (`export default { async email(message, env, ctx) { ... } }`) |
| `wrangler.toml` | Wrangler configuration (`name`, `main`, `compatibility_date`, vars) |
| `.dev.vars.example` | Template for local-only Wrangler secrets |
| `test/worker.test.mjs` | Node tests for forwarding, signing, webhook errors and edge cases |
| `package.json` | Scripts (`dev`, `deploy`, `tail`, `test`) and Wrangler dev dependency |

## Prerequisites

- Cloudflare account managing the `raxbd.com` zone with **Email Routing** enabled.
- `raxcorpbd@gmail.com` (or your chosen `FORWARD_TO`) added and **verified** under Email Routing → Destination Addresses.
- A long random shared secret: set it as `INBOUND_EMAIL_SECRET` in the website environment **and** as a Worker secret with the same name.
- Node.js 22+ and npm for local development/testing.

## Configure

Non-secret defaults live in `wrangler.toml`:

```toml
name = "rax-email-worker"
main = "src/index.js"
compatibility_date = "2026-12-17"
workers_dev = false

[vars]
FORWARD_TO = "raxcorpbd@gmail.com"
INBOUND_WEBHOOK_URL = "https://www.raxbd.com/api/inbound/email"
```

### Set the secret (production)

Never commit the real secret. After `npx wrangler login`:

```bash
npx wrangler secret put INBOUND_EMAIL_SECRET
```

Use the same value as `INBOUND_EMAIL_SECRET` in the website environment (see the website's `.env.example`).

### Local development variables

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars with a test secret
```

`.dev.vars` is ignored by git.

## Install and test

```bash
npm install
npm test
```

Tests run with `node --test` and verify forwarding, HMAC signing, default configuration, missing secrets, webhook failures, oversized messages and forward failures.

## Run locally

```bash
npm run dev
```

`wrangler dev` starts a local Email Routing Worker (default `http://localhost:8787`). Send a simulated raw email:

```bash
curl --request POST 'http://localhost:8787/cdn-cgi/local/email' \
  --url-query 'from=visitor@example.test' \
  --url-query 'to=info@raxbd.com' \
  --data-raw 'From: Visitor <visitor@example.test>
To: info@raxbd.com
Subject: Re: Sea freight quote [RAX-261219-ABC123]
Message-ID: <reply-test-1@example.test>
Date: Sun, 20 Dec 2026 10:00:00 +0600

Test visitor reply body.'
```

Local forwarding to Gmail requires Cloudflare Wrangler email simulation/permissions; the webhook can be pointed at a local test endpoint with `INBOUND_WEBHOOK_URL` in `.dev.vars`.

## Deploy

```bash
npm run deploy
# or: npx wrangler deploy
```

Then configure the routing rule in Cloudflare:

1. Go to **Cloudflare Dashboard → Compute (Workers) → Email Service → Email Routing**.
2. Select `raxbd.com` → **Routing Rules**.
3. Change the `info` (`info@raxbd.com`) rule from **Send to an email** to **Send to a Worker** and select `rax-email-worker`.
4. Confirm the destination address (`raxcorpbd@gmail.com`) is still verified so `message.forward()` works.
5. Add a narrowly scoped Cloudflare WAF skip rule for `POST /api/inbound/email` so the Worker's request to the website is not challenged or blocked.

## Webhook contract (for the RAX website)

The Worker expects `POST /api/inbound/email` on the website to:

- require `X-RAX-Timestamp` (unix seconds) within **10 minutes** of server time;
- require `X-RAX-Signature` = hex `HMAC-SHA256(INBOUND_EMAIL_SECRET, "<timestamp>.<raw body bytes>")`;
- accept payloads up to **10 MB** (`10 * 1024 * 1024` bytes);
- return `200` for processed/duplicate/ignored replies, `400` for malformed email, `401` for bad signature/timestamp, `503` when not configured, `500` for transient failure.

The Worker logs non-2xx responses and network errors. It does not throw after forwarding to Gmail, so a webhook outage never blocks the Gmail copy. Cloudflare retries/duplicate deliveries are handled idempotently by the website.

## Behaviour and limits

- **Gmail copy first:** every message is forwarded to `FORWARD_TO` unless the forward itself fails.
- **Body-only dashboard import:** the Worker sends the full raw message (as Cloudflare provides it), but the website stores only the plain-text body and ignores visitor attachments.
- **Size cap:** messages larger than 10 MB are forwarded to Gmail only; the webhook is skipped and a warning is logged.
- **No storage:** the Worker holds nothing; the website owns persistence, matching, notifications and audit.
- **Missing secret:** forwarding still works; the webhook is skipped with an error log.
- **No public URL:** `workers_dev = false`; the Worker is triggered only by the Email Routing rule and has no HTTP endpoint of its own.

## Troubleshooting

| Symptom | Check |
|---|---|
| Gmail copy not arriving | Destination address is verified under Email Routing → Destination Addresses; routing rule action/Save completed; Worker logs (`npm run tail` or dashboard logs). |
| Dashboard webhook returns `401` | `INBOUND_EMAIL_SECRET` in the Worker matches the website environment exactly; system clocks are within 10 minutes. |
| Webhook blocked by Cloudflare (403/challenge) | Add a scoped WAF skip for `POST /api/inbound/email`. |
| Webhook returns `503` | `INBOUND_EMAIL_SECRET` is missing from the website production environment and the app has not been restarted. |
| Reply not in enquiry thread | Website shows it under **Unmatched inbound** (`/admin/inbound`) if sender/thread could not be matched; link manually by reference. Historical Gmail threads and replies sent before the Worker was deployed are not imported. |
| Visitor attachments missing | Expected: reply capture is body-only; open the Gmail copy for attachments. |

## Related repository

- RAX CORPORATION website and admin dashboard: <https://github.com/Homexpress-Software/rax-freight-forwarding>

---

**Maintainer:** Homexpress-Software · **Worker name:** `rax-email-worker`
