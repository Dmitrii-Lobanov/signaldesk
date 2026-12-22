import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import pg from 'pg';
import amqp from 'amqplib';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

const databaseUrl =
  'postgresql://signaldesk:processing-test-only-password@127.0.0.1:5548/signaldesk_processing_test';

const rabbitUrl =
  'amqp://signaldesk:processing-test-only-password@127.0.0.1:5674';

const environment = {
  ...process.env,
  NODE_ENV: 'test',
  DATABASE_URL: databaseUrl,
  RABBITMQ_URL: rabbitUrl,
};

process.env.DATABASE_URL = databaseUrl;
process.env.RABBITMQ_URL = rabbitUrl;

const { default: database } = await import('../../dist/data-source.js');

const { enqueueFeedbackProcessing } =
  await import('../../dist/processing/enqueue-feedback-processing.js');

const processingQueue = 'signaldesk.feedback.processing.v1';

const failureQueue = 'signaldesk.feedback.processing.dlq.v1';

const workerScript = 'apps/api/scripts/process-feedback-once.mjs';
const relayScript = 'apps/api/scripts/relay-outbox-once.mjs';

const recorderScript = 'apps/api/scripts/record-failure-once.mjs';

const hookScript = 'apps/api/scripts/testing/processing-test-hook.mjs';

const workspaceId = randomUUID();

const pool = new pg.Pool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});

const children = new Set();

let brokerStopped = false;

function compose(...args) {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      'signaldesk-processing-test',
      '-f',
      'compose.processing-test.yaml',
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 150000,
    },
  );
}

async function waitFor(description, condition, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let lastError;

  while (Date.now() < deadline) {
    try {
      if (await condition()) return;
    } catch (error) {
      lastError = error;
    }

    await sleep(200);
  }

  throw new Error(
    `Timed out waiting for ${description}` +
      (lastError ? `: ${lastError.message}` : ''),
  );
}

