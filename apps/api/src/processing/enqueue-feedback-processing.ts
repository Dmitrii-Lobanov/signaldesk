import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import {
  PROCESSING_EVENT_TYPE,
  PROCESSOR_VERSION,
  type FeedbackProcessingRequested,
} from './processing-event.js';

export async function enqueueFeedbackProcessing(
  manager: EntityManager,
  workspaceId: string,
  feedbackId: string,
  contentRevision: number,
): Promise<void> {
  const jobId = randomUUID();
  const event: FeedbackProcessingRequested = {
    eventId: randomUUID(),
    type: PROCESSING_EVENT_TYPE,
    schemaVersion: 1,
    occurredAt: new Date().toISOString(),
    workspaceId,
    correlationId: randomUUID(),
    causationId: null,
    data: {
      feedbackId,
      contentRevision,
      jobId,
      attempt: 1,
      processorVersion: PROCESSOR_VERSION,
    },
  };

  await manager.query(
    `INSERT INTO feedback_processing_jobs
       (id, workspace_id, feedback_id, content_revision, processor_version)
     VALUES ($1, $2, $3, $4, $5)`,
    [jobId, workspaceId, feedbackId, contentRevision, PROCESSOR_VERSION],
  );

  await manager.query(
    `INSERT INTO processing_outbox
       (event_id, job_id, exchange_name, routing_key, envelope)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      event.eventId,
      jobId,
      'signaldesk.processing',
      'feedback.processing.requested.v1',
      JSON.stringify(event),
    ],
  );
}
