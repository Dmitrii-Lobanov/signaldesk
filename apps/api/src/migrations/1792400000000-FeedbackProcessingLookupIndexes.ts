import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingLookupIndexes1792400000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingLookupIndexes1792400000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX idx_processing_completed_fingerprint
      ON feedback_processing_jobs (
        workspace_id,
        processor_version,
        (result->>'fingerprint'),
        feedback_id,
        content_revision
      )
      WHERE status = 'completed'
    `);

    await queryRunner.query(`
      CREATE INDEX idx_processing_job_revision_lookup
      ON feedback_processing_jobs (
        workspace_id,
        feedback_id,
        content_revision,
        processor_version
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX idx_processing_job_revision_lookup
    `);

    await queryRunner.query(`
      DROP INDEX idx_processing_completed_fingerprint
    `);
  }
}