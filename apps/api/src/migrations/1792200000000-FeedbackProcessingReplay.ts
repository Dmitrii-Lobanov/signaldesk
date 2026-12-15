import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingReplay1792200000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingReplay1792200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD COLUMN replay_of_failure_id uuid
        REFERENCES feedback_processing_quarantine (failure_id)
        ON DELETE RESTRICT,
      ADD COLUMN replay_request_key uuid,
      ADD COLUMN replay_requested_by text
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD CONSTRAINT ck_feedback_processing_replay
      CHECK (
        (
          replay_of_failure_id IS NULL
          AND replay_request_key IS NULL
          AND replay_requested_by IS NULL
        )
        OR
        (
          replay_of_failure_id IS NOT NULL
          AND replay_request_key IS NOT NULL
          AND replay_requested_by IS NOT NULL
        )
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_feedback_processing_replay_request
      ON feedback_processing_jobs (
        workspace_id,
        replay_requested_by,
        replay_request_key
      )
      WHERE replay_request_key IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_feedback_processing_replay_failure
      ON feedback_processing_jobs (replay_of_failure_id)
      WHERE replay_of_failure_id IS NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE audit_events
      DROP CONSTRAINT ck_audit_events_action
    `);

    await queryRunner.query(`
      ALTER TABLE audit_events
      ADD CONSTRAINT ck_audit_events_action
      CHECK (
        action IN (
          'feedback.created',
          'feedback.edited',
          'feedback.classified',
          'feedback.processing_replayed'
        )
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM feedback_processing_jobs
          WHERE replay_of_failure_id IS NOT NULL
        ) THEN
          RAISE EXCEPTION
            'Cannot remove replay schema while replay history exists';
        END IF;
      END
      $$
    `);

    await queryRunner.query(`
      ALTER TABLE audit_events
      DROP CONSTRAINT ck_audit_events_action
    `);

    await queryRunner.query(`
      ALTER TABLE audit_events
      ADD CONSTRAINT ck_audit_events_action
      CHECK (
        action IN (
          'feedback.created',
          'feedback.edited',
          'feedback.classified'
        )
      )
    `);

    await queryRunner.query(`
      DROP INDEX uq_feedback_processing_replay_failure
    `);

    await queryRunner.query(`
      DROP INDEX uq_feedback_processing_replay_request
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      DROP CONSTRAINT ck_feedback_processing_replay,
      DROP COLUMN replay_of_failure_id,
      DROP COLUMN replay_request_key,
      DROP COLUMN replay_requested_by
    `);
  }
}