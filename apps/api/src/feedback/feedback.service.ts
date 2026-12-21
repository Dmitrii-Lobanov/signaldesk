import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { WorkspaceMembership } from '../workspaces/workspace-membership.entity.js';
import { CreateFeedbackDto } from './dto/create-feedback.dto.js';
import { FeedbackClassificationResponseDto } from './dto/feedback-classification-response.dto.js';
import { UpdateFeedbackClassificationDto } from './dto/update-feedback-classification.dto.js';
import { ProductArea } from './entity/product-area.entity.js';
import { Tag } from './entity/tag.entity.js';
import { FeedbackPageResponseDto } from './dto/feedback-page-response.dto.js';
import { ListFeedbackQueryDto } from './dto/list-feedback-query.dto.js';
import { FeedbackResponseDto } from './dto/feedback-response.dto.js';
import { Feedback } from './entity/feedback.entity.js';
import { AuditEventResponseDto } from './dto/audit-event-response.dto.js';
import { EditFeedbackDto } from './dto/edit-feedback.dto.js';
import { enqueueFeedbackProcessing } from '../processing/enqueue-feedback-processing.js';
import { PROCESSOR_VERSION } from '../processing/processing-event.js';
import {
  ReplayProcessingDto,
  ReplayProcessingResponseDto,
} from './dto/replay-processing.dto.js';
import type {
  ProcessingStatus,
  ProcessingStatusResponseDto,
} from './dto/processing-status-response.dto.js';
import type {
  ProcessingAttemptResponseDto,
  ProcessingHistoryResponseDto,
  ProcessingHistoryStatus,
} from './dto/processing-history-response.dto.js';

@Injectable()
export class FeedbackService {
  constructor(
    @InjectRepository(Feedback)
    private readonly feedbackRepository: Repository<Feedback>,
    @InjectRepository(WorkspaceMembership)
    private readonly membershipRepository: Repository<WorkspaceMembership>,
    @InjectRepository(ProductArea)
    private readonly productAreaRepository: Repository<ProductArea>,
    @InjectRepository(Tag)
    private readonly tagRepository: Repository<Tag>,
    private readonly dataSource: DataSource,
  ) {}

  private async requireMembership(
    workspaceId: string,
    userId: string,
    requiredRole: 'editor' | 'viewer',
  ): Promise<WorkspaceMembership> {
    const membership = await this.membershipRepository.findOneBy({
      workspaceId,
      userId,
    });

    if (
      !membership ||
      (requiredRole === 'editor' && membership.role !== 'editor')
    ) {
      throw new ForbiddenException('Workspace access denied');
    }

    return membership;
  }

  async requireEditor(workspaceId: string, userId: string): Promise<void> {
    await this.requireMembership(workspaceId, userId, 'editor');
  }