function launch(script, options = {}) {
  const args = [];

  if (options.mode) {
    args.push('--import', resolve(root, hookScript));
  }

  args.push(resolve(root, script));

  if (options.watch) {
    args.push('--watch');
  }

  const child = spawn(process.execPath, args, {
    cwd: root,
    env: {
      ...environment,
      ...(options.mode ? { PROCESSING_TEST_MODE: options.mode } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  children.add(child);

  let output = '';

  child.stdout.on('data', (data) => {
    output += data.toString();
    process.stdout.write(data);
  });

  child.stderr.on('data', (data) => {
    output += data.toString();
    process.stderr.write(data);
  });

  const finished = once(child, 'close').then(([code, signal]) => {
    children.delete(child);

    return {
      code,
      signal,
      output,
    };
  });

  return {
    child,
    finished,
    output: () => output,
  };
}

async function waitForExit(processHandle, timeout = 20000) {
  let timer;

  try {
    return await Promise.race([
      processHandle.finished,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Child process timed out')),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runOnce(script, expectedExit = 0) {
  const processHandle = launch(script);
  const result = await waitForExit(processHandle);

  assert.equal(
    result.code,
    expectedExit,
    `Unexpected exit from ${script}\n${result.output}`,
  );

  return result.output;
}

async function queueDepth(name) {
  const connection = await amqp.connect(rabbitUrl, {
    timeout: 5000,
  });

  connection.on('error', () => {});

  try {
    const channel = await connection.createChannel();
    channel.on('error', () => {});

    try {
      const result = await channel.checkQueue(name);
      return result.messageCount;
    } finally {
      await channel.close().catch(() => {});
    }
  } finally {
    await connection.close().catch(() => {});
  }
}

async function assertEmptyQueues() {
  assert.equal(await queueDepth(processingQueue), 0);
  assert.equal(await queueDepth(failureQueue), 0);
}

async function createFeedback(content, attempt = 1) {
  const feedbackId = randomUUID();

  return database.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO feedback (
         id,
         workspace_id,
         content,
         source,
         content_revision
       )
       VALUES ($1, $2, $3, 'manual', 1)`,
      [feedbackId, workspaceId, content],
    );

    const jobId = await enqueueFeedbackProcessing(
      manager,
      workspaceId,
      feedbackId,
      1,
    );

    if (attempt !== 1) {
      await manager.query(
        `UPDATE feedback_processing_jobs
         SET attempt = $2
         WHERE id = $1`,
        [jobId, attempt],
      );

      await manager.query(
        `UPDATE processing_outbox
         SET envelope = jsonb_set(
           envelope,
           '{data,attempt}',
           to_jsonb($2::integer)
         )
         WHERE job_id = $1`,
        [jobId, attempt],
      );
    }

    return {
      feedbackId,
      jobId,
    };
  });
}

async function inspectJob(jobId) {
  const result = await pool.query(
    `SELECT
       j.status,
       j.attempt,
       j.result,
       j.lease_token IS NOT NULL AS leased,

       (
         SELECT COUNT(*)::integer
         FROM feedback_processing_receipts r
         WHERE r.job_id = j.id
       ) AS receipts,

       (
         SELECT COUNT(*)::integer
         FROM feedback_processing_attempts a
         WHERE a.job_id = j.id
       ) AS failures,

       (
         SELECT COUNT(*)::integer
         FROM processing_outbox o
         WHERE o.job_id = j.id
       ) AS events,

       (
         SELECT COUNT(*)::integer
         FROM processing_outbox o
         WHERE o.job_id = j.id
           AND o.published_at IS NULL
       ) AS unpublished,

       (
         SELECT COUNT(*)::integer
         FROM feedback_processing_quarantine q
         WHERE q.job_id = j.id
       ) AS quarantined

     FROM feedback_processing_jobs j
     WHERE j.id = $1`,
    [jobId],
  );

  assert.equal(result.rowCount, 1);

  return result.rows[0];
}

async function verifyA11() {
  console.log('\n=== A11: broker outage during failure handoff ===');

  await assertEmptyQueues();

  const { jobId } = await createFeedback(
    `A11 terminal failure ${randomUUID()}`,
    5,
  );

  await runOnce(relayScript);

  assert.equal(await queueDepth(processingQueue), 1);

  const worker = launch(workerScript, {
    mode: 'terminal-failure',
  });

  await waitFor(
    'worker terminal failure checkpoint',
    () => {
      if (worker.child.exitCode !== null) {
        throw new Error(worker.output());
      }

      return worker.output().includes('READY_BEFORE_RESULT');
    },
    10000,
  );

  const before = await inspectJob(jobId);

  assert.equal(before.status, 'processing');
  assert.equal(before.attempt, 5);
  assert.equal(before.leased, true);
  assert.equal(before.receipts, 0);
  assert.equal(before.failures, 0);

  console.log('[A11] Stopping isolated RabbitMQ.');

  brokerStopped = true;

  compose('stop', '-t', '3', 'rabbitmq');

  worker.child.stdin.end('\n');

  const result = await waitForExit(worker, 15000);

  console.log('[A11] Worker exit:', result.code);

  assert.match(result.output, /CONTINUING_RESULT/);

  const during = await inspectJob(jobId);

  console.table([during]);

  assert.equal(during.status, 'failed');
  assert.equal(during.attempt, 5);
  assert.equal(during.leased, false);
  assert.equal(during.result, null);
  assert.equal(during.receipts, 1);
  assert.equal(during.failures, 1);
  assert.equal(during.events, 2);
  assert.equal(during.unpublished, 1);
  assert.equal(during.quarantined, 0);

  const handoff = await pool.query(
    `SELECT
       a.error_code,
       a.failure_id,
       a.event_id AS original_event_id,
       o.event_id AS failure_event_id,
       o.published_at,
       o.envelope->'data'->>'failureId' AS envelope_failure_id,
       o.envelope->'data'->>'originalEventId' AS envelope_original_id
     FROM feedback_processing_attempts a
     JOIN processing_outbox o
       ON o.job_id = a.job_id
      AND o.exchange_name = 'signaldesk.failures'
     WHERE a.job_id = $1
       AND a.retry_at IS NULL`,
    [jobId],
  );

  assert.equal(handoff.rowCount, 1);

  const failure = handoff.rows[0];

  assert.equal(failure.error_code, 'PROCESSING_TEMPORARILY_UNAVAILABLE');

  assert.ok(failure.failure_id);

  assert.equal(failure.failure_id, failure.envelope_failure_id);

  assert.equal(failure.original_event_id, failure.envelope_original_id);

  assert.equal(failure.published_at, null);

  console.log('[A11] Durable failure handoff verified.');

  compose('up', '-d', '--wait', 'rabbitmq');

  brokerStopped = false;

  await waitFor(
    'original unacknowledged message recovery',
    async () => (await queueDepth(processingQueue)) === 1,
    30000,
  );

  const duplicate = await runOnce(workerScript);

  assert.match(duplicate, /duplicate/);

  await runOnce(relayScript);

  assert.equal(await queueDepth(failureQueue), 1);

  await runOnce(recorderScript);

  const after = await inspectJob(jobId);

  console.table([after]);

  assert.equal(after.status, 'failed');
  assert.equal(after.attempt, 5);
  assert.equal(after.receipts, 1);
  assert.equal(after.failures, 1);
  assert.equal(after.events, 2);
  assert.equal(after.unpublished, 0);
  assert.equal(after.quarantined, 1);

  await assertEmptyQueues();

  console.log('PASS A11');
}

async function verifyA18() {
  console.log('\n=== A18: restart with pending work ===');

  await assertEmptyQueues();

  const published = await createFeedback(`A18 published work ${randomUUID()}`);

  await runOnce(relayScript);

  assert.equal(await queueDepth(processingQueue), 1);

  const unpublished = await createFeedback(
    `A18 unpublished work ${randomUUID()}`,
  );

  const beforePublished = await inspectJob(published.jobId);
  const beforeUnpublished = await inspectJob(unpublished.jobId);

  assert.equal(beforePublished.unpublished, 0);
  assert.equal(beforeUnpublished.unpublished, 1);

  await database.destroy();

  console.log('[A18] Restarting isolated containers.');

  compose('restart', 'postgres', 'rabbitmq');

  compose('up', '-d', '--wait');

  await database.initialize();

  await waitFor(
    'persistent RabbitMQ message',
    async () => (await queueDepth(processingQueue)) === 1,
    30000,
  );

  await runOnce(relayScript);

  assert.equal(await queueDepth(processingQueue), 2);

  await runOnce(workerScript);
  await runOnce(workerScript);

  for (const job of [published, unpublished]) {
    const state = await inspectJob(job.jobId);

    console.table([state]);

    assert.equal(state.status, 'completed');
    assert.equal(state.attempt, 1);
    assert.ok(state.result);
    assert.equal(state.leased, false);
    assert.equal(state.receipts, 1);
    assert.equal(state.failures, 0);
    assert.equal(state.events, 1);
    assert.equal(state.unpublished, 0);
  }

  await assertEmptyQueues();

  console.log('PASS A18 processing infrastructure');
}

async function verifyGracefulShutdown() {
  console.log('\n=== Graceful worker shutdown ===');

  await assertEmptyQueues();

  const first = await createFeedback(`SHUTDOWN active job ${randomUUID()}`);

  await runOnce(relayScript);

  const worker = launch(workerScript, {
    mode: 'pause-before-result',
    watch: true,
  });

  await waitFor(
    'active worker checkpoint',
    () => worker.output().includes('READY_BEFORE_RESULT'),
    10000,
  );

  const active = await inspectJob(first.jobId);

  assert.equal(active.status, 'processing');
  assert.equal(active.leased, true);

  const second = await createFeedback(`SHUTDOWN queued job ${randomUUID()}`);

  await runOnce(relayScript);

  assert.equal(await queueDepth(processingQueue), 1);

  worker.child.kill('SIGTERM');

  await sleep(300);

  assert.equal(worker.child.exitCode, null);

  worker.child.stdin.end('\n');

  const result = await waitForExit(worker, 15000);

  assert.equal(result.code, 0);
  assert.match(result.output, /\[worker\] Stopped\./);

  const completed = await inspectJob(first.jobId);
  const pending = await inspectJob(second.jobId);

  assert.equal(completed.status, 'completed');
  assert.equal(completed.receipts, 1);
  assert.equal(completed.leased, false);

  assert.equal(pending.status, 'pending');
  assert.equal(pending.receipts, 0);

  assert.equal(await queueDepth(processingQueue), 1);

  await runOnce(workerScript);

  const recovered = await inspectJob(second.jobId);

  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.receipts, 1);

  await assertEmptyQueues();

  console.log('PASS graceful worker shutdown');
}

async function verifyIdleShutdown(script, name) {
  const service = launch(script, { watch: true });

  await waitFor(
    `${name} connection`,
    () => service.output().includes('Connected to RabbitMQ'),
    10000,
  );

  service.child.kill('SIGTERM');

  const result = await waitForExit(service, 15000);

  assert.equal(result.code, 0);
  assert.ok(result.output.includes(`[${name}] Stopped.`));

  console.log(`PASS idle shutdown: ${name}`);
}

pool.on('error', (error) => {
  console.log(
    '[test] PostgreSQL connection interrupted:',
    error.code ?? error.name,
  );
});

try {
  console.log('Starting isolated processing reliability verification');

  await database.initialize();

  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, $2)`,
    [workspaceId, 'Processing reliability test'],
  );

  // Check durable backlog before allowing the relay to publish.
  const pending = await pool.query(
    `SELECT COUNT(*)::integer AS count
   FROM processing_outbox
   WHERE published_at IS NULL`,
  );

  assert.equal(
    pending.rows[0].count,
    0,
    'Reliability environment contains unpublished events',
  );

  const expiredLeases = await pool.query(
    `SELECT COUNT(*)::integer AS count
   FROM feedback_processing_jobs
   WHERE status = 'processing'
     AND lease_expires_at <= clock_timestamp()`,
  );

  assert.equal(
    expiredLeases.rows[0].count,
    0,
    'Reliability environment contains expired processing leases',
  );

  // Declare the worker and failure queues.
  await runOnce(relayScript);

  await assertEmptyQueues();

  if (process.argv.includes('--final-acceptance')) {
    const { verifyFinalAcceptance } =
      await import('./verify-final-acceptance.mjs');

    await verifyFinalAcceptance({
      pool,
      rabbitUrl,
      processingQueue,
      failureQueue,
      workerScript,
      relayScript,
      recorderScript,
      launch,
      runOnce,
      waitFor,
      waitForExit,
      queueDepth,
      assertEmptyQueues,
      inspectJob,

      stopBroker() {
        brokerStopped = true;
        compose('stop', '-t', '3', 'rabbitmq');
      },

      startBroker() {
        compose('up', '-d', '--wait', 'rabbitmq');
        brokerStopped = false;
      },
    });
  } else {
    await verifyA11();
    await verifyA18();
    await verifyGracefulShutdown();

    await verifyIdleShutdown(relayScript, 'relay');

    await verifyIdleShutdown(recorderScript, 'failure-recorder');

    console.log('\nPASS: processing reliability verification');
  }
} catch (error) {
  console.error('\nFAIL: processing reliability verification');
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    child.kill('SIGKILL');
  }

  try {
    if (brokerStopped) {
      compose('up', '-d', '--wait', 'rabbitmq');
    }
  } finally {
    if (database.isInitialized) {
      await database.destroy();
    }

    await pool.end();
  }
}
