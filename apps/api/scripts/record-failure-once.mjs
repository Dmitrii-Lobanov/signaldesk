import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import pg from 'pg';

const queue = 'signaldesk.feedback.processing.dlq.v1';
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

function readFailure(message) {
  let event;

  try {
    event = JSON.parse(message.content.toString('utf8'));
  } catch {
    throw new Error('Invalid failure message JSON');
  }

  const data = event?.data;

  const identifiers = [
    event?.eventId,
    event?.workspaceId,
    data?.failureId,
    data?.originalEventId,
    data?.feedbackId,
    data?.jobId,
  ];

  if (
    event?.type !== 'feedback.processing.failed' ||
    event.schemaVersion !== 1 ||
    event.eventId !== message.properties.messageId ||
    identifiers.some((id) => typeof id !== 'string' || !uuid.test(id)) ||
    event.causationId !== data.originalEventId ||
    typeof event.correlationId !== 'string' ||
    event.correlationId.length === 0 ||
    !Number.isInteger(data.contentRevision) ||
    data.contentRevision < 1 ||
    !Number.isInteger(data.attempt) ||
    data.attempt < 1 ||
    typeof data.errorCode !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,99}$/.test(data.errorCode) ||
    typeof data.failedAt !== 'string' ||
    !Number.isFinite(Date.parse(data.failedAt))
  ) {
    throw new Error('Invalid feedback failure event');
  }

  return event;
}

async function saveFailure(client, event) {
  const { eventId, workspaceId, data } = event;

  const existing = await client.query(
    `SELECT event_id, job_id
     FROM feedback_processing_quarantine
     WHERE failure_id = $1`,
    [data.failureId],
  );

  if (existing.rowCount === 1) {
    const record = existing.rows[0];

    if (record.event_id !== eventId || record.job_id !== data.jobId) {
      throw new Error('Conflicting failure identity');
    }

    return 'duplicate';
  }

  const failure = await client.query(
    `SELECT a.failure_id
     FROM feedback_processing_attempts a
     JOIN feedback_processing_jobs j ON j.id = a.job_id
     JOIN processing_outbox o ON o.job_id = j.id
     WHERE a.failure_id = $1
       AND a.event_id = $2
       AND j.id = $3
       AND j.workspace_id = $4
       AND j.feedback_id = $5
       AND j.content_revision = $6
       AND j.processor_version = $7
       AND j.status = 'failed'
       AND a.attempt = $8
       AND a.error_code = $9
       AND a.retry_at IS NULL
       AND o.event_id = $10
       AND o.exchange_name = 'signaldesk.failures'
       AND o.routing_key = 'feedback.processing.failed.v1'
       AND o.envelope = $11::jsonb
     FOR SHARE OF a, j`,
    [
      data.failureId,
      data.originalEventId,
      data.jobId,
      workspaceId,
      data.feedbackId,
      data.contentRevision,
      data.processorVersion,
      data.attempt,
      data.errorCode,
      eventId,
      JSON.stringify(event),
    ],
  );

  if (failure.rowCount !== 1) {
    throw new Error('Failure does not match a terminal processing attempt');
  }

  const inserted = await client.query(
    `INSERT INTO feedback_processing_quarantine
       (failure_id, event_id, job_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (failure_id) DO NOTHING
     RETURNING failure_id`,
    [data.failureId, eventId, data.jobId],
  );

  if (inserted.rowCount === 1) return 'recorded';

  const duplicate = await client.query(
    `SELECT 1 FROM feedback_processing_quarantine
     WHERE failure_id = $1 AND event_id = $2 AND job_id = $3`,
    [data.failureId, eventId, data.jobId],
  );

  if (duplicate.rowCount !== 1) {
    throw new Error('Conflicting failure identity');
  }

  return 'duplicate';
}

async function recordDelivery(channel, message) {
  const event = readFailure(message);
  const client = await pool.connect();

  let outcome;

  try {
    await client.query('BEGIN');

    outcome = await saveFailure(client, event);

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  channel.ack(message);
  await channel.checkQueue(queue);

  console.log(`Acknowledged failure ${event.data.failureId} (${outcome})`);
}

async function run() {
  const watch = process.argv.includes('--watch');
  let stopping = false;

  const stop = () => {
    stopping = true;
  };

  const connection = await amqp.connect(RABBITMQ_URL, {
    timeout: 5000,
  });

  connection.on('error', () => {
    console.error('RabbitMQ connection error');
  });

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const channel = await connection.createChannel();

    channel.on('error', () => {
      console.error('RabbitMQ channel error');
    });

    if (watch) {
      console.log('Watching for dead-letter messages.');
    }

    do {
      const message = await channel.get(queue, { noAck: false });

      if (message) {
        await recordDelivery(channel, message);
      } else if (watch && !stopping) {
        await sleep(1000);
      } else if (!watch) {
        console.log('No dead-letter messages ready.');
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
} catch {
  console.error('Failure recorder stopped before completing delivery.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
