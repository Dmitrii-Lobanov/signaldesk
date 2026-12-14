import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingAttempts1791900000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingAttempts1791900000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE feedback_processing_attempts (
        event_id uuid PRIMARY KEY,
        job_id uuid NOT NULL
          REFERENCES feedback_processing_jobs (id)
          ON DELETE CASCADE,
        attempt integer NOT NULL CHECK (attempt > 0),
        error_code text NOT NULL,
        failed_at timestamptz NOT NULL DEFAULT now(),
        retry_at timestamptz,
        failure_id uuid UNIQUE,
        UNIQUE (job_id, attempt),
        CHECK ((retry_at IS NULL) = (failure_id IS NOT NULL))
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP TABLE feedback_processing_attempts',
    );
  }
}