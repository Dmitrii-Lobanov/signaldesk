import { randomUUID } from 'node:crypto';

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { DataSource, type EntityManager } from 'typeorm';

import type { WorkspaceRole } from '../workspaces/workspace-membership.entity.js';

import { IntegrationCryptoService } from './integration-crypto.service.js';

import {
  hasIntegrationPermission,
  type IntegrationPermission,
} from './integration.permissions.js';

import type {
  IntegrationCreationResult,
  IntegrationPage,
  IntegrationStatus,
  IntegrationSummary,
  IssuedIntegrationCredential,
  WebhookDeliverySummary,
} from './integration.types.js';

import type { CreateIntegrationDto } from './dto/create-integration.dto.js';
import type { ListIntegrationsDto } from './dto/list-integrations.dto.js';

interface IntegrationRow {
  id: string;
  workspace_id: string;
  name: string;
  provider: 'generic';
  status: IntegrationStatus;
  created_at: Date;
  updated_at: Date;
  disabled_at: Date | null;
}

interface DeliveryRow {
  id: string;
  integration_id: string;
  source_event_id: string;
  event_type: 'feedback.created';
  external_id: string | null;
  feedback_id: string;
  occurred_at: Date;
  received_at: Date;
}

const INTEGRATION_COLUMNS = `
  id,
  workspace_id,
  name,
  provider,
  status,
  created_at,
  updated_at,
  disabled_at
`;

