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
    data.attempt > 5
  ) {
    throw new Error('Invalid feedback processing event');
  }

  return event;
}

async function saveResult(client, event) {
  const { eventId, workspaceId, data } = event;
  const { feedbackId, jobId, contentRevision, attempt, processorVersion } =
    data;

  // Lock feedback first, in the same order as the editor's transaction.
  const {
    rows: [feedback],
  } = await client.query(
    `SELECT content, content_revision
     FROM feedback
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [workspaceId, feedbackId],
  );
  if (!feedback) throw new Error('Processing feedback was not found');

  const {
    rows: [job],
  } = await client.query(
    `SELECT j.status
     FROM feedback_processing_jobs j
     WHERE j.id = $1 AND j.workspace_id = $2 AND j.feedback_id = $3
       AND j.content_revision = $4 AND j.attempt = $5
       AND j.processor_version = $6
     FOR UPDATE`,
    [
      jobId,
      workspaceId,
      feedbackId,
      contentRevision,
      attempt,
      processorVersion,
    ],
  );
  if (!job) throw new Error('Event does not match the processing job');

  const receipt = await client.query(
    `SELECT 1 FROM feedback_processing_receipts
     WHERE event_id = $1 AND job_id = $2`,
    [eventId, jobId],
  );
  if (receipt.rowCount === 1) return 'duplicate';

  const scheduled = await client.query(
    `SELECT 1 FROM processing_outbox
     WHERE event_id = $1 AND job_id = $2 AND envelope = $3::jsonb`,
    [eventId, jobId, JSON.stringify(event)],
  );
  if (scheduled.rowCount !== 1 || job.status !== 'pending') {
    throw new Error('Event does not match a pending outbox job');
  }

  const isCurrent = feedback.content_revision === contentRevision;
  const status = isCurrent ? 'completed' : 'superseded';
  const result = isCurrent
    ? JSON.stringify(normalizeFeedback(feedback.content))
    : null;

  await client.query(
    `UPDATE feedback_processing_jobs SET status = $2, result = $3::jsonb
     WHERE id = $1`,
    [jobId, status, result],
  );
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
