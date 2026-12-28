import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { betterAuth } from "better-auth";
import pg from "pg";
import { expect, test } from "@playwright/test";

const { Pool } = pg;

const measurePollingBaseline = process.env.PROCESSING_POLLING_BASELINE === "1";

const verifyStreaming = process.env.PROCESSING_SSE_ENABLED === "true";

const verifyStreamRecovery = process.env.PROCESSING_SSE_RECOVERY === "1";

const verifyStreamFallback = process.env.PROCESSING_SSE_FALLBACK === "1";

const verifyStreamReconnect = process.env.PROCESSING_SSE_RECONNECT === "1";

const verifyAuthorizationLoss = process.env.PROCESSING_SSE_AUTH_LOSS ?? "";

if (!["", "expired", "revoked"].includes(verifyAuthorizationLoss)) {
  throw new Error("PROCESSING_SSE_AUTH_LOSS must be expired or revoked.");
}

if (
  verifyAuthorizationLoss &&
  (!verifyStreaming ||
    verifyStreamRecovery ||
    verifyStreamFallback ||
    verifyStreamReconnect ||
    measurePollingBaseline)
) {
  throw new Error(
    "Authorization loss verification requires SSE and must run separately.",
  );
}

if (verifyStreamReconnect && !verifyStreaming) {
  throw new Error(
    "Reconnection verification requires PROCESSING_SSE_ENABLED=true.",
  );
}

if (verifyStreamReconnect && (verifyStreamFallback || verifyStreamRecovery)) {
  throw new Error(
    "Run reconnection, fallback and reconciliation verification separately.",
  );
}

if (verifyStreamFallback && !verifyStreaming) {
  throw new Error(
    "Streaming fallback verification requires PROCESSING_SSE_ENABLED=true.",
  );
}

if (verifyStreamFallback && verifyStreamRecovery) {
  throw new Error("Run reconciliation and fallback verification separately.");
}

if (verifyStreamRecovery && !verifyStreaming) {
  throw new Error(
    "Streaming recovery verification requires PROCESSING_SSE_ENABLED=true.",
  );
}

if (verifyStreaming && measurePollingBaseline) {
  throw new Error("Run the polling baseline and SSE verification separately.");
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== "/signaldesk_test") {
  throw new Error("Browser test requires signaldesk_test");
}

const workspaceId = "11111111-1111-4111-8111-111111111111";
const runId = randomUUID();
const editorEmail = `browser-editor-${runId}@example.invalid`;
const viewerEmail = `browser-viewer-${runId}@example.invalid`;
const password = "Browser-test-only-password-123!";
const original = `Browser journey original ${runId}`;
const edited = `Browser journey edited ${runId}`;
const stale = `Browser journey stale ${runId}`;

const areaId = randomUUID();
const tagId = randomUUID();
const areaName = `Browser reporting ${runId}`;
const tagName = `Browser usability ${runId}`;

const pool = new Pool({ connectionString: databaseUrl });
let editorUserId;
let createdFeedbackId;

test.beforeAll(async () => {
  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, 'Browser test workspace')
     ON CONFLICT (id) DO NOTHING`,
    [workspaceId],
  );

  await pool.query(
    `INSERT INTO product_areas (id, workspace_id, name)
     VALUES ($1, $2, $3)`,
    [areaId, workspaceId, areaName],
  );
  await pool.query(
    `INSERT INTO tags (id, workspace_id, name)
     VALUES ($1, $2, $3)`,
    [tagId, workspaceId, tagName],
  );

  // Public sign-up stays disabled. Only this test fixture creates users.
  const auth = betterAuth({
    database: pool,
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: "http://localhost:3100",
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
    },
  });

  await auth.api.signUpEmail({
    body: {
      name: "Browser test editor",
      email: editorEmail,
      password,
    },
  });

  await auth.api.signUpEmail({
    body: {
      name: "Browser test viewer",
      email: viewerEmail,
      password,
    },
  });

  const users = await pool.query(
    'SELECT "id", "email" FROM "user" WHERE "email" = ANY($1::text[])',
    [[editorEmail, viewerEmail]],
  );

  editorUserId = users.rows.find((user) => user.email === editorEmail)?.id;
  const viewerUserId = users.rows.find(
    (user) => user.email === viewerEmail,
  )?.id;

  if (!editorUserId || !viewerUserId) {
    throw new Error("Browser test users were not created");
  }

  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'editor'), ($1, $3, 'viewer')`,
    [workspaceId, editorUserId, viewerUserId],
  );
});

test.afterAll(async () => {
  try {
    // Include the ID when available and the unique text as a fallback if
    // the test stopped just after creating feedback.
    const found = await pool.query(
      `SELECT id FROM feedback
       WHERE workspace_id = $1
         AND content = ANY($2::text[])`,
      [workspaceId, [original, edited, stale]],
    );

    const ids = [
      ...new Set([
        ...found.rows.map((row) => row.id),
        ...(createdFeedbackId ? [createdFeedbackId] : []),
      ]),
    ];

    if (ids.length > 0) {
      await pool.query(
        "DELETE FROM audit_events WHERE feedback_id = ANY($1::uuid[])",
        [ids],
      );
      await pool.query("DELETE FROM feedback WHERE id = ANY($1::uuid[])", [
        ids,
      ]);
    }

    await pool.query("DELETE FROM tags WHERE id = $1", [tagId]);
    await pool.query("DELETE FROM product_areas WHERE id = $1", [areaId]);

    await pool.query('DELETE FROM "user" WHERE "email" = ANY($1::text[])', [
      [editorEmail, viewerEmail],
    ]);
  } finally {
    await pool.end();
  }
});

async function publishProcessingNotification(targetWorkspaceId, feedbackId) {
  await pool.query("SELECT pg_notify($1, $2)", [
    "signaldesk_processing_v1",
    JSON.stringify({
      schemaVersion: 1,
      workspaceId: targetWorkspaceId,
      feedbackId,
    }),
  ]);
}

async function signInProcessingUser(page, email) {
  await page.goto("/sign-in");

  await page.getByRole("textbox", { name: "Email" }).fill(email);

  await page.getByLabel("Password").fill(password);

  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL("http://localhost:3100/");
}

test("4.1.8.1 — Caddy forwards processing API requests", async ({
  request,
}) => {
  test.skip(
    process.env.PROCESSING_SSE_PROXY !== "1",
    "Requires the isolated Caddy verification environment.",
  );

  test.setTimeout(30000);

  const directApiUrl = "http://127.0.0.1:3101";

  const proxyApiUrl = "http://127.0.0.1:3102";

  const streamPath = `/workspaces/${workspaceId}/processing/events`;

  // Verify direct API availability.
  const direct = await request.get(`${directApiUrl}/`);

  expect(direct.status()).toBe(200);

  expect(direct.headers()["x-signaldesk-test-proxy"]).toBeUndefined();

  // Verify that Caddy forwards ordinary HTTP requests.
  const proxied = await request.get(`${proxyApiUrl}/`);

  expect(proxied.status()).toBe(200);

  expect(proxied.headers()["x-signaldesk-test-proxy"]).toBe("caddy");

  expect(await proxied.text()).toBe(await direct.text());

  // Verify that an anonymous SSE request remains unauthorized.
  const unauthorized = await request.get(`${proxyApiUrl}${streamPath}`, {
    headers: {
      Accept: "text/event-stream",
    },
    timeout: 10000,
  });

  expect(unauthorized.status()).toBe(401);

  expect(unauthorized.headers()["x-signaldesk-test-proxy"]).toBe("caddy");

  console.log(
    "[PASS 4.1.8.1] Caddy forwarding verified " +
      JSON.stringify({
        directStatus: direct.status(),
        proxyStatus: proxied.status(),
        unauthorizedStreamStatus: unauthorized.status(),
        proxyHeaderVerified: true,
      }),
  );
});

