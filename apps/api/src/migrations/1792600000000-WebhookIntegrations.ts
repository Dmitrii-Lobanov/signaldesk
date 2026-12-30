import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WebhookIntegrations1792600000000
  implements MigrationInterface
{
  name = 'WebhookIntegrations1792600000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE integrations (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),

        workspace_id uuid NOT NULL,

        name varchar(120) NOT NULL,

        provider varchar(50) NOT NULL DEFAULT 'generic',

        status text NOT NULL DEFAULT 'active',

        created_by text NOT NULL,

        created_at timestamptz NOT NULL DEFAULT now(),

        updated_at timestamptz NOT NULL DEFAULT now(),

        disabled_at timestamptz,

        CONSTRAINT fk_integrations_workspace
          FOREIGN KEY (workspace_id)
          REFERENCES workspaces (id)
          ON DELETE CASCADE,

        CONSTRAINT uq_integrations_workspace_id
          UNIQUE (workspace_id, id),

        CONSTRAINT chk_integrations_name
          CHECK (length(btrim(name)) > 0),

        CONSTRAINT chk_integrations_provider
          CHECK (provider IN ('generic')),

        CONSTRAINT chk_integrations_status
          CHECK (status IN ('active', 'disabled')),

        CONSTRAINT chk_integrations_disabled_at
          CHECK (
            (status = 'active' AND disabled_at IS NULL)
            OR
            (status = 'disabled' AND disabled_at IS NOT NULL)
          )
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_integrations_workspace_created
      ON integrations (
        workspace_id,
        created_at DESC,
        id DESC
      )
    `);

    await queryRunner.query(`
      CREATE TABLE integration_credentials (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),

        workspace_id uuid NOT NULL,

        integration_id uuid NOT NULL,

        secret_ciphertext bytea NOT NULL,

        secret_iv bytea NOT NULL,

        secret_auth_tag bytea NOT NULL,

        encryption_key_version integer NOT NULL,

        created_by text NOT NULL,

        created_at timestamptz NOT NULL DEFAULT now(),

        revoked_at timestamptz,

        revoked_by text,

        CONSTRAINT fk_integration_credentials_integration
          FOREIGN KEY (workspace_id, integration_id)
          REFERENCES integrations (workspace_id, id)
          ON DELETE CASCADE,

        CONSTRAINT chk_integration_credentials_ciphertext
          CHECK (octet_length(secret_ciphertext) > 0),

        CONSTRAINT chk_integration_credentials_iv
          CHECK (octet_length(secret_iv) = 12),

        CONSTRAINT chk_integration_credentials_auth_tag
          CHECK (octet_length(secret_auth_tag) = 16),

        CONSTRAINT chk_integration_credentials_key_version
          CHECK (encryption_key_version > 0),

        CONSTRAINT chk_integration_credentials_revocation
          CHECK (
            (revoked_at IS NULL AND revoked_by IS NULL)
            OR
            (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
          )
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_integration_credentials_active
      ON integration_credentials (integration_id)
      WHERE revoked_at IS NULL
    `);

    await queryRunner.query(`
      CREATE INDEX idx_integration_credentials_history
      ON integration_credentials (
        workspace_id,
        integration_id,
        created_at DESC
      )
    `);

    await queryRunner.query(`
      CREATE TABLE webhook_deliveries (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),

        workspace_id uuid NOT NULL,

        integration_id uuid NOT NULL,

        source_event_id varchar(255) NOT NULL,

        event_type varchar(100) NOT NULL,

        external_id varchar(255),

        feedback_id uuid NOT NULL,

        payload_sha256 bytea NOT NULL,

        occurred_at timestamptz NOT NULL,

        received_at timestamptz NOT NULL DEFAULT now(),

        CONSTRAINT fk_webhook_deliveries_integration
          FOREIGN KEY (workspace_id, integration_id)
          REFERENCES integrations (workspace_id, id)
          ON DELETE RESTRICT,

        CONSTRAINT fk_webhook_deliveries_feedback
          FOREIGN KEY (workspace_id, feedback_id)
          REFERENCES feedback (workspace_id, id)
          ON DELETE RESTRICT,

        CONSTRAINT uq_webhook_deliveries_event
          UNIQUE (integration_id, source_event_id),

        CONSTRAINT uq_webhook_deliveries_feedback
          UNIQUE (workspace_id, feedback_id),

        CONSTRAINT chk_webhook_deliveries_event_id
          CHECK (length(btrim(source_event_id)) > 0),

        CONSTRAINT chk_webhook_deliveries_event_type
          CHECK (event_type IN ('feedback.created')),

        CONSTRAINT chk_webhook_deliveries_external_id
          CHECK (
            external_id IS NULL
            OR length(btrim(external_id)) > 0
          ),

        CONSTRAINT chk_webhook_deliveries_payload_sha256
          CHECK (octet_length(payload_sha256) = 32)
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_webhook_deliveries_integration_history
      ON webhook_deliveries (
        workspace_id,
        integration_id,
        received_at DESC,
        id DESC
      )
    `);

    await queryRunner.query(`
      CREATE INDEX idx_webhook_deliveries_workspace_history
      ON webhook_deliveries (
        workspace_id,
        received_at DESC,
        id DESC
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE webhook_deliveries
    `);

    await queryRunner.query(`
      DROP TABLE integration_credentials
    `);

    await queryRunner.query(`
      DROP TABLE integrations
    `);
  }
}