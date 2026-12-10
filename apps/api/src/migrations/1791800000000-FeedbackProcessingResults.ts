import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingResults1791800000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingResults1791800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE feedback_processing_jobs
      ADD COLUMN result jsonb
    `);

    await queryRunner.query(`
      CREATE TABLE feedback_processing_receipts (
        event_id uuid PRIMARY KEY,
        job_id uuid NOT NULL REFERENCES feedback_processing_jobs (id)
          ON DELETE CASCADE,
        consumed_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE feedback_processing_receipts');
    await queryRunner.query(
      'ALTER TABLE feedback_processing_jobs DROP COLUMN result',
    );
  }
}