test("4.1.8.2 — Caddy preserves SSE delivery and heartbeat timing", async ({
  page,
}) => {
  test.skip(
    process.env.PROCESSING_SSE_PROXY !== "1",
    "Requires the isolated Caddy verification environment.",
  );

  test.setTimeout(90000);

  console.log("[4.1.8.2] Starting proxy streaming verification");

  await signInProcessingUser(page, editorEmail);

  const streamPath = "/api/processing/events";

  const initialFeedbackId = randomUUID();
  const subsequentFeedbackId = randomUUID();

  try {
    // Read raw SSE frames, including heartbeat comments.
    const headers = await page.evaluate(async (path) => {
      const controller = new AbortController();

      const startedAt = performance.now();

      const response = await fetch(path, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
        },
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(70000),
        ]),
      });

      if (!response.ok || !response.body) {
        controller.abort();

        throw new Error(`Unexpected SSE response: ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      const observation = {
        startedAt,
        frames: [],
        errors: [],
        completed: false,
      };

      window.__proxyObservation = observation;
      window.__proxyController = controller;

      let buffer = "";

      async function consume() {
        try {
          while (true) {
            const result = await reader.read();

            if (result.done) {
              observation.completed = true;
              return;
            }

            buffer += decoder.decode(result.value, {
              stream: true,
            });

            buffer = buffer.replace(/\r\n/g, "\n");

            while (true) {
              const boundary = buffer.indexOf("\n\n");

              if (boundary < 0) break;

              const raw = buffer.slice(0, boundary);

              buffer = buffer.slice(boundary + 2);

              const receivedAt = performance.now();

              if (raw.startsWith(":")) {
                if (raw.trim() === ": heartbeat") {
                  observation.frames.push({
                    event: "heartbeat",
                    receivedAt,
                  });
                }

                continue;
              }

              const lines = raw.split("\n");

              const event = lines
                .find((line) => line.startsWith("event:"))
                ?.slice(6)
                .trim();

              const data = lines
                .find((line) => line.startsWith("data:"))
                ?.slice(5)
                .trim();

              if (!event || !data) {
                throw new Error("Invalid SSE frame");
              }

              observation.frames.push({
                event,
                data: JSON.parse(data),
                receivedAt,
              });
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            observation.errors.push(String(error));
          }
        } finally {
          reader.releaseLock();
        }
      }

      window.__proxyReaderTask = consume();

      return {
        status: response.status,
        contentType: response.headers.get("content-type"),
        cacheControl: response.headers.get("cache-control"),
        contentEncoding: response.headers.get("content-encoding"),
      };
    }, streamPath);

    expect(headers.status).toBe(200);

    expect(headers.contentType).toContain("text/event-stream");

    expect(headers.cacheControl).toContain("no-store");
    expect(headers.cacheControl).toContain("no-transform");

    console.log(
      "[4.1.8.2] Streaming response headers verified " +
        JSON.stringify(headers),
    );

    // Verify prompt initial reconciliation.
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            window.__proxyObservation.frames.some(
              (frame) => frame.event === "processing.reconcile",
            ),
          ),
        {
          timeout: 5000,
          intervals: [50, 100, 250],
        },
      )
      .toBe(true);

    const initialReconciliationMs = await page.evaluate(() => {
      const observation = window.__proxyObservation;

      const frame = observation.frames.find(
        (item) => item.event === "processing.reconcile",
      );

      return frame.receivedAt - observation.startedAt;
    });

    expect(initialReconciliationMs).toBeLessThan(2000);

    console.log(
      "[4.1.8.2] Initial reconciliation received " +
        JSON.stringify({
          initialReconciliationMs: Math.round(initialReconciliationMs),
        }),
    );

    // Publish a notification and measure browser receipt.
    async function measureNotification(feedbackId) {
      const startedAt = await page.evaluate(() => performance.now());

      await publishProcessingNotification(workspaceId, feedbackId);

      await expect
        .poll(
          () =>
            page.evaluate(
              (id) =>
                window.__proxyObservation.frames.some(
                  (frame) =>
                    frame.event === "processing.changed" &&
                    frame.data.feedbackId === id,
                ),
              feedbackId,
            ),
          {
            timeout: 5000,
            intervals: [50, 100, 250],
          },
        )
        .toBe(true);

      const receivedAt = await page.evaluate(
        (id) =>
          window.__proxyObservation.frames.find(
            (frame) =>
              frame.event === "processing.changed" &&
              frame.data.feedbackId === id,
          ).receivedAt,
        feedbackId,
      );

      return receivedAt - startedAt;
    }

    const initialDeliveryMs = await measureNotification(initialFeedbackId);

    expect(initialDeliveryMs).toBeLessThan(2000);

    console.log(
      "[4.1.8.2] Initial notification received " +
        JSON.stringify({
          initialDeliveryMs: Math.round(initialDeliveryMs),
        }),
    );

    // Leave the connection idle for two heartbeat cycles.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window.__proxyObservation.frames.filter(
                (frame) => frame.event === "heartbeat",
              ).length,
          ),
        {
          timeout: 40000,
          intervals: [250, 500, 1000],
        },
      )
      .toBeGreaterThanOrEqual(2);

    const heartbeatTiming = await page.evaluate(() => {
      const observation = window.__proxyObservation;

      const heartbeats = observation.frames.filter(
        (frame) => frame.event === "heartbeat",
      );

      return {
        firstHeartbeatMs: heartbeats[0].receivedAt - observation.startedAt,
        heartbeatIntervalMs:
          heartbeats[1].receivedAt - heartbeats[0].receivedAt,
      };
    });

    expect(heartbeatTiming.firstHeartbeatMs).toBeGreaterThanOrEqual(13000);

    expect(heartbeatTiming.firstHeartbeatMs).toBeLessThan(20000);

    expect(heartbeatTiming.heartbeatIntervalMs).toBeGreaterThanOrEqual(13000);

    expect(heartbeatTiming.heartbeatIntervalMs).toBeLessThan(18000);

    console.log(
      "[4.1.8.2] Heartbeat timing verified " +
        JSON.stringify({
          firstHeartbeatMs: Math.round(heartbeatTiming.firstHeartbeatMs),
          heartbeatIntervalMs: Math.round(heartbeatTiming.heartbeatIntervalMs),
        }),
    );

    // Verify that the idle stream remains operational.
    const subsequentDeliveryMs =
      await measureNotification(subsequentFeedbackId);

    expect(subsequentDeliveryMs).toBeLessThan(2000);

    const observation = await page.evaluate(() => window.__proxyObservation);

    expect(observation.errors).toEqual([]);

    expect(observation.completed).toBe(false);

    for (const id of [initialFeedbackId, subsequentFeedbackId]) {
      const matching = observation.frames.filter(
        (frame) =>
          frame.event === "processing.changed" && frame.data.feedbackId === id,
      );

      expect(matching).toHaveLength(1);
    }

    console.log(
      "[PASS 4.1.8.2] Proxy streaming behavior verified " +
        JSON.stringify({
          runId,
          initialReconciliationMs: Math.round(initialReconciliationMs),
          initialDeliveryMs: Math.round(initialDeliveryMs),
          firstHeartbeatMs: Math.round(heartbeatTiming.firstHeartbeatMs),
          heartbeatIntervalMs: Math.round(heartbeatTiming.heartbeatIntervalMs),
          subsequentDeliveryMs: Math.round(subsequentDeliveryMs),
          contentEncoding: headers.contentEncoding,
          streamErrors: observation.errors.length,
          streamCompletedUnexpectedly: observation.completed,
        }),
    );
  } finally {
    await page.evaluate(async () => {
      window.__proxyController?.abort();

      await window.__proxyReaderTask;

      delete window.__proxyObservation;
      delete window.__proxyController;
      delete window.__proxyReaderTask;
    });
  }
});

test("4.1.7.2 — browser disconnect releases SSE proxy capacity", async ({
  page,
  context,
}) => {
  test.skip(
    !verifyStreaming,
    "Browser lifecycle verification requires PROCESSING_SSE_ENABLED=true.",
  );

  test.setTimeout(90000);

  const streamPath = "/api/processing/events";

  console.log("[4.1.7.2] Starting browser lifecycle verification");

  await signInProcessingUser(page, editorEmail);

  // The second tab shares the authenticated browser context.
  const secondPage = await context.newPage();

  await secondPage.goto("/");

  async function openSubscription(targetPage) {
    return targetPage.evaluate((path) => {
      window.__lifecycleStreams ??= [];

      return new Promise((resolve) => {
        const source = new EventSource(path);

        const observation = {
          source,
          events: [],
        };

        const timeout = setTimeout(() => {
          source.close();
          resolve(false);
        }, 5000);

        source.addEventListener("processing.changed", (event) => {
          observation.events.push(JSON.parse(event.data));
        });

        source.addEventListener(
          "processing.reconcile",
          () => {
            clearTimeout(timeout);

            window.__lifecycleStreams.push(observation);

            resolve(true);
          },
          { once: true },
        );

        source.onerror = () => {
          clearTimeout(timeout);

          source.close();

          resolve(false);
        };
      });
    }, streamPath);
  }

  async function closeSubscriptions(targetPage) {
    if (targetPage.isClosed()) return;

    await targetPage.evaluate(() => {
      for (const subscription of window.__lifecycleStreams ?? []) {
        subscription.source.close();
      }

      window.__lifecycleStreams = [];
    });
  }

  async function assertConnectionLimit(targetPage) {
    const status = await targetPage.evaluate(async (path) => {
      const controller = new AbortController();

      const timeout = setTimeout(() => {
        controller.abort();
      }, 5000);

      try {
        const response = await fetch(path, {
          headers: {
            Accept: "text/event-stream",
          },
          signal: controller.signal,
          cache: "no-store",
        });

        await response.body?.cancel();

        return response.status;
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
    }, streamPath);

    expect(status).toBe(429);
  }

  async function verifyDelivery(targetPage, expectedCount) {
    const feedbackId = randomUUID();

    await publishProcessingNotification(workspaceId, feedbackId);

    await expect
      .poll(
        () =>
          targetPage.evaluate(
            (id) =>
              window.__lifecycleStreams.filter((subscription) =>
                subscription.events.some((event) => event.feedbackId === id),
              ).length,
            feedbackId,
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(expectedCount);
  }

  try {
    // Occupy all available subscriptions through the Next.js proxy.
    for (let index = 0; index < 5; index++) {
      expect(await openSubscription(page)).toBe(true);
    }

    console.log("[4.1.7.2] Five browser subscriptions established");

    await assertConnectionLimit(page);

    console.log("[4.1.7.2] Sixth subscription rejected with HTTP 429");

    await verifyDelivery(page, 5);

    console.log("[4.1.7.2] Initial notification delivery verified");

    // Explicitly disconnect one EventSource.
    const explicitCloseStartedAt = performance.now();

    await page.evaluate(() => {
      const subscription = window.__lifecycleStreams.pop();

      if (!subscription) {
        throw new Error("Missing browser subscription");
      }

      subscription.source.close();
    });

    // Wait until the released capacity can be reused.
    await expect
      .poll(() => openSubscription(page), {
        timeout: 10000,
        intervals: [100, 250, 500],
      })
      .toBe(true);

    const explicitCloseRecoveryMs = performance.now() - explicitCloseStartedAt;

    console.log(
      "[4.1.7.2] Explicit disconnect capacity recovered " +
        JSON.stringify({
          recoveryMs: Math.round(explicitCloseRecoveryMs),
        }),
    );

    await assertConnectionLimit(page);

    await verifyDelivery(page, 5);

    // Close the entire tab without manually closing its EventSources.
    const tabCloseStartedAt = performance.now();

    await page.close();

    console.log("[4.1.7.2] Browser tab closed with five active streams");

    // All five subscriptions must become available again.
    for (let index = 0; index < 5; index++) {
      await expect
        .poll(() => openSubscription(secondPage), {
          timeout: 10000,
          intervals: [100, 250, 500],
        })
        .toBe(true);
    }

    const tabCloseRecoveryMs = performance.now() - tabCloseStartedAt;

    console.log(
      "[4.1.7.2] Full connection capacity recovered " +
        JSON.stringify({
          recoveryMs: Math.round(tabCloseRecoveryMs),
        }),
    );

    await assertConnectionLimit(secondPage);

    await verifyDelivery(secondPage, 5);

    console.log(
      "[PASS 4.1.7.2] Browser and proxy connection cleanup verified " +
        JSON.stringify({
          runId,
          initialSubscriptions: 5,
          replacementSubscriptions: 5,
          connectionLimitStatus: 429,
          explicitCloseRecoveryMs: Math.round(explicitCloseRecoveryMs),
          tabCloseRecoveryMs: Math.round(tabCloseRecoveryMs),
          notificationDeliveryVerified: true,
        }),
    );
  } finally {
    await closeSubscriptions(page);
    await closeSubscriptions(secondPage);

    if (!secondPage.isClosed()) {
      await secondPage.close();
    }
  }
});

test("A22.1 — streaming authorization and workspace isolation", async ({
  page,
}) => {
  test.skip(
    !verifyStreaming,
    "Streaming authorization requires PROCESSING_SSE_ENABLED=true.",
  );

  test.setTimeout(60_000);

  const streamPath = "/api/processing/events";

  const otherWorkspaceId = randomUUID();

  const foreignFeedbackId = randomUUID();
  const authorizedFeedbackId = randomUUID();

  console.log("[A22.1] Starting streaming authorization verification");

  // Verify that an anonymous request cannot establish a stream.
  await page.goto("/sign-in");

  const anonymousStatus = await page.evaluate(async (path) => {
    const response = await fetch(path, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });

    await response.body?.cancel();

    return response.status;
  }, streamPath);

  expect(anonymousStatus).toBe(401);

  console.log("[A22.1] Anonymous subscription rejected with HTTP 401");

  // Create an independent workspace without granting membership.
  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, $2)`,
    [otherWorkspaceId, `A22 foreign workspace ${runId}`],
  );

  try {
    await signInProcessingUser(page, editorEmail);

    // Establish a real browser EventSource connection.
    await page.evaluate((path) => {
      const stream = new EventSource(path);

      const observation = {
        opened: false,
        errors: 0,
        events: [],
      };

      window.__a22Stream = stream;
      window.__a22Observation = observation;

      stream.onopen = () => {
        observation.opened = true;
      };

      stream.onerror = () => {
        observation.errors += 1;
      };

      stream.addEventListener("processing.reconcile", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });

      stream.addEventListener("processing.changed", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });
    }, streamPath);

    await expect
      .poll(() => page.evaluate(() => window.__a22Observation.opened), {
        timeout: 10000,
        intervals: [100, 250, 500],
      })
      .toBe(true);

    // Verify initial reconciliation.
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            window.__a22Observation.events.some(
              (event) => event.event === "processing.reconcile",
            ),
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    const initialEvents = await page.evaluate(
      () => window.__a22Observation.events,
    );

    expect(initialEvents).toContainEqual({
      event: "processing.reconcile",
      data: {
        schemaVersion: 1,
      },
    });

    console.log("[A22.1] Authenticated editor stream established");

    // Send a notification belonging to another workspace.
    await publishProcessingNotification(otherWorkspaceId, foreignFeedbackId);

    console.log("[A22.1] Foreign workspace notification published");

    // Send a notification belonging to the authorized workspace.
    await publishProcessingNotification(workspaceId, authorizedFeedbackId);

    console.log("[A22.1] Authorized workspace notification published");

    // The authorized event confirms that the delivery path is working.
    await expect
      .poll(
        () =>
          page.evaluate(
            (id) =>
              window.__a22Observation.events.some(
                (event) =>
                  event.event === "processing.changed" &&
                  event.data.feedbackId === id,
              ),
            authorizedFeedbackId,
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    // Allow time for any unexpected additional delivery.
    await page.waitForTimeout(1000);

    const observation = await page.evaluate(() => window.__a22Observation);

    const authorizedNotifications = observation.events.filter(
      (event) =>
        event.event === "processing.changed" &&
        event.data.feedbackId === authorizedFeedbackId,
    );

    const foreignNotifications = observation.events.filter(
      (event) =>
        event.event === "processing.changed" &&
        event.data.feedbackId === foreignFeedbackId,
    );

    expect(authorizedNotifications).toHaveLength(1);

    expect(foreignNotifications).toHaveLength(0);

    // Assert the complete public payload contract.
    expect(authorizedNotifications[0]).toEqual({
      event: "processing.changed",
      data: {
        schemaVersion: 1,
        feedbackId: authorizedFeedbackId,
      },
    });

    expect(observation.errors).toBe(0);

    console.log(
      "[PASS A22.1] Streaming authorization and workspace isolation verified " +
        JSON.stringify({
          runId,
          anonymousStatus,
          authenticatedStreamOpened: observation.opened,
          authorizedNotifications: authorizedNotifications.length,
          foreignNotifications: foreignNotifications.length,
          streamErrors: observation.errors,
          minimalPayloadVerified: true,
        }),
    );
  } finally {
    try {
      await page.evaluate(() => {
        window.__a22Stream?.close();

        delete window.__a22Stream;
        delete window.__a22Observation;
      });
    } finally {
      await pool.query("DELETE FROM workspaces WHERE id = $1", [
        otherWorkspaceId,
      ]);
    }
  }
});

