import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";

import {
  createSignature,
  createSupportEvent,
  sendSupportEvent,
} from "./support-simulator.mjs";

const webhookUrl =
  "http://localhost:3101/webhooks/v1/11111111-1111-4111-8111-111111111111";

const secret = randomBytes(32).toString("base64url");

const rawBody = JSON.stringify(createSupportEvent("billing"));

function accepted(status = 201) {
  return Response.json(
    {
      deliveryId: "delivery-1",
      feedbackId: "feedback-1",
      duplicate: status === 200,
    },
    { status },
  );
}

test("generates supported customer feedback events", () => {
  for (const scenario of [
    "login",
    "billing",
    "performance",
    "export",
    "mobile",
    "notifications",
  ]) {
    const event = createSupportEvent(scenario);

    assert.equal(event.type, "feedback.created");
    assert.ok(event.eventId);
    assert.ok(event.data.externalId);
    assert.ok(event.data.content);
    assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
  }
});

test("generates independent event identities", () => {
  const first = createSupportEvent();
  const second = createSupportEvent();

  assert.notEqual(first.eventId, second.eventId);

  assert.notEqual(first.data.externalId, second.data.externalId);
});

test("rejects unknown support scenarios", () => {
  assert.throws(() => createSupportEvent("unknown"), /Unknown scenario/);
});

test("signs the exact original request body", () => {
  const timestamp = "1800000000";

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");

  assert.equal(createSignature(secret, timestamp, rawBody), `v1=${expected}`);
});

test("accepts a successful delivery", async () => {
  const result = await sendSupportEvent({
    webhookUrl,
    secret,
    rawBody,
    fetchImpl: async () => accepted(),
  });

  assert.equal(result.status, 201);
  assert.equal(result.duplicate, false);
  assert.equal(result.attempt, 1);
});

test("accepts an existing duplicate delivery", async () => {
  const result = await sendSupportEvent({
    webhookUrl,
    secret,
    rawBody,
    fetchImpl: async () => accepted(200),
  });

  assert.equal(result.status, 200);
  assert.equal(result.duplicate, true);
});

test("retries network failures with identical body bytes", async () => {
  const bodies = [];
  const delays = [];

  const result = await sendSupportEvent({
    webhookUrl,
    secret,
    rawBody,
    fetchImpl: async (_url, options) => {
      bodies.push(options.body);

      if (bodies.length === 1) {
        throw new Error("Simulated network failure");
      }

      return accepted(200);
    },
    wait: async (delay) => {
      delays.push(delay);
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.attempt, 2);
  assert.deepEqual(bodies, [rawBody, rawBody]);
  assert.deepEqual(delays, [1000]);
});

test("respects Retry-After for rate-limited requests", async () => {
  const delays = [];
  let calls = 0;

  const result = await sendSupportEvent({
    webhookUrl,
    secret,
    rawBody,
    fetchImpl: async () => {
      calls += 1;

      if (calls === 1) {
        return new Response(null, {
          status: 429,
          headers: {
            "Retry-After": "5",
          },
        });
      }

      return accepted();
    },
    wait: async (delay) => {
      delays.push(delay);
    },
  });

  assert.equal(result.status, 201);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [5000]);
});

test("bounds retries during service unavailability", async () => {
  let calls = 0;
  const delays = [];

  const result = await sendSupportEvent({
    webhookUrl,
    secret,
    rawBody,
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, { status: 503 });
    },
    wait: async (delay) => {
      delays.push(delay);
    },
  });

  assert.equal(calls, 3);
  assert.equal(result.status, 503);
  assert.deepEqual(delays, [1000, 2000]);
});

test("does not retry permanent client errors", async () => {
  for (const status of [400, 401, 403, 404, 409, 413, 415]) {
    let calls = 0;

    const result = await sendSupportEvent({
      webhookUrl,
      secret,
      rawBody,
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, { status });
      },
    });

    assert.equal(result.status, status);
    assert.equal(calls, 1);
  }
});

test("rejects malformed success responses", async () => {
  await assert.rejects(
    sendSupportEvent({
      webhookUrl,
      secret,
      rawBody,
      fetchImpl: async () => Response.json({}, { status: 201 }),
    }),
    /Unexpected webhook acceptance response/,
  );
});

test("rejects insecure remote HTTP endpoints", async () => {
  await assert.rejects(
    sendSupportEvent({
      webhookUrl:
        "http://example.com/webhooks/v1/11111111-1111-4111-8111-111111111111",
      secret,
      rawBody,
    }),
    /HTTPS/,
  );
});

test("rejects invalid signing credentials", async () => {
  await assert.rejects(
    sendSupportEvent({
      webhookUrl,
      secret: "invalid",
      rawBody,
    }),
    /WEBHOOK_SIGNING_SECRET/,
  );
});