@Injectable()
export class IntegrationManagementService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cryptoService: IntegrationCryptoService,
  ) {}

  private async authorize(
    manager: EntityManager,
    workspaceId: string,
    userId: string,
    permission: IntegrationPermission,
  ): Promise<void> {
    const rows = (await manager.query(
      `SELECT role
       FROM workspace_memberships
       WHERE workspace_id = $1
         AND user_id = $2
       FOR SHARE`,
      [workspaceId, userId],
    )) as Array<{ role: WorkspaceRole }>;

    const membership = rows[0];

    if (!membership || !hasIntegrationPermission(membership.role, permission)) {
      throw new ForbiddenException('Integration access denied');
    }
  }

  private assertCredentialConfiguration(): void {
    try {
      this.cryptoService.validateConfiguration();
    } catch {
      throw new ServiceUnavailableException(
        'Integration credential issuance is unavailable',
      );
    }
  }

  private toSummary(row: IntegrationRow): IntegrationSummary {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      provider: row.provider,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      disabledAt: row.disabled_at?.toISOString() ?? null,
    };
  }

  private async findIntegration(
    manager: EntityManager,
    workspaceId: string,
    integrationId: string,
    lock = false,
  ): Promise<IntegrationRow> {
    const rows = (await manager.query(
      `SELECT ${INTEGRATION_COLUMNS}
       FROM integrations
       WHERE workspace_id = $1
         AND id = $2
       ${lock ? 'FOR UPDATE' : ''}`,
      [workspaceId, integrationId],
    )) as IntegrationRow[];

    const integration = rows[0];

    if (!integration) {
      throw new NotFoundException('Integration not found');
    }

    return integration;
  }

  private async issueCredential(
    manager: EntityManager,
    workspaceId: string,
    integrationId: string,
    userId: string,
  ): Promise<IssuedIntegrationCredential> {
    const credentialId = randomUUID();

    const signingSecret = this.cryptoService.generateSigningSecret();

    const encrypted = this.cryptoService.encryptSigningSecret(signingSecret, {
      workspaceId,
      integrationId,
      credentialId,
    });

    const rows = (await manager.query(
      `INSERT INTO integration_credentials (
         id,
         workspace_id,
         integration_id,
         secret_ciphertext,
         secret_iv,
         secret_auth_tag,
         encryption_key_version,
         created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, created_at`,
      [
        credentialId,
        workspaceId,
        integrationId,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.authTag,
        encrypted.encryptionKeyVersion,
        userId,
      ],
    )) as Array<{
      id: string;
      created_at: Date;
    }>;

    const credential = rows[0];

    if (!credential) {
      throw new Error('Unable to issue integration credential');
    }

    return {
      credentialId: credential.id,
      signingSecret,
      createdAt: credential.created_at.toISOString(),
    };
  }

  private async revokeCredentials(
    manager: EntityManager,
    workspaceId: string,
    integrationId: string,
    userId: string,
  ): Promise<void> {
    await manager.query(
      `UPDATE integration_credentials
       SET revoked_at = clock_timestamp(),
           revoked_by = $3
       WHERE workspace_id = $1
         AND integration_id = $2
         AND revoked_at IS NULL`,
      [workspaceId, integrationId, userId],
    );
  }

  async list(
    workspaceId: string,
    userId: string,
    query: ListIntegrationsDto,
  ): Promise<IntegrationPage<IntegrationSummary>> {
    return this.dataSource.transaction(async (manager) => {
      await this.authorize(manager, workspaceId, userId, 'integration.read');

      const rows = (await manager.query(
        `SELECT ${INTEGRATION_COLUMNS}
         FROM integrations
         WHERE workspace_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2
         OFFSET $3`,
        [workspaceId, query.limit + 1, query.offset],
      )) as IntegrationRow[];

      return {
        items: rows.slice(0, query.limit).map((row) => this.toSummary(row)),
        limit: query.limit,
        offset: query.offset,
        hasMore: rows.length > query.limit,
      };
    });
  }

  async create(
    workspaceId: string,
    userId: string,
    input: CreateIntegrationDto,
  ): Promise<IntegrationCreationResult> {
    return this.dataSource.transaction(async (manager) => {
      await this.authorize(manager, workspaceId, userId, 'integration.create');

      this.assertCredentialConfiguration();

      const rows = (await manager.query(
        `INSERT INTO integrations (
           workspace_id,
           name,
           created_by
         )
         VALUES ($1, $2, $3)
         RETURNING ${INTEGRATION_COLUMNS}`,
        [workspaceId, input.name, userId],
      )) as IntegrationRow[];

      const integration = rows[0];

      if (!integration) {
        throw new Error('Unable to create integration');
      }

      const credential = await this.issueCredential(
        manager,
        integration.workspace_id,
        integration.id,
        userId,
      );

      return {
        integration: this.toSummary(integration),
        credential,
      };
    });
  }

  async disable(
    workspaceId: string,
    integrationId: string,
    userId: string,
  ): Promise<IntegrationSummary> {
    return this.dataSource.transaction(async (manager) => {
      await this.authorize(manager, workspaceId, userId, 'integration.disable');

      const integration = await this.findIntegration(
        manager,
        workspaceId,
        integrationId,
        true,
      );

      await this.revokeCredentials(
        manager,
        integration.workspace_id,
        integration.id,
        userId,
      );

      if (integration.status === 'disabled') {
        return this.toSummary(integration);
      }

      const rows = (await manager.query(
        `UPDATE integrations
         SET status = 'disabled',
             disabled_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE workspace_id = $1
           AND id = $2
         RETURNING ${INTEGRATION_COLUMNS}`,
        [workspaceId, integrationId],
      )) as IntegrationRow[];

      const updated = rows[0];

      if (!updated) {
        throw new Error('Unable to disable integration');
      }

      return this.toSummary(updated);
    });
  }

  async rotate(
    workspaceId: string,
    integrationId: string,
    userId: string,
  ): Promise<IssuedIntegrationCredential> {
    return this.dataSource.transaction(async (manager) => {
      await this.authorize(manager, workspaceId, userId, 'integration.rotate');

      const integration = await this.findIntegration(
        manager,
        workspaceId,
        integrationId,
        true,
      );

      if (integration.status !== 'active') {
        throw new ConflictException(
          'Disabled integrations cannot rotate credentials',
        );
      }

      this.assertCredentialConfiguration();

      await this.revokeCredentials(
        manager,
        integration.workspace_id,
        integration.id,
        userId,
      );

      const credential = await this.issueCredential(
        manager,
        integration.workspace_id,
        integration.id,
        userId,
      );

      await manager.query(
        `UPDATE integrations
         SET updated_at = clock_timestamp()
         WHERE workspace_id = $1
           AND id = $2`,
        [workspaceId, integrationId],
      );

      return credential;
    });
  }

  async deliveries(
    workspaceId: string,
    integrationId: string,
    userId: string,
    query: ListIntegrationsDto,
  ): Promise<IntegrationPage<WebhookDeliverySummary>> {
    return this.dataSource.transaction(async (manager) => {
      await this.authorize(
        manager,
        workspaceId,
        userId,
        'integration.deliveries.read',
      );

      await this.findIntegration(manager, workspaceId, integrationId);

      const rows = (await manager.query(
        `SELECT
           id,
           integration_id,
           source_event_id,
           event_type,
           external_id,
           feedback_id,
           occurred_at,
           received_at
         FROM webhook_deliveries
         WHERE workspace_id = $1
           AND integration_id = $2
         ORDER BY received_at DESC, id DESC
         LIMIT $3
         OFFSET $4`,
        [workspaceId, integrationId, query.limit + 1, query.offset],
      )) as DeliveryRow[];

      return {
        items: rows.slice(0, query.limit).map((row) => ({
          id: row.id,
          integrationId: row.integration_id,
          sourceEventId: row.source_event_id,
          eventType: row.event_type,
          externalId: row.external_id,
          feedbackId: row.feedback_id,
          occurredAt: row.occurred_at.toISOString(),
          receivedAt: row.received_at.toISOString(),
        })),
        limit: query.limit,
        offset: query.offset,
        hasMore: rows.length > query.limit,
      };
    });
  }
}
