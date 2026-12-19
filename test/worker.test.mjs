import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, {
  DEFAULT_FORWARD_TO,
  DEFAULT_WEBHOOK_URL,
  MAX_WEBHOOK_BYTES,
  signPayload,
} from "../src/index.js";

const RAW = new TextEncoder().encode(
  [
    "From: QA Visitor <visitor@example.test>",
    "To: info@raxbd.com",
    "Subject: Re: Sea freight quote [RAX-261219-QA0001]",
    "Message-ID: <reply-test-1@example.test>",
    "",
    "Here is our reply body.",
    "",
  ].join("\r\n"),
);

function makeMessage(rawBytes = RAW, opts = {}) {
  const raw = opts.failRaw
    ? new ReadableStream({
        start(controller) {
          controller.error(new Error("raw stream failed"));
        },
      })
    : new ReadableStream({
        start(controller) {
          controller.enqueue(rawBytes);
          controller.close();
        },
      });

  const message = {
    from: "visitor@example.test",
    to: "info@raxbd.com",
    rawSize: opts.rawSize ?? rawBytes.length,
    headers: new Headers({ Subject: "Re: Sea freight quote [RAX-261219-QA0001]" }),
    raw,
    forwarded: [],
    async forward(to) {
      if (opts.failForward) throw new Error("forward failed");
      this.forwarded.push(to);
    },
  };
  return message;
}

function captureConsole() {
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalLog = console.log;
  const lines = [];
  console.error = (...args) => lines.push(["error", ...args]);
  console.warn = (...args) => lines.push(["warn", ...args]);
  console.log = (...args) => lines.push(["log", ...args]);
  return {
    lines,
    restore() {
      console.error = originalError;
      console.warn = originalWarn;
      console.log = originalLog;
    },
  };
}

test("forwards to Gmail and posts HMAC-signed raw message to the webhook", async () => {
  let call = null;
  globalThis.fetch = async (url, init) => {
    call = { url, init };
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const msg = makeMessage();
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }

  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.ok(call, "webhook fetch was called");
  assert.equal(call.url, "https://example.test/api/inbound/email");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["content-type"], "message/rfc822");
  const timestamp = call.init.headers["x-rax-timestamp"];
  assert.match(timestamp, /^\d+$/);
  const expected = createHmac("sha256", "test-secret")
    .update(`${timestamp}.`)
    .update(RAW)
    .digest("hex");
  assert.equal(call.init.headers["x-rax-signature"], expected);
  assert.equal(await signPayload("test-secret", timestamp, RAW), expected);
  assert.deepEqual(new Uint8Array(call.init.body), RAW);
});

test("uses default forward address and webhook URL when vars are omitted", async () => {
  let call = null;
  globalThis.fetch = async (url, init) => {
    call = { url, init };
    return new Response("{}", { status: 200 });
  };
  const msg = makeMessage();
  const logs = captureConsole();
  try {
    await worker.email(msg, { INBOUND_EMAIL_SECRET: "test-secret" }, {});
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, [DEFAULT_FORWARD_TO]);
  assert.equal(call.url, DEFAULT_WEBHOOK_URL);
});

test("forwards to Gmail but skips webhook when secret is missing", async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("{}", { status: 200 });
  };
  const msg = makeMessage();
  const logs = captureConsole();
  try {
    await worker.email(msg, { FORWARD_TO: "team@example.test" }, {});
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.equal(fetchCalled, false);
  assert.ok(logs.lines.some(([level, text]) => level === "error" && String(text).includes("INBOUND_EMAIL_SECRET")));
});

test("webhook HTTP failure is logged and does not throw after Gmail forward", async () => {
  globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
  const msg = makeMessage();
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.ok(logs.lines.some(([level, text]) => level === "error" && String(text).includes("returned 401")));
});

test("webhook network error is logged and does not throw after Gmail forward", async () => {
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  const msg = makeMessage();
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.ok(logs.lines.some(([level, text]) => level === "error" && String(text).includes("webhook request failed")));
});

test("oversized message is forwarded to Gmail only and skips webhook", async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("{}", { status: 200 });
  };
  const msg = makeMessage(RAW, { rawSize: MAX_WEBHOOK_BYTES + 1, failRaw: true });
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.equal(fetchCalled, false);
  assert.ok(logs.lines.some(([level, text]) => level === "warn" && String(text).includes("forwarding to Gmail only")));
});

test("forward failure is logged but webhook is still attempted", async () => {
  let call = null;
  globalThis.fetch = async (url, init) => {
    call = { url, init };
    return new Response("{}", { status: 200 });
  };
  const msg = makeMessage(RAW, { failForward: true });
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, []);
  assert.ok(call, "webhook still attempted when forward fails");
  assert.ok(logs.lines.some(([level, text]) => level === "error" && String(text).includes("Gmail forward")));
});

test("raw stream failure still forwards to Gmail and skips webhook", async () => {
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response("{}", { status: 200 });
  };
  const msg = makeMessage(RAW, { failRaw: true });
  const logs = captureConsole();
  try {
    await worker.email(
      msg,
      {
        FORWARD_TO: "team@example.test",
        INBOUND_WEBHOOK_URL: "https://example.test/api/inbound/email",
        INBOUND_EMAIL_SECRET: "test-secret",
      },
      {},
    );
  } finally {
    logs.restore();
  }
  assert.deepEqual(msg.forwarded, ["team@example.test"]);
  assert.equal(fetchCalled, false);
  assert.ok(logs.lines.some(([level, text]) => level === "error" && String(text).includes("could not read raw message")));
});
