import { createHash, randomUUID } from 'node:crypto';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class InvalidProcessingMessage extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export async function quarantineMessage(client, queue, message, errorCode) {
  const messageId = message.properties.messageId;

  const transportMessageId =
    typeof messageId === 'string' && uuid.test(messageId) ? messageId : null;

  const digest = createHash('sha256').update(message.content).digest('hex');

  const result = await client.query(
    `INSERT INTO malformed_processing_messages (
       source_queue,
       transport_message_id,
       payload_digest,
       payload_bytes,
       error_code
     )
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (
       source_queue,
       transport_message_id,
       payload_digest
     )
     DO NOTHING
     RETURNING failure_id, received_at`,
    [queue, transportMessageId, digest, message.content.length, errorCode],
  );

  if (result.rowCount === 0) {
    return 'duplicate-quarantine';
  }

  const record = result.rows[0];

  if (queue === 'signaldesk.feedback.processing.dlq.v1') {
    await client.query(
      `UPDATE malformed_processing_messages
     SET recorded_at = now()
     WHERE failure_id = $1`,
      [record.failure_id],
    );

    return 'quarantined-dlq';
  }

  const eventId = randomUUID();

  const envelope = {
    eventId,
    type: 'feedback.processing.malformed',
    schemaVersion: 1,
    occurredAt: record.received_at.toISOString(),
    data: {
      failureId: record.failure_id,
      errorCode,
      sourceQueue: queue,
    },
  };

  await client.query(
    `INSERT INTO processing_outbox (
       event_id,
       malformed_failure_id,
       exchange_name,
       routing_key,
       envelope
     )
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      eventId,
      record.failure_id,
      'signaldesk.failures',
      'feedback.processing.failed.v1',
      JSON.stringify(envelope),
    ],
  );

  return 'quarantined';
}
