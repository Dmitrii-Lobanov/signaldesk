import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FeedbackProcessingNotifications1792500000000
  implements MigrationInterface
{
  name = 'FeedbackProcessingNotifications1792500000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE FUNCTION notify_feedback_processing_changed()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      DECLARE
        target_workspace_id uuid;
        target_feedback_id uuid;
      BEGIN
        IF TG_TABLE_NAME = 'feedback_processing_jobs' THEN
          target_workspace_id := NEW.workspace_id;
          target_feedback_id := NEW.feedback_id;

        ELSIF TG_TABLE_NAME = 'feedback_processing_quarantine' THEN
          SELECT
            j.workspace_id,
            j.feedback_id
          INTO
            target_workspace_id,
            target_feedback_id
          FROM feedback_processing_jobs j
          WHERE j.id = NEW.job_id;

          IF NOT FOUND THEN
            RAISE EXCEPTION
              'Processing job missing for quarantine notification';
          END IF;

        ELSE
          RAISE EXCEPTION
            'Unsupported processing notification table: %',
            TG_TABLE_NAME;
        END IF;

        PERFORM pg_notify(
          'signaldesk_processing_v1',
          json_build_object(
            'schemaVersion', 1,
            'workspaceId', target_workspace_id,
            'feedbackId', target_feedback_id
          )::text
        );

        RETURN NEW;
      END;
      $$
    `);

    await queryRunner.query(`
      CREATE TRIGGER trg_processing_job_created
      AFTER INSERT
      ON feedback_processing_jobs
      FOR EACH ROW
      EXECUTE FUNCTION notify_feedback_processing_changed()
    `);

    await queryRunner.query(`
      CREATE TRIGGER trg_processing_job_changed
      AFTER UPDATE OF status, attempt
      ON feedback_processing_jobs
      FOR EACH ROW
      WHEN (
        OLD.status IS DISTINCT FROM NEW.status
        OR OLD.attempt IS DISTINCT FROM NEW.attempt
      )
      EXECUTE FUNCTION notify_feedback_processing_changed()
    `);

    await queryRunner.query(`
      CREATE TRIGGER trg_processing_quarantine_created
      AFTER INSERT
      ON feedback_processing_quarantine
      FOR EACH ROW
      EXECUTE FUNCTION notify_feedback_processing_changed()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER trg_processing_quarantine_created
      ON feedback_processing_quarantine
    `);

    await queryRunner.query(`
      DROP TRIGGER trg_processing_job_changed
      ON feedback_processing_jobs
    `);

    await queryRunner.query(`
      DROP TRIGGER trg_processing_job_created
      ON feedback_processing_jobs
    `);

    await queryRunner.query(`
      DROP FUNCTION notify_feedback_processing_changed()
    `);
  }
}