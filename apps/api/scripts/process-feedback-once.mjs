import { randomUUID } from 'node:crypto';
import { MAX_PROCESSING_ATTEMPTS } from '../dist/processing/retry-policy.js';
import { transaction, receipt, scheduleFailure } from './processing-leases.mjs';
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

async function claimProcessingJob(client, event) {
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
    `SELECT status, attempt, lease_event_id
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

  const existingReceipt = await client.query(
    `SELECT 1
     FROM feedback_processing_receipts
     WHERE event_id = $1 AND job_id = $2`,
    [eventId, jobId],
  );

  if (existingReceipt.rowCount === 1) {
    return { outcome: 'duplicate' };
  }

  const scheduled = await client.query(
    `SELECT 1 FROM processing_outbox
     WHERE event_id = $1 AND job_id = $2
       AND envelope = $3::jsonb
       AND available_at <= clock_timestamp()`,
    [eventId, jobId, JSON.stringify(event)],
  );

  if (scheduled.rowCount !== 1 || job.attempt !== attempt) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  if (job.status === 'processing' && job.lease_event_id === eventId) {
    return { outcome: 'already_claimed' };
  }

  if (!['pending', 'retrying'].includes(job.status)) {
    throw new InvalidProcessingMessage('INVALID_EVENT');
  }

  const token = randomUUID();

  await client.query(
    `UPDATE feedback_processing_jobs
     SET status = 'processing',
         lease_token = $2,
         lease_event_id = $3,
         lease_expires_at =
           clock_timestamp() + interval '30 seconds'
     WHERE id = $1`,
    [jobId, token, eventId],
  );

  return {
    token,
    feedback,
  };
}

async function completeProcessingJob(client, event, claim, result, status) {
  const { jobId, feedbackId, contentRevision, attempt } = event.data;

  const {
    rows: [current],
  } = await client.query(
    `SELECT content_revision
     FROM feedback
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [event.workspaceId, feedbackId],
  );

  if (!current) {
    throw new Error('Feedback missing');
  }

  if (current.content_revision !== contentRevision) {
    status = 'superseded';
    result = null;
  }

  if (status === 'retryable_failure') {
    status = await scheduleFailure(client, event, claim.token);
  } else {
    const updated = await client.query(
      `UPDATE feedback_processing_jobs
       SET status = $2,
           result = $3::jsonb,
           lease_token = NULL,
           lease_event_id = NULL,
           lease_expires_at = NULL
       WHERE id = $1
         AND status = 'processing'
         AND lease_token = $4
         AND lease_event_id = $5
         AND attempt = $6
         AND lease_expires_at > clock_timestamp()`,
      [jobId, status, result, claim.token, event.eventId, attempt],
    );

    if (updated.rowCount !== 1) {
      throw new Error('Processing lease lost');
    }
  }

  await receipt(client, event.eventId, jobId);

  return status;
}

async function processDelivery(channel, message) {
  let event;
  let claim;
  let outcome;

  try {
    event = readEvent(message);

    claim = await transaction(pool, (client) =>
      claimProcessingJob(client, event),
    );

    outcome = claim.outcome;
  } catch (error) {
    if (!(error instanceof InvalidProcessingMessage)) {
      throw error;
    }

    outcome = await transaction(pool, (client) =>
      quarantineMessage(client, queue, message, error.code),
    );
  }

  if (claim?.token) {
    console.log(
      `[worker] Claimed job ${event.data.jobId}, ` +
        `attempt ${event.data.attempt}`,
    );

    let status = 'superseded';
    let result = null;

    if (claim.feedback.content_revision === event.data.contentRevision) {
      try {
        result = JSON.stringify(normalizeFeedback(claim.feedback.content));

        status = 'completed';
      } catch (error) {
        if (!(error instanceof RetryableProcessingError)) {
          throw error;
        }

        status = 'retryable_failure';
      }
    }

    outcome = await transaction(pool, (client) =>
      completeProcessingJob(client, event, claim, result, status),
    );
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
