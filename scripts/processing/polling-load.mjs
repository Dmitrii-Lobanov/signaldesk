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

const clientCount = Number(process.env.POLLING_CLIENTS ?? 10);
const durationMs = 60000;
const sampleIntervalMs = 5000;
const pollingIntervalMs = 5000;

if (!Number.isInteger(clientCount) || clientCount < 1 || clientCount > 500) {
  throw new Error("POLLING_CLIENTS must be between 1 and 500");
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

const feedbackId = randomUUID();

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
    [workspaceId, `Polling load test ${runId}`],
  );
}

async function createUser(index) {
  const email = `polling-load-${runId}-${index}@example.invalid`;

  const result = await auth.api.signUpEmail({
    body: {
      name: `Polling load user ${index}`,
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

async function createPendingJob() {
  await pool.query(
    `INSERT INTO feedback (id, workspace_id, content)
     VALUES ($1, $2, $3)`,
    [feedbackId, workspaceId, `Polling benchmark ${runId}`],
  );

  await pool.query(
    `INSERT INTO feedback_processing_jobs (
       id,
       workspace_id,
       feedback_id,
       content_revision,
       processor_version
     )
     VALUES ($1, $2, $3, 1, $4)`,
    [randomUUID(), workspaceId, feedbackId, "feedback-normalization-v1"],
  );

  console.log("Pending processing job created");
}

async function fetchProcessingStatus(cookie) {
  const startedAt = performance.now();

  const response = await fetch(
    `${apiUrl}/workspaces/${workspaceId}/feedback/${feedbackId}/processing`,
    {
      headers: {
        Cookie: cookie,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10000),
    },
  );

  if (response.status !== 200) {
    throw new Error(
      `Processing status request failed with HTTP ${response.status}`,
    );
  }

  const data = await response.json();

  const latencyMs = performance.now() - startedAt;

  if (data.feedbackId !== feedbackId) {
    throw new Error("Unexpected feedback ID");
  }

  return {
    status: data.status,
    contentRevision: data.contentRevision,
    attempt: data.attempt,
    latencyMs: Number(latencyMs.toFixed(2)),
  };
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

async function runPollingLoad(clientCount, durationMs) {
  const userCount = Math.ceil(clientCount / 5);
  const users = [];

  console.log(`Creating ${userCount} users...`);

  for (let index = 0; index < userCount; index++) {
    users.push(await createUser(index));
  }

  await createPendingJob();

  const pid = await findApiPid();

  console.log("API PID:", pid);
  console.log("Before polling:", await sampleResources(pid));

  const samples = [];
  const latencies = [];
  const failures = [];
  const requestsPerClient = Array(clientCount).fill(0);

  console.log(`Starting ${clientCount} polling clients...`);
  console.log(`Polling interval: ${pollingIntervalMs} ms`);
  console.log(`Duration: ${durationMs / 1000} seconds`);

  const startedAt = performance.now();
  const endsAt = startedAt + durationMs;

  async function monitorResources() {
    for (let offset = 0; offset < durationMs; offset += sampleIntervalMs) {
      await sleep(Math.max(0, startedAt + offset - performance.now()));

      if (performance.now() >= endsAt) break;

      samples.push(await sampleResources(pid));
    }
  }

  async function pollClient(index) {
    const user = users[Math.floor(index / 5)];

    const initialDelay = Math.floor((index * pollingIntervalMs) / clientCount);

    await sleep(initialDelay);

    while (performance.now() < endsAt) {
      requestsPerClient[index]++;

      try {
        const result = await fetchProcessingStatus(user.cookie);

        if (
          result.status !== "pending" ||
          result.contentRevision !== 1 ||
          result.attempt !== 1
        ) {
          throw new Error(
            `Unexpected processing state: ${JSON.stringify(result)}`,
          );
        }

        latencies.push(result.latencyMs);
      } catch (error) {
        failures.push({
          client: index + 1,
          message: error.message,
        });
      }

      const remainingMs = endsAt - performance.now();

      if (remainingMs <= pollingIntervalMs) break;

      await sleep(pollingIntervalMs);
    }
  }

  const tasks = [
    monitorResources(),
    sleep(durationMs),
    ...Array.from({ length: clientCount }, (_, index) => pollClient(index)),
  ];

  const results = await Promise.allSettled(tasks);

  const taskErrors = results.filter((result) => result.status === "rejected");

  const totalRequests = requestsPerClient.reduce(
    (sum, count) => sum + count,
    0,
  );

  const successfulRequests = latencies.length;

  const successRatePercent = totalRequests
    ? Number(((successfulRequests / totalRequests) * 100).toFixed(2))
    : 0;

  console.log("\n--- Polling load results ---");

  console.log({
    users: userCount,
    concurrentClients: clientCount,
    durationSeconds: durationMs / 1000,
    pollingIntervalMs,
    totalRequests,
    successfulRequests,
    failedRequests: failures.length,
    successRatePercent,
    requestsPerSecond: Number((totalRequests / (durationMs / 1000)).toFixed(2)),
    requestsPerClient: summarize(requestsPerClient),
    responseLatencyMs: summarize(latencies),
  });

  console.log("\n--- API resource measurements ---");

  console.log(summarizeResources(samples));

  if (failures.length > 0) {
    console.table(failures.slice(0, 10));
  }

  console.log("\nWaiting 30 seconds for resource recovery...");

  await sleep(30000);

  console.log("After resource recovery:", await sampleResources(pid));

  if (taskErrors.length > 0) {
    throw taskErrors[0].reason;
  }

  if (failures.length > 0) {
    throw new Error(`${failures.length} polling requests failed`);
  }

  if (requestsPerClient.some((count) => count === 0)) {
    throw new Error("At least one client made no polling requests");
  }

  if (samples.length === 0) {
    throw new Error("No resource measurements collected");
  }

  console.log("Concurrent polling verification passed");
}

async function runDetectionBenchmark(clientCount) {
  const users = [];
  const userCount = Math.ceil(clientCount / 5);

  for (let index = 0; index < userCount; index++) {
    users.push(await createUser(index));
  }

  await createPendingJob();

  const detections = [];
  const ready = new Set();

  let changeStartedAt;
  let requestCount = 0;

  const startedAt = performance.now();

  async function pollClient(index) {
    const user = users[Math.floor(index / 5)];

    await sleep(Math.floor((index * pollingIntervalMs) / clientCount));

    while (performance.now() - startedAt < 30000) {
      requestCount++;

      const result = await fetchProcessingStatus(user.cookie);

      if (result.status === "completed") {
        if (changeStartedAt === undefined) {
          throw new Error("Unexpected early completion");
        }

        detections.push({
          client: index + 1,
          detectionMs: Number((performance.now() - changeStartedAt).toFixed(2)),
        });

        return;
      }

      if (result.status !== "pending") {
        throw new Error(`Unexpected status: ${result.status}`);
      }

      ready.add(index);

      await sleep(pollingIntervalMs);
    }

    throw new Error(`Client ${index + 1} detection timeout`);
  }

  async function completeJob() {
    await sleep(7250);

    if (ready.size !== clientCount) {
      throw new Error("Not all clients observed the pending job");
    }

    console.log("Completing processing job...");

    changeStartedAt = performance.now();

    const result = await pool.query(
      `UPDATE feedback_processing_jobs
       SET status = 'completed'
       WHERE workspace_id = $1
         AND feedback_id = $2
         AND status = 'pending'
       RETURNING id`,
      [workspaceId, feedbackId],
    );

    if (result.rowCount !== 1) {
      throw new Error("Expected exactly one completed job");
    }

    console.log("Processing job completed");
  }

  const results = await Promise.allSettled([
    ...Array.from({ length: clientCount }, (_, index) => pollClient(index)),
    completeJob(),
  ]);

  const errors = results.filter((result) => result.status === "rejected");

  console.log("\n--- Individual polling detection (ms) ---");

  console.table(detections.sort((a, b) => a.client - b.client));

  console.log("\n--- Polling detection results ---");

  console.log({
    concurrentClients: clientCount,
    pollingIntervalMs,
    totalRequests: requestCount,
    detectedChanges: detections.length,
    missingDetections: clientCount - detections.length,
    detectionLatencyMs: summarize(
      detections.map((result) => result.detectionMs),
    ),
  });

  if (errors.length > 0) {
    throw errors[0].reason;
  }

  if (detections.length !== clientCount) {
    throw new Error("Incomplete polling change detection");
  }

  console.log("Polling change detection verification passed");
}

async function cleanup() {
  await pool.query("DELETE FROM feedback WHERE id = $1 AND workspace_id = $2", [
    feedbackId,
    workspaceId,
  ]);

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

    if (process.env.POLLING_MODE === "detection") {
      await runDetectionBenchmark(clientCount);
    } else {
      await runPollingLoad(clientCount, durationMs);
    }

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
