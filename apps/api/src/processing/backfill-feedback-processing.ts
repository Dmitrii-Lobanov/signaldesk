import type { DataSource } from 'typeorm';
import { enqueueFeedbackProcessing } from './enqueue-feedback-processing.js';
import { PROCESSOR_VERSION } from './processing-event.js';

export interface BackfillFeedbackOptions {
  workspaceId: string;
  batchSize?: number;
  dryRun?: boolean;
}

export interface BackfillFeedbackResult {
  workspaceId: string;
  processorVersion: string;
  dryRun: boolean;
  selected: number;
  scheduled: number;
  skipped: number;
}

interface FeedbackCandidate {
  id: string;
  content_revision: number;
}

const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 500;

function validateBatchSize(batchSize: number): void {
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_BATCH_SIZE
  ) {
    throw new Error(
      `Batch size must be an integer between 1 and ${MAX_BATCH_SIZE}`,
    );
  }
}

export async function backfillFeedbackProcessing(
  database: DataSource,
  options: BackfillFeedbackOptions,
): Promise<BackfillFeedbackResult> {
  const {
    workspaceId,
    batchSize = DEFAULT_BATCH_SIZE,
    dryRun = true,
  } = options;

  validateBatchSize(batchSize);

  return database.transaction('READ COMMITTED', async (manager) => {
    const workspaces = (await manager.query(
      `SELECT id
       FROM workspaces
       WHERE id = $1`,
      [workspaceId],
    )) as Array<{ id: string }>;

    if (workspaces.length === 0) {
      throw new Error('Workspace not found');
    }

    const lockClause = dryRun ? '' : 'FOR UPDATE OF f SKIP LOCKED';

    const candidates = (await manager.query(
      `SELECT
         f.id,
         f.content_revision
       FROM feedback f
       WHERE f.workspace_id = $1
         AND NOT EXISTS (
           SELECT 1
           FROM feedback_processing_jobs j
           WHERE j.workspace_id = f.workspace_id
             AND j.feedback_id = f.id
             AND j.content_revision = f.content_revision
             AND j.processor_version = $2
         )
       ORDER BY f.id
       LIMIT $3
       ${lockClause}`,
      [workspaceId, PROCESSOR_VERSION, batchSize],
    )) as FeedbackCandidate[];

    const result: BackfillFeedbackResult = {
      workspaceId,
      processorVersion: PROCESSOR_VERSION,
      dryRun,
      selected: candidates.length,
      scheduled: 0,
      skipped: 0,
    };

    if (dryRun || candidates.length === 0) {
      return result;
    }

    for (const candidate of candidates) {
      const existing = (await manager.query(
        `SELECT 1
         FROM feedback_processing_jobs
         WHERE workspace_id = $1
           AND feedback_id = $2
           AND content_revision = $3
           AND processor_version = $4
         LIMIT 1`,
        [
          workspaceId,
          candidate.id,
          candidate.content_revision,
          PROCESSOR_VERSION,
        ],
      )) as Array<{ '?column?': number }>;

      if (existing.length > 0) {
        result.skipped += 1;
        continue;
      }

      await enqueueFeedbackProcessing(
        manager,
        workspaceId,
        candidate.id,
        candidate.content_revision,
      );

      result.scheduled += 1;
    }

    return result;
  });
}
