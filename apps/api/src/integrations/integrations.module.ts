import { Module } from '@nestjs/common';

import { IntegrationCryptoService } from './integration-crypto.service.js';
import { WebhookController } from './webhook.controller.js';
import { WebhookIngestionService } from './webhook-ingestion.service.js';
import { WebhookRateLimitFilter } from './webhook-rate-limit.filter.js';
import { WebhookRateLimitGuard } from './webhook-rate-limit.guard.js';
import { WebhookRateLimitService } from './webhook-rate-limit.service.js';
import { WebhookSignatureService } from './webhook-signature.service.js';

@Module({
  controllers: [WebhookController],
  providers: [
    IntegrationCryptoService,
    WebhookSignatureService,
    WebhookIngestionService,
    WebhookRateLimitService,
    WebhookRateLimitGuard,
    WebhookRateLimitFilter,
  ],
})
export class IntegrationsModule {}
