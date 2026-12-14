import { randomUUID } from 'node:crypto';
import {
  getRetryDelayMs,
  MAX_PROCESSING_ATTEMPTS,
} from '../dist/processing/retry-policy.js';
import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import pg from 'pg';
import { normalizeFeedback } from '../dist/processing/normalize-feedback.js';
import {
  PROCESSING_EVENT_TYPE,
  PROCESSOR_VERSION,
} from '../dist/processing/processing-event.js';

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

function readEvent(message) {
  const event = JSON.parse(message.content.toString('utf8'));
  const data = event?.data;
  const identifiers = [
    event?.eventId,
    event?.workspaceId,
    data?.feedbackId,
    data?.jobId,
  ];

  if (
    event?.type !== PROCESSING_EVENT_TYPE ||
    event.schemaVersion !== 1 ||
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
    throw new Error('Invalid feedback processing event');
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
    throw new Error('Processing feedback was not found');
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
    throw new Error('Event does not match the processing job');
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
    throw new Error('Event does not match a scheduled processing job');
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
  const event = readEvent(message);
  const client = await pool.connect();
  let outcome;

  try {
    await client.query('BEGIN');
    outcome = await saveResult(client, event);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  channel.ack(message);
  await channel.checkQueue(queue);
  console.log(`Acknowledged ${event.eventId} (${outcome})`);
}

async function run() {
  const watch = process.argv.includes('--watch');
  let stopping = false;
  const stop = () => {
    stopping = true;
  };

  const connection = await amqp.connect(RABBITMQ_URL, { timeout: 5000 });
  connection.on('error', () => console.error('RabbitMQ connection error'));

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const channel = await connection.createChannel();
    channel.on('error', () => console.error('RabbitMQ channel error'));

    if (watch) console.log('Watching for feedback processing messages.');

    do {
      const message = await channel.get(queue, { noAck: false });

      if (message) {
        await processDelivery(channel, message);
      } else if (watch && !stopping) {
        await sleep(1000);
      } else if (!watch) {
        console.log('No feedback processing messages ready.');
      }
    } while (watch && !stopping);
  } finally {
    try {
      await connection.close();
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
