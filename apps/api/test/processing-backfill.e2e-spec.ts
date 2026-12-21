import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { useFeedbackFixture } from './support/feedback-fixture.js';
import { normalizeFeedback } from '../src/processing/normalize-feedback.js';
import { PROCESSOR_VERSION } from '../src/processing/processing-event.js';
import { backfillFeedbackProcessing } from '../src/processing/backfill-feedback-processing.js';

describe('Processing duplicates and backfill (e2e)', () => {
  let app: INestApplication;
  let database: DataSource;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let feedbackUrl: string;
  let editorCookie: string;
  let viewerCookie: string;

  useFeedbackFixture((fixture) => {
    ({
      app,
      database,
      workspaceId,
      otherWorkspaceId,
      feedbackUrl,
      editorCookie,
      viewerCookie,
    } = fixture);
  }, 'test');

  async function insertFeedback(
    content: string,
    targetWorkspace = workspaceId,
  ): Promise<string> {
    const id = randomUUID();

    await database.query(
      `INSERT INTO feedback (
         id,
         workspace_id,
         content,
         source,
         content_revision
       )
       VALUES ($1, $2, $3, 'manual', 1)`,
      [id, targetWorkspace, content],
    );

    return id;
  }

  async function insertCompletedJob(
    feedbackId: string,
    content: string,
    targetWorkspace = workspaceId,
    processorVersion = PROCESSOR_VERSION as string,
    revision = 1,
  ): Promise<void> {
    const result = {
      ...normalizeFeedback(content),
      processorVersion,
    };

    await database.query(
      `INSERT INTO feedback_processing_jobs (
         id,
         workspace_id,
         feedback_id,
         content_revision,
         processor_version,
         status,
         result
       )
       VALUES ($1, $2, $3, $4, $5, 'completed', $6::jsonb)`,
      [
        randomUUID(),
        targetWorkspace,
        feedbackId,
        revision,
        processorVersion,
        JSON.stringify(result),
      ],
    );
  }

  async function getStatus(feedbackId: string) {
    return request(app.getHttpServer())
      .get(`${feedbackUrl}/${feedbackId}/processing`)
      .set('Cookie', viewerCookie)
      .expect(200);
  }

  async function processingCounts(feedbackId: string) {
    const rows = (await database.query(
      `SELECT
         COUNT(DISTINCT j.id)::integer AS jobs,
         COUNT(DISTINCT o.event_id)::integer AS events
       FROM feedback_processing_jobs j
       LEFT JOIN processing_outbox o ON o.job_id = j.id
       WHERE j.workspace_id = $1
         AND j.feedback_id = $2
         AND j.processor_version = $3`,
      [workspaceId, feedbackId, PROCESSOR_VERSION],
    )) as Array<{ jobs: number; events: number }>;

    return rows[0];
  }

  it('A16 finds exact normalized duplicates within one workspace', async () => {
    const original = 'Export reports to CSV';
    const equivalent = 'Export   reports   to CSV';

    const first = await insertFeedback(original);
    const second = await insertFeedback(equivalent);

    await insertCompletedJob(first, original);
    await insertCompletedJob(second, equivalent);

    expect((await getStatus(first)).body).toMatchObject({
      status: 'completed',
      duplicateCandidateCount: 1,
    });

    expect((await getStatus(second)).body).toMatchObject({
      status: 'completed',
      duplicateCandidateCount: 1,
    });

    const rows = await database.query(
      `SELECT content
       FROM feedback
       WHERE workspace_id = $1
         AND id IN ($2, $3)`,
      [workspaceId, first, second],
    );

    expect(rows).toEqual(
      expect.arrayContaining([{ content: original }, { content: equivalent }]),
    );
  });

  it('A16 excludes case changes, punctuation and other workspaces', async () => {
    const original = 'Export reports to CSV';

    const first = await insertFeedback(original);
    const differentCase = await insertFeedback('export reports to CSV');
    const punctuation = await insertFeedback('Export reports to CSV.');
    const external = await insertFeedback(original, otherWorkspaceId);

    await insertCompletedJob(first, original);
    await insertCompletedJob(differentCase, 'export reports to CSV');
    await insertCompletedJob(punctuation, 'Export reports to CSV.');
    await insertCompletedJob(external, original, otherWorkspaceId);

    expect((await getStatus(first)).body).toMatchObject({
      status: 'completed',
      duplicateCandidateCount: 0,
    });
  });

  it('A16 excludes obsolete revisions and processor versions', async () => {
    const content = 'Duplicate revision verification';

    const first = await insertFeedback(content);
    const second = await insertFeedback(content);
    const third = await insertFeedback(content);

    await insertCompletedJob(first, content);
    await insertCompletedJob(second, content);

    await insertCompletedJob(
      third,
      content,
      workspaceId,
      'feedback-normalization-v0',
    );

    expect((await getStatus(first)).body).toMatchObject({
      duplicateCandidateCount: 1,
    });

    await request(app.getHttpServer())
      .patch(`${feedbackUrl}/${second}`)
      .set('Cookie', editorCookie)
      .send({
        content: 'Updated and different feedback',
        expectedVersion: 1,
      })
      .expect(200);

    expect((await getStatus(first)).body).toMatchObject({
      duplicateCandidateCount: 0,
    });

    expect((await getStatus(second)).body).toMatchObject({
      contentRevision: 2,
      status: 'pending',
      duplicateCandidateCount: null,
    });
  });

  it('A16 confirms normalized text after fingerprint lookup', async () => {
    const first = await insertFeedback('Original text');
    const second = await insertFeedback('Different text');

    await insertCompletedJob(first, 'Original text');
    await insertCompletedJob(second, 'Different text');

    await database.query(
      `UPDATE feedback_processing_jobs
       SET result = jsonb_set(
         result,
         '{fingerprint}',
         to_jsonb($1::text)
       )
       WHERE workspace_id = $2
         AND feedback_id = $3`,
      [normalizeFeedback('Original text').fingerprint, workspaceId, second],
    );

    expect((await getStatus(first)).body).toMatchObject({
      duplicateCandidateCount: 0,
    });
  });

  it('A17 dry run creates no jobs or outbox events', async () => {
    const feedbackId = await insertFeedback('Legacy feedback');

    const result = await backfillFeedbackProcessing(database, {
      workspaceId,
    });

    expect(result.dryRun).toBe(true);
    expect(result.selected).toBeGreaterThanOrEqual(1);
    expect(result.scheduled).toBe(0);

    expect(await processingCounts(feedbackId)).toEqual({
      jobs: 0,
      events: 0,
    });
  });

  it('A17 schedules legacy feedback exactly once across repeated runs', async () => {
    const feedbackId = await insertFeedback('Legacy feedback');

    const first = await backfillFeedbackProcessing(database, {
      workspaceId,
      dryRun: false,
    });

    expect(first.scheduled).toBeGreaterThanOrEqual(1);

    const second = await backfillFeedbackProcessing(database, {
      workspaceId,
      dryRun: false,
    });

    expect(second.scheduled).toBe(0);

    expect(await processingCounts(feedbackId)).toEqual({
      jobs: 1,
      events: 1,
    });

    expect((await getStatus(feedbackId)).body).toMatchObject({
      contentRevision: 1,
      status: 'pending',
      attempt: 1,
      duplicateCandidateCount: null,
    });
  });

  it('A17 preserves workspace isolation', async () => {
    const local = await insertFeedback('Local feedback');
    const external = await insertFeedback(
      'External feedback',
      otherWorkspaceId,
    );

    await backfillFeedbackProcessing(database, {
      workspaceId,
      dryRun: false,
    });

    expect(await processingCounts(local)).toEqual({
      jobs: 1,
      events: 1,
    });

    const rows = await database.query(
      `SELECT id
       FROM feedback_processing_jobs
       WHERE workspace_id = $1
         AND feedback_id = $2`,
      [otherWorkspaceId, external],
    );

    expect(rows).toHaveLength(0);
  });

  it('A17 skips completed and failed jobs', async () => {
    const completed = await insertFeedback('Already completed');
    const failed = await insertFeedback('Already failed');

    await insertCompletedJob(completed, 'Already completed');

    await database.query(
      `INSERT INTO feedback_processing_jobs (
         id,
         workspace_id,
         feedback_id,
         content_revision,
         processor_version,
         status,
         attempt
       )
       VALUES ($1, $2, $3, 1, $4, 'failed', 5)`,
      [randomUUID(), workspaceId, failed, PROCESSOR_VERSION],
    );

    await backfillFeedbackProcessing(database, {
      workspaceId,
      dryRun: false,
    });

    expect(await processingCounts(completed)).toEqual({
      jobs: 1,
      events: 0,
    });

    expect(await processingCounts(failed)).toEqual({
      jobs: 1,
      events: 0,
    });
  });

  it('A17 permits concurrent backfills without competing jobs', async () => {
    const feedbackId = await insertFeedback('Concurrent backfill');

    await Promise.all([
      backfillFeedbackProcessing(database, {
        workspaceId,
        dryRun: false,
      }),
      backfillFeedbackProcessing(database, {
        workspaceId,
        dryRun: false,
      }),
    ]);

    expect(await processingCounts(feedbackId)).toEqual({
      jobs: 1,
      events: 1,
    });
  });

  it('A17 skips locked feedback and preserves the edited revision', async () => {
    const feedbackId = await insertFeedback('Before editing');

    const runner = database.createQueryRunner();

    await runner.connect();
    await runner.startTransaction();

    try {
      await runner.query(
        `SELECT id
         FROM feedback
         WHERE workspace_id = $1 AND id = $2
         FOR UPDATE`,
        [workspaceId, feedbackId],
      );

      await backfillFeedbackProcessing(database, {
        workspaceId,
        dryRun: false,
      });

      expect(await processingCounts(feedbackId)).toEqual({
        jobs: 0,
        events: 0,
      });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }

    await request(app.getHttpServer())
      .patch(`${feedbackUrl}/${feedbackId}`)
      .set('Cookie', editorCookie)
      .send({
        content: 'After editing',
        expectedVersion: 1,
      })
      .expect(200);

    await backfillFeedbackProcessing(database, {
      workspaceId,
      dryRun: false,
    });

    expect(await processingCounts(feedbackId)).toEqual({
      jobs: 1,
      events: 1,
    });

    expect((await getStatus(feedbackId)).body).toMatchObject({
      contentRevision: 2,
      status: 'pending',
    });
  });

  it('A17 respects the configured batch size', async () => {
    await insertFeedback('Batch one');
    await insertFeedback('Batch two');
    await insertFeedback('Batch three');

    const result = await backfillFeedbackProcessing(database, {
      workspaceId,
      batchSize: 2,
      dryRun: false,
    });

    expect(result.selected).toBe(2);
    expect(result.scheduled).toBe(2);
  });

  it('A17 rejects invalid batch sizes', async () => {
    await expect(
      backfillFeedbackProcessing(database, {
        workspaceId,
        batchSize: 0,
        dryRun: false,
      }),
    ).rejects.toThrow('Batch size');

    await expect(
      backfillFeedbackProcessing(database, {
        workspaceId,
        batchSize: 501,
        dryRun: false,
      }),
    ).rejects.toThrow('Batch size');
  });
});
