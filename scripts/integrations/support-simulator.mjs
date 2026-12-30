import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const scenarios = {
  login: "Customer cannot sign in after resetting their password.",

  billing: "Customer was charged twice for their monthly subscription.",

  performance:
    "The reporting dashboard takes more than thirty seconds to load.",

  export: "Customer requests CSV export for filtered feedback reports.",

  mobile: "The navigation menu overlaps the dashboard on mobile devices.",

  notifications:
    "Customer is not receiving email notifications for new assignments.",
};

const defaultEventFile = resolve("tmp/integrations/support-event.json");

const maxAttempts = 3;
const requestTimeoutMs = 10000;

function validateWebhookUrl(value) {
  if (!value) {
    throw new Error("WEBHOOK_URL is required.");
  }

  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid webhook URL.");
  }

  const local =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";

  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("Webhook URL must use HTTPS or local HTTP.");
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "Webhook URL must not contain credentials, query parameters or fragments.",
    );
  }

  if (
    !/^\/webhooks\/v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      url.pathname,
    )
  ) {
    throw new Error("Invalid webhook endpoint path.");
  }

  return url.href;
}

function validateSecret(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error("A valid WEBHOOK_SIGNING_SECRET is required.");
  }

  return value;
}

export function createSupportEvent(scenario = "login") {
  if (!Object.hasOwn(scenarios, scenario)) {
    throw new Error(
      `Unknown scenario. Choose one of ${Object.keys(scenarios).join(", ")}.`,
    );
  }

  const ticketId = randomUUID();

  return {
    eventId: `support-event-${randomUUID()}`,
    type: "feedback.created",
    occurredAt: new Date().toISOString(),
    data: {
      externalId: `ticket-${ticketId}`,
      content: scenarios[scenario],
    },
  };
}

export function createSignature(secret, timestamp, rawBody) {
  const digest = createHmac("sha256", secret)
    .update(timestamp, "utf8")
    .update(".", "utf8")
    .update(rawBody)
    .digest("hex");

  return `v1=${digest}`;
}

export async function sendSupportEvent({
  webhookUrl,
  secret,
  rawBody,
  attempts = maxAttempts,
  fetchImpl = fetch,
  wait = sleep,
}) {
  const endpoint = validateWebhookUrl(webhookUrl);

  validateSecret(secret);

  if (!Number.isInteger(attempts) || attempts < 1 || attempts > maxAttempts) {
    throw new Error("Attempts must be between 1 and 3.");
  }

  if (
    typeof rawBody !== "string" ||
    rawBody.length === 0 ||
    Buffer.byteLength(rawBody) > 32768
  ) {
    throw new Error("Invalid webhook body size.");
  }

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));

    const signature = createSignature(secret, timestamp, rawBody);

    const startedAt = performance.now();

    let response;

    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SignalDesk-Timestamp": timestamp,
          "X-SignalDesk-Signature": signature,
        },
        body: rawBody,
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      if (attempt === attempts) {
        throw new Error(
          "Delivery could not be confirmed after network retries.",
        );
      }

      await wait(1000 * 2 ** (attempt - 1));
      continue;
    }

    const durationMs = Math.round(performance.now() - startedAt);

    if (response.status === 200 || response.status === 201) {
      let result;

      try {
        result = await response.json();
      } catch {
        throw new Error("Webhook returned an invalid success response.");
      }

      if (
        !result ||
        typeof result.deliveryId !== "string" ||
        typeof result.feedbackId !== "string" ||
        typeof result.duplicate !== "boolean" ||
        result.duplicate !== (response.status === 200)
      ) {
        throw new Error("Unexpected webhook acceptance response.");
      }

      return {
        status: response.status,
        attempt,
        durationMs,
        deliveryId: result.deliveryId,
        feedbackId: result.feedbackId,
        duplicate: result.duplicate,
      };
    }

    await response.body?.cancel();

    const retryable = [408, 429, 500, 502, 503, 504].includes(response.status);

    if (retryable && attempt < attempts) {
      const retryAfter = response.headers.get("retry-after");

      let delayMs = 1000 * 2 ** (attempt - 1);

      if (retryAfter !== null) {
        if (!/^\d+$/.test(retryAfter)) {
          throw new Error("Unsupported Retry-After value. Retry manually.");
        }

        const seconds = Number(retryAfter);

        if (seconds > 60) {
          throw new Error(`Retry after ${seconds} seconds.`);
        }

        delayMs = Math.max(1000, seconds * 1000);
      }

      await wait(delayMs);
      continue;
    }

    return {
      status: response.status,
      attempt,
      durationMs,
      duplicate: false,
    };
  }

  throw new Error("Delivery attempts exhausted.");
}

