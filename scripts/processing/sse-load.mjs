import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { betterAuth } from "better-auth";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";

const execFileAsync = promisify(execFile);

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL;
const apiUrl = "http://localhost:3101";

const connectionCount = Number(process.env.SSE_CONNECTIONS ?? 10);
const durationMs = 60000;
const sampleIntervalMs = 5000;

if (
  !Number.isInteger(connectionCount) ||
  connectionCount < 1 ||
  connectionCount > 500
) {
  throw new Error("SSE_CONNECTIONS must be between 1 and 500");
}

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const database = new URL(databaseUrl);

if (
  database.hostname !== "127.0.0.1" ||
  database.port !== "5548" ||
  database.pathname !== "/signaldesk_processing_test" ||
  database.search
) {
  throw new Error("Load tests require the isolated processing database");
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 3,
});

const workspaceId = randomUUID();

const notificationCount = 10;
const notificationIntervalMs = 5000;

const notifications = new Map();

const runId = randomUUID();
const password = `Load-test-${randomUUID()}!`;

const auth = betterAuth({
  database: pool,
  secret: randomUUID() + randomUUID(),
  baseURL: "http://localhost:3100",
  emailAndPassword: {
    enabled: true,
    autoSignIn: false,
  },
});

const userIds = [];

async function createWorkspace() {
  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, $2)`,
    [workspaceId, `SSE load test ${runId}`],
  );
}

async function createUser(index) {
  const email = `sse-load-${runId}-${index}@example.invalid`;

  const result = await auth.api.signUpEmail({
    body: {
      name: `SSE load user ${index}`,
      email,
      password,
    },
  });

  const userId = result.user.id;
  userIds.push(userId);

  await pool.query(
    `INSERT INTO workspace_memberships
       (workspace_id, user_id, role)
     VALUES ($1, $2, 'viewer')`,
    [workspaceId, userId],
  );

  const response = await fetch(`${apiUrl}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3100",
    },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`Sign-in failed with HTTP ${response.status}`);
  }

  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

  if (!cookie) {
    throw new Error("Missing session cookie");
  }

  return { userId, cookie };
}

async function publishNotification(index) {
  const feedbackId = randomUUID();

  const payload = JSON.stringify({
    schemaVersion: 1,
    workspaceId,
    feedbackId,
  });

  console.log(`Publishing notification ${index}/${notificationCount}`);

  notifications.set(feedbackId, {
    index,
    startedAt: performance.now(),
    deliveries: new Map(),
  });

  await pool.query("SELECT pg_notify($1, $2)", [
    "signaldesk_processing_v1",
    payload,
  ]);
}

async function verifyStream(cookie, connectionId, signal, onReady) {
  const startedAt = performance.now();

  let reader;
  let reconciliationMs;
  let previousHeartbeat;

  const heartbeatIntervals = [];
  let heartbeats = 0;

  try {
    const response = await fetch(
      `${apiUrl}/workspaces/${workspaceId}/processing/events`,
      {
        headers: {
          Accept: "text/event-stream",
          Cookie: cookie,
        },
        signal,
      },
    );

    if (response.status !== 200) {
      throw new Error(`Connection ${connectionId}: HTTP ${response.status}`);
    }

    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new Error(`Connection ${connectionId}: invalid content type`);
    }

    if (!response.body) {
      throw new Error(`Connection ${connectionId}: missing body`);
    }

    reader = response.body.getReader();

    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        throw new Error(`Connection ${connectionId}: unexpected disconnect`);
      }

      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");

      let boundary;

      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);

        buffer = buffer.slice(boundary + 2);

        const now = performance.now();

        if (
          frame.includes("event: processing.reconcile") &&
          reconciliationMs === undefined
        ) {
          reconciliationMs = now - startedAt;
          onReady();
        }

        if (frame.includes("event: processing.changed")) {
          const dataLine = frame
            .split("\n")
            .find((line) => line.startsWith("data:"));

          if (!dataLine) {
            throw new Error(
              `Connection ${connectionId}: missing notification data`,
            );
          }

          const payload = JSON.parse(dataLine.slice(5).trim());

          const notification = notifications.get(payload.feedbackId);

          if (payload.schemaVersion === 1 && notification) {
            if (notification.deliveries.has(connectionId)) {
              throw new Error(
                `Connection ${connectionId}: duplicate notification ${notification.index}`,
              );
            }

            notification.deliveries.set(
              connectionId,
              now - notification.startedAt,
            );
          }
        }

        if (frame.trim() === ": heartbeat") {
          heartbeats++;

          if (previousHeartbeat !== undefined) {
            heartbeatIntervals.push(now - previousHeartbeat);
          }

          previousHeartbeat = now;
        }
      }
    }
  } catch (error) {
    if (!signal.aborted || error.name !== "AbortError") {
      throw error;
    }

    return {
      connectionId,
      reconciliationMs,
      heartbeats,
      heartbeatIntervals,
    };
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

function summarize(values) {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);

  const average = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;

  return {
    min: Number(sorted[0].toFixed(2)),
    average: Number(average.toFixed(2)),
    p95: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
    max: Number(sorted.at(-1).toFixed(2)),
  };
}