test("A22.2 — active stream terminates after workspace membership revocation", async ({
  page,
}) => {
  test.skip(
    !verifyStreaming,
    "Streaming authorization requires PROCESSING_SSE_ENABLED=true.",
  );

  test.setTimeout(60_000);

  const streamPath = "/api/processing/events";

  const authorizedFeedbackId = randomUUID();
  const revokedFeedbackId = randomUUID();

  let revokedRole;

  console.log("[A22.2] Starting membership revocation verification");

  try {
    await signInProcessingUser(page, editorEmail);

    // Establish a real authenticated browser stream.
    await page.evaluate((path) => {
      const stream = new EventSource(path);

      const observation = {
        opened: false,
        disconnected: false,
        errors: 0,
        events: [],
      };

      window.__a22Stream = stream;
      window.__a22Observation = observation;

      stream.onopen = () => {
        observation.opened = true;
      };

      stream.onerror = () => {
        observation.errors += 1;
        observation.disconnected = true;

        // Prevent native automatic reconnection so that the
        // subsequent subscription can be verified explicitly.
        stream.close();
      };

      stream.addEventListener("processing.reconcile", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });

      stream.addEventListener("processing.changed", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });
    }, streamPath);

    await expect
      .poll(() => page.evaluate(() => window.__a22Observation.opened), {
        timeout: 10000,
        intervals: [100, 250, 500],
      })
      .toBe(true);

    await expect
      .poll(
        () =>
          page.evaluate(() =>
            window.__a22Observation.events.some(
              (event) => event.event === "processing.reconcile",
            ),
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    console.log("[A22.2] Authenticated editor stream established");

    // Positive control: delivery must work before revocation.
    await publishProcessingNotification(workspaceId, authorizedFeedbackId);

    await expect
      .poll(
        () =>
          page.evaluate(
            (id) =>
              window.__a22Observation.events.some(
                (event) =>
                  event.event === "processing.changed" &&
                  event.data.feedbackId === id,
              ),
            authorizedFeedbackId,
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    const beforeRevocation = await page.evaluate(() => window.__a22Observation);

    expect(beforeRevocation.disconnected).toBe(false);
    expect(beforeRevocation.errors).toBe(0);

    console.log("[A22.2] Authorized delivery verified before revocation");

    // Remove only the membership belonging to this test editor.
    const revocation = await pool.query(
      `DELETE FROM workspace_memberships
       WHERE workspace_id = $1
         AND user_id = $2
       RETURNING role`,
      [workspaceId, editorUserId],
    );

    revokedRole = revocation.rows[0]?.role;

    expect(revocation.rowCount).toBe(1);
    expect(revokedRole).toBe("editor");

    const revokedAt = performance.now();

    console.log("[A22.2] Editor workspace membership revoked");

    // Publishing another notification forces authorization
    // revalidation before any further event delivery.
    await publishProcessingNotification(workspaceId, revokedFeedbackId);

    console.log("[A22.2] Post-revocation notification published");

    await expect
      .poll(() => page.evaluate(() => window.__a22Observation.disconnected), {
        timeout: 10000,
        intervals: [100, 250, 500],
      })
      .toBe(true);

    const disconnectDelayMs = performance.now() - revokedAt;

    const afterRevocation = await page.evaluate(() => window.__a22Observation);

    const authorizedNotifications = afterRevocation.events.filter(
      (event) =>
        event.event === "processing.changed" &&
        event.data.feedbackId === authorizedFeedbackId,
    );

    const unauthorizedNotifications = afterRevocation.events.filter(
      (event) =>
        event.event === "processing.changed" &&
        event.data.feedbackId === revokedFeedbackId,
    );

    expect(authorizedNotifications).toHaveLength(1);
    expect(unauthorizedNotifications).toHaveLength(0);

    expect(afterRevocation.disconnected).toBe(true);
    expect(afterRevocation.errors).toBe(1);

    console.log(
      "[A22.2] Active stream disconnected " +
        JSON.stringify({
          runId,
          disconnectDelayMs: Math.round(disconnectDelayMs),
          unauthorizedNotifications: unauthorizedNotifications.length,
        }),
    );

    // The session remains authenticated, but workspace access
    // has been revoked.
    const resubscriptionStatus = await page.evaluate(async (path) => {
      const response = await fetch(path, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });

      await response.body?.cancel();

      return response.status;
    }, streamPath);

    expect(resubscriptionStatus).toBe(403);

    console.log(
      "[PASS A22.2] Active membership revocation verified " +
        JSON.stringify({
          runId,
          authorizedNotifications: authorizedNotifications.length,
          unauthorizedNotifications: unauthorizedNotifications.length,
          disconnectDelayMs: Math.round(disconnectDelayMs),
          streamDisconnected: afterRevocation.disconnected,
          resubscriptionStatus,
        }),
    );
  } finally {
    try {
      await page.evaluate(() => {
        window.__a22Stream?.close();

        delete window.__a22Stream;
        delete window.__a22Observation;
      });
    } finally {
      if (revokedRole) {
        const restoration = await pool.query(
          `INSERT INTO workspace_memberships (
             workspace_id,
             user_id,
             role
           )
           VALUES ($1, $2, $3)
           RETURNING role`,
          [workspaceId, editorUserId, revokedRole],
        );

        expect(restoration.rowCount).toBe(1);

        console.log("[A22.2] Test editor membership restored");
      }
    }
  }
});

test("A22.3 — expired session terminates idle SSE and rejects reconnection", async ({
  page,
}) => {
  test.skip(
    !verifyStreaming,
    "Streaming authorization requires PROCESSING_SSE_ENABLED=true.",
  );

  test.setTimeout(60_000);

  const streamPath = "/api/processing/events";

  const authorizedFeedbackId = randomUUID();

  const streamStatuses = [];

  function observeStreamResponse(response) {
    const url = new URL(response.url());

    if (url.pathname === streamPath && response.request().method() === "GET") {
      streamStatuses.push(response.status());
    }
  }

  page.on("response", observeStreamResponse);

  console.log("[A22.3] Starting session expiration verification");

  try {
    await signInProcessingUser(page, viewerEmail);

    // Locate the session created for this isolated test viewer.
    const sessions = await pool.query(
      `SELECT s.id
       FROM "session" s
       JOIN "user" u ON u.id = s."userId"
       WHERE u.email = $1
         AND s."expiresAt" > clock_timestamp()
       ORDER BY s."createdAt" DESC`,
      [viewerEmail],
    );

    expect(sessions.rowCount).toBe(1);

    const sessionId = sessions.rows[0].id;

    // Establish a real browser EventSource connection.
    await page.evaluate((path) => {
      const stream = new EventSource(path);

      const observation = {
        opens: 0,
        errors: 0,
        events: [],
      };

      window.__a22Stream = stream;
      window.__a22Observation = observation;

      stream.onopen = () => {
        observation.opens += 1;
      };

      stream.onerror = () => {
        observation.errors += 1;
      };

      stream.addEventListener("processing.reconcile", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });

      stream.addEventListener("processing.changed", (event) => {
        observation.events.push({
          event: event.type,
          data: JSON.parse(event.data),
        });
      });
    }, streamPath);

    await expect
      .poll(() => page.evaluate(() => window.__a22Observation.opens), {
        timeout: 10000,
        intervals: [100, 250, 500],
      })
      .toBe(1);

    await expect
      .poll(
        () =>
          page.evaluate(() =>
            window.__a22Observation.events.some(
              (event) => event.event === "processing.reconcile",
            ),
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    expect(streamStatuses).toEqual([200]);

    console.log("[A22.3] Authenticated viewer stream established");

    // Positive control: notifications must work before expiration.
    await publishProcessingNotification(workspaceId, authorizedFeedbackId);

    await expect
      .poll(
        () =>
          page.evaluate(
            (id) =>
              window.__a22Observation.events.some(
                (event) =>
                  event.event === "processing.changed" &&
                  event.data.feedbackId === id,
              ),
            authorizedFeedbackId,
          ),
        {
          timeout: 10000,
          intervals: [100, 250, 500],
        },
      )
      .toBe(true);

    const beforeExpiration = await page.evaluate(() => window.__a22Observation);

    expect(beforeExpiration.opens).toBe(1);
    expect(beforeExpiration.errors).toBe(0);

    console.log("[A22.3] Authorized delivery verified before expiration");

    // Expire only this test viewer's session.
    const expiration = await pool.query(
      `UPDATE "session"
       SET "expiresAt" = clock_timestamp() - interval '1 minute'
       WHERE id = $1
         AND "userId" = (
           SELECT id FROM "user" WHERE email = $2
         )
       RETURNING id`,
      [sessionId, viewerEmail],
    );

    expect(expiration.rowCount).toBe(1);

    const expiredAt = performance.now();

    console.log("[A22.3] Test viewer session expired");

    // Do not publish any further notification.
    // The idle heartbeat must detect the expired session.
    await expect
      .poll(() => page.evaluate(() => window.__a22Observation.errors), {
        timeout: 25000,
        intervals: [100, 250, 500],
      })
      .toBeGreaterThanOrEqual(1);

    const disconnectDelayMs = performance.now() - expiredAt;

    console.log(
      "[A22.3] Idle stream disconnected " +
        JSON.stringify({
          runId,
          disconnectDelayMs: Math.round(disconnectDelayMs),
        }),
    );

    expect(disconnectDelayMs).toBeLessThan(25000);

    // Observe the browser's native EventSource reconnection.
    await expect
      .poll(() => streamStatuses.includes(401), {
        timeout: 15000,
        intervals: [100, 250, 500],
      })
      .toBe(true);

    console.log("[A22.3] Automatic reconnection rejected with HTTP 401");

    const afterExpiration = await page.evaluate(() => window.__a22Observation);

    const successfulSubscriptions = streamStatuses.filter(
      (status) => status === 200,
    );

    const rejectedSubscriptions = streamStatuses.filter(
      (status) => status === 401,
    );

    expect(successfulSubscriptions).toHaveLength(1);

    expect(rejectedSubscriptions.length).toBeGreaterThanOrEqual(1);

    expect(afterExpiration.opens).toBe(1);

    expect(afterExpiration.events).toEqual(beforeExpiration.events);

    // Verify that workspace membership was preserved.
    const membership = await pool.query(
      `SELECT m.role
       FROM workspace_memberships m
       JOIN "user" u ON u.id = m.user_id
       WHERE m.workspace_id = $1
         AND u.email = $2`,
      [workspaceId, viewerEmail],
    );

    expect(membership.rowCount).toBe(1);
    expect(membership.rows[0].role).toBe("viewer");

    console.log(
      "[PASS A22.3] Session expiration and reconnection rejection verified " +
        JSON.stringify({
          runId,
          disconnectDelayMs: Math.round(disconnectDelayMs),
          successfulSubscriptions: successfulSubscriptions.length,
          rejectedSubscriptions: rejectedSubscriptions.length,
          streamStatuses,
          additionalEvents:
            afterExpiration.events.length - beforeExpiration.events.length,
          membershipPreserved: true,
        }),
    );
  } finally {
    page.off("response", observeStreamResponse);

    await page.evaluate(() => {
      window.__a22Stream?.close();

      delete window.__a22Stream;
      delete window.__a22Observation;
    });
  }
});

test("editor creates and edits feedback; history names the actor; stale edit is rejected", async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(
    verifyStreamRecovery
      ? 240_000
      : measurePollingBaseline || verifyAuthorizationLoss
        ? 180_000
        : 120_000,
  );

  await page.goto("/sign-in");
  await page.getByRole("textbox", { name: "Email" }).fill(editorEmail);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL("http://localhost:3100/");

  const feedbackInput = page.getByRole("textbox", {
    name: "Customer feedback",
  });
  const saveFeedback = page.getByRole("button", { name: "Save feedback" });

  // Submit empty feedback using the keyboard.
  await feedbackInput.focus();
  await page.keyboard.press("Tab");
  await expect(saveFeedback).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(feedbackInput).toBeFocused();
  await expect(feedbackInput).toHaveAttribute("aria-invalid", "true");
  await expect(feedbackInput).toHaveAccessibleDescription(
    "Feedback must not be empty.",
  );

  // Correcting the input clears the error and permits saving.
  await feedbackInput.fill(original);
  await expect(feedbackInput).not.toHaveAttribute("aria-invalid");
  await expect(feedbackInput).not.toHaveAttribute("aria-describedby");
  await page.keyboard.press("Tab");
  await expect(saveFeedback).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(
    page.getByRole("status").filter({ hasText: "Feedback saved." }),
  ).toBeVisible();

  await page.getByRole("link", { name: new RegExp(original) }).click();
  await expect(
    page.getByRole("heading", { name: "Feedback detail" }),
  ).toBeVisible();

  const detailUrl = page.url();
  createdFeedbackId = new URL(detailUrl).pathname.split("/").at(-1);
  expect(createdFeedbackId).toMatch(/^[0-9a-f-]{36}$/i);

  // Open a second, already authenticated tab before the successful edit.
  // It keeps the old version and will submit a stale change later.
  const stalePage = await context.newPage();
  await stalePage.goto(detailUrl);
  await stalePage.getByRole("textbox", { name: "Feedback text" }).fill(stale);

  await page.getByRole("textbox", { name: "Feedback text" }).fill(edited);
  await page.getByRole("button", { name: "Save edit" }).click();
  await expect(
    page.getByRole("status").filter({
      hasText: "Feedback edit saved.",
    }),
  ).toBeVisible();

  await expect(page.getByRole("article").getByText(edited)).toBeVisible();

  const history = page.locator('section[aria-labelledby="history-heading"]');

  await expect(
    history.locator("li").filter({
      hasText: `Edited by ${editorEmail}`,
    }),
  ).toHaveCount(1);

  await stalePage.getByRole("button", { name: "Save edit" }).click();

  await expect(
    stalePage.getByRole("alert").filter({
      hasText: "Someone changed this feedback",
    }),
  ).toBeVisible();

  await expect(
    stalePage.getByRole("textbox", { name: "Feedback text" }),
  ).toHaveValue(stale);

  // Release the stale editor tab and its SSE subscription.
  await stalePage.close();

  // The browser result is backed by one creation and one edit audit event.
  const events = await pool.query(
    `SELECT action, actor_user_id, "before", "after"
     FROM audit_events
     WHERE workspace_id = $1 AND feedback_id = $2
     ORDER BY created_at, id`,
    [workspaceId, createdFeedbackId],
  );

  expect(events.rows.map((event) => event.action)).toEqual([
    "feedback.created",
    "feedback.edited",
  ]);
  expect(events.rows[1].actor_user_id).toBe(editorUserId);
  expect(events.rows[1].before).toEqual({
    content: original,
    version: 1,
  });
  expect(events.rows[1].after).toEqual({
    content: edited,
    version: 2,
  });

  const productArea = page.getByRole("combobox", {
    name: "Product area",
    exact: true,
  });

  await productArea.click();
  await page.getByRole("option", { name: areaName, exact: true }).click();
  await expect(productArea).toHaveText(areaName);

  await page.getByRole("checkbox", { name: tagName, exact: true }).check();
  await page
    .getByRole("button", { name: "Save manual classification" })
    .click();

  const classification = page.locator(
    'section[aria-labelledby="classification-heading"]',
  );
  await expect(
    classification.getByText(`Product area: ${areaName}`, { exact: true }),
  ).toBeVisible();
  await expect(
    classification.getByText(`Tags: ${tagName}`, { exact: true }),
  ).toBeVisible();

  // Classification refreshes the untouched edit form's version.
  // Saving unchanged text succeeds without creating another edit event.
  await page.getByRole("textbox", { name: "Feedback text" }).fill(edited);
  await page.getByRole("button", { name: "Save edit" }).click();
  await expect(
    page.getByRole("status").filter({
      hasText: "Feedback edit saved.",
    }),
  ).toBeVisible();

  const editEvents = await pool.query(
    `SELECT id FROM audit_events
     WHERE workspace_id = $1 AND feedback_id = $2
       AND action = 'feedback.edited'`,
    [workspaceId, createdFeedbackId],
  );
  expect(editEvents.rows).toHaveLength(1);

  // Verify persistence after a full reload.
  await page.reload();
  await expect(
    classification.getByText(`Product area: ${areaName}`, { exact: true }),
  ).toBeVisible();
  await expect(
    classification.getByText(`Tags: ${tagName}`, { exact: true }),
  ).toBeVisible();

  const classifiedEvents = await pool.query(
    `SELECT actor_user_id, "before", "after"
     FROM audit_events
     WHERE workspace_id = $1 AND feedback_id = $2
       AND action = 'feedback.classified'`,
    [workspaceId, createdFeedbackId],
  );
  expect(classifiedEvents.rows).toEqual([
    {
      actor_user_id: editorUserId,
      before: { productAreaId: null, tagIds: [], version: 2 },
      after: { productAreaId: areaId, tagIds: [tagId], version: 3 },
    },
  ]);

  // Simulate an exhausted processing job for the current revision.
  const failureId = randomUUID();

  const failedJob = await pool.query(
    `UPDATE feedback_processing_jobs j
     SET status = 'failed', attempt = 5
     FROM feedback f
     WHERE j.feedback_id = f.id
       AND f.id = $1
       AND j.content_revision = f.content_revision
       AND j.status = 'pending'
     RETURNING j.id`,
    [createdFeedbackId],
  );

  expect(failedJob.rowCount).toBe(1);

  const failedJobId = failedJob.rows[0].id;

  await pool.query(
    `INSERT INTO feedback_processing_attempts
       (event_id, job_id, attempt, error_code, failure_id)
     VALUES ($1, $2, 5, $3, $4)`,
    [
      randomUUID(),
      failedJobId,
      "PROCESSING_TEMPORARILY_UNAVAILABLE",
      failureId,
    ],
  );

  await pool.query(
    `INSERT INTO feedback_processing_quarantine
       (failure_id, event_id, job_id)
     VALUES ($1, $2, $3)`,
    [failureId, randomUUID(), failedJobId],
  );

  const cdp = verifyStreaming ? await context.newCDPSession(page) : null;

  const streamRequests = new Set();
  const frames = [];

  let streamResponses = 0;
  let statusRequests = 0;

  const streamDetailPath = new URL(page.url()).pathname;

  function countStreamStatusRequests(request) {
    const url = new URL(request.url());

    if (
      request.method() === "POST" &&
      url.pathname === streamDetailPath &&
      Boolean(request.headers()["next-action"])
    ) {
      statusRequests += 1;
    }
  }

  if (cdp) {
    await cdp.send("Network.enable");

    cdp.on("Network.responseReceived", (event) => {
      const url = new URL(event.response.url);

      if (
        url.pathname === "/api/processing/events" &&
        event.response.status === 200 &&
        event.response.mimeType === "text/event-stream"
      ) {
        streamRequests.add(event.requestId);
        streamResponses += 1;
      }
    });

    cdp.on("Network.eventSourceMessageReceived", (event) => {
      if (!streamRequests.has(event.requestId)) return;

      try {
        frames.push({
          event: event.eventName,
          data: JSON.parse(event.data),
          observedAt: performance.now(),
        });
      } catch {
        frames.push({
          event: event.eventName,
          data: null,
          observedAt: performance.now(),
        });
      }
    });

    page.on("request", countStreamStatusRequests);
  }

  if (verifyStreamFallback || verifyStreamReconnect) {
    await page.addInitScript(() => {
      const NativeEventSource = window.EventSource;

      const streamRef = { current: null };

      class ObservableEventSource extends NativeEventSource {
        constructor(url, options) {
          super(url, options);

          const streamUrl = new URL(url, window.location.href);

          if (streamUrl.pathname === "/api/processing/events") {
            streamRef.current = this;
          }
        }
      }

      window.EventSource = ObservableEventSource;

      window.__interruptProcessingStream = () => {
        const processingStream = streamRef.current;

        if (!processingStream) {
          throw new Error("Processing EventSource was not created.");
        }

        if (processingStream.readyState !== NativeEventSource.OPEN) {
          throw new Error("Processing EventSource is not open.");
        }

        processingStream.close();

        processingStream.dispatchEvent(new Event("error"));
      };
    });
  }

  await page.reload();

  const processingPanel = page.locator(
    'section[aria-labelledby="processing-heading"]',
  );

  await expect(processingPanel.getByText("Needs attention")).toBeVisible();

  const processingHistory = page.getByRole("region", {
    name: "Processing history",
  });

  await expect(processingHistory).toBeVisible();

  await expect(
    processingHistory.getByText("Failed", { exact: true }),
  ).toBeVisible();

  await processingHistory
    .getByText("Failed attempts (1)", { exact: true })
    .click();

  await expect(
    processingHistory.getByText("PROCESSING_TEMPORARILY_UNAVAILABLE", {
      exact: true,
    }),
  ).toBeVisible();

  await expect(
    processingPanel.getByRole("button", {
      name: "Retry processing",
    }),
  ).toBeVisible();

  // A viewer can inspect the result and actor, but cannot edit it.
  const viewerContext = await browser.newContext();
  try {
    const viewerPage = await viewerContext.newPage();
    await viewerPage.goto("/sign-in");
    await viewerPage.getByRole("textbox", { name: "Email" }).fill(viewerEmail);
    await viewerPage.getByLabel("Password").fill(password);
    await viewerPage.getByRole("button", { name: "Sign in" }).click();
    await expect(viewerPage).toHaveURL("http://localhost:3100/");

    await viewerPage.goto(detailUrl);
    await expect(
      viewerPage.getByRole("article").getByText(edited),
    ).toBeVisible();
    await expect(
      viewerPage
        .locator('section[aria-labelledby="history-heading"] li')
        .filter({ hasText: `Edited by ${editorEmail}` }),
    ).toHaveCount(1);
    await expect(
      viewerPage.getByRole("button", { name: "Save edit" }),
    ).toHaveCount(0);

    const viewerProcessing = viewerPage.locator(
      'section[aria-labelledby="processing-heading"]',
    );

    await expect(viewerProcessing.getByText("Needs attention")).toBeVisible();

    await expect(
      viewerPage.getByRole("region", {
        name: "Processing history",
      }),
    ).toBeVisible();

    await expect(
      viewerPage
        .getByRole("region", { name: "Processing history" })
        .getByText("Failed", { exact: true }),
    ).toBeVisible();

    await expect(
      viewerProcessing.getByRole("button", {
        name: "Retry processing",
      }),
    ).toHaveCount(0);

    const viewerClassification = viewerPage.locator(
      'section[aria-labelledby="classification-heading"]',
    );
    await expect(
      viewerClassification.getByText(`Product area: ${areaName}`, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      viewerClassification.getByText(`Tags: ${tagName}`, { exact: true }),
    ).toBeVisible();
    await expect(
      viewerPage.getByRole("button", { name: "Save manual classification" }),
    ).toHaveCount(0);
  } finally {
    await viewerContext.close();
  }

  await processingPanel
    .getByRole("button", { name: "Retry processing" })
    .click();

  await expect(
    processingPanel.getByText("Pending", { exact: true }),
  ).toBeVisible();

  await expect(
    processingPanel.getByRole("button", {
      name: "Retry processing",
    }),
  ).toHaveCount(0);

  const replayJobs = await pool.query(
    `SELECT id, status, attempt
     FROM feedback_processing_jobs
     WHERE replay_of_failure_id = $1`,
    [failureId],
  );

  expect(replayJobs.rowCount).toBe(1);
  expect(replayJobs.rows[0].status).toBe("pending");
  expect(replayJobs.rows[0].attempt).toBe(1);

  const replayAudit = await pool.query(
    `SELECT actor_user_id
     FROM audit_events
     WHERE feedback_id = $1
       AND action = 'feedback.processing_replayed'`,
    [createdFeedbackId],
  );

  expect(replayAudit.rows).toEqual([{ actor_user_id: editorUserId }]);

  // A20 — verify real-time processing notifications.
  if (verifyStreaming && cdp) {
    try {
      await expect(
        processingPanel.getByText("Pending", { exact: true }),
      ).toBeVisible();

      await expect(
        processingPanel.getByText("Live processing updates connected."),
      ).toBeVisible({ timeout: 10000 });

      await expect
        .poll(() => streamResponses, {
          timeout: 10000,
        })
        .toBe(1);

      await expect
        .poll(
          () =>
            frames.some(
              (frame) =>
                frame.event === "processing.reconcile" &&
                frame.data?.schemaVersion === 1,
            ),
          { timeout: 10000 },
        )
        .toBe(true);

      await expect
        .poll(() => statusRequests, {
          timeout: 10000,
        })
        .toBeGreaterThan(0);

      console.log(
        "[A20] authenticated stream established " +
          JSON.stringify({
            runId,
            streamResponses,
            initialStatusRequests: statusRequests,
          }),
      );

      const processingDraft = `A20 unsaved draft ${runId}`;

      const processingEditor = page.getByRole("textbox", {
        name: "Feedback text",
      });

      await processingEditor.fill(processingDraft);

      // Allow initial reconciliation to settle.
      await page.waitForTimeout(1000);

      const requestsBeforeIdle = statusRequests;

      // Observe more than two ordinary polling intervals.
      await page.waitForTimeout(11000);

      expect(statusRequests).toBe(requestsBeforeIdle);

      expect(streamResponses).toBe(1);

      await expect(processingEditor).toHaveValue(processingDraft);

      console.log(
        "[A20] active stream idle observation " +
          JSON.stringify({
            runId,
            observationMs: 11000,
            additionalRequests: statusRequests - requestsBeforeIdle,
            streamResponses,
          }),
      );

      // A22.4 — production browser authorization loss.
      if (verifyAuthorizationLoss) {
        console.log(
          `[A22.4] Starting authorization loss verification: ${verifyAuthorizationLoss}`,
        );

        const streamPath = "/api/processing/events";

        let subscriptionAttempts = 0;
        let revokedRole;

        function observeSubscription(request) {
          const url = new URL(request.url());

          if (request.method() === "GET" && url.pathname === streamPath) {
            subscriptionAttempts += 1;
          }
        }

        page.on("request", observeSubscription);

        try {
          await expect(
            processingPanel.getByText("Pending", { exact: true }),
          ).toBeVisible();

          await expect(
            processingPanel.getByText("Live processing updates connected."),
          ).toBeVisible();

          await expect(processingEditor).toHaveValue(processingDraft);

          const requestsBeforeLoss = statusRequests;

          if (verifyAuthorizationLoss === "expired") {
            const sessions = await pool.query(
              `SELECT id
         FROM "session"
         WHERE "userId" = $1
           AND "expiresAt" > clock_timestamp()`,
              [editorUserId],
            );

            expect(sessions.rowCount).toBe(1);

            const expiration = await pool.query(
              `UPDATE "session"
         SET "expiresAt" = clock_timestamp() - interval '1 minute'
         WHERE id = $1
           AND "userId" = $2
         RETURNING id`,
              [sessions.rows[0].id, editorUserId],
            );

            expect(expiration.rowCount).toBe(1);

            console.log("[A22.4] Test editor session expired");
          } else {
            const revocation = await pool.query(
              `DELETE FROM workspace_memberships
         WHERE workspace_id = $1
           AND user_id = $2
         RETURNING role`,
              [workspaceId, editorUserId],
            );

            revokedRole = revocation.rows[0]?.role;

            expect(revocation.rowCount).toBe(1);
            expect(revokedRole).toBe("editor");

            console.log("[A22.4] Test editor membership revoked");
          }

          const lossStartedAt = performance.now();

          // Trigger authorization revalidation on the active stream.
          await publishProcessingNotification(workspaceId, createdFeedbackId);

          const expectedMessage =
            verifyAuthorizationLoss === "expired"
              ? "Your session has expired. Sign in again to resume processing updates."
              : "You no longer have access to this workspace. Processing updates have stopped.";

          const authorizationAlert = processingPanel.getByRole("alert");

          await expect(authorizationAlert).toHaveText(expectedMessage, {
            timeout: 30000,
          });

          const detectionDelayMs = performance.now() - lossStartedAt;

          expect(statusRequests).toBeGreaterThan(requestsBeforeLoss);

          console.log(
            "[A22.4] Authorization loss detected " +
              JSON.stringify({
                mode: verifyAuthorizationLoss,
                detectionDelayMs: Math.round(detectionDelayMs),
                subscriptionAttempts,
                statusRequests,
              }),
          );

          await expect(processingEditor).toHaveValue(processingDraft);

          await expect(
            processingPanel.getByRole("button", {
              name: "Refresh status",
            }),
          ).toHaveCount(0);

          await expect(
            processingPanel.getByRole("button", {
              name: "Retry processing",
            }),
          ).toHaveCount(0);

          // Record request counts after authorization loss is confirmed.
          const requestsAfterLoss = statusRequests;
          const subscriptionsAfterLoss = subscriptionAttempts;

          // Observe more than two ordinary polling intervals.
          await page.waitForTimeout(11000);

          expect(statusRequests).toBe(requestsAfterLoss);
          expect(subscriptionAttempts).toBe(subscriptionsAfterLoss);

          console.log("[A22.4] Automatic retries stopped");

          // Simulate switching away from the browser tab.
          await page.evaluate(() => {
            Object.defineProperty(document, "hidden", {
              configurable: true,
              value: true,
            });

            document.dispatchEvent(new Event("visibilitychange"));
          });

          await page.waitForTimeout(1000);

          // Simulate returning to the browser tab.
          await page.evaluate(() => {
            Reflect.deleteProperty(document, "hidden");

            document.dispatchEvent(new Event("visibilitychange"));
          });

          // Exceed the maximum SSE reconnection delay.
          await page.waitForTimeout(32000);

          expect(statusRequests).toBe(requestsAfterLoss);
          expect(subscriptionAttempts).toBe(subscriptionsAfterLoss);

          await expect(authorizationAlert).toHaveText(expectedMessage);

          await expect(processingEditor).toHaveValue(processingDraft);

          console.log(
            "[PASS A22.4] Production authorization loss verified " +
              JSON.stringify({
                runId,
                mode: verifyAuthorizationLoss,
                detectionDelayMs: Math.round(detectionDelayMs),
                additionalStatusRequests: statusRequests - requestsAfterLoss,
                additionalSubscriptions:
                  subscriptionAttempts - subscriptionsAfterLoss,
                visibilityRecoveryBlocked: true,
                draftPreserved: true,
                authorizationMessageVisible: true,
              }),
          );
        } finally {
          page.off("request", observeSubscription);

          if (revokedRole) {
            const restoration = await pool.query(
              `INSERT INTO workspace_memberships (
           workspace_id,
           user_id,
           role
         )
         VALUES ($1, $2, $3)
         RETURNING role`,
              [workspaceId, editorUserId, revokedRole],
            );

            expect(restoration.rowCount).toBe(1);

            console.log("[A22.4] Test editor membership restored");
          }
        }

        return;
      }

      // A21.1 — periodic reconciliation and failed status retrieval.
      if (verifyStreamRecovery) {
        console.log("[A21.1] Starting periodic reconciliation verification");

        const requestsBeforeReconciliation = statusRequests;
        const streamsBeforeReconciliation = streamResponses;

        const observationStartedAt = performance.now();

        let failedRequestAt;
        let retryRequestAt;
        let interceptedRequests = 0;

        const interceptStatusRequest = async (route) => {
          const request = route.request();
          const url = new URL(request.url());

          const isStatusRequest =
            request.method() === "POST" &&
            url.pathname === streamDetailPath &&
            Boolean(request.headers()["next-action"]);

          if (!isStatusRequest) {
            await route.continue();
            return;
          }

          interceptedRequests += 1;

          if (interceptedRequests === 1) {
            failedRequestAt = performance.now();

            console.log(
              "[A21.1] Simulating failure of periodic status retrieval",
            );

            await route.abort("failed");
            return;
          }

          if (interceptedRequests === 2) {
            retryRequestAt = performance.now();

            console.log("[A21.1] Automatic status retry observed");
          }

          await route.continue();
        };

        await page.route("**/*", interceptStatusRequest);

        try {
          // A20 has already observed 11 seconds of idle streaming.
          // Wait for the remainder of the reconciliation interval.
          await expect
            .poll(() => interceptedRequests, {
              timeout: 70_000,
              intervals: [250, 500, 1000],
            })
            .toBeGreaterThanOrEqual(1);

          const observedDelayMs = failedRequestAt - observationStartedAt;

          console.log(
            "[A21.1] Periodic reconciliation observed " +
              JSON.stringify({
                runId,
                observedDelayMs: Math.round(observedDelayMs),
                streamResponses,
              }),
          );

          // The periodic request should not resemble five-second polling.
          expect(observedDelayMs).toBeGreaterThanOrEqual(35_000);
          expect(observedDelayMs).toBeLessThan(65_000);

          await expect(
            processingPanel.getByText(
              "Couldn’t refresh processing status. Retrying automatically.",
              { exact: true },
            ),
          ).toBeVisible({ timeout: 3000 });

          await expect(processingEditor).toHaveValue(processingDraft);

          await expect
            .poll(() => interceptedRequests, {
              timeout: 12_000,
              intervals: [250, 500, 1000],
            })
            .toBeGreaterThanOrEqual(2);

          const retryDelayMs = retryRequestAt - failedRequestAt;

          console.log(
            "[A21.1] Status retrieval retry " +
              JSON.stringify({
                runId,
                retryDelayMs: Math.round(retryDelayMs),
                interceptedRequests,
              }),
          );

          expect(retryDelayMs).toBeGreaterThanOrEqual(4500);
          expect(retryDelayMs).toBeLessThan(10_000);

          await expect(
            processingPanel.getByText("Live processing updates connected.", {
              exact: true,
            }),
          ).toBeVisible({ timeout: 10000 });

          await expect(
            processingPanel.getByText(
              "Couldn’t refresh processing status. Retrying automatically.",
              { exact: true },
            ),
          ).toHaveCount(0);

          await expect(
            processingPanel.getByText("Pending", { exact: true }),
          ).toBeVisible();

          await expect(processingEditor).toHaveValue(processingDraft);

          expect(streamResponses).toBe(streamsBeforeReconciliation);

          expect(statusRequests - requestsBeforeReconciliation).toBe(2);

          console.log(
            "[PASS A21.1] Periodic reconciliation and automatic retry verified " +
              JSON.stringify({
                runId,
                observedDelayMs: Math.round(observedDelayMs),
                retryDelayMs: Math.round(retryDelayMs),
                additionalStatusRequests:
                  statusRequests - requestsBeforeReconciliation,
                streamResponses,
                draftPreserved: true,
              }),
          );
        } finally {
          await page.unroute("**/*", interceptStatusRequest);
        }
      }

      // A21.2 — streaming interruption and polling fallback.
      if (verifyStreamFallback) {
        console.log("[A21.2] Starting streaming interruption verification");

        const streamPattern = "**/api/processing/events";

        const streamsBeforeOutage = streamResponses;
        const framesBeforeOutage = frames.length;

        const reconnectAttempts = [];
        const fallbackRequests = [];

        let outageStartedAt;

        const rejectStream = async (route) => {
          reconnectAttempts.push(performance.now());

          console.log(
            "[A21.2] Blocking SSE reconnection attempt " +
              reconnectAttempts.length,
          );

          await route.abort("connectionrefused");
        };

        function observeFallbackRequest(request) {
          const url = new URL(request.url());

          if (
            request.method() === "POST" &&
            url.pathname === streamDetailPath &&
            Boolean(request.headers()["next-action"])
          ) {
            fallbackRequests.push(performance.now());
          }
        }

        await page.route(streamPattern, rejectStream);

        page.on("request", observeFallbackRequest);

        try {
          outageStartedAt = performance.now();

          await page.evaluate(() => {
            window.__interruptProcessingStream();
          });

          console.log("[A21.2] Active SSE stream interrupted");

          await expect(
            processingPanel.getByText(
              "Status updates automatically every 5 seconds.",
              { exact: true },
            ),
          ).toBeVisible({ timeout: 5000 });

          await expect(
            processingPanel.getByText("Live processing updates connected.", {
              exact: true,
            }),
          ).toHaveCount(0);

          await expect(processingEditor).toHaveValue(processingDraft);

          // Verify that reconnection attempts continue.
          await expect
            .poll(() => reconnectAttempts.length, {
              timeout: 12000,
              intervals: [250, 500, 1000],
            })
            .toBeGreaterThanOrEqual(2);

          // Observe two fallback polling requests.
          await expect
            .poll(() => fallbackRequests.length, {
              timeout: 16000,
              intervals: [250, 500, 1000],
            })
            .toBeGreaterThanOrEqual(2);

          const firstPollDelayMs = fallbackRequests[0] - outageStartedAt;

          const pollingIntervalMs = fallbackRequests[1] - fallbackRequests[0];

          console.log(
            "[A21.2] Polling fallback observed " +
              JSON.stringify({
                runId,
                firstPollDelayMs: Math.round(firstPollDelayMs),
                pollingIntervalMs: Math.round(pollingIntervalMs),
                reconnectAttempts: reconnectAttempts.length,
                fallbackRequests: fallbackRequests.length,
                streamResponses,
              }),
          );

          expect(firstPollDelayMs).toBeGreaterThanOrEqual(4500);
          expect(firstPollDelayMs).toBeLessThan(10000);

          expect(pollingIntervalMs).toBeGreaterThanOrEqual(4500);
          expect(pollingIntervalMs).toBeLessThan(10000);

          expect(streamResponses).toBe(streamsBeforeOutage);

          await expect(
            processingPanel.getByText("Pending", { exact: true }),
          ).toBeVisible();

          await expect(processingEditor).toHaveValue(processingDraft);

          // Let the observed pending request settle before completion.
          await page.waitForTimeout(500);

          const requestsBeforeCompletion = statusRequests;

          // Simulate worker completion while SSE remains unavailable.
          const completion = await pool.query(
            `UPDATE feedback_processing_jobs
             SET status = 'completed',
                 result = $2::jsonb
             WHERE id = $1
               AND status = 'pending'
             RETURNING id`,
            [
              replayJobs.rows[0].id,
              JSON.stringify({
                processorVersion: "feedback-normalization-v1",
                wordCount: 8,
                characterCount: 42,
              }),
            ],
          );

          const completionObservedAt = performance.now();

          expect(completion.rowCount).toBe(1);

          await expect(
            processingPanel.getByText("Completed", { exact: true }),
          ).toBeVisible({ timeout: 15000 });

          const completionToVisibleMs =
            performance.now() - completionObservedAt;

          expect(statusRequests).toBeGreaterThan(requestsBeforeCompletion);

          expect(streamResponses).toBe(streamsBeforeOutage);

          const completionNotification = frames
            .slice(framesBeforeOutage)
            .find(
              (frame) =>
                frame.event === "processing.changed" &&
                frame.data?.feedbackId === createdFeedbackId,
            );

          expect(completionNotification).toBeUndefined();

          const latestJob = processingHistory.locator("ol > li").first();

          await expect(latestJob).toContainText("Revision 2 · Replay", {
            timeout: 10000,
          });

          await expect(
            latestJob.getByText("Completed", { exact: true }),
          ).toBeVisible({ timeout: 10000 });

          await expect(
            processingPanel.getByText("8", { exact: true }),
          ).toBeVisible();

          await expect(
            processingPanel.getByText("42", { exact: true }),
          ).toBeVisible();

          await expect(processingEditor).toHaveValue(processingDraft);

          const requestsAfterCompletion = statusRequests;

          // Terminal processing must stop fallback polling.
          await page.waitForTimeout(6500);

          expect(statusRequests).toBe(requestsAfterCompletion);

          expect(streamResponses).toBe(streamsBeforeOutage);

          await expect(processingEditor).toHaveValue(processingDraft);

          console.log(
            "[PASS A21.2] Streaming interruption and polling fallback verified " +
              JSON.stringify({
                runId,
                reconnectAttempts: reconnectAttempts.length,
                fallbackRequests: fallbackRequests.length,
                firstPollDelayMs: Math.round(firstPollDelayMs),
                pollingIntervalMs: Math.round(pollingIntervalMs),
                completionToVisibleMs: Math.round(completionToVisibleMs),
                terminalAdditionalRequests:
                  statusRequests - requestsAfterCompletion,
                streamResponses,
                completionNotificationReceived: false,
                draftPreserved: true,
                processingHistoryUpdated: true,
              }),
          );
        } finally {
          page.off("request", observeFallbackRequest);

          await page.unroute(streamPattern, rejectStream);
        }

        return;
      }

      // A21.3 — reconnection and missed-state recovery.
      if (verifyStreamReconnect) {
        console.log(
          "[A21.3] Starting reconnection and missed-state verification",
        );

        const streamPattern = "**/api/processing/events";

        const streamsBeforeOutage = streamResponses;
        const framesBeforeOutage = frames.length;
        const requestsBeforeOutage = statusRequests;

        const reconnectGate = Promise.withResolvers();

        let reconnectAttempts = 0;
        let reconnectAttemptAt;

        const holdReconnection = async (route) => {
          reconnectAttempts += 1;

          if (reconnectAttempts === 1) {
            reconnectAttemptAt = performance.now();

            console.log("[A21.3] Reconnection request intercepted");

            await reconnectGate.promise;
          }

          await route.continue();
        };

        await page.route(streamPattern, holdReconnection);

        try {
          const outageStartedAt = performance.now();

          await page.evaluate(() => {
            window.__interruptProcessingStream();
          });

          console.log("[A21.3] Active SSE stream interrupted");

          await expect(
            processingPanel.getByText(
              "Status updates automatically every 5 seconds.",
              { exact: true },
            ),
          ).toBeVisible({ timeout: 3000 });

          // Wait until the browser has attempted to reconnect.
          // The request remains blocked by reconnectGate.
          await expect
            .poll(() => reconnectAttempts, {
              timeout: 3500,
              intervals: [50, 100, 200],
            })
            .toBe(1);

          const reconnectDelayMs = reconnectAttemptAt - outageStartedAt;

          expect(reconnectDelayMs).toBeGreaterThanOrEqual(800);
          expect(reconnectDelayMs).toBeLessThan(3500);

          expect(streamResponses).toBe(streamsBeforeOutage);

          expect(statusRequests).toBe(requestsBeforeOutage);

          await expect(
            processingPanel.getByText("Pending", { exact: true }),
          ).toBeVisible();

          // Commit completion while the replacement SSE connection
          // is still blocked.
          const completion = await pool.query(
            `UPDATE feedback_processing_jobs
             SET status = 'completed',
                 result = $2::jsonb
             WHERE id = $1
               AND status = 'pending'
             RETURNING id`,
            [
              replayJobs.rows[0].id,
              JSON.stringify({
                processorVersion: "feedback-normalization-v1",
                wordCount: 8,
                characterCount: 42,
              }),
            ],
          );

          expect(completion.rowCount).toBe(1);

          const completionObservedAt = performance.now();

          console.log("[A21.3] Completion committed during outage");

          expect(streamResponses).toBe(streamsBeforeOutage);

          expect(statusRequests).toBe(requestsBeforeOutage);

          await expect(
            processingPanel.getByText("Pending", { exact: true }),
          ).toBeVisible();

          const outageFrames = frames.slice(framesBeforeOutage);

          expect(
            outageFrames.some(
              (frame) =>
                frame.event === "processing.changed" &&
                frame.data?.feedbackId === createdFeedbackId,
            ),
          ).toBe(false);

          const framesBeforeReconnect = frames.length;

          // Allow the held connection request to reach the API.
          const connectivityRestoredAt = performance.now();

          reconnectGate.resolve();

          console.log("[A21.3] Connectivity restored");

          await expect
            .poll(() => streamResponses, {
              timeout: 5000,
              intervals: [50, 100, 200],
            })
            .toBe(streamsBeforeOutage + 1);

          // Each newly established stream must request reconciliation.
          await expect
            .poll(
              () =>
                frames
                  .slice(framesBeforeReconnect)
                  .some(
                    (frame) =>
                      frame.event === "processing.reconcile" &&
                      frame.data?.schemaVersion === 1,
                  ),
              {
                timeout: 5000,
                intervals: [50, 100, 200],
              },
            )
            .toBe(true);

          await expect(
            processingPanel.getByText("Completed", { exact: true }),
          ).toBeVisible({ timeout: 5000 });

          const completionVisibleAt = performance.now();

          const outageToVisibleMs = completionVisibleAt - outageStartedAt;

          const restoreToVisibleMs =
            completionVisibleAt - connectivityRestoredAt;

          const completionToVisibleMs =
            completionVisibleAt - completionObservedAt;

          const recoveryFrames = frames.slice(framesBeforeReconnect);

          // Recovery must not depend on receiving the missed event.
          expect(
            recoveryFrames.some(
              (frame) =>
                frame.event === "processing.changed" &&
                frame.data?.feedbackId === createdFeedbackId,
            ),
          ).toBe(false);

          expect(statusRequests).toBeGreaterThan(requestsBeforeOutage);

          // Recover before the first five-second fallback poll.
          expect(outageToVisibleMs).toBeLessThan(5000);

          expect(reconnectAttempts).toBe(1);

          console.log(
            "[A21.3] Missed processing state recovered " +
              JSON.stringify({
                runId,
                reconnectDelayMs: Math.round(reconnectDelayMs),
                outageToVisibleMs: Math.round(outageToVisibleMs),
                restoreToVisibleMs: Math.round(restoreToVisibleMs),
                completionToVisibleMs: Math.round(completionToVisibleMs),
                streamResponses,
                reconnectAttempts,
                additionalStatusRequests: statusRequests - requestsBeforeOutage,
              }),
          );

          const latestJob = processingHistory.locator("ol > li").first();

          await expect(latestJob).toContainText("Revision 2 · Replay", {
            timeout: 10000,
          });

          await expect(
            latestJob.getByText("Completed", { exact: true }),
          ).toBeVisible({ timeout: 10000 });

          await expect(
            processingPanel.getByText("8", { exact: true }),
          ).toBeVisible();

          await expect(
            processingPanel.getByText("42", { exact: true }),
          ).toBeVisible();

          await expect(processingEditor).toHaveValue(processingDraft);

          // Verify that the restored stream delivers future events.
          const framesBeforeProbe = frames.length;
          const requestsBeforeProbe = statusRequests;

          await pool.query("SELECT pg_notify($1, $2)", [
            "signaldesk_processing_v1",
            JSON.stringify({
              schemaVersion: 1,
              workspaceId,
              feedbackId: createdFeedbackId,
            }),
          ]);

          await expect
            .poll(
              () =>
                frames
                  .slice(framesBeforeProbe)
                  .filter(
                    (frame) =>
                      frame.event === "processing.changed" &&
                      frame.data?.feedbackId === createdFeedbackId,
                  ).length,
              {
                timeout: 5000,
                intervals: [50, 100, 200],
              },
            )
            .toBe(1);

          await expect
            .poll(() => statusRequests, {
              timeout: 5000,
              intervals: [50, 100, 200],
            })
            .toBe(requestsBeforeProbe + 1);

          // Observe more than one normal polling interval.
          await page.waitForTimeout(6500);

          expect(streamResponses).toBe(streamsBeforeOutage + 1);
          expect(reconnectAttempts).toBe(1);

          expect(statusRequests).toBe(requestsBeforeProbe + 1);

          const probeNotifications = frames
            .slice(framesBeforeProbe)
            .filter(
              (frame) =>
                frame.event === "processing.changed" &&
                frame.data?.feedbackId === createdFeedbackId,
            );

          expect(probeNotifications).toHaveLength(1);

          await expect(processingEditor).toHaveValue(processingDraft);

          console.log(
            "[PASS A21.3] Reconnection and missed-state recovery verified " +
              JSON.stringify({
                runId,
                reconnectDelayMs: Math.round(reconnectDelayMs),
                outageToVisibleMs: Math.round(outageToVisibleMs),
                restoreToVisibleMs: Math.round(restoreToVisibleMs),
                streamResponses,
                reconnectAttempts,
                missedCompletionNotification: true,
                recoveredBeforeFallback: true,
                restoredNotificationCount: probeNotifications.length,
                restoredStatusRequests: statusRequests - requestsBeforeProbe,
                draftPreserved: true,
                processingHistoryUpdated: true,
              }),
          );
        } finally {
          reconnectGate.resolve();

          await page.unroute(streamPattern, holdReconnection);
        }

        return;
      }

      const framesBeforeCompletion = frames.length;
      const requestsBeforeCompletion = statusRequests;

      // Simulate the worker committing processing completion.
      const completion = await pool.query(
        `UPDATE feedback_processing_jobs
         SET status = 'completed',
             result = $2::jsonb
         WHERE id = $1
           AND status = 'pending'
         RETURNING id`,
        [
          replayJobs.rows[0].id,
          JSON.stringify({
            processorVersion: "feedback-normalization-v1",
            wordCount: 8,
            characterCount: 42,
          }),
        ],
      );

      const completionObservedAt = performance.now();

      expect(completion.rowCount).toBe(1);

      // Measure completion visibility independently of frame assertions.
      await expect(
        processingPanel.getByText("Completed", { exact: true }),
      ).toBeVisible({ timeout: 5000 });

      const completionToVisibleMs = performance.now() - completionObservedAt;

      const matchingFrame = frames
        .slice(framesBeforeCompletion)
        .find(
          (frame) =>
            frame.event === "processing.changed" &&
            frame.data?.schemaVersion === 1 &&
            frame.data?.feedbackId === createdFeedbackId,
        );

      expect(matchingFrame).toBeDefined();

      expect(statusRequests).toBeGreaterThan(requestsBeforeCompletion);

      console.log(
        "[A20] processing completion " +
          JSON.stringify({
            runId,
            feedbackId: createdFeedbackId,
            event: matchingFrame.event,
            completionToVisibleMs: Math.round(completionToVisibleMs),
            additionalStatusRequests: statusRequests - requestsBeforeCompletion,
            streamResponses,
            measurement:
              "Database update acknowledgement to Playwright visible assertion",
          }),
      );

      expect(completionToVisibleMs).toBeLessThanOrEqual(2000);

      const latestJob = processingHistory.locator("ol > li").first();

      await expect(latestJob).toContainText("Revision 2 · Replay", {
        timeout: 10000,
      });

      await expect(
        latestJob.getByText("Completed", { exact: true }),
      ).toBeVisible({ timeout: 10000 });

      await expect(
        processingHistory.getByText("Failed", { exact: true }),
      ).toBeVisible();

      await expect(
        processingPanel.getByText("8", { exact: true }),
      ).toBeVisible();

      await expect(
        processingPanel.getByText("42", { exact: true }),
      ).toBeVisible();

      await expect(processingEditor).toHaveValue(processingDraft);

      await expect(
        processingPanel.getByRole("button", {
          name: "Retry processing",
        }),
      ).toHaveCount(0);

      const requestsAfterCompletion = statusRequests;

      await page.waitForTimeout(6500);

      expect(statusRequests).toBe(requestsAfterCompletion);

      expect(streamResponses).toBe(1);

      await expect(processingEditor).toHaveValue(processingDraft);

      console.log(
        "[PASS A20] real-time delivery verified " +
          JSON.stringify({
            runId,
            streamResponses,
            completionToVisibleMs: Math.round(completionToVisibleMs),
            terminalAdditionalRequests:
              statusRequests - requestsAfterCompletion,
            draftPreserved: true,
            processingHistoryUpdated: true,
          }),
      );
    } finally {
      page.off("request", countStreamStatusRequests);

      await cdp.detach();
    }

    return;
  }

  // A19 — verify automatic polling while processing is active.
  const processingDraft = `A19 unsaved draft ${runId}`;

  const processingEditor = page.getByRole("textbox", {
    name: "Feedback text",
  });

  await processingEditor.fill(processingDraft);

  await expect(
    processingPanel.getByText("Status updates automatically every 5 seconds."),
  ).toBeVisible();

  let automaticStatusRequests = 0;

  const detailPath = new URL(page.url()).pathname;

  const statusRequestTimes = [];

  function isProcessingStatusRequest(request) {
    const url = new URL(request.url());

    return (
      request.method() === "POST" &&
      url.pathname === detailPath &&
      Boolean(request.headers()["next-action"])
    );
  }

  function countStatusRequests(request) {
    if (!isProcessingStatusRequest(request)) return;

    automaticStatusRequests += 1;

    if (measurePollingBaseline) {
      statusRequestTimes.push(performance.now());
    }
  }

  page.on("request", countStatusRequests);

  await expect
    .poll(() => automaticStatusRequests, {
      timeout: 12_000,
      intervals: [250, 500, 1000],
    })
    .toBeGreaterThan(0);

  await expect(processingEditor).toHaveValue(processingDraft);

  if (measurePollingBaseline) {
    await expect
      .poll(() => statusRequestTimes.length, {
        timeout: 45_000,
        intervals: [250, 500, 1000],
      })
      .toBeGreaterThanOrEqual(6);

    const samples = statusRequestTimes.slice(0, 6);

    const intervals = samples
      .slice(1)
      .map((time, index) => time - samples[index]);

    const observationMs = samples.at(-1) - samples[0];

    const averageIntervalMs =
      intervals.reduce((total, value) => total + value, 0) / intervals.length;

    const requestsPerMinute = (intervals.length * 60_000) / observationMs;

    console.log(
      "[polling-baseline] active " +
        JSON.stringify({
          runId,
          sampledRequests: samples.length,
          measuredIntervals: intervals.length,
          observationMs: Math.round(observationMs),
          intervalsMs: intervals.map((value) => Math.round(value)),
          averageIntervalMs: Math.round(averageIntervalMs),
          minimumIntervalMs: Math.round(Math.min(...intervals)),
          maximumIntervalMs: Math.round(Math.max(...intervals)),
          estimatedRequestsPerMinute: Math.round(requestsPerMinute * 100) / 100,
        }),
    );

    expect(averageIntervalMs).toBeGreaterThanOrEqual(4500);

    await expect(processingEditor).toHaveValue(processingDraft);
  }

  // Allow the observed server action to finish.
  await page.waitForLoadState("domcontentloaded");

  // Simulate the Page Visibility API hidden state.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });

    document.dispatchEvent(new Event("visibilitychange"));
  });

  const requestsBeforeHidden = automaticStatusRequests;

  // One complete polling interval plus a scheduling margin.
  await page.waitForTimeout(6500);

  expect(automaticStatusRequests).toBe(requestsBeforeHidden);

  if (measurePollingBaseline) {
    console.log(
      "[polling-baseline] hidden " +
        JSON.stringify({
          runId,
          observationMs: 6500,
          additionalRequests: automaticStatusRequests - requestsBeforeHidden,
        }),
    );
  }

  await expect(processingEditor).toHaveValue(processingDraft);

  // Observe the completed request before restoring visibility.
  const visibilityRequest = measurePollingBaseline
    ? page.waitForEvent("requestfinished", {
        predicate: isProcessingStatusRequest,
        timeout: 12_000,
      })
    : null;

  // Restore normal document visibility.
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");

    document.dispatchEvent(new Event("visibilitychange"));
  });

  if (visibilityRequest) {
    const request = await visibilityRequest;
    const response = await request.response();

    expect(response?.status()).toBe(200);
  }

  await expect
    .poll(() => automaticStatusRequests, {
      timeout: 12_000,
      intervals: [250, 500, 1000],
    })
    .toBeGreaterThan(requestsBeforeHidden);

  await expect(processingEditor).toHaveValue(processingDraft);

  // Simulate the worker completing the replay.
  await pool.query(
    `UPDATE feedback_processing_jobs
     SET status = 'completed',
         result = $2::jsonb
     WHERE id = $1`,
    [
      replayJobs.rows[0].id,
      JSON.stringify({
        processorVersion: "feedback-normalization-v1",
        wordCount: 8,
        characterCount: 42,
      }),
    ],
  );

  const completionObservedAt = performance.now();

  const requestsAtCompletion = automaticStatusRequests;

  // The panel should refresh without a manual button click.
  await expect(
    processingPanel.getByText("Completed", { exact: true }),
  ).toBeVisible({ timeout: 15000 });

  if (measurePollingBaseline) {
    const completionToVisibleMs = performance.now() - completionObservedAt;

    console.log(
      "[polling-baseline] completion " +
        JSON.stringify({
          runId,
          completionToVisibleMs: Math.round(completionToVisibleMs),
          additionalRequests: automaticStatusRequests - requestsAtCompletion,
          measurement:
            "Database update acknowledgement to Playwright visible assertion",
        }),
    );

    expect(completionToVisibleMs).toBeLessThan(15_000);
  }

  const latestJob = processingHistory.locator("ol > li").first();

  await expect(latestJob).toContainText("Revision 2 · Replay", {
    timeout: 15000,
  });

  await expect(latestJob.getByText("Completed", { exact: true })).toBeVisible({
    timeout: 15000,
  });

  await expect(
    processingHistory.getByText("Failed", { exact: true }),
  ).toBeVisible();

  await expect(processingPanel.getByText("8", { exact: true })).toBeVisible();

  await expect(processingPanel.getByText("42", { exact: true })).toBeVisible();

  await expect(
    processingPanel.getByText("Status updates automatically every 5 seconds."),
  ).toHaveCount(0);

  // A19 — completed jobs stop polling and preserve unsaved edits.
  await expect(processingEditor).toHaveValue(processingDraft);

  const requestsAfterCompletion = automaticStatusRequests;

  await page.waitForTimeout(6500);

  expect(automaticStatusRequests).toBe(requestsAfterCompletion);

  if (measurePollingBaseline) {
    console.log(
      "[polling-baseline] terminal " +
        JSON.stringify({
          runId,
          observationMs: 6500,
          additionalRequests: automaticStatusRequests - requestsAfterCompletion,
        }),
    );
  }

  await expect(processingEditor).toHaveValue(processingDraft);

  page.off("request", countStatusRequests);

  await expect(
    processingPanel.getByRole("button", {
      name: "Retry processing",
    }),
  ).toHaveCount(0);
});
