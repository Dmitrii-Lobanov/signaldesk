import { Module } from '@nestjs/common';

import { IntegrationCryptoService } from './integration-crypto.service.js';

import { WebhookSignatureService } from './webhook-signature.service.js';

import { WebhookIngestionService } from './webhook-ingestion.service.js';

import { WebhookController } from './webhook.controller.js';

@Module({
  controllers: [WebhookController],
  providers: [
    IntegrationCryptoService,
    WebhookSignatureService,
    WebhookIngestionService,
  ],
})
export class IntegrationsModule {}
