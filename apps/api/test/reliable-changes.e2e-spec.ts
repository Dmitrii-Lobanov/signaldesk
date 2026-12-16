import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { useFeedbackFixture } from './support/feedback-fixture.js';

describe('Reliable feedback changes (e2e)', () => {
  let app: INestApplication;
  let database: DataSource;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let feedbackUrl: string;
  let otherFeedbackUrl: string;
  let editorCookie: string;
  let viewerCookie: string;
  let editorEmail: string;

  useFeedbackFixture((fixture) => {
    ({
      app,
      database,
      workspaceId,
      otherWorkspaceId,
      feedbackUrl,
      otherFeedbackUrl,
      editorCookie,
      viewerCookie,
      editorEmail,
    } = fixture);
  }, 'test');

  async function create(content: string, requestKey?: string) {
    return request(app.getHttpServer())
      .post(feedbackUrl)
      .set('Cookie', editorCookie)
      .send({ content, ...(requestKey ? { requestKey } : {}) })
      .expect(201);
  }

  async function createFailedProcessingJob() {
    const created = await create(`Replay test ${randomUUID()}`);
    const feedbackId = created.body.id as string;
    const failureId = randomUUID();
    const eventId = randomUUID();

    const jobs = (await database.query(
      `UPDATE feedback_processing_jobs
     SET status = 'failed', attempt = 5
     WHERE workspace_id = $1 AND feedback_id = $2
     RETURNING id`,
      [workspaceId, feedbackId],
    )) as [Array<{ id: string }>, number];

    const jobId = jobs[0][0].id;

    await database.query(
      `INSERT INTO feedback_processing_attempts
       (event_id, job_id, attempt, error_code, failure_id)
     VALUES ($1, $2, 5, $3, $4)`,
      [randomUUID(), jobId, 'PROCESSING_TEMPORARILY_UNAVAILABLE', failureId],
    );

    await database.query(
      `INSERT INTO feedback_processing_quarantine
       (failure_id, event_id, job_id)
     VALUES ($1, $2, $3)`,
      [failureId, eventId, jobId],
    );

    return {
      feedbackId,
      failureId,
      jobId,
      url: `${feedbackUrl}/${feedbackId}/processing/replay`,
    };
  }

  it('returns processing history for newly created feedback', async () => {
    const created = await create(`History ${randomUUID()}`);
    const feedbackId = created.body.id as string;

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${feedbackId}/processing/history`)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(response.body).toHaveLength(1);

    expect(response.body).toEqual([
      expect.objectContaining({
        contentRevision: 1,
        status: 'pending',
        attempt: 1,
        isReplay: false,
        failedAttempts: [],
      }),
    ]);
  });

  it('returns failed attempts in descending order', async () => {
    const failure = await createFailedProcessingJob();

    await database.query(
      `INSERT INTO feedback_processing_attempts
       (event_id, job_id, attempt, error_code, retry_at)
     VALUES ($1, $2, 4, $3, now() + interval '10 minutes')`,
      [randomUUID(), failure.jobId, 'PROCESSING_TEMPORARILY_UNAVAILABLE'],
    );

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${failure.feedbackId}/processing/history`)
      .set('Cookie', viewerCookie)
      .expect(200);

    expect(response.body).toHaveLength(1);

    expect(response.body).toEqual([
      expect.objectContaining({
        status: 'failed',
        attempt: 5,
        isReplay: false,
        failedAttempts: [
          expect.objectContaining({
            attempt: 5,
            errorCode: 'PROCESSING_TEMPORARILY_UNAVAILABLE',
            retryAt: null,
          }),
          expect.objectContaining({
            attempt: 4,
            errorCode: 'PROCESSING_TEMPORARILY_UNAVAILABLE',
            retryAt: expect.any(String),
          }),
        ],
      }),
    ]);
  });

  it('preserves original failure history after replay', async () => {
    const failure = await createFailedProcessingJob();

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({
        failureId: failure.failureId,
        requestKey: randomUUID(),
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${failure.feedbackId}/processing/history`)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(response.body).toHaveLength(2);

    expect(response.body).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempt: 1,
        isReplay: true,
        failedAttempts: [],
      }),
      expect.objectContaining({
        status: 'failed',
        attempt: 5,
        isReplay: false,
      }),
    ]);
  });

  it('protects processing history across workspaces', async () => {
    const created = await create(`Protected history ${randomUUID()}`);
    const feedbackId = created.body.id as string;

    await request(app.getHttpServer())
      .get(`${feedbackUrl}/${feedbackId}/processing/history`)
      .expect(401);

    await request(app.getHttpServer())
      .get(`${otherFeedbackUrl}/${feedbackId}/processing/history`)
      .set('Cookie', editorCookie)
      .expect(403);

    await request(app.getHttpServer())
      .get(`${feedbackUrl}/${randomUUID()}/processing/history`)
      .set('Cookie', editorCookie)
      .expect(404);
  });

  it('returns pending processing status for newly created feedback', async () => {
    const created = await create(`Pending ${randomUUID()}`);
    const feedbackId = created.body.id as string;

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${feedbackId}/processing`)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(response.body).toMatchObject({
      feedbackId,
      contentRevision: 1,
      status: 'pending',
      attempt: 1,
      wordCount: null,
      characterCount: null,
      failureId: null,
      canReplay: false,
    });
  });

  it('allows only editors to replay a quarantined failure', async () => {
    const failure = await createFailedProcessingJob();
    const url = `${feedbackUrl}/${failure.feedbackId}/processing`;

    const editor = await request(app.getHttpServer())
      .get(url)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(editor.body).toMatchObject({
      status: 'failed',
      attempt: 5,
      failureId: failure.failureId,
      errorCode: 'PROCESSING_TEMPORARILY_UNAVAILABLE',
      canReplay: true,
    });

    const viewer = await request(app.getHttpServer())
      .get(url)
      .set('Cookie', viewerCookie)
      .expect(200);

    expect(viewer.body).toMatchObject({
      status: 'failed',
      failureId: null,
      canReplay: false,
    });
  });

  it('shows the replay job instead of the original failure', async () => {
    const failure = await createFailedProcessingJob();

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({
        failureId: failure.failureId,
        requestKey: randomUUID(),
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${failure.feedbackId}/processing`)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(response.body).toMatchObject({
      status: 'pending',
      attempt: 1,
      errorCode: null,
      failureId: null,
      canReplay: false,
    });
  });

  it('hides old processing failures after a content edit', async () => {
    const failure = await createFailedProcessingJob();

    await request(app.getHttpServer())
      .patch(`${feedbackUrl}/${failure.feedbackId}`)
      .set('Cookie', editorCookie)
      .send({
        content: `New revision ${randomUUID()}`,
        expectedVersion: 1,
      })
      .expect(200);

    const response = await request(app.getHttpServer())
      .get(`${feedbackUrl}/${failure.feedbackId}/processing`)
      .set('Cookie', editorCookie)
      .expect(200);

    expect(response.body).toMatchObject({
      contentRevision: 2,
      status: 'pending',
      failureId: null,
      canReplay: false,
    });
  });

  it('protects processing status across workspaces', async () => {
    const created = await create(`Protected ${randomUUID()}`);
    const feedbackId = created.body.id as string;

    await request(app.getHttpServer())
      .get(`${feedbackUrl}/${feedbackId}/processing`)
      .expect(401);

    await request(app.getHttpServer())
      .get(`${otherFeedbackUrl}/${feedbackId}/processing`)
      .set('Cookie', editorCookie)
      .expect(403);

    await request(app.getHttpServer())
      .get(`${feedbackUrl}/${randomUUID()}/processing`)
      .set('Cookie', editorCookie)
      .expect(404);
  });

  it('creates one replay job for concurrent duplicate requests', async () => {
    const failure = await createFailedProcessingJob();

    const body = {
      failureId: failure.failureId,
      requestKey: randomUUID(),
    };

    const replay = () =>
      request(app.getHttpServer())
        .post(failure.url)
        .set('Cookie', editorCookie)
        .send(body)
        .expect(201);

    const [first, second] = await Promise.all([replay(), replay()]);

    expect(first.body.jobId).toBe(second.body.jobId);
    expect(first.body.jobId).not.toBe(failure.jobId);
    expect(first.body.failureId).toBe(failure.failureId);

    const jobs = (await database.query(
      `SELECT id, status, attempt
     FROM feedback_processing_jobs
     WHERE replay_of_failure_id = $1`,
      [failure.failureId],
    )) as Array<{ id: string; status: string; attempt: number }>;

    expect(jobs).toEqual([
      {
        id: first.body.jobId,
        status: 'pending',
        attempt: 1,
      },
    ]);

    const outbox = (await database.query(
      `SELECT event_id FROM processing_outbox WHERE job_id = $1`,
      [first.body.jobId],
    )) as Array<{ event_id: string }>;

    expect(outbox).toHaveLength(1);

    const audit = (await database.query(
      `SELECT action FROM audit_events
     WHERE feedback_id = $1
       AND action = 'feedback.processing_replayed'`,
      [failure.feedbackId],
    )) as Array<{ action: string }>;

    expect(audit).toHaveLength(1);

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({ ...body, requestKey: randomUUID() })
      .expect(409);
  });

  it('rejects unauthorized and invalid replay requests', async () => {
    const failure = await createFailedProcessingJob();

    const body = {
      failureId: failure.failureId,
      requestKey: randomUUID(),
    };

    await request(app.getHttpServer()).post(failure.url).send(body).expect(401);

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', viewerCookie)
      .send(body)
      .expect(403);

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({ failureId: failure.failureId })
      .expect(400);

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({ ...body, failureId: randomUUID() })
      .expect(404);
  });

  it('rejects replay after the feedback content changes', async () => {
    const failure = await createFailedProcessingJob();

    await request(app.getHttpServer())
      .patch(`${feedbackUrl}/${failure.feedbackId}`)
      .set('Cookie', editorCookie)
      .send({
        content: `Updated ${randomUUID()}`,
        expectedVersion: 1,
      })
      .expect(200);

    await request(app.getHttpServer())
      .post(failure.url)
      .set('Cookie', editorCookie)
      .send({
        failureId: failure.failureId,
        requestKey: randomUUID(),
      })
      .expect(409);
  });

  it('rolls back an edit when its audit write fails', async () => {
    const original = `Original ${randomUUID()}`;
    const attempted = `Rejected ${randomUUID()}`;
    const created = await create(original);
    const feedbackId = created.body.id as string;
    const suffix = randomUUID().replaceAll('-', '');
    const constraint = `reject_audit_${suffix}`;

    // This constraint rejects only this test's attempted audit payload.
    await database.query(`
      ALTER TABLE audit_events
      ADD CONSTRAINT "${constraint}"
      CHECK (("after"->>'content') IS DISTINCT FROM '${attempted}')
    `);

    try {
      await request(app.getHttpServer())
        .patch(`${feedbackUrl}/${feedbackId}`)
        .set('Cookie', editorCookie)
        .send({ content: attempted, expectedVersion: 1 })
        .expect(500);

      const row = (await database.query(
        'SELECT content, version FROM feedback WHERE workspace_id = $1 AND id = $2',
        [workspaceId, feedbackId],
      )) as Array<{ content: string; version: number }>;

      expect(row).toEqual([{ content: original, version: 1 }]);

      const events = (await database.query(
        `SELECT action FROM audit_events
         WHERE workspace_id = $1 AND feedback_id = $2
         ORDER BY created_at, id`,
        [workspaceId, feedbackId],
      )) as Array<{ action: string }>;

      expect(events).toEqual([{ action: 'feedback.created' }]);
    } finally {
      await database.query(
        `ALTER TABLE audit_events DROP CONSTRAINT "${constraint}"`,
      );
    }
  });

  it('returns one feedback item and one audit event for duplicate create submissions', async () => {
    const content = `Retry ${randomUUID()}`;
    const requestKey = randomUUID();

    const [first, retry] = await Promise.all([
      create(content, requestKey),
      create(content, requestKey),
    ]);

    expect(retry.body.id).toBe(first.body.id);

    const rows = (await database.query(
      `SELECT id FROM feedback
       WHERE workspace_id = $1 AND create_request_key = $2`,
      [workspaceId, requestKey],
    )) as Array<{ id: string }>;

    expect(rows).toEqual([{ id: first.body.id }]);

    const events = (await database.query(
      `SELECT action FROM audit_events
       WHERE workspace_id = $1 AND feedback_id = $2`,
      [workspaceId, first.body.id],
    )) as Array<{ action: string }>;

    expect(events).toEqual([{ action: 'feedback.created' }]);

    const processing = await database.query(
      `SELECT j.id AS job_id, j.status, o.event_id, o.envelope, o.published_at
   FROM feedback_processing_jobs j
   LEFT JOIN processing_outbox o ON o.job_id = j.id
   WHERE j.workspace_id = $1 AND j.feedback_id = $2`,
      [workspaceId, first.body.id],
    );

    expect(processing).toHaveLength(1);
    const [row] = processing;
    expect(row.status).toBe('pending');
    expect(row.event_id).toEqual(expect.any(String));
    expect(row.published_at).toBeNull();
    expect(row.envelope).toMatchObject({
      eventId: row.event_id,
      type: 'feedback.processing.requested',
      schemaVersion: 1,
      workspaceId,
      causationId: null,
      data: {
        jobId: row.job_id,
        feedbackId: first.body.id,
        contentRevision: 1,
        attempt: 1,
        processorVersion: 'feedback-normalization-v1',
      },
    });

    await request(app.getHttpServer())
      .post(feedbackUrl)
      .set('Cookie', editorCookie)
      .send({ content: `${content} changed`, requestKey })
      .expect(409);
  });

  it('rejects a stale edit and exposes traceable evidence for the successful edit', async () => {
    const original = `Before ${randomUUID()}`;
    const changed = `After ${randomUUID()}`;
    const created = await create(original);
    const feedbackId = created.body.id as string;
    const url = `${feedbackUrl}/${feedbackId}`;

    const saved = await request(app.getHttpServer())
      .patch(url)
      .set('Cookie', editorCookie)
      .send({ content: changed, expectedVersion: 1 })
      .expect(200);

    expect(saved.body).toEqual(
      expect.objectContaining({ id: feedbackId, content: changed, version: 2 }),
    );

    await request(app.getHttpServer())
      .patch(url)
      .set('Cookie', editorCookie)
      .send({ content: 'Stale overwrite', expectedVersion: 1 })
      .expect(409);

    await request(app.getHttpServer())
      .patch(url)
      .set('Cookie', editorCookie)
      .send({ content: `  ${changed}  `, expectedVersion: 2 })
      .expect(200);

    const jobs = await database.query(
      `SELECT j.content_revision AS revision,
              j.status,
              f.content_revision AS current_revision,
              o.envelope->'data'->>'contentRevision' AS event_revision,
              o.envelope->'data'->>'jobId' = j.id::text AS matches_job
       FROM feedback_processing_jobs j
       JOIN feedback f ON f.workspace_id = j.workspace_id AND f.id = j.feedback_id
       LEFT JOIN processing_outbox o ON o.job_id = j.id
       WHERE j.workspace_id = $1 AND j.feedback_id = $2
       ORDER BY j.content_revision`,
      [workspaceId, feedbackId],
    );

    expect(jobs).toEqual([
      {
        revision: 1,
        status: 'pending',
        current_revision: 2,
        event_revision: '1',
        matches_job: true,
      },
      {
        revision: 2,
        status: 'pending',
        current_revision: 2,
        event_revision: '2',
        matches_job: true,
      },
    ]);

    const detail = await request(app.getHttpServer())
      .get(url)
      .set('Cookie', viewerCookie)
      .expect(200);

    expect(detail.body.content).toBe(changed);
    expect(detail.body.version).toBe(2);

    const history = await request(app.getHttpServer())
      .get(`${url}/history`)
      .set('Cookie', viewerCookie)
      .expect(200);

    expect(history.body).toHaveLength(2);
    expect(history.body[0]).toEqual(
      expect.objectContaining({
        feedbackId,
        actorEmail: editorEmail,
        action: 'feedback.edited',
        before: { content: original, version: 1 },
        after: { content: changed, version: 2 },
      }),
    );
    expect(history.body[1].action).toBe('feedback.created');
  });

  it('enforces API authorization and workspace isolation for edits and history', async () => {
    const created = await create(`Own ${randomUUID()}`);
    const feedbackId = created.body.id as string;
    const ownUrl = `${feedbackUrl}/${feedbackId}`;
    const otherUrl = `${otherFeedbackUrl}/${feedbackId}`;
    const edit = { content: 'Unauthorized change', expectedVersion: 1 };

    await request(app.getHttpServer()).patch(ownUrl).send(edit).expect(401);
    await request(app.getHttpServer())
      .patch(ownUrl)
      .set('Cookie', viewerCookie)
      .send(edit)
      .expect(403);
    await request(app.getHttpServer())
      .patch(otherUrl)
      .set('Cookie', editorCookie)
      .send(edit)
      .expect(403);
    await request(app.getHttpServer())
      .get(`${otherUrl}/history`)
      .set('Cookie', editorCookie)
      .expect(403);
    await request(app.getHttpServer()).get(`${ownUrl}/history`).expect(401);

    const foreignId = randomUUID();
    await database.query(
      'INSERT INTO feedback (id, workspace_id, content) VALUES ($1, $2, $3)',
      [foreignId, otherWorkspaceId, 'Foreign feedback'],
    );

    await request(app.getHttpServer())
      .patch(`${feedbackUrl}/${foreignId}`)
      .set('Cookie', editorCookie)
      .send(edit)
      .expect(404);
    await request(app.getHttpServer())
      .get(`${feedbackUrl}/${foreignId}/history`)
      .set('Cookie', editorCookie)
      .expect(404);

    const own = await request(app.getHttpServer())
      .get(ownUrl)
      .set('Cookie', editorCookie)
      .expect(200);
    expect(own.body.content).toBe(created.body.content);

    const events = (await database.query(
      `SELECT action FROM audit_events
       WHERE workspace_id = $1 AND feedback_id = $2`,
      [workspaceId, feedbackId],
    )) as Array<{ action: string }>;
    expect(events).toEqual([{ action: 'feedback.created' }]);
  });
});
