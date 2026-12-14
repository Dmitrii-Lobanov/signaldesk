import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingQuarantine1792000000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingQuarantine1792000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE feedback_processing_quarantine (
        failure_id uuid PRIMARY KEY
          REFERENCES feedback_processing_attempts (failure_id)
          ON DELETE CASCADE,

        event_id uuid NOT NULL UNIQUE,

        job_id uuid NOT NULL
          REFERENCES feedback_processing_jobs (id)
          ON DELETE CASCADE,

        recorded_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_feedback_quarantine_job
      ON feedback_processing_quarantine (job_id)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP TABLE feedback_processing_quarantine',
    );
  }
}