import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { useFeedbackFixture } from './support/feedback-fixture.js';

describe('Processing capacity (e2e)', () => {
  let app: INestApplication;
  let database: DataSource;
  let workspaceId: string;
  let feedbackUrl: string;
  let editorCookie: string;

  const originalLimit = process.env.PROCESSING_MAX_OUTSTANDING_JOBS;

  useFeedbackFixture((fixture) => {
    ({ app, database, workspaceId, feedbackUrl, editorCookie } = fixture);
  }, 'test');

  beforeEach(() => {
    process.env.PROCESSING_MAX_OUTSTANDING_JOBS = '2';
  });

  afterEach(() => {
    if (originalLimit === undefined) {
      delete process.env.PROCESSING_MAX_OUTSTANDING_JOBS;
    } else {
      process.env.PROCESSING_MAX_OUTSTANDING_JOBS = originalLimit;
    }
  });

  function capture(content: string) {
    return request(app.getHttpServer())
      .post(feedbackUrl)
      .set('Cookie', editorCookie)
      .send({ content });
  }

  it('rejects new work atomically when capacity is exhausted', async () => {
    const first = `Capacity first ${randomUUID()}`;
    const second = `Capacity second ${randomUUID()}`;
    const rejected = `Capacity rejected ${randomUUID()}`;

    await capture(first).expect(201);
    await capture(second).expect(201);

    await capture(rejected).expect(503);

    const rejectedRows = await database.query(
      `SELECT id
       FROM feedback
       WHERE workspace_id = $1 AND content = $2`,
      [workspaceId, rejected],
    );

    expect(rejectedRows).toHaveLength(0);

    const counts = (await database.query(
      `SELECT
         COUNT(DISTINCT j.id)::integer AS jobs,
         COUNT(DISTINCT o.event_id)::integer AS events
       FROM feedback_processing_jobs j
       JOIN processing_outbox o ON o.job_id = j.id
       WHERE j.workspace_id = $1`,
      [workspaceId],
    )) as Array<{ jobs: number; events: number }>;

    expect(counts[0]).toEqual({
      jobs: 2,
      events: 2,
    });
  });

  it('prevents concurrent requests from exceeding capacity', async () => {
    const responses = await Promise.all([
      capture(`Concurrent one ${randomUUID()}`),
      capture(`Concurrent two ${randomUUID()}`),
      capture(`Concurrent three ${randomUUID()}`),
      capture(`Concurrent four ${randomUUID()}`),
    ]);

    const statuses = responses
      .map((response) => response.status)
      .sort((a, b) => a - b);

    expect(statuses).toEqual([201, 201, 503, 503]);

    const rows = (await database.query(
      `SELECT COUNT(*)::integer AS count
       FROM feedback_processing_jobs
       WHERE workspace_id = $1`,
      [workspaceId],
    )) as Array<{ count: number }>;

    expect(rows[0].count).toBe(2);
  });

  it('accepts new work after capacity becomes available', async () => {
    const first = await capture(`Capacity release ${randomUUID()}`).expect(201);

    await capture(`Capacity occupied ${randomUUID()}`).expect(201);

    await capture(`Initially rejected ${randomUUID()}`).expect(503);

    const feedbackId = first.body.id as string;

    await database.query(
      `UPDATE processing_outbox o
       SET published_at = now()
       FROM feedback_processing_jobs j
       WHERE o.job_id = j.id
         AND j.workspace_id = $1
         AND j.feedback_id = $2`,
      [workspaceId, feedbackId],
    );

    await database.query(
      `UPDATE feedback_processing_jobs
       SET status = 'completed'
       WHERE workspace_id = $1
         AND feedback_id = $2`,
      [workspaceId, feedbackId],
    );

    await capture(`Capacity available ${randomUUID()}`).expect(201);
  });
});
