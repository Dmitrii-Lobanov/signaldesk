import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import amqp from 'amqplib';

const editorWorkspaceId = '11111111-1111-4111-8111-111111111111';

const email = 'reliability-editor@example.invalid';
const password = 'Reliability-test-only-123!';

const recoveryTimeout = 120000;

export async function verifyFinalAcceptance(context) {
  const {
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
    stopBroker,
    startBroker,
  } = context;

  const database = new URL(process.env.DATABASE_URL);
  const broker = new URL(rabbitUrl);

  assert.equal(database.hostname, '127.0.0.1');
  assert.equal(database.port, '5548');
  assert.equal(database.pathname, '/signaldesk_processing_test');
  assert.equal(broker.hostname, '127.0.0.1');
  assert.equal(broker.port, '5674');

  const identity = await pool.query('SELECT current_database() AS database');

  assert.equal(identity.rows[0].database, 'signaldesk_processing_test');

  process.env.NODE_ENV = 'test';
  process.env.BETTER_AUTH_SECRET =
    'processing-local-test-secret-at-least-32-characters';
  process.env.BETTER_AUTH_URL = 'http://localhost:3200';

  const { AppModule } = await import('../../dist/app.module.js');

  const module = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = module.createNestApplication({
    bodyParser: false,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  const runId = randomUUID();
  const base = `/workspaces/${editorWorkspaceId}/feedback`;

  let cookie;

  async function sendWithRateLimitRetry(send, expectedStatus) {
    const maxRetries = 3;

    for (let retry = 0; retry <= maxRetries; retry++) {
      const response = await send();

      if (response.status !== 429) {
        assert.equal(
          response.status,
          expectedStatus,
          `Expected HTTP ${expectedStatus}, received ${response.status}: ` +
            JSON.stringify(response.body),
        );

        return response.body;
      }

      assert.ok(
        retry < maxRetries,
        'Feedback API rate-limit retry budget exhausted',
      );

      const retryAfter = Number(response.headers['retry-after']);

      assert.ok(
        Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
        `Unexpected Retry-After header: ${response.headers['retry-after']}`,
      );

      const delay = retryAfter * 1000 + 250;

      console.log(
        `[test] Feedback API rate limit reached. ` +
          `Waiting ${delay} ms before retry ${retry + 1}/${maxRetries}.`,
      );

      await sleep(delay);
    }

    throw new Error('Unexpected rate-limit retry state');
  }

  async function get(path) {
    return sendWithRateLimitRetry(
      () => request(app.getHttpServer()).get(path).set('Cookie', cookie),
      200,
    );
  }

  async function patch(path, body) {
    return sendWithRateLimitRetry(
      () =>
        request(app.getHttpServer())
          .patch(path)
          .set('Cookie', cookie)
          .send(body),
      200,
    );
  }

  async function capture(content, requestKey = randomUUID()) {
    const feedback = await sendWithRateLimitRetry(
      () =>
        request(app.getHttpServer())
          .post(base)
          .set('Cookie', cookie)
          .send({ content, requestKey }),
      201,
    );

    assert.ok(feedback.id);
    assert.equal(feedback.content, content);

    return feedback;
  }

  async function jobsFor(ids) {
    const result = await pool.query(
      `SELECT
         j.id,
         j.feedback_id,
         j.content_revision,
         j.status,
         j.result,
         f.content_revision AS current_revision,
         (
           SELECT COUNT(*)::integer
           FROM feedback_processing_receipts r
           WHERE r.job_id = j.id
         ) AS receipts,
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
         ) AS unpublished
       FROM feedback_processing_jobs j
       JOIN feedback f
         ON f.id = j.feedback_id
        AND f.workspace_id = j.workspace_id
       WHERE j.workspace_id = $1
         AND j.feedback_id = ANY($2::uuid[])
       ORDER BY j.feedback_id, j.content_revision`,
      [editorWorkspaceId, ids],
    );

    return result.rows;
  }

  async function waitForCompletion(ids) {
    await waitFor(
      'all current revisions to complete',
      async () => {
        const jobs = await jobsFor(ids);

        const current = jobs.filter(
          (job) => job.content_revision === job.current_revision,
        );

        return (
          current.length === ids.length &&
          new Set(current.map((job) => job.feedback_id)).size === ids.length &&
          current.every(
            (job) =>
              job.status === 'completed' &&
              job.result !== null &&
              job.receipts === 1 &&
              job.unpublished === 0,
          ) &&
          jobs.every(
            (job) =>
              ['completed', 'superseded'].includes(job.status) &&
              job.receipts === 1 &&
              job.unpublished === 0,
          )
        );
      },
      recoveryTimeout,
    );

    const jobs = await jobsFor(ids);

    for (const job of jobs) {
      assert.equal(job.receipts, 1);
      assert.equal(job.events, 1);
      assert.equal(job.unpublished, 0);

      if (job.content_revision === job.current_revision) {
        assert.equal(job.status, 'completed');
        assert.ok(job.result);
      } else {
        assert.equal(job.status, 'superseded');
        assert.equal(job.result, null);
      }
    }

    for (const id of ids) {
      const status = await get(`${base}/${id}/processing`);

      assert.equal(status.status, 'completed');
    }

    return jobs;
  }

  async function stopProcess(handle) {
    if (!handle) return;

    handle.child.kill('SIGTERM');

    const result = await waitForExit(handle, 40000);

    assert.equal(result.code, 0, result.output);
  }

  async function startProcess(script) {
    const handle = launch(script, { watch: true });

    await waitFor(
      `${script} connection`,
      () => handle.output().includes('Connected to RabbitMQ.'),
      20000,
    );

    return handle;
  }

  async function verifyA01() {
    console.log('\n[A01] Atomic capture');

    const requestKey = randomUUID();
    const content = `A01 ${runId}`;
    const constraint = `reject_capture_${randomUUID().replaceAll('-', '')}`;

    async function counts() {
      const result = await pool.query(
        `SELECT
           (SELECT COUNT(*)::integer FROM feedback) AS feedback,
           (SELECT COUNT(*)::integer FROM audit_events) AS audits,
           (SELECT COUNT(*)::integer
              FROM feedback_processing_jobs) AS jobs,
           (SELECT COUNT(*)::integer
              FROM processing_outbox) AS outbox`,
      );

      return result.rows[0];
    }

    const before = await counts();

    await pool.query(
      `ALTER TABLE audit_events
       ADD CONSTRAINT "${constraint}"
       CHECK (
         NOT (
           action = 'feedback.created'
           AND "after"->>'content' = '${content}'
         )
       ) NOT VALID`,
    );

    try {
      await request(app.getHttpServer())
        .post(base)
        .set('Cookie', cookie)
        .send({ content, requestKey })
        .expect(500);

      assert.deepEqual(await counts(), before);

      const rejected = await pool.query(
        `SELECT id
         FROM feedback
         WHERE workspace_id = $1
           AND create_request_key = $2`,
        [editorWorkspaceId, requestKey],
      );

      assert.equal(rejected.rowCount, 0);

      console.log('[A01] Rejected capture left no committed rows');
    } finally {
      await pool.query(
        `ALTER TABLE audit_events
         DROP CONSTRAINT "${constraint}"`,
      );
    }

    const created = await capture(content, requestKey);

    assert.deepEqual(await counts(), {
      feedback: before.feedback + 1,
      audits: before.audits + 1,
      jobs: before.jobs + 1,
      outbox: before.outbox + 1,
    });

    const audit = await pool.query(
      `SELECT action
       FROM audit_events
       WHERE workspace_id = $1
         AND feedback_id = $2`,
      [editorWorkspaceId, created.id],
    );

    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].action, 'feedback.created');

    const jobs = await jobsFor([created.id]);

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].events, 1);
    assert.equal(jobs[0].unpublished, 1);
    assert.equal(jobs[0].status, 'pending');

    const event = await pool.query(
      `SELECT envelope
       FROM processing_outbox
       WHERE job_id = $1`,
      [jobs[0].id],
    );

    assert.equal(event.rowCount, 1);

    console.log(
      '[PASS A01] Rollback verified; retry committed 1 feedback, ' +
        '1 audit, 1 job and 1 outbox event',
    );

    return {
      feedbackId: created.id,
      jobId: jobs[0].id,
      envelope: event.rows[0].envelope,
    };
  }

  async function verifyA12(healthy) {
    console.log('\n[A12] Invalid message quarantine');

    const foreignWorkspace = randomUUID();
    const foreignFeedback = randomUUID();

    await pool.query(
      `INSERT INTO workspaces (id, name)
       VALUES ($1, $2)`,
      [foreignWorkspace, `A12 ${runId}`],
    );

    await pool.query(
      `INSERT INTO feedback (id, workspace_id, content)
       VALUES ($1, $2, $3)`,
      [foreignFeedback, foreignWorkspace, `A12 sentinel ${runId}`],
    );

    async function snapshot() {
      const feedback = await pool.query(
        `SELECT to_jsonb(f) AS value
         FROM feedback f
         WHERE workspace_id = ANY($1::uuid[])
         ORDER BY id`,
        [[editorWorkspaceId, foreignWorkspace]],
      );

      const jobs = await pool.query(
        `SELECT to_jsonb(j) AS value
         FROM feedback_processing_jobs j
         WHERE workspace_id = ANY($1::uuid[])
         ORDER BY id`,
        [[editorWorkspaceId, foreignWorkspace]],
      );

      const audits = await pool.query(
        `SELECT COUNT(*)::integer AS count
         FROM audit_events
         WHERE workspace_id = ANY($1::uuid[])`,
        [[editorWorkspaceId, foreignWorkspace]],
      );

      const receipts = await pool.query(
        `SELECT COUNT(*)::integer AS count
         FROM feedback_processing_receipts`,
      );

      return {
        feedback: feedback.rows,
        jobs: jobs.rows,
        audits: audits.rows,
        receipts: receipts.rows,
      };
    }

    const before = await snapshot();

    const cases = [
      {
        code: 'INVALID_JSON',
        build: () => Buffer.from('{"eventId":'),
      },
      {
        code: 'UNSUPPORTED_SCHEMA',
        build: (eventId) =>
          Buffer.from(
            JSON.stringify({
              ...healthy.envelope,
              eventId,
              schemaVersion: 999,
            }),
          ),
      },
      {
        code: 'INVALID_EVENT',
        build: (eventId) =>
          Buffer.from(
            JSON.stringify({
              ...healthy.envelope,
              eventId,
              workspaceId: foreignWorkspace,
              data: {
                ...healthy.envelope.data,
                feedbackId: foreignFeedback,
              },
            }),
          ),
      },
    ];

    const connection = await amqp.connect(rabbitUrl, {
      timeout: 5000,
    });

    connection.on('error', () => {});

    const channel = await connection.createConfirmChannel();

    channel.on('error', () => {});

    const failures = [];

    try {
      for (const testCase of cases) {
        const messageId = randomUUID();
        const payload = testCase.build(messageId);

        const digest = createHash('sha256').update(payload).digest('hex');

        channel.sendToQueue(processingQueue, payload, {
          persistent: true,
          messageId,
          contentType: 'application/json',
        });

        await channel.waitForConfirms();

        assert.equal(await queueDepth(processingQueue), 1);

        const worker = launch(workerScript, {
          mode: 'pause-before-invalid-ack',
        });

        await waitFor(`pre-ACK checkpoint for ${testCase.code}`, () =>
          worker.output().includes('READY_BEFORE_INVALID_ACK'),
        );

        const quarantine = await pool.query(
          `SELECT
             m.failure_id,
             m.error_code,
             m.payload_digest,
             m.payload_bytes,
             m.recorded_at,
             o.published_at
           FROM malformed_processing_messages m
           JOIN processing_outbox o
             ON o.malformed_failure_id = m.failure_id
           WHERE m.source_queue = $1
             AND m.transport_message_id = $2`,
          [processingQueue, messageId],
        );

        assert.equal(quarantine.rowCount, 1);

        const row = quarantine.rows[0];

        assert.equal(row.error_code, testCase.code);
        assert.equal(row.payload_digest, digest);
        assert.equal(Number(row.payload_bytes), payload.length);
        assert.equal(row.recorded_at, null);
        assert.equal(row.published_at, null);

        assert.deepEqual(await snapshot(), before);

        failures.push(row.failure_id);

        worker.child.stdin.end('continue\n');

        const result = await waitForExit(worker);

        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /Acknowledged invalid message/);

        if (testCase.code === 'INVALID_EVENT') {
          assert.match(
            result.output,
            /\[test\] REJECTED_JOB_IDENTITY/,
            'Expected rejection at the persisted job identity check',
          );
        }

        assert.equal(await queueDepth(processingQueue), 0);

        console.log(
          `[A12] ${testCase.code}: durable quarantine verified before ACK`,
        );
      }
    } finally {
      await channel.close().catch(() => {});
      await connection.close().catch(() => {});
    }

    assert.deepEqual(await snapshot(), before);

    const relay = await startProcess(relayScript);

    try {
      await waitFor(
        'healthy delivery and three failure deliveries',
        async () =>
          (await queueDepth(processingQueue)) === 1 &&
          (await queueDepth(failureQueue)) === 3,
        30000,
      );
    } finally {
      await stopProcess(relay);
    }

    await runOnce(workerScript);

    for (let index = 0; index < failures.length; index++) {
      await runOnce(recorderScript);
    }

    const recorded = await pool.query(
      `SELECT failure_id
       FROM malformed_processing_messages
       WHERE failure_id = ANY($1::uuid[])
         AND recorded_at IS NOT NULL`,
      [failures],
    );

    assert.equal(recorded.rowCount, 3);

    const state = await inspectJob(healthy.jobId);

    assert.equal(state.status, 'completed');
    assert.equal(state.receipts, 1);
    assert.ok(state.result);

    await assertEmptyQueues();

    console.log(
      '[PASS A12] 3 invalid deliveries quarantined before ACK; ' +
        'tenant data unchanged; failure recording and healthy processing verified',
    );
  }

  async function verifyA03() {
    console.log('\n[A03] Worker outage');

    const areaId = randomUUID();

    await pool.query(
      `INSERT INTO product_areas (id, workspace_id, name)
       VALUES ($1, $2, $3)`,
      [areaId, editorWorkspaceId, `A03 ${runId}`],
    );

    const relay = await startProcess(relayScript);
    let worker;

    try {
      const records = [];

      for (let index = 0; index < 20; index++) {
        const content = `A03 ${runId} item ${index}`;
        const created = await capture(content);

        records.push(created);
      }

      const ids = records.map((record) => record.id);

      assert.equal(new Set(ids).size, 20);

      for (const record of records) {
        const path = `${base}/${record.id}`;

        const detail = await get(path);

        assert.equal(detail.content, record.content);

        const search = await get(
          `${base}/page?q=${encodeURIComponent(record.content)}`,
        );

        assert.ok(search.items.some((item) => item.id === record.id));

        const editedContent = `${record.content} edited`;

        const edited = await patch(path, {
          content: editedContent,
          expectedVersion: detail.version,
        });

        assert.equal(edited.content, editedContent);

        const classification = await get(`${path}/classification`);

        await patch(`${path}/classification`, {
          productAreaId: areaId,
          tagIds: [],
          expectedVersion: classification.version,
        });

        const saved = await get(`${path}/classification`);

        assert.equal(saved.productAreaId, areaId);

        const updated = await get(path);

        assert.equal(updated.content, editedContent);

        const status = await get(`${path}/processing`);

        assert.equal(status.status, 'pending');
        assert.equal(status.contentRevision, 2);
      }

      await waitFor(
        'publication of 40 initial and edited revisions',
        async () => (await queueDepth(processingQueue)) === 40,
        recoveryTimeout,
      );

      const pending = await jobsFor(ids);

      assert.equal(pending.length, 40);

      for (const job of pending) {
        assert.equal(job.status, 'pending');
        assert.equal(job.receipts, 0);
        assert.equal(job.result, null);
        assert.equal(job.unpublished, 0);
      }

      console.log(
        '[A03] 20 captures, reads, searches, edits and classifications verified',
      );

      console.log('[A03] 40 published jobs pending with worker stopped');

      const started = performance.now();

      worker = await startProcess(workerScript);

      const completed = await waitForCompletion(ids);

      const elapsed = Math.round(performance.now() - started);

      assert.equal(completed.length, 40);

      assert.equal(
        completed.filter((job) => job.status === 'completed').length,
        20,
      );

      assert.equal(
        completed.filter((job) => job.status === 'superseded').length,
        20,
      );

      await assertEmptyQueues();

      console.log(
        `[PASS A03] 20 current revisions completed; ` +
          `20 old revisions superseded; recovery_ms=${elapsed}`,
      );
    } finally {
      await stopProcess(worker);
      await stopProcess(relay);
    }
  }

  async function verifyA04() {
    console.log('\n[A04] Broker outage');

    const relay = await startProcess(relayScript);
    const worker = await startProcess(workerScript);

    let stopped = false;

    try {
      stopped = true;
      stopBroker();

      await waitFor(
        'relay reconnect mode',
        () => relay.output().includes('Reconnecting in'),
        30000,
      );

      await waitFor(
        'worker reconnect mode',
        () => worker.output().includes('Reconnecting in'),
        30000,
      );

      const ids = [];

      for (let index = 0; index < 20; index++) {
        const created = await capture(`A04 ${runId} item ${index}`);

        ids.push(created.id);

        const detail = await get(`${base}/${created.id}`);

        assert.equal(detail.content, created.content);

        const status = await get(`${base}/${created.id}/processing`);

        assert.equal(status.status, 'pending');
      }

      assert.equal(new Set(ids).size, 20);

      const jobs = await jobsFor(ids);

      assert.equal(jobs.length, 20);

      for (const job of jobs) {
        assert.equal(job.status, 'pending');
        assert.equal(job.events, 1);
        assert.equal(job.unpublished, 1);
        assert.equal(job.receipts, 0);
        assert.equal(job.result, null);
      }

      console.log('[A04] 20 accepted records; 20 durable unpublished events');

      const started = performance.now();

      startBroker();
      stopped = false;

      const completed = await waitForCompletion(ids);

      const elapsed = Math.round(performance.now() - started);

      assert.equal(completed.length, 20);

      await assertEmptyQueues();

      console.log(
        `[PASS A04] 20 events published and processed; ` +
          `recovery_ms=${elapsed}`,
      );
    } finally {
      if (stopped) {
        startBroker();
      }

      await stopProcess(worker);
      await stopProcess(relay);
    }
  }

  try {
    await app.init();

    const signIn = await request(app.getHttpServer())
      .post('/api/auth/sign-in/email')
      .send({ email, password })
      .expect(200);

    const cookies = signIn.headers['set-cookie'];

    assert.ok(cookies);

    cookie = (Array.isArray(cookies) ? cookies : [cookies])
      .map((value) => value.split(';')[0])
      .join('; ');

    console.log(`[test] Node.js ${process.version}`);
    console.log(`[test] Run ID ${runId}`);
    console.log('[test] Authenticated reliability editor');

    await assertEmptyQueues();

    const healthy = await verifyA01();

    await verifyA12(healthy);
    await verifyA03();
    await verifyA04();

    await assertEmptyQueues();

    const remaining = await pool.query(
      `SELECT COUNT(*)::integer AS count
       FROM processing_outbox
       WHERE published_at IS NULL`,
    );

    assert.equal(remaining.rows[0].count, 0);

    console.log('\nPASS: final Epic 4 acceptance batch');
  } finally {
    await app.close();
  }
}