async function findApiPid() {
  const { stdout } = await execFileAsync("lsof", [
    "-tiTCP:3101",
    "-sTCP:LISTEN",
  ]);

  const pid = Number(stdout.trim());

  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error("Unable to identify a unique API process");
  }

  return pid;
}

async function sampleResources(pid) {
  const { stdout } = await execFileAsync("ps", [
    "-p",
    String(pid),
    "-o",
    "%cpu=,rss=",
  ]);

  const [cpu, rss] = stdout.trim().split(/\s+/).map(Number);

  if (!Number.isFinite(cpu) || !Number.isFinite(rss)) {
    throw new Error("Invalid API resource measurement");
  }

  const result = await pool.query(`
    SELECT count(*)::int AS connections
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND backend_type = 'client backend'
      AND pid <> pg_backend_pid()
  `);

  return {
    cpuPercent: cpu,
    rssMiB: Number((rss / 1024).toFixed(2)),
    databaseConnections: result.rows[0].connections,
  };
}

function summarizeResources(samples) {
  return {
    sampleCount: samples.length,
    cpuPercent: summarize(samples.map((sample) => sample.cpuPercent)),
    rssMiB: summarize(samples.map((sample) => sample.rssMiB)),
    databaseConnections: summarize(
      samples.map((sample) => sample.databaseConnections),
    ),
  };
}

