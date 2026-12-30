import { randomBytes, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  IntegrationCryptoService,
  type CredentialContext,
} from './integration-crypto.service.js';

describe('IntegrationCryptoService', () => {
  let service: IntegrationCryptoService;
  let context: CredentialContext;

  beforeEach(() => {
    vi.stubEnv(
      'INTEGRATION_ENCRYPTION_KEY_V1',
      randomBytes(32).toString('base64'),
    );

    service = new IntegrationCryptoService();

    context = {
      workspaceId: randomUUID(),
      integrationId: randomUUID(),
      credentialId: randomUUID(),
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('generates correctly formatted signing secrets', () => {
    const secret = service.generateSigningSecret();

    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
  });

  it('generates different signing secrets', () => {
    const secrets = new Set(
      Array.from({ length: 100 }, () => service.generateSigningSecret()),
    );

    expect(secrets.size).toBe(100);
  });

  it('encrypts and decrypts a signing secret', () => {
    const secret = service.generateSigningSecret();

    const encrypted = service.encryptSigningSecret(secret, context);

    expect(encrypted.encryptionKeyVersion).toBe(1);
    expect(encrypted.iv).toHaveLength(12);
    expect(encrypted.authTag).toHaveLength(16);

    expect(encrypted.ciphertext.equals(Buffer.from(secret))).toBe(false);

    expect(service.decryptSigningSecret(encrypted, context)).toBe(secret);
  });

  it('uses a fresh IV for each encryption', () => {
    const secret = service.generateSigningSecret();

    const first = service.encryptSigningSecret(secret, context);

    const second = service.encryptSigningSecret(secret, context);

    expect(first.iv.equals(second.iv)).toBe(false);

    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it('rejects modified ciphertext', () => {
    const encrypted = service.encryptSigningSecret(
      service.generateSigningSecret(),
      context,
    );

    encrypted.ciphertext[0] ^= 1;

    expect(() => service.decryptSigningSecret(encrypted, context)).toThrow(
      'Unable to decrypt integration credential',
    );
  });

  it('rejects modified authentication tags', () => {
    const encrypted = service.encryptSigningSecret(
      service.generateSigningSecret(),
      context,
    );

    encrypted.authTag[0] ^= 1;

    expect(() => service.decryptSigningSecret(encrypted, context)).toThrow(
      'Unable to decrypt integration credential',
    );
  });

  it.each(['workspaceId', 'integrationId', 'credentialId'] as const)(
    'rejects a different %s',
    (field) => {
      const encrypted = service.encryptSigningSecret(
        service.generateSigningSecret(),
        context,
      );

      const differentContext = {
        ...context,
        [field]: randomUUID(),
      };

      expect(() =>
        service.decryptSigningSecret(encrypted, differentContext),
      ).toThrow('Unable to decrypt integration credential');
    },
  );

  it('rejects an incorrect encryption key', () => {
    const encrypted = service.encryptSigningSecret(
      service.generateSigningSecret(),
      context,
    );

    vi.stubEnv(
      'INTEGRATION_ENCRYPTION_KEY_V1',
      randomBytes(32).toString('base64'),
    );

    expect(() => service.decryptSigningSecret(encrypted, context)).toThrow(
      'Unable to decrypt integration credential',
    );
  });

  it('rejects missing encryption configuration', () => {
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY_V1', undefined);

    expect(() => service.encryptSigningSecret('test', context)).toThrow(
      'Integration encryption key is not configured',
    );
  });

  it('rejects malformed encryption keys', () => {
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY_V1', 'invalid-key');

    expect(() => service.encryptSigningSecret('test', context)).toThrow(
      'Invalid integration encryption key',
    );
  });

  it('rejects unknown encryption key versions', () => {
    const encrypted = service.encryptSigningSecret(
      service.generateSigningSecret(),
      context,
    );

    encrypted.encryptionKeyVersion = 999;

    expect(() => service.decryptSigningSecret(encrypted, context)).toThrow(
      'Unsupported integration encryption key version',
    );
  });

  it('rejects empty signing secrets', () => {
    expect(() => service.encryptSigningSecret('', context)).toThrow(
      'Signing secret is required',
    );
  });
});
