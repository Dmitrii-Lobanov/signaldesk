import { parseArgs } from 'node:util';
import database from '../dist/data-source.js';
import { backfillFeedbackProcessing } from '../dist/processing/backfill-feedback-processing.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const { values } = parseArgs({
  options: {
    'workspace-id': {
      type: 'string',
    },
    'batch-size': {
      type: 'string',
      default: '50',
    },
    apply: {
      type: 'boolean',
      default: false,
    },
    help: {
      type: 'boolean',
      default: false,
    },
  },
  strict: true,
  allowPositionals: false,
});

if (values.help) {
  console.log(`
Feedback processing backfill

Usage:
  node apps/api/scripts/backfill-feedback-processing.mjs \\
    --workspace-id <uuid> \\
    [--batch-size 50] \\
    [--apply]

Options:
  --workspace-id   Required workspace UUID
  --batch-size     Number of records per batch, 1-500
  --apply          Schedule actual processing jobs

The default mode is a dry run.
Each invocation processes one bounded batch.
`);

  process.exit(0);
}

const workspaceId = values['workspace-id'];
const batchSize = Number(values['batch-size']);

if (!workspaceId || !uuid.test(workspaceId)) {
  throw new Error('A valid --workspace-id is required');
}

if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
  throw new Error('--batch-size must be an integer between 1 and 500');
}

try {
  await database.initialize();

  const result = await backfillFeedbackProcessing(database, {
    workspaceId,
    batchSize,
    dryRun: !values.apply,
  });

  console.log(JSON.stringify(result, null, 2));

  if (result.dryRun) {
    console.log('[backfill] Dry run complete. No jobs were created.');
  } else {
    console.log(`[backfill] Scheduled ${result.scheduled} processing jobs.`);
  }
} catch (error) {
  console.error(
    '[backfill] Failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );

  process.exitCode = 1;
} finally {
  if (database.isInitialized) {
    await database.destroy();
  }
}
