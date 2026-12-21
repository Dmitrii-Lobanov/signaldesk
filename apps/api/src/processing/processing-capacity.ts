import { ServiceUnavailableException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

const DEFAULT_MAX_OUTSTANDING_JOBS = 10_000;

export function getProcessingCapacity(): number {
  const configured = process.env.PROCESSING_MAX_OUTSTANDING_JOBS;

  if (configured === undefined) {
    return DEFAULT_MAX_OUTSTANDING_JOBS;
  }

  const value = Number(configured);

  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      'PROCESSING_MAX_OUTSTANDING_JOBS must be a positive integer',
    );
  }

  return value;
}

export async function assertProcessingCapacity(
  manager: EntityManager,
  workspaceId: string,
): Promise<void> {
  const limit = getProcessingCapacity();

  // Serialize capacity admission for this workspace.
  // The lock is automatically released with the transaction.
  await manager.query(
    `SELECT pg_advisory_xact_lock(
       hashtextextended($1::text, 0)
     )`,
    [`signaldesk-processing-capacity:${workspaceId}`],
  );

  const rows = (await manager.query(
    `SELECT COUNT(*)::integer AS outstanding
     FROM feedback_processing_jobs j
     WHERE j.workspace_id = $1
       AND (
         j.status IN ('pending', 'processing', 'retrying')
         OR EXISTS (
           SELECT 1
           FROM processing_outbox o
           WHERE o.job_id = j.id
             AND o.published_at IS NULL
         )
       )`,
    [workspaceId],
  )) as Array<{ outstanding: number }>;

  if (rows[0].outstanding >= limit) {
    throw new ServiceUnavailableException(
      'Feedback processing capacity is temporarily exhausted. Please try again later.',
    );
  }
}