async function runLoad(connectionCount, durationMs) {
  const connectionsPerUser = 5;
  const userCount = Math.ceil(connectionCount / connectionsPerUser);

  const users = [];

  console.log(`Creating ${userCount} users...`);

  for (let i = 0; i < userCount; i++) {
    users.push(await createUser(i + 1));
  }

  console.log(`Opening ${connectionCount} SSE connections...`);

  const apiPid = await findApiPid();
  const resourceSamples = [];

  let monitoringTask;
  let notificationTask;

  console.log("API PID:", apiPid);

  console.log("Before opening connections:", await sampleResources(apiPid));

  const controller = new AbortController();

  async function monitorResources() {
    while (!controller.signal.aborted) {
      const sample = await sampleResources(apiPid);

      if (controller.signal.aborted) break;

      resourceSamples.push(sample);

      await sleep(sampleIntervalMs, undefined, {
        signal: controller.signal,
      }).catch((error) => {
        if (error.name !== "AbortError") {
          throw error;
        }
      });
    }
  }

  let ready = 0;
  let failure;
  let durationTimer;

  const startupTimer = setTimeout(() => {
    failure = new Error(`Startup timeout: ${ready}/${connectionCount} ready`);

    controller.abort();
  }, 30000);

  function onReady() {
    ready++;

    if (ready === connectionCount) {
      clearTimeout(startupTimer);

      monitoringTask = monitorResources().catch((error) => {
        failure ??= error;
        controller.abort();
      });

      console.log(`All ${ready} connections established`);
      console.log(`Holding connections for ${durationMs / 1000}s`);

      notificationTask = (async () => {
        const startedAt = performance.now();

        for (let i = 1; i <= notificationCount; i++) {
          const targetTime = startedAt + i * notificationIntervalMs;

          const delay = Math.max(0, targetTime - performance.now());

          await sleep(delay, undefined, {
            signal: controller.signal,
          });

          controller.signal.throwIfAborted();

          await publishNotification(i);
        }
      })().catch((error) => {
        failure ??= error;
        controller.abort();
      });

      durationTimer = setTimeout(() => {
        controller.abort();
      }, durationMs);
    }
  }

  const batchSize = 25;
  const batchIntervalMs = 500;

  console.log(`Ramp-up: ${batchSize} connections every ${batchIntervalMs} ms`);

  const connections = Array.from({ length: connectionCount }, (_, index) => {
    const user = users[Math.floor(index / connectionsPerUser)];
    const batch = Math.floor(index / batchSize);

    async function openConnection() {
      if (batch > 0) {
        await sleep(batch * batchIntervalMs, undefined, {
          signal: controller.signal,
        });
      }

      controller.signal.throwIfAborted();

      return verifyStream(user.cookie, index + 1, controller.signal, onReady);
    }

    return openConnection().catch((error) => {
      failure ??= error;
      controller.abort();
      throw error;
    });
  });

  const results = await Promise.allSettled(connections);

  await Promise.all([monitoringTask, notificationTask]);

  clearTimeout(startupTimer);
  clearTimeout(durationTimer);

  if (failure) {
    throw failure;
  }

  const successful = results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);

  const reconciliationTimes = successful.map(
    (result) => result.reconciliationMs,
  );

  const heartbeatIntervals = successful.flatMap(
    (result) => result.heartbeatIntervals,
  );

  const totalHeartbeats = successful.reduce(
    (sum, result) => sum + result.heartbeats,
    0,
  );

  const expectedDeliveries = connectionCount * notificationCount;

  const notificationResults = [...notifications.values()].map(
    (notification) => {
      const times = [...notification.deliveries.values()];

      return {
        notification: notification.index,
        delivered: times.length,
        missing: connectionCount - times.length,
        ...summarize(times),
      };
    },
  );

  const deliveryTimes = [...notifications.values()].flatMap((notification) => [
    ...notification.deliveries.values(),
  ]);

  const deliveredNotifications = deliveryTimes.length;

  const missingNotifications = expectedDeliveries - deliveredNotifications;

  const deliveryRatePercent = Number(
    ((deliveredNotifications / expectedDeliveries) * 100).toFixed(2),
  );

  console.log("\n--- Individual notification delivery (ms) ---");

  console.table(notificationResults);

  console.log("\n--- SSE load results ---");

  console.log({
    users: userCount,
    requestedConnections: connectionCount,
    establishedConnections: ready,
    completedConnections: successful.length,
    durationSeconds: durationMs / 1000,
    totalHeartbeats,
    reconciliationMs: summarize(reconciliationTimes),
    heartbeatIntervalMs: summarize(heartbeatIntervals),
    publishedNotifications: notifications.size,
    expectedDeliveries,
    deliveredNotifications,
    missingNotifications,
    deliveryRatePercent,
    notificationDeliveryMs: summarize(deliveryTimes),
  });

  if (successful.some((result) => result.heartbeats < 3)) {
    throw new Error("At least one stream received fewer than 3 heartbeats");
  }

  if (notifications.size !== notificationCount) {
    throw new Error(
      `Notification publishing incomplete: ${notifications.size}/${notificationCount}`,
    );
  }

  if (deliveredNotifications !== expectedDeliveries) {
    throw new Error(
      `Notification delivery incomplete: ${deliveredNotifications}/${expectedDeliveries}`,
    );
  }

  for (const notification of notificationResults) {
    if (notification.delivered !== connectionCount) {
      throw new Error(
        `Notification ${notification.notification}: ` +
          `${notification.delivered}/${connectionCount} delivered`,
      );
    }
  }

  console.log("Notification delivery verification passed");

  console.log("Concurrent SSE verification passed");

  console.log("\n--- API resource measurements ---");

  console.dir(summarizeResources(resourceSamples), {
    depth: null,
  });

  console.log("\nWaiting 30 seconds for resource recovery...");

  await sleep(30000);

  console.log("After resource recovery:", await sampleResources(apiPid));
}

async function cleanup() {
  await pool.query(
    "DELETE FROM workspace_memberships WHERE workspace_id = $1",
    [workspaceId],
  );

  await pool.query("DELETE FROM workspaces WHERE id = $1", [workspaceId]);

  for (const userId of userIds) {
    await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
  }
}

async function main() {
  try {
    await createWorkspace();

    await runLoad(connectionCount, durationMs);

    await sleep(1000);
  } finally {
    try {
      await cleanup();
      console.log("Cleanup completed");
    } finally {
      await pool.end();
    }
  }
}

await main();