  async listProductAreas(
    workspaceId: string,
    userId: string,
  ): Promise<ProductArea[]> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    return this.productAreaRepository.find({
      where: { workspaceId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async listTags(workspaceId: string, userId: string): Promise<Tag[]> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    return this.tagRepository.find({
      where: { workspaceId },
      order: { name: 'ASC', id: 'ASC' },
    });
  }

  async page(
    workspaceId: string,
    userId: string,
    query: ListFeedbackQueryDto,
  ): Promise<FeedbackPageResponseDto> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    const limit = query.limit ?? 20;
    const values: unknown[] = [workspaceId];
    const conditions = ['f.workspace_id = $1'];

    if (query.q?.trim()) {
      values.push(query.q.trim());
      conditions.push(`strpos(lower(f.content), lower($${values.length})) > 0`);
    }

    if (query.productAreaId) {
      values.push(query.productAreaId);
      conditions.push(`f.product_area_id = $${values.length}`);
    }

    if (query.tagId) {
      values.push(query.tagId);
      conditions.push(`
        EXISTS (
          SELECT 1
          FROM feedback_tags ft
          WHERE ft.workspace_id = f.workspace_id
            AND ft.feedback_id = f.id
            AND ft.tag_id = $${values.length}
        )
      `);
    }

    if (query.cursor) {
      let decoded: unknown;

      try {
        decoded = JSON.parse(
          Buffer.from(query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        throw new BadRequestException('Invalid cursor');
      }

      if (
        typeof decoded !== 'object' ||
        decoded === null ||
        !('at' in decoded) ||
        !('id' in decoded) ||
        typeof decoded.at !== 'string' ||
        typeof decoded.id !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(decoded.at) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          decoded.id,
        )
      ) {
        throw new BadRequestException('Invalid cursor');
      }

      values.push(decoded.at, decoded.id);
      conditions.push(
        `(f.created_at, f.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
      );
    }

    values.push(limit + 1);

    type PageRow = FeedbackResponseDto & {
      cursorCreatedAt: string;
    };

    const rows = (await this.dataSource.query(
      `
        SELECT
          f.id,
          f.workspace_id AS "workspaceId",
          f.source,
          f.content,
          f.version,
          f.occurred_at AS "occurredAt",
          f.created_at AS "createdAt",
          to_char(
            f.created_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) AS "cursorCreatedAt"
        FROM feedback f
        WHERE ${conditions.join(' AND ')}
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $${values.length}
      `,
      values,
    )) as PageRow[];

    const pageRows = rows.slice(0, limit);
    const items = pageRows.map(({ cursorCreatedAt: _cursor, ...item }) => item);
    const last = pageRows.at(-1);

    const nextCursor =
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              at: last.cursorCreatedAt,
              id: last.id,
            }),
          ).toString('base64url')
        : null;

    return { items, nextCursor };
  }

  async list(workspaceId: string, userId: string): Promise<Feedback[]> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    return this.feedbackRepository.find({
      where: { workspaceId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 50,
    });
  }

  async detail(
    workspaceId: string,
    userId: string,
    feedbackId: string,
  ): Promise<Feedback> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    const feedback = await this.feedbackRepository.findOneBy({
      id: feedbackId,
      workspaceId,
    });

    if (!feedback) {
      throw new NotFoundException('Feedback not found');
    }

    return feedback;
  }

  private async readClassification(
    manager: EntityManager,
    workspaceId: string,
    feedbackId: string,
  ): Promise<FeedbackClassificationResponseDto> {
    const rows = (await manager.query(
      `
        SELECT
          f.id AS "feedbackId",
          f.product_area_id AS "productAreaId",
          f.version,
          COALESCE(
            array_agg(ft.tag_id ORDER BY ft.tag_id)
              FILTER (WHERE ft.tag_id IS NOT NULL),
            '{}'
          ) AS "tagIds"
        FROM feedback f
        LEFT JOIN feedback_tags ft
          ON ft.workspace_id = f.workspace_id
         AND ft.feedback_id = f.id
        WHERE f.workspace_id = $1 AND f.id = $2
        GROUP BY f.id, f.product_area_id, f.version
      `,
      [workspaceId, feedbackId],
    )) as FeedbackClassificationResponseDto[];

    if (!rows[0]) {
      throw new NotFoundException('Feedback not found');
    }

    return rows[0];
  }

  async getClassification(
    workspaceId: string,
    userId: string,
    feedbackId: string,
  ): Promise<FeedbackClassificationResponseDto> {
    await this.requireMembership(workspaceId, userId, 'viewer');

    return this.readClassification(
      this.dataSource.manager,
      workspaceId,
      feedbackId,
    );
  }

  async updateClassification(
    workspaceId: string,
    userId: string,
    feedbackId: string,
    dto: UpdateFeedbackClassificationDto,
  ): Promise<FeedbackClassificationResponseDto> {
    await this.requireMembership(workspaceId, userId, 'editor');

    return this.dataSource.transaction(async (manager) => {
      const feedbackRows = (await manager.query(
        `
          SELECT id, version
          FROM feedback
          WHERE workspace_id = $1 AND id = $2
          FOR UPDATE
        `,
        [workspaceId, feedbackId],
      )) as Array<{ id: string; version: number }>;

      if (!feedbackRows[0]) {
        throw new NotFoundException('Feedback not found');
      }

      if (feedbackRows[0].version !== dto.expectedVersion) {
        throw new ConflictException('Feedback changed since it was loaded');
      }

      const before = await this.readClassification(
        manager,
        workspaceId,
        feedbackId,
      );

      if (dto.productAreaId !== null) {
        const areaRows = (await manager.query(
          `
            SELECT id
            FROM product_areas
            WHERE workspace_id = $1 AND id = $2
            FOR KEY SHARE
          `,
          [workspaceId, dto.productAreaId],
        )) as Array<{ id: string }>;

        if (!areaRows[0]) {
          throw new NotFoundException('Product area not found');
        }
      }

      if (dto.tagIds.length > 0) {
        const tagRows = (await manager.query(
          `
            SELECT id
            FROM tags
            WHERE workspace_id = $1 AND id = ANY($2::uuid[])
            FOR KEY SHARE
          `,
          [workspaceId, dto.tagIds],
        )) as Array<{ id: string }>;

        if (tagRows.length !== dto.tagIds.length) {
          throw new NotFoundException('Tag not found');
        }
      }

      const sameTags =
        [...before.tagIds].sort().join(',') ===
        [...dto.tagIds].sort().join(',');

      if (before.productAreaId === dto.productAreaId && sameTags) {
        return before;
      }

      await manager.query(
        `
          UPDATE feedback
          SET product_area_id = $3
          WHERE workspace_id = $1 AND id = $2
        `,
        [workspaceId, feedbackId, dto.productAreaId],
      );

      await manager.query(
        `
          DELETE FROM feedback_tags
          WHERE workspace_id = $1 AND feedback_id = $2
        `,
        [workspaceId, feedbackId],
      );

      if (dto.tagIds.length > 0) {
        await manager.query(
          `
            INSERT INTO feedback_tags (workspace_id, feedback_id, tag_id)
            SELECT $1, $2, tag_id
            FROM unnest($3::uuid[]) AS tag_id
          `,
          [workspaceId, feedbackId, dto.tagIds],
        );
      }

      await manager.query(
        `
          UPDATE feedback
          SET version = version + 1
          WHERE workspace_id = $1 AND id = $2
        `,
        [workspaceId, feedbackId],
      );

      const after = await this.readClassification(
        manager,
        workspaceId,
        feedbackId,
      );

      await this.writeAudit(
        manager,
        workspaceId,
        feedbackId,
        userId,
        'feedback.classified',
        {
          productAreaId: before.productAreaId,
          tagIds: before.tagIds,
          version: before.version,
        },
        {
          productAreaId: after.productAreaId,
          tagIds: after.tagIds,
          version: after.version,
        },
      );

      return after;
    });
  }

  private async writeAudit(
    manager: EntityManager,
    workspaceId: string,
    feedbackId: string,
    actorUserId: string,
    action:
      | 'feedback.created'
      | 'feedback.edited'
      | 'feedback.classified'
      | 'feedback.processing_replayed',
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    await manager.query(
      `
        INSERT INTO audit_events
          (workspace_id, feedback_id, actor_user_id, action, "before", "after")
        VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
      `,
      [
        workspaceId,
        feedbackId,
        actorUserId,
        action,
        before === null ? null : JSON.stringify(before),
        JSON.stringify(after),
      ],
    );
  }

  async getProcessingHistory(
    workspaceId: string,
    userId: string,
    feedbackId: string,
  ): Promise<ProcessingHistoryResponseDto[]> {
    await this.detail(workspaceId, userId, feedbackId);

    const rows = (await this.dataSource.query(
      `SELECT
       j.content_revision,
       j.status,
       j.attempt,
       j.replay_of_failure_id IS NOT NULL AS is_replay,
       j.created_at,
       COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               'attempt', a.attempt,
               'errorCode', a.error_code,
               'failedAt', a.failed_at,
               'retryAt', a.retry_at
             )
             ORDER BY a.attempt DESC
           )
           FROM feedback_processing_attempts a
           WHERE a.job_id = j.id
         ),
         '[]'::jsonb
       ) AS failed_attempts
     FROM feedback_processing_jobs j
     WHERE j.workspace_id = $1
       AND j.feedback_id = $2
     ORDER BY j.created_at DESC, j.id DESC
     LIMIT 50`,
      [workspaceId, feedbackId],
    )) as Array<{
      content_revision: number;
      status: ProcessingHistoryStatus;
      attempt: number;
      is_replay: boolean;
      created_at: Date;
      failed_attempts: ProcessingAttemptResponseDto[];
    }>;

    return rows.map((row) => ({
      contentRevision: row.content_revision,
      status: row.status,
      attempt: row.attempt,
      isReplay: row.is_replay,
      createdAt: row.created_at.toISOString(),
      failedAttempts: row.failed_attempts,
    }));
  }

  async getProcessingStatus(
    workspaceId: string,
    userId: string,
    feedbackId: string,
  ): Promise<ProcessingStatusResponseDto> {
    const membership = await this.requireMembership(
      workspaceId,
      userId,
      'viewer',
    );

    const rows = (await this.dataSource.query(
      `SELECT
       f.id AS feedback_id,
       f.content_revision,
       j.status,
       j.attempt,
       (j.result->>'wordCount')::integer AS word_count,
       (j.result->>'characterCount')::integer AS character_count,
              CASE
         WHEN j.status = 'completed' THEN (
           SELECT COUNT(DISTINCT candidate.feedback_id)::integer
           FROM feedback_processing_jobs candidate

           JOIN feedback candidate_feedback
             ON candidate_feedback.workspace_id = candidate.workspace_id
            AND candidate_feedback.id = candidate.feedback_id
            AND candidate_feedback.content_revision =
                candidate.content_revision

           WHERE candidate.workspace_id = f.workspace_id
             AND candidate.feedback_id <> f.id
             AND candidate.processor_version = $3
             AND candidate.status = 'completed'
             AND candidate.result->>'fingerprint' =
                 j.result->>'fingerprint'
             AND candidate.result->>'normalizedText' =
                 j.result->>'normalizedText'
         )
         ELSE NULL
       END AS duplicate_candidate_count,
       a.error_code,
       a.retry_at,
       q.failure_id,
       EXISTS (
         SELECT 1
         FROM feedback_processing_jobs active
         WHERE active.workspace_id = f.workspace_id
           AND active.feedback_id = f.id
           AND active.content_revision = f.content_revision
           AND active.processor_version = $3
           AND active.status IN ('pending', 'processing', 'retrying')
       ) AS has_active_job
     FROM feedback f

     LEFT JOIN LATERAL (
       SELECT job.id, job.status, job.attempt, job.result
       FROM feedback_processing_jobs job
       WHERE job.workspace_id = f.workspace_id
         AND job.feedback_id = f.id
         AND job.content_revision = f.content_revision
         AND job.processor_version = $3
         AND job.status <> 'superseded'
         AND NOT EXISTS (
           SELECT 1
           FROM feedback_processing_quarantine old_failure
           JOIN feedback_processing_jobs replay
             ON replay.replay_of_failure_id = old_failure.failure_id
           WHERE old_failure.job_id = job.id
         )
       ORDER BY job.created_at DESC, job.id DESC
       LIMIT 1
     ) j ON true

     LEFT JOIN LATERAL (
       SELECT attempt.error_code, attempt.retry_at
       FROM feedback_processing_attempts attempt
       WHERE attempt.job_id = j.id
       ORDER BY attempt.attempt DESC
       LIMIT 1
     ) a ON true

     LEFT JOIN feedback_processing_quarantine q
       ON q.job_id = j.id

     WHERE f.workspace_id = $1 AND f.id = $2`,
      [workspaceId, feedbackId, PROCESSOR_VERSION],
    )) as Array<{
      feedback_id: string;
      content_revision: number;
      status: ProcessingStatus | null;
      attempt: number | null;
      word_count: number | null;
      character_count: number | null;
      duplicate_candidate_count: number | null;
      error_code: string | null;
      retry_at: Date | null;
      failure_id: string | null;
      has_active_job: boolean;
    }>;

    const row = rows[0];

    if (!row) {
      throw new NotFoundException('Feedback not found');
    }

    const status = row.status ?? 'not_started';

    const canReplay =
      membership.role === 'editor' &&
      status === 'failed' &&
      row.failure_id !== null &&
      !row.has_active_job;

    return {
      feedbackId: row.feedback_id,
      contentRevision: row.content_revision,
      status,
      attempt: row.attempt,
      wordCount: status === 'completed' ? row.word_count : null,
      characterCount: status === 'completed' ? row.character_count : null,
      duplicateCandidateCount:
        status === 'completed' ? row.duplicate_candidate_count : null,
      errorCode:
        status === 'failed' || status === 'retrying' ? row.error_code : null,
      retryAt:
        status === 'retrying' ? (row.retry_at?.toISOString() ?? null) : null,
      failureId: canReplay ? row.failure_id : null,
      canReplay,
    };
  }

  async replayProcessing(
    workspaceId: string,
    userId: string,
    feedbackId: string,
    dto: ReplayProcessingDto,
  ): Promise<ReplayProcessingResponseDto> {
    return this.dataSource.transaction(async (manager) => {
      const membership = await manager
        .getRepository(WorkspaceMembership)
        .findOne({
          where: { workspaceId, userId },
          lock: { mode: 'pessimistic_read' },
        });

      if (membership?.role !== 'editor') {
        throw new ForbiddenException('Editor access required');
      }

      // Serialize concurrent requests using the same idempotency key.
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [
          JSON.stringify([
            workspaceId.toLowerCase(),
            userId,
            dto.requestKey.toLowerCase(),
          ]),
        ],
      );

      const existing = (await manager.query(
        `SELECT id, feedback_id, replay_of_failure_id
       FROM feedback_processing_jobs
       WHERE workspace_id = $1
         AND replay_requested_by = $2
         AND replay_request_key = $3`,
        [workspaceId, userId, dto.requestKey],
      )) as Array<{
        id: string;
        feedback_id: string;
        replay_of_failure_id: string;
      }>;

      if (existing[0]) {
        const job = existing[0];

        if (
          job.feedback_id !== feedbackId.toLowerCase() ||
          job.replay_of_failure_id !== dto.failureId.toLowerCase()
        ) {
          throw new ConflictException(
            'Replay request key was already used for another request',
          );
        }

        return {
          jobId: job.id,
          failureId: job.replay_of_failure_id,
        };
      }

      // Use the same lock order as feedback edits and processing.
      const feedbackRows = (await manager.query(
        `SELECT content_revision
       FROM feedback
       WHERE workspace_id = $1 AND id = $2
       FOR UPDATE`,
        [workspaceId, feedbackId],
      )) as Array<{ content_revision: number }>;

      const feedback = feedbackRows[0];

      if (!feedback) {
        throw new NotFoundException('Feedback not found');
      }

      const failures = (await manager.query(
        `SELECT
         j.id AS original_job_id,
         j.status,
         j.content_revision,
         j.processor_version
       FROM feedback_processing_quarantine q
       JOIN feedback_processing_jobs j ON j.id = q.job_id
       WHERE q.failure_id = $1
         AND j.workspace_id = $2
         AND j.feedback_id = $3
       FOR UPDATE OF j`,
        [dto.failureId, workspaceId, feedbackId],
      )) as Array<{
        original_job_id: string;
        status: string;
        content_revision: number;
        processor_version: string;
      }>;

      const failure = failures[0];

      if (!failure) {
        throw new NotFoundException('Processing failure not found');
      }

      if (failure.status !== 'failed') {
        throw new ConflictException('Processing job is not failed');
      }

      if (failure.content_revision !== feedback.content_revision) {
        throw new ConflictException('Feedback has changed since this failure');
      }

      if (failure.processor_version !== PROCESSOR_VERSION) {
        throw new ConflictException(
          'Failure belongs to a different processor version',
        );
      }

      const replay = (await manager.query(
        `SELECT id
       FROM feedback_processing_jobs
       WHERE replay_of_failure_id = $1`,
        [dto.failureId],
      )) as Array<{ id: string }>;

      if (replay.length > 0) {
        throw new ConflictException('Failure has already been replayed');
      }

      const active = (await manager.query(
        `SELECT id
       FROM feedback_processing_jobs
       WHERE workspace_id = $1
         AND feedback_id = $2
         AND content_revision = $3
         AND processor_version = $4
         AND status IN ('pending', 'processing', 'retrying')`,
        [workspaceId, feedbackId, feedback.content_revision, PROCESSOR_VERSION],
      )) as Array<{ id: string }>;

      if (active.length > 0) {
        throw new ConflictException('Processing is already active');
      }

      const jobId = await enqueueFeedbackProcessing(
        manager,
        workspaceId,
        feedbackId,
        feedback.content_revision,
        {
          failureId: dto.failureId,
          requestKey: dto.requestKey,
          requestedBy: userId,
        },
      );

      await this.writeAudit(
        manager,
        workspaceId,
        feedbackId,
        userId,
        'feedback.processing_replayed',
        {
          failureId: dto.failureId.toLowerCase(),
          jobId: failure.original_job_id,
          status: 'failed',
        },
        {
          jobId,
          status: 'pending',
          contentRevision: feedback.content_revision,
        },
      );

      return {
        jobId,
        failureId: dto.failureId.toLowerCase(),
      };
    });
  }

  async history(
    workspaceId: string,
    userId: string,
    feedbackId: string,
  ): Promise<AuditEventResponseDto[]> {
    await this.requireMembership(workspaceId, userId, 'viewer');
    await this.detail(workspaceId, userId, feedbackId);

    return (await this.dataSource.query(
      `
        SELECT
          a.id,
          a.feedback_id AS "feedbackId",
          a.actor_user_id AS "actorUserId",
          u.email AS "actorEmail",
          a.action,
          a."before",
          a."after",
          a.created_at AS "createdAt"
        FROM audit_events a
        LEFT JOIN "user" u ON u.id = a.actor_user_id
        WHERE a.workspace_id = $1 AND a.feedback_id = $2
        ORDER BY a.created_at DESC, a.id DESC
      `,
      [workspaceId, feedbackId],
    )) as AuditEventResponseDto[];
  }

  async edit(
    workspaceId: string,
    userId: string,
    feedbackId: string,
    dto: EditFeedbackDto,
  ): Promise<Feedback> {
    await this.requireMembership(workspaceId, userId, 'editor');
    const content = dto.content.trim();

    return this.dataSource.transaction(async (manager) => {
      const rows = (await manager.query(
        `
          SELECT content, version, content_revision
          FROM feedback
          WHERE workspace_id = $1 AND id = $2
          FOR UPDATE
        `,
        [workspaceId, feedbackId],
      )) as Array<{
        content: string;
        version: number;
        content_revision: number;
      }>;

      const current = rows[0];
      if (!current) throw new NotFoundException('Feedback not found');
      if (current.version !== dto.expectedVersion) {
        throw new ConflictException('Feedback changed since it was loaded');
      }

      if (current.content === content) {
        return manager.getRepository(Feedback).findOneByOrFail({
          workspaceId,
          id: feedbackId,
        });
      }

      const nextContentRevision = current.content_revision + 1;

      await manager.query(
        `UPDATE feedback
         SET content = $3, version = version + 1, content_revision = $4
         WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, feedbackId, content, nextContentRevision],
      );

      await this.writeAudit(
        manager,
        workspaceId,
        feedbackId,
        userId,
        'feedback.edited',
        { content: current.content, version: current.version },
        { content, version: current.version + 1 },
      );

      await enqueueFeedbackProcessing(
        manager,
        workspaceId,
        feedbackId,
        nextContentRevision,
      );

      return manager.getRepository(Feedback).findOneByOrFail({
        workspaceId,
        id: feedbackId,
      });
    });
  }

  async create(
    workspaceId: string,
    userId: string,
    dto: CreateFeedbackDto,
  ): Promise<Feedback> {
    await this.requireMembership(workspaceId, userId, 'editor');
    const content = dto.content.trim();

    return this.dataSource.transaction(async (manager) => {
      const inserted = (await manager.query(
        `
          INSERT INTO feedback
            (workspace_id, content, create_request_key, create_request_user_id)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT
            (workspace_id, create_request_user_id, create_request_key)
            WHERE create_request_key IS NOT NULL
          DO NOTHING
          RETURNING id, content_revision
        `,
        [
          workspaceId,
          content,
          dto.requestKey ?? null,
          dto.requestKey ? userId : null,
        ],
      )) as Array<{ id: string; content_revision: number }>;

      if (!inserted[0]) {
        const existing = await manager.getRepository(Feedback).findOneBy({
          workspaceId,
          createRequestUserId: userId,
          createRequestKey: dto.requestKey,
        });
        if (!existing || existing.content !== content) {
          throw new ConflictException(
            'Request key was already used for different feedback',
          );
        }
        return existing;
      }

      const feedback = await manager.getRepository(Feedback).findOneByOrFail({
        workspaceId,
        id: inserted[0].id,
      });

      await this.writeAudit(
        manager,
        workspaceId,
        feedback.id,
        userId,
        'feedback.created',
        null,
        { content: feedback.content, version: feedback.version },
      );

      await enqueueFeedbackProcessing(
        manager,
        workspaceId,
        feedback.id,
        inserted[0].content_revision,
      );

      return feedback;
    });
  }
}
