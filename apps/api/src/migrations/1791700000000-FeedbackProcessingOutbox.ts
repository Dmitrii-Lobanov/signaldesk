import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingOutbox1791700000000 implements MigrationInterface {
  name = 'FeedbackProcessingOutbox1791700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE feedback
      ADD COLUMN content_revision integer NOT NULL DEFAULT 1
        CHECK (content_revision > 0)
    `);

    await queryRunner.query(`
      CREATE TABLE feedback_processing_jobs (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        workspace_id uuid NOT NULL,
        feedback_id uuid NOT NULL,
        content_revision integer NOT NULL CHECK (content_revision > 0),
        processor_version text NOT NULL,
        status text NOT NULL DEFAULT 'pending'
          CHECK (status IN (
            'pending', 'processing', 'retrying',
            'completed', 'failed', 'superseded'
          )),
        attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (workspace_id, feedback_id)
          REFERENCES feedback (workspace_id, id) ON DELETE CASCADE
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_feedback_processing_active_job
      ON feedback_processing_jobs (
        workspace_id, feedback_id, content_revision, processor_version
      )
      WHERE status IN ('pending', 'processing', 'retrying')
    `);

    await queryRunner.query(`
      CREATE TABLE processing_outbox (
        event_id uuid PRIMARY KEY,
        job_id uuid NOT NULL REFERENCES feedback_processing_jobs (id)
          ON DELETE CASCADE,
        exchange_name text NOT NULL,
        routing_key text NOT NULL,
        envelope jsonb NOT NULL,
        available_at timestamptz NOT NULL DEFAULT now(),
        lease_token uuid,
        lease_expires_at timestamptz,
        published_at timestamptz,
        CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_processing_outbox_due
      ON processing_outbox (available_at, event_id)
      WHERE published_at IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE processing_outbox');
    await queryRunner.query('DROP TABLE feedback_processing_jobs');
    await queryRunner.query('ALTER TABLE feedback DROP COLUMN content_revision');
  }
}