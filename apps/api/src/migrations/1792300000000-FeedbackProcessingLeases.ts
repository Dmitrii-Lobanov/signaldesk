import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingLeases1792300000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingLeases1792300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD COLUMN lease_token uuid,
      ADD COLUMN lease_expires_at timestamptz,
      ADD COLUMN lease_event_id uuid
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD CONSTRAINT chk_feedback_processing_lease_state
      CHECK (
        (
          status = 'processing'
          AND lease_token IS NOT NULL
          AND lease_expires_at IS NOT NULL
          AND lease_event_id IS NOT NULL
        )
        OR
        (
          status <> 'processing'
          AND lease_token IS NULL
          AND lease_expires_at IS NULL
          AND lease_event_id IS NULL
        )
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_processing_outbox_job_event
      ON processing_outbox (job_id, event_id)
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD CONSTRAINT fk_feedback_processing_lease_event
      FOREIGN KEY (id, lease_event_id)
      REFERENCES processing_outbox (job_id, event_id)
    `);

    await queryRunner.query(`
      CREATE INDEX idx_feedback_processing_expired_leases
      ON feedback_processing_jobs (lease_expires_at, id)
      WHERE status = 'processing'
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_feedback_processing_lease_token
      ON feedback_processing_jobs (lease_token)
      WHERE lease_token IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM feedback_processing_jobs
          WHERE status = 'processing'
        ) THEN
          RAISE EXCEPTION
            'Cannot remove processing leases while jobs are processing';
        END IF;
      END
      $$
    `);

    await queryRunner.query(`
      DROP INDEX uq_feedback_processing_lease_token
    `);

    await queryRunner.query(`
      DROP INDEX idx_feedback_processing_expired_leases
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      DROP CONSTRAINT fk_feedback_processing_lease_event
    `);

    await queryRunner.query(`
      DROP INDEX uq_processing_outbox_job_event
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      DROP CONSTRAINT chk_feedback_processing_lease_state
    `);

    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      DROP COLUMN lease_event_id,
      DROP COLUMN lease_expires_at,
      DROP COLUMN lease_token
    `);
  }
}