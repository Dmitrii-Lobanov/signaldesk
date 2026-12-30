import { NotFoundException } from '@nestjs/common';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IntegrationCryptoService } from './integration-crypto.service.js';

import {
  WebhookRateLimitException,
  WebhookRateLimitService,
} from './webhook-rate-limit.service.js';

describe('WebhookRateLimitService', () => {
  function createService() {
    return new WebhookRateLimitService(new IntegrationCryptoService());
  }

  beforeEach(() => {
    vi.useFakeTimers();

    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    vi.stubEnv('WEBHOOK_INGESTION_ENABLED', 'true');

    vi.stubEnv(
      'INTEGRATION_ENCRYPTION_KEY_V1',
      Buffer.alloc(32, 1).toString('base64'),
    );

    vi.stubEnv('WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE', '3');

    vi.stubEnv('WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE', '2');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('disables ingestion by default', () => {
    vi.stubEnv('WEBHOOK_INGESTION_ENABLED', undefined);
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY_V1', undefined);

    const service = createService();

    expect(() => service.assertGlobalCapacity()).toThrow(NotFoundException);
  });

  it('rejects invalid feature flag values', () => {
    vi.stubEnv('WEBHOOK_INGESTION_ENABLED', 'yes');

    expect(createService).toThrow('WEBHOOK_INGESTION_ENABLED');
  });

  it('requires an encryption key when enabled', () => {
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY_V1', undefined);

    expect(createService).toThrow(
      'Integration encryption key is not configured',
    );
  });

  it('rejects malformed encryption keys when enabled', () => {
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY_V1', 'invalid');

    expect(createService).toThrow('Invalid integration encryption key');
  });

  it.each(['0', '-1', '1.5', 'abc', ''])(
    'rejects invalid global limit %s',
    (value) => {
      vi.stubEnv('WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE', value);

      expect(createService).toThrow('WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE');
    },
  );

  it('rejects invalid integration limits', () => {
    vi.stubEnv('WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE', '0');

    expect(createService).toThrow('WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE');
  });

  it('enforces global capacity', () => {
    const service = createService();

    service.assertGlobalCapacity();
    service.assertGlobalCapacity();
    service.assertGlobalCapacity();

    expect(() => service.assertGlobalCapacity()).toThrow(
      WebhookRateLimitException,
    );
  });

  it('restores global capacity after one minute', () => {
    const service = createService();

    service.assertGlobalCapacity();
    service.assertGlobalCapacity();
    service.assertGlobalCapacity();

    vi.advanceTimersByTime(60_000);

    expect(() => service.assertGlobalCapacity()).not.toThrow();
  });

  it('isolates integration capacity', () => {
    const service = createService();

    service.assertIntegrationCapacity('integration-a');
    service.assertIntegrationCapacity('integration-a');

    expect(() => service.assertIntegrationCapacity('integration-a')).toThrow(
      WebhookRateLimitException,
    );

    expect(() =>
      service.assertIntegrationCapacity('integration-b'),
    ).not.toThrow();
  });

  it('returns the remaining retry delay', () => {
    const service = createService();

    service.assertIntegrationCapacity('integration-a');
    service.assertIntegrationCapacity('integration-a');

    vi.advanceTimersByTime(15_000);

    expect.assertions(2);

    try {
      service.assertIntegrationCapacity('integration-a');
    } catch (error) {
      expect(error).toBeInstanceOf(WebhookRateLimitException);

      expect((error as WebhookRateLimitException).retryAfterSeconds).toBe(45);
    }
  });

  it('restores integration capacity after expiration', () => {
    const service = createService();

    service.assertIntegrationCapacity('integration-a');
    service.assertIntegrationCapacity('integration-a');

    vi.advanceTimersByTime(60_000);

    expect(() =>
      service.assertIntegrationCapacity('integration-a'),
    ).not.toThrow();
  });

  it('bounds tracked integrations and recovers expired capacity', () => {
    const service = createService();

    for (let index = 0; index < 5000; index += 1) {
      service.assertIntegrationCapacity(`integration-${index}`);
    }

    expect(() => service.assertIntegrationCapacity('overflow')).toThrow(
      WebhookRateLimitException,
    );

    vi.advanceTimersByTime(60_000);

    expect(() => service.assertIntegrationCapacity('overflow')).not.toThrow();
  });
});
