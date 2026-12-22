import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import type { Notification } from 'pg';

const channel = 'signaldesk_processing_v1';

type ProcessingNotification = {
  schemaVersion: number;
  workspaceId: string;
  feedbackId: string;
};

describe('Processing notifications (e2e)', () => {
  let writer: Client;
  let writerProcessId: number;
  let listener: Client;

  let workspaceId: string;
  let feedbackId: string;
  let jobId: string;

  let notifications: ProcessingNotification[];

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl || new URL(databaseUrl).pathname !== '/signaldesk_test') {
    throw new Error('Processing notification tests require signaldesk_test');
  }

  function receiveNotification(message: Notification) {
    if (
      message.channel !== channel ||
      message.processId !== writerProcessId ||
      !message.payload
    ) {
      return;
    }

    const payload = JSON.parse(message.payload) as ProcessingNotification;

    if (payload.workspaceId === workspaceId) {
      notifications.push(payload);
    }
  }

  async function waitForNotificationCount(count: number, timeout = 3000) {
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      if (notifications.length >= count) {
        return;
      }

      await sleep(20);
    }

    throw new Error(
      `Expected ${count} notifications, received ${notifications.length}`,
    );
  }

  async function notificationBarrier() {
    const barrierChannel = `barrier_${randomUUID().replaceAll('-', '')}`;

    await listener.query(`LISTEN ${barrierChannel}`);

    let timer: ReturnType<typeof setTimeout> | undefined;

    let handler: ((message: Notification) => void) | undefined;

    const received = new Promise<void>((resolve, reject) => {
      handler = (message: Notification) => {
        if (message.channel === barrierChannel) {
          resolve();
        }
      };

      listener.on('notification', handler);

      timer = setTimeout(() => {
        reject(new Error('Notification barrier timed out'));
      }, 3000);
    });

    try {
      await Promise.all([
        received,
        writer.query('SELECT pg_notify($1, $2)', [barrierChannel, 'ready']),
      ]);
    } finally {
      clearTimeout(timer);

      if (handler) {
        listener.off('notification', handler);
      }

      await listener.query(`UNLISTEN ${barrierChannel}`);
    }
  }

  async function insertJob() {
    await writer.query(
      `INSERT INTO feedback_processing_jobs (
         id,
         workspace_id,
         feedback_id,
         content_revision,
         processor_version
       )
       VALUES ($1, $2, $3, 1, $4)`,
      [jobId, workspaceId, feedbackId, 'feedback-normalization-v1'],
    );
  }

  function expectedNotification(): ProcessingNotification {
    return {
      schemaVersion: 1,
      workspaceId,
      feedbackId,
    };
  }

  beforeEach(async () => {
    workspaceId = randomUUID();
    feedbackId = randomUUID();
    jobId = randomUUID();

    notifications = [];

    writer = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    });

    listener = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    });

    await writer.connect();

    const writerIdentity = await writer.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid',
    );

    writerProcessId = writerIdentity.rows[0].pid;

    await listener.connect();

    listener.on('notification', receiveNotification);

    await listener.query(`LISTEN ${channel}`);

    await writer.query(
      `INSERT INTO workspaces (id, name)
       VALUES ($1, $2)`,
      [workspaceId, `Notification test ${workspaceId}`],
    );

    await writer.query(
      `INSERT INTO feedback (id, workspace_id, content)
       VALUES ($1, $2, $3)`,
      [feedbackId, workspaceId, `Private feedback ${randomUUID()}`],
    );
  });

  afterEach(async () => {
    try {
      await writer.query('ROLLBACK');

      await writer.query('BEGIN');

      try {
        await writer.query(
          `DELETE FROM feedback
         WHERE workspace_id = $1
           AND id = $2`,
          [workspaceId, feedbackId],
        );

        await writer.query('DELETE FROM workspaces WHERE id = $1', [
          workspaceId,
        ]);

        await writer.query('COMMIT');
      } catch (error) {
        await writer.query('ROLLBACK');
        throw error;
      }
    } finally {
      listener.off('notification', receiveNotification);

      await Promise.allSettled([listener.end(), writer.end()]);
    }
  });

  it('delivers the exact notification contract after job creation', async () => {
    await insertJob();

    await waitForNotificationCount(1);

    await notificationBarrier();

    expect(notifications).toEqual([expectedNotification()]);
  });

  it('delivers a notification after a committed status transition', async () => {
    await insertJob();

    await waitForNotificationCount(1);

    notifications.length = 0;

    await writer.query('BEGIN');

    await writer.query(
      `UPDATE feedback_processing_jobs
       SET status = 'completed',
           result = $2::jsonb
       WHERE id = $1`,
      [
        jobId,
        JSON.stringify({
          processorVersion: 'feedback-normalization-v1',
          wordCount: 3,
          characterCount: 20,
        }),
      ],
    );

    // A listener must not see an uncommitted transition.
    await sleep(150);

    expect(notifications).toHaveLength(0);

    await writer.query('COMMIT');

    await waitForNotificationCount(1);

    await notificationBarrier();

    expect(notifications).toEqual([expectedNotification()]);
  });

  it('discards notifications when a transaction rolls back', async () => {
    await writer.query('BEGIN');

    await insertJob();

    await writer.query('ROLLBACK');

    await notificationBarrier();

    expect(notifications).toHaveLength(0);

    const result = await writer.query(
      `SELECT id
       FROM feedback_processing_jobs
       WHERE id = $1`,
      [jobId],
    );

    expect(result.rowCount).toBe(0);
  });

  it('does not notify for an unchanged processing status', async () => {
    await insertJob();

    await waitForNotificationCount(1);

    notifications.length = 0;

    await writer.query(
      `UPDATE feedback_processing_jobs
       SET status = status,
           attempt = attempt
       WHERE id = $1`,
      [jobId],
    );

    await notificationBarrier();

    expect(notifications).toHaveLength(0);
  });

  it('notifies when the processing attempt changes', async () => {
    await insertJob();

    await waitForNotificationCount(1);

    notifications.length = 0;

    await writer.query(
      `UPDATE feedback_processing_jobs
       SET attempt = attempt + 1
       WHERE id = $1`,
      [jobId],
    );

    await waitForNotificationCount(1);

    await notificationBarrier();

    expect(notifications).toEqual([expectedNotification()]);
  });

  it('notifies when terminal failure quarantine becomes available', async () => {
    await insertJob();

    await waitForNotificationCount(1);

    await writer.query(
      `UPDATE feedback_processing_jobs
       SET status = 'failed'
       WHERE id = $1`,
      [jobId],
    );

    await waitForNotificationCount(2);

    notifications.length = 0;

    const failureId = randomUUID();
    const processingEventId = randomUUID();
    const failureEventId = randomUUID();

    await writer.query(
      `INSERT INTO feedback_processing_attempts (
         event_id,
         job_id,
         attempt,
         error_code,
         failure_id
       )
       VALUES ($1, $2, 1, $3, $4)`,
      [processingEventId, jobId, 'PROCESSING_FAILED', failureId],
    );

    await writer.query(
      `INSERT INTO feedback_processing_quarantine (
         failure_id,
         event_id,
         job_id
       )
       VALUES ($1, $2, $3)`,
      [failureId, failureEventId, jobId],
    );

    await waitForNotificationCount(1);

    await notificationBarrier();

    expect(notifications).toEqual([expectedNotification()]);
  });
});
