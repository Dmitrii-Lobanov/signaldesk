import type { MigrationInterface, QueryRunner } from 'typeorm';

export class MalformedProcessingMessages1792100000000
  implements MigrationInterface
{
  name = 'MalformedProcessingMessages1792100000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE malformed_processing_messages (
        failure_id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),

        source_queue text NOT NULL,

        transport_message_id uuid,

        payload_digest text NOT NULL
          CHECK (payload_digest ~ '^[0-9a-f]{64}$'),

        payload_bytes integer NOT NULL
          CHECK (payload_bytes >= 0),

        error_code text NOT NULL
          CHECK (error_code IN (
            'INVALID_JSON',
            'INVALID_EVENT',
            'UNSUPPORTED_SCHEMA',
            'UNSUPPORTED_PROCESSOR',
            'PAYLOAD_TOO_LARGE'
          )),

        received_at timestamptz NOT NULL DEFAULT now(),

        recorded_at timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_malformed_processing_identity
      ON malformed_processing_messages (
        source_queue,
        transport_message_id,
        payload_digest
      )
      NULLS NOT DISTINCT
    `);

    await queryRunner.query(`
      ALTER TABLE processing_outbox
      ALTER COLUMN job_id DROP NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE processing_outbox
      ADD COLUMN malformed_failure_id uuid
        REFERENCES malformed_processing_messages (failure_id)
        ON DELETE CASCADE
    `);

    await queryRunner.query(`
      ALTER TABLE processing_outbox
      ADD CONSTRAINT chk_processing_outbox_owner
      CHECK (
        (job_id IS NOT NULL AND malformed_failure_id IS NULL)
        OR
        (job_id IS NULL AND malformed_failure_id IS NOT NULL)
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_malformed_failure_outbox
      ON processing_outbox (malformed_failure_id)
      WHERE malformed_failure_id IS NOT NULL
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE processing_outbox
      ALTER COLUMN job_id SET NOT NULL
    `);

    await queryRunner.query(`
      DROP INDEX uq_malformed_failure_outbox
    `);

    await queryRunner.query(`
      ALTER TABLE processing_outbox
      DROP CONSTRAINT chk_processing_outbox_owner
    `);

    await queryRunner.query(`
      ALTER TABLE processing_outbox
      DROP COLUMN malformed_failure_id
    `);

    await queryRunner.query(`
      DROP TABLE malformed_processing_messages
    `);
  }
}