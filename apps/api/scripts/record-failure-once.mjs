import { runRabbitMQ } from './rabbitmq-runner.mjs';
import pg from 'pg';
import {
  InvalidProcessingMessage,
  quarantineMessage,
} from './quarantine-message.mjs';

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

pool.on('error', () => {
  console.error('[failure-recorder] Idle PostgreSQL connection error.');
});

function readFailure(message) {
  let event;

  try {
    event = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(message.content),
    );
  } catch {
    throw new InvalidProcessingMessage('INVALID_JSON');
  }

  const data = event?.data;

  if (event?.type === 'feedback.processing.malformed') {
    if (
      event.schemaVersion !== 1 ||
      typeof event.eventId !== 'string' ||
      !uuid.test(event.eventId) ||
      event.eventId !== message.properties.messageId ||
      typeof data?.failureId !== 'string' ||
      !uuid.test(data.failureId) ||
      typeof data.errorCode !== 'string' ||
      data.sourceQueue !== 'signaldesk.feedback.processing.v1'
    ) {
      throw new InvalidProcessingMessage('INVALID_EVENT');
    }

    return event;
  }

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
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  return event;
}

async function reconcileMalformedFailure(client, event) {
  const { eventId, data } = event;

  const result = await client.query(
    `SELECT m.failure_id, m.recorded_at
     FROM malformed_processing_messages m
     JOIN processing_outbox o
       ON o.malformed_failure_id = m.failure_id
     WHERE m.failure_id = $1
       AND m.error_code = $2
       AND m.source_queue = $3
       AND o.event_id = $4
       AND o.exchange_name = 'signaldesk.failures'
       AND o.routing_key = 'feedback.processing.failed.v1'
       AND o.envelope = $5::jsonb
     FOR UPDATE OF m`,
    [
      data.failureId,
      data.errorCode,
      data.sourceQueue,
      eventId,
      JSON.stringify(event),
    ],
  );

  if (result.rowCount !== 1) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  if (result.rows[0].recorded_at !== null) {
    return 'duplicate';
  }

  await client.query(
    `UPDATE malformed_processing_messages
     SET recorded_at = now()
     WHERE failure_id = $1`,
    [data.failureId],
  );

  return 'malformed-recorded';
}

async function saveFailure(client, event) {
  if (event.type === 'feedback.processing.malformed') {
    return reconcileMalformedFailure(client, event);
  }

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
      throw new InvalidProcessingMessage('INVALID_EVENT');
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
    throw new InvalidProcessingMessage('INVALID_EVENT');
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
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  return 'duplicate';
}

async function recordDelivery(channel, message) {
  const client = await pool.connect();

  let outcome;
  let event;

  try {
    await client.query('BEGIN');

    try {
      event = readFailure(message);
      outcome = await saveFailure(client, event);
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

  channel.ack(message);
  await channel.checkQueue(queue);

  if (outcome.includes('quarantine')) {
    console.log(`Acknowledged invalid DLQ message (${outcome})`);
  } else {
    console.log(`Acknowledged failure ${event.data.failureId} (${outcome})`);
  }
}

try {
  await runRabbitMQ({
    name: 'failure-recorder',
    url: RABBITMQ_URL,

    async execute(channel) {
      const message = await channel.get(queue, {
        noAck: false,
      });

      if (!message) {
        if (!process.argv.includes('--watch')) {
          console.log('No dead-letter messages ready.');
        }

        return false;
      }

      await recordDelivery(channel, message);

      return true;
    },
  });
} catch {
  console.error('[failure-recorder] Execution failed.');
  process.exitCode = 1;
} finally {
  await pool.end();
}
