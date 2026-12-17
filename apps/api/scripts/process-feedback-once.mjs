import { randomUUID } from 'node:crypto';
import {
  getRetryDelayMs,
  MAX_PROCESSING_ATTEMPTS,
} from '../dist/processing/retry-policy.js';
import { runRabbitMQ } from './rabbitmq-runner.mjs';
import pg from 'pg';
import { normalizeFeedback } from '../dist/processing/normalize-feedback.js';
import {
  PROCESSING_EVENT_TYPE,
  PROCESSOR_VERSION,
} from '../dist/processing/processing-event.js';
import {
  InvalidProcessingMessage,
  quarantineMessage,
} from './quarantine-message.mjs';

const queue = 'signaldesk.feedback.processing.v1';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const { DATABASE_URL, RABBITMQ_URL } = process.env;

if (!DATABASE_URL || !RABBITMQ_URL) {
  throw new Error('DATABASE_URL and RABBITMQ_URL are required');
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});

pool.on('error', () => {
  console.error('[worker] Idle PostgreSQL connection error.');
});

function readEvent(message) {
  if (message.content.length > 64 * 1024) {
    throw new InvalidProcessingMessage('PAYLOAD_TOO_LARGE');
  }

  let event;

  try {
    event = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(message.content),
    );
  } catch {
    throw new InvalidProcessingMessage('INVALID_JSON');
  }

  if (event?.type !== PROCESSING_EVENT_TYPE) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  if (event.schemaVersion !== 1) {
    throw new InvalidProcessingMessage('UNSUPPORTED_SCHEMA');
  }

  const data = event.data;

  if (
    typeof data?.processorVersion === 'string' &&
    data.processorVersion !== PROCESSOR_VERSION
  ) {
    throw new InvalidProcessingMessage('UNSUPPORTED_PROCESSOR');
  }

  const identifiers = [
    event.eventId,
    event.workspaceId,
    data?.feedbackId,
    data?.jobId,
  ];

  if (
    event.eventId !== message.properties.messageId ||
    identifiers.some((id) => typeof id !== 'string' || !uuid.test(id)) ||
    typeof event.correlationId !== 'string' ||
    event.correlationId.length === 0 ||
    (event.causationId !== null &&
      (typeof event.causationId !== 'string' ||
        !uuid.test(event.causationId))) ||
    typeof event.occurredAt !== 'string' ||
    !Number.isFinite(Date.parse(event.occurredAt)) ||
    data?.processorVersion !== PROCESSOR_VERSION ||
    !Number.isInteger(data.contentRevision) ||
    data.contentRevision < 1 ||
    data.contentRevision > 2147483647 ||
    !Number.isInteger(data.attempt) ||
    data.attempt < 1 ||
    data.attempt > MAX_PROCESSING_ATTEMPTS
  ) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  return event;
}

class RetryableProcessingError extends Error {}

async function scheduleFailure(client, event) {
  const { eventId, workspaceId, correlationId, data } = event;
  const { jobId, attempt, feedbackId, contentRevision } = data;

  const delay = getRetryDelayMs(attempt);
  const terminal = delay === null;
  const status = terminal ? 'failed' : 'retrying';
  const failureId = terminal ? randomUUID() : null;
  const errorCode = 'PROCESSING_TEMPORARILY_UNAVAILABLE';

  const {
    rows: [record],
  } = await client.query(
    `INSERT INTO feedback_processing_attempts
       (event_id, job_id, attempt, error_code, retry_at, failure_id)
     VALUES (
       $1, $2, $3, $4,
       now() + $5::integer * interval '1 millisecond',
       $6
     )
     RETURNING failed_at, retry_at`,
    [eventId, jobId, attempt, errorCode, delay, failureId],
  );

  const nextEventId = randomUUID();
  const occurredAt = record.failed_at.toISOString();

  const envelope = terminal
    ? {
        eventId: nextEventId,
        type: 'feedback.processing.failed',
        schemaVersion: 1,
        occurredAt,
        workspaceId,
        correlationId,
        causationId: eventId,
        data: {
          failureId,
          originalEventId: eventId,
          feedbackId,
          contentRevision,
          jobId,
          attempt,
          processorVersion: data.processorVersion,
          failedAt: occurredAt,
          errorCode,
        },
      }
    : {
        ...event,
        eventId: nextEventId,
        occurredAt,
        causationId: eventId,
        data: {
          ...data,
          attempt: attempt + 1,
        },
      };

  await client.query(
    `UPDATE feedback_processing_jobs
     SET status = $2, attempt = $3
     WHERE id = $1`,
    [jobId, status, terminal ? attempt : attempt + 1],
  );

  await client.query(
    `INSERT INTO processing_outbox
       (event_id, job_id, exchange_name, routing_key,
        envelope, available_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, COALESCE($6, now()))`,
    [
      nextEventId,
      jobId,
      terminal ? 'signaldesk.failures' : 'signaldesk.processing',
      terminal
        ? 'feedback.processing.failed.v1'
        : 'feedback.processing.requested.v1',
      JSON.stringify(envelope),
      record.retry_at,
    ],
  );

  return status;
}

