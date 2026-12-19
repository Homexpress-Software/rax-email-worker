/**
 * RAX Cloudflare Email Worker
 * ---------------------------
 * Handles inbound email for info@raxbd.com when Cloudflare Email Routing is
 * configured with "Send to a Worker".
 *
 * 1. Forwards the original message to the verified Gmail destination (keeps
 *    the existing team inbox workflow and acts as a safety net).
 * 2. POSTs the raw RFC 822 message to the RAX website inbound webhook with an
 *    HMAC-SHA256 signature so future visitor replies appear in the enquiry
 *    dashboard and notify the handling admin.
 *
 * Required secret (same value as INBOUND_EMAIL_SECRET on the website):
 *   npx wrangler secret put INBOUND_EMAIL_SECRET
 *
 * Optional plain vars (defaults are set in wrangler.toml):
 *   FORWARD_TO            default "raxcorpbd@gmail.com"
 *   INBOUND_WEBHOOK_URL   default "https://www.raxbd.com/api/inbound/email"
 *
 * This Worker stores nothing. The website ignores attachments, stores only the
 * plain-text body, deduplicates retries by Message-ID and notifies the
 * assigned admin. If the webhook fails, the Gmail copy is still delivered and
 * the failure is logged.
 */

export const DEFAULT_FORWARD_TO = "raxcorpbd@gmail.com";
export const DEFAULT_WEBHOOK_URL = "https://www.raxbd.com/api/inbound/email";
export const MAX_WEBHOOK_BYTES = 10 * 1024 * 1024;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? "unknown error");
}

/**
 * HMAC-SHA256 hex signature over `<timestamp>.<raw bytes>`.
 * This matches verification in the RAX website POST /api/inbound/email.
 */
export async function signPayload(secret, timestamp, rawBytes) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${timestamp}.`);
  const data = new Uint8Array(prefix.length + rawBytes.length);
  data.set(prefix, 0);
  data.set(rawBytes, prefix.length);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export default {
  async email(message, env, ctx) {
    void ctx;

    const forwardTo =
      String(env.FORWARD_TO || DEFAULT_FORWARD_TO).trim() || DEFAULT_FORWARD_TO;
    const webhookUrl =
      String(env.INBOUND_WEBHOOK_URL || DEFAULT_WEBHOOK_URL).trim() ||
      DEFAULT_WEBHOOK_URL;
    const secret = String(env.INBOUND_EMAIL_SECRET || "").trim();

    let raw = null;
    const declaredSize = typeof message.rawSize === "number" ? message.rawSize : null;

    if (declaredSize !== null && declaredSize > MAX_WEBHOOK_BYTES) {
      console.warn(
        `[rax-email-worker] message is ${declaredSize} bytes (limit ${MAX_WEBHOOK_BYTES}); forwarding to Gmail only`,
      );
    } else {
      try {
        raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
      } catch (error) {
        console.error(
          "[rax-email-worker] could not read raw message for webhook:",
          errorMessage(error),
        );
      }
    }

    // Keep the existing Gmail copy as the primary team inbox and safety net.
    let forwarded = false;
    try {
      await message.forward(forwardTo);
      forwarded = true;
    } catch (error) {
      console.error(
        `[rax-email-worker] Gmail forward to ${forwardTo} failed:`,
        errorMessage(error),
      );
    }

    let webhookResult = "skipped";
    if (!raw || raw.length === 0) {
      console.warn("[rax-email-worker] no raw message available for dashboard webhook");
    } else if (raw.length > MAX_WEBHOOK_BYTES) {
      console.warn(
        `[rax-email-worker] raw message is ${raw.length} bytes (limit ${MAX_WEBHOOK_BYTES}); skipping dashboard webhook`,
      );
    } else if (!secret) {
      console.error(
        "[rax-email-worker] INBOUND_EMAIL_SECRET is not configured; skipping dashboard webhook",
      );
    } else {
      try {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const signature = await signPayload(secret, timestamp, raw);
        const response = await fetch(webhookUrl, {
          method: "POST",
          headers: {
            "content-type": "message/rfc822",
            "x-rax-timestamp": timestamp,
            "x-rax-signature": signature,
          },
          body: raw,
        });
        if (response.ok) {
          webhookResult = `sent (${response.status})`;
        } else {
          const detail = await response.text().catch(() => "");
          webhookResult = `failed (${response.status})`;
          console.error(
            `[rax-email-worker] dashboard webhook returned ${response.status}: ${detail.slice(0, 300)}`,
          );
        }
      } catch (error) {
        webhookResult = "failed (request error)";
        console.error(
          "[rax-email-worker] dashboard webhook request failed:",
          errorMessage(error),
        );
      }
    }

    console.log(
      `[rax-email-worker] processed email from ${message.from} to ${message.to}; gmailForward=${forwarded ? "sent" : "failed"}; webhook=${webhookResult}`,
    );
  },
};
