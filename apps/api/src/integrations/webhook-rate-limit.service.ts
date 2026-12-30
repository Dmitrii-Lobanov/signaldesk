import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { IntegrationCryptoService } from './integration-crypto.service.js';

interface Bucket {
  requests: number;
  resetsAt: number;
}

const WINDOW_MS = 60_000;
const MAX_INTEGRATIONS = 5_000;

export class WebhookRateLimitException extends HttpException {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      'Webhook request limit reached. Try again later.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

function readPositiveInteger(name: string, fallback: number): number {
  const configured = process.env[name];

  if (configured === undefined) {
    return fallback;
  }

  const value = Number(configured);

  if (!/^[1-9]\d*$/.test(configured) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

@Injectable()
export class WebhookRateLimitService {
  private readonly integrations = new Map<string, Bucket>();

  private globalBucket: Bucket | undefined;

  private readonly enabled: boolean;
  private readonly globalLimit: number;
  private readonly integrationLimit: number;

  constructor(cryptoService: IntegrationCryptoService) {
    const enabled = process.env.WEBHOOK_INGESTION_ENABLED;

    if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') {
      throw new Error('WEBHOOK_INGESTION_ENABLED must be true or false');
    }

    this.enabled = enabled === 'true';

    this.globalLimit = readPositiveInteger(
      'WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE',
      600,
    );

    this.integrationLimit = readPositiveInteger(
      'WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE',
      60,
    );

    if (this.enabled) {
      cryptoService.validateConfiguration();
    }
  }

  private consume(bucket: Bucket, limit: number, now: number): void {
    if (bucket.requests >= limit) {
      throw new WebhookRateLimitException(
        Math.max(1, Math.ceil((bucket.resetsAt - now) / 1000)),
      );
    }

    bucket.requests += 1;
  }

  assertGlobalCapacity(): void {
    if (!this.enabled) {
      throw new NotFoundException();
    }

    const now = Date.now();

    if (!this.globalBucket || now >= this.globalBucket.resetsAt) {
      this.globalBucket = {
        requests: 0,
        resetsAt: now + WINDOW_MS,
      };
    }

    this.consume(this.globalBucket, this.globalLimit, now);
  }

  assertIntegrationCapacity(integrationId: string): void {
    const now = Date.now();

    let bucket = this.integrations.get(integrationId);

    if (!bucket || now >= bucket.resetsAt) {
      if (this.integrations.size >= MAX_INTEGRATIONS) {
        for (const [id, candidate] of this.integrations) {
          if (now >= candidate.resetsAt) {
            this.integrations.delete(id);
          }
        }
      }

      if (
        !this.integrations.has(integrationId) &&
        this.integrations.size >= MAX_INTEGRATIONS
      ) {
        throw new WebhookRateLimitException(60);
      }

      bucket = {
        requests: 0,
        resetsAt: now + WINDOW_MS,
      };

      this.integrations.set(integrationId, bucket);
    }

    this.consume(bucket, this.integrationLimit, now);
  }
}