async function saveResult(client, event) {
  const { eventId, workspaceId, data } = event;
  const { feedbackId, jobId, contentRevision, attempt, processorVersion } =
    data;

  const {
    rows: [feedback],
  } = await client.query(
    `SELECT content, content_revision
     FROM feedback
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [workspaceId, feedbackId],
  );

  if (!feedback) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  const {
    rows: [job],
  } = await client.query(
    `SELECT status, attempt
     FROM feedback_processing_jobs
     WHERE id = $1 AND workspace_id = $2
       AND feedback_id = $3 AND content_revision = $4
       AND processor_version = $5
     FOR UPDATE`,
    [jobId, workspaceId, feedbackId, contentRevision, processorVersion],
  );

  if (!job) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  const receipt = await client.query(
    `SELECT 1 FROM feedback_processing_receipts
     WHERE event_id = $1 AND job_id = $2`,
    [eventId, jobId],
  );

  if (receipt.rowCount === 1) return 'duplicate';

  const scheduled = await client.query(
    `SELECT 1 FROM processing_outbox
     WHERE event_id = $1 AND job_id = $2
       AND envelope = $3::jsonb
       AND available_at <= now()`,
    [eventId, jobId, JSON.stringify(event)],
  );

  if (
    scheduled.rowCount !== 1 ||
    !['pending', 'retrying'].includes(job.status) ||
    job.attempt !== attempt
  ) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  let status;
  let result = null;

  if (feedback.content_revision !== contentRevision) {
    status = 'superseded';
  } else {
    try {
      result = JSON.stringify(normalizeFeedback(feedback.content));
      status = 'completed';
    } catch (error) {
      if (!(error instanceof RetryableProcessingError)) {
        throw error;
      }

      status = await scheduleFailure(client, event);
    }
  }

  if (status === 'completed' || status === 'superseded') {
    await client.query(
      `UPDATE feedback_processing_jobs
       SET status = $2, result = $3::jsonb
       WHERE id = $1`,
      [jobId, status, result],
    );
  }

  await client.query(
    `INSERT INTO feedback_processing_receipts (event_id, job_id)
     VALUES ($1, $2)`,
    [eventId, jobId],
  );

  return status;
}

async function processDelivery(channel, message) {
  const client = await pool.connect();

  let outcome;
  let event;

  try {
    await client.query('BEGIN');

    try {
      event = readEvent(message);
      outcome = await saveResult(client, event);
    } catch (error) {
      if (!(error instanceof InvalidProcessingMessage)) {
        throw error;
      }

      outcome = await quarantineMessage(client, queue, message, error.code);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  if (
    process.env.TEST_CRASH_AFTER_COMMIT === 'true' &&
    outcome === 'completed'
  ) {
    console.error(`[TEST] Crashing after commit before ACK: ${event.eventId}`);

    process.kill(process.pid, 'SIGKILL');
  }

  channel.ack(message);
  await channel.checkQueue(queue);

  if (outcome.includes('quarantine')) {
    console.log(`Acknowledged invalid message (${outcome})`);
  } else {
    console.log(`Acknowledged ${event.eventId} (${outcome})`);
  }
}

try {
  await runRabbitMQ({
    name: 'worker',
    url: RABBITMQ_URL,

    async execute(channel) {
      const message = await channel.get(queue, {
        noAck: false,
      });

      if (!message) {
        if (!process.argv.includes('--watch')) {
          console.log('No feedback processing messages ready.');
        }

        return false;
      }

      await processDelivery(channel, message);

      return true;
    },
  });
} catch {
  console.error('[worker] Execution failed.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
