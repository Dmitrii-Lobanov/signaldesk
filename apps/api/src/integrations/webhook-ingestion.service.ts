import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { enqueueFeedbackProcessing } from '../processing/enqueue-feedback-processing.js';
import { IntegrationCryptoService } from './integration-crypto.service.js';
import { WebhookSignatureService } from './webhook-signature.service.js';
import { parseWebhookPayload } from './webhook-payload.js';
import type { WebhookAcceptanceResult } from './integration.types.js';
import { WebhookRateLimitService } from './webhook-rate-limit.service.js';

interface IntegrationCredentialRow {
  workspace_id: string;
  integration_id: string;
  credential_id: string;
  secret_ciphertext: Buffer;
  secret_iv: Buffer;
  secret_auth_tag: Buffer;
  encryption_key_version: number;
}

interface ExistingDeliveryRow {
  id: string;
  feedback_id: string;
  payload_sha256: Buffer;
}

interface WebhookRequest {
  integrationId: string;
  timestamp: string;
  signature: string;
  rawBody: Buffer;
  payload: unknown;
}

@Injectable()
export class WebhookIngestionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cryptoService: IntegrationCryptoService,
    private readonly signatureService: WebhookSignatureService,
    private readonly rateLimit: WebhookRateLimitService,
  ) {}

  async accept(request: WebhookRequest): Promise<WebhookAcceptanceResult> {
    return this.dataSource.transaction(async (manager) => {
      const credentials = (await manager.query(
        `SELECT
           i.workspace_id,
           i.id AS integration_id,
           c.id AS credential_id,
           c.secret_ciphertext,
           c.secret_iv,
           c.secret_auth_tag,
           c.encryption_key_version
         FROM integrations i
         JOIN integration_credentials c
           ON c.workspace_id = i.workspace_id
          AND c.integration_id = i.id
         WHERE i.id = $1
           AND i.status = 'active'
           AND c.revoked_at IS NULL
         FOR SHARE OF i, c`,
        [request.integrationId],
      )) as IntegrationCredentialRow[];

      const credential = credentials[0];

      if (!credential) {
        throw new UnauthorizedException('Invalid webhook credentials');
      }

      const signingSecret = this.cryptoService.decryptSigningSecret(
        {
          ciphertext: credential.secret_ciphertext,
          iv: credential.secret_iv,
          authTag: credential.secret_auth_tag,
          encryptionKeyVersion: credential.encryption_key_version,
        },
        {
          workspaceId: credential.workspace_id,
          integrationId: credential.integration_id,
          credentialId: credential.credential_id,
        },
      );

      const valid = this.signatureService.verify({
        rawBody: request.rawBody,
        timestamp: request.timestamp,
        signature: request.signature,
        signingSecret,
      });

      if (!valid) {
        throw new UnauthorizedException('Invalid webhook credentials');
      }

      this.rateLimit.assertIntegrationCapacity(credential.integration_id);

      const event = parseWebhookPayload(request.payload);

      const payloadDigest = this.signatureService.payloadDigest(
        request.rawBody,
      );

      const workspaceId = credential.workspace_id;
      const integrationId = credential.integration_id;

      // Serialize concurrent attempts for the same source event.
      // PostgreSQL releases this lock when the transaction ends.
      await manager.query(
        `SELECT pg_advisory_xact_lock(
           hashtextextended($1::text, 0)
         )`,
        [`signaldesk-webhook:${integrationId}:${event.eventId}`],
      );

      const deliveries = (await manager.query(
        `SELECT
           id,
           feedback_id,
           payload_sha256
         FROM webhook_deliveries
         WHERE workspace_id = $1
           AND integration_id = $2
           AND source_event_id = $3`,
        [workspaceId, integrationId, event.eventId],
      )) as ExistingDeliveryRow[];

      const existing = deliveries[0];

      if (existing) {
        if (!existing.payload_sha256.equals(payloadDigest)) {
          throw new ConflictException(
            'Event ID already accepted with a different payload',
          );
        }

        return {
          deliveryId: existing.id,
          feedbackId: existing.feedback_id,
          duplicate: true,
        };
      }

      const insertedFeedback = (await manager.query(
        `INSERT INTO feedback (
           workspace_id,
           source,
           content,
           occurred_at
         )
         VALUES ($1, 'webhook', $2, $3)
         RETURNING id, content_revision`,
        [workspaceId, event.data.content, event.occurredAt],
      )) as Array<{
        id: string;
        content_revision: number;
      }>;

      const feedback = insertedFeedback[0];

      if (!feedback) {
        throw new Error('Unable to create webhook feedback');
      }

      await enqueueFeedbackProcessing(
        manager,
        workspaceId,
        feedback.id,
        feedback.content_revision,
      );

      const insertedDelivery = (await manager.query(
        `INSERT INTO webhook_deliveries (
           workspace_id,
           integration_id,
           source_event_id,
           event_type,
           external_id,
           feedback_id,
           payload_sha256,
           occurred_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          workspaceId,
          integrationId,
          event.eventId,
          event.type,
          event.data.externalId ?? null,
          feedback.id,
          payloadDigest,
          event.occurredAt,
        ],
      )) as Array<{ id: string }>;

      const delivery = insertedDelivery[0];

      if (!delivery) {
        throw new Error('Unable to record webhook delivery');
      }

      return {
        deliveryId: delivery.id,
        feedbackId: feedback.id,
        duplicate: false,
      };
    });
  }
}
