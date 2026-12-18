import { randomUUID } from 'node:crypto';
import { getRetryDelayMs } from '../dist/processing/retry-policy.js';

export async function transaction(pool, operation) {
  const client = await pool.connect();
  let broken = false;

  try {
    await client.query('BEGIN');

    const result = await operation(client);

    await client.query('COMMIT');

    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }

    throw error;
  } finally {
    client.release(broken);
  }
}

export async function receipt(client, eventId, jobId) {
  await client.query(
    `INSERT INTO feedback_processing_receipts
       (event_id, job_id)
     VALUES ($1, $2)`,
    [eventId, jobId],
  );
}

export async function scheduleFailure(
  client,
  event,
  token,
  interrupted = false,
) {
  const { eventId, workspaceId, correlationId, data } = event;

  const { jobId, attempt, feedbackId, contentRevision, processorVersion } =
    data;

  const delay = getRetryDelayMs(attempt);
  const terminal = delay === null;
  const status = terminal ? 'failed' : 'retrying';
  const failureId = terminal ? randomUUID() : null;

  const errorCode = interrupted
    ? 'PROCESSING_INTERRUPTED'
    : 'PROCESSING_TEMPORARILY_UNAVAILABLE';

  const updated = await client.query(
    `UPDATE feedback_processing_jobs
     SET status = $2,
         attempt = $3,
         lease_token = NULL,
         lease_event_id = NULL,
         lease_expires_at = NULL
     WHERE id = $1
       AND status = 'processing'
       AND lease_token = $4
       AND lease_event_id = $5
       AND attempt = $6
       AND CASE
         WHEN $7::boolean
           THEN lease_expires_at <= clock_timestamp()
         ELSE lease_expires_at > clock_timestamp()
       END`,
    [
      jobId,
      status,
      terminal ? attempt : attempt + 1,
      token,
      eventId,
      attempt,
      interrupted,
    ],
  );

  if (updated.rowCount !== 1) {
    throw new Error('Processing lease lost');
  }

  const {
    rows: [record],
  } = await client.query(
    `INSERT INTO feedback_processing_attempts
       (event_id, job_id, attempt, error_code, retry_at, failure_id)
     VALUES (
       $1, $2, $3, $4,
       clock_timestamp() + $5::integer * interval '1 millisecond',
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
          processorVersion,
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

export async function recoverExpiredProcessing(pool) {
  return transaction(pool, async (client) => {
    const {
      rows: [job],
    } = await client.query(
      `SELECT
         j.id,
         j.workspace_id,
         j.feedback_id,
         j.content_revision,
         j.processor_version,
         j.attempt,
         j.lease_token,
         j.lease_event_id,
         o.envelope
       FROM feedback_processing_jobs j
       JOIN processing_outbox o
         ON o.job_id = j.id
        AND o.event_id = j.lease_event_id
       WHERE j.status = 'processing'
         AND j.lease_expires_at <= now()
       ORDER BY j.lease_expires_at, j.id
       LIMIT 1
       FOR UPDATE OF j SKIP LOCKED`,
    );

    if (!job) {
      return null;
    }

    const event = job.envelope;
    const data = event?.data;

    if (
      event?.eventId !== job.lease_event_id ||
      event.workspaceId !== job.workspace_id ||
      event.type !== 'feedback.processing.requested' ||
      event.schemaVersion !== 1 ||
      data?.jobId !== job.id ||
      data.feedbackId !== job.feedback_id ||
      data.contentRevision !== job.content_revision ||
      data.attempt !== job.attempt ||
      data.processorVersion !== job.processor_version
    ) {
      throw new Error(`Inconsistent lease event for ${job.id}`);
    }

    const status = await scheduleFailure(client, event, job.lease_token, true);

    await receipt(client, event.eventId, job.id);

    return {
      jobId: job.id,
      attempt: job.attempt,
      status,
    };
  });
}