async function saveEvent(event) {
  await mkdir(dirname(defaultEventFile), {
    recursive: true,
  });

  const rawBody = JSON.stringify(event);

  await writeFile(defaultEventFile, rawBody, {
    encoding: "utf8",
    mode: 0o600,
  });

  return rawBody;
}

async function loadEvent() {
  let rawBody;

  try {
    rawBody = await readFile(defaultEventFile, "utf8");
  } catch {
    throw new Error("No saved event found. Run send first.");
  }

  let event;

  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new Error("The saved event is invalid.");
  }

  if (
    !event ||
    event.type !== "feedback.created" ||
    typeof event.eventId !== "string" ||
    typeof event.data?.content !== "string"
  ) {
    throw new Error("Unexpected saved event format.");
  }

  return { event, rawBody };
}

function printResult(event, result) {
  console.log({
    eventId: event.eventId,
    externalId: event.data.externalId,
    ...result,
  });
}

async function main() {
  const mode = process.argv[2] ?? "send";
  const scenario = process.argv[3] ?? "login";

  const webhookUrl = validateWebhookUrl(process.env.WEBHOOK_URL);

  const secret = validateSecret(process.env.WEBHOOK_SIGNING_SECRET);

  if (mode === "send") {
    const event = createSupportEvent(scenario);
    const rawBody = await saveEvent(event);

    const result = await sendSupportEvent({
      webhookUrl,
      secret,
      rawBody,
    });

    printResult(event, result);

    if (![200, 201].includes(result.status)) {
      throw new Error(`Delivery failed with HTTP ${result.status}.`);
    }

    console.log("Webhook delivery accepted.");
    return;
  }

  if (mode === "replay") {
    const { event, rawBody } = await loadEvent();

    const result = await sendSupportEvent({
      webhookUrl,
      secret,
      rawBody,
    });

    printResult(event, result);

    if (result.status !== 200 || result.duplicate !== true) {
      throw new Error("Expected an existing duplicate delivery.");
    }

    console.log("Duplicate delivery verified.");
    return;
  }

  if (mode === "conflict") {
    const { event } = await loadEvent();

    const changed = {
      ...event,
      data: {
        ...event.data,
        content: `${event.data.content} Modified payload.`,
      },
    };

    const result = await sendSupportEvent({
      webhookUrl,
      secret,
      rawBody: JSON.stringify(changed),
      attempts: 1,
    });

    printResult(changed, result);

    if (result.status !== 409) {
      throw new Error("Expected HTTP 409 for conflicting payload.");
    }

    console.log("Conflicting payload rejection verified.");
    return;
  }

  if (mode === "concurrent") {
    const event = createSupportEvent(scenario);
    const rawBody = await saveEvent(event);

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        sendSupportEvent({
          webhookUrl,
          secret,
          rawBody,
          attempts: 1,
        }),
      ),
    );

    const created = results.filter((result) => result.status === 201);

    const duplicates = results.filter(
      (result) => result.status === 200 && result.duplicate,
    );

    const feedbackIds = new Set(results.map((result) => result.feedbackId));

    const deliveryIds = new Set(results.map((result) => result.deliveryId));

    console.log({
      eventId: event.eventId,
      requests: results.length,
      created: created.length,
      duplicates: duplicates.length,
      uniqueFeedbackRecords: feedbackIds.size,
      uniqueDeliveries: deliveryIds.size,
    });

    if (
      created.length !== 1 ||
      duplicates.length !== 7 ||
      feedbackIds.size !== 1 ||
      deliveryIds.size !== 1
    ) {
      throw new Error("Concurrent delivery verification failed.");
    }

    console.log("Concurrent idempotency verified.");
    return;
  }

  if (mode === "rejected") {
    const { event, rawBody } = await loadEvent();

    const result = await sendSupportEvent({
      webhookUrl,
      secret,
      rawBody,
      attempts: 1,
    });

    printResult(event, result);

    if (result.status !== 401) {
      throw new Error("Expected HTTP 401 for a revoked credential.");
    }

    console.log("Credential rejection verified.");
    return;
  }

  throw new Error("Choose send, replay, conflict, concurrent or rejected.");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Simulator failed.");

    process.exitCode = 1;
  });
}
