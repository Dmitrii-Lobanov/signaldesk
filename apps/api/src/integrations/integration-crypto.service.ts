import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedSigningSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  encryptionKeyVersion: number;
}

export interface CredentialContext {
  workspaceId: string;
  integrationId: string;
  credentialId: string;
}

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const CURRENT_KEY_VERSION = 1;

@Injectable()
export class IntegrationCryptoService {
  generateSigningSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  private getEncryptionKey(version: number): Buffer {
    if (version !== 1) {
      throw new Error('Unsupported integration encryption key version');
    }

    const encodedKey = process.env.INTEGRATION_ENCRYPTION_KEY_V1;

    if (!encodedKey) {
      throw new Error('Integration encryption key is not configured');
    }

    const key = Buffer.from(encodedKey, 'base64');

    if (key.length !== KEY_LENGTH || key.toString('base64') !== encodedKey) {
      throw new Error('Invalid integration encryption key');
    }

    return key;
  }

  private additionalData(context: CredentialContext, version: number): Buffer {
    return Buffer.from(
      JSON.stringify([
        'signaldesk-integration-credential',
        version,
        context.workspaceId,
        context.integrationId,
        context.credentialId,
      ]),
      'utf8',
    );
  }

  encryptSigningSecret(
    secret: string,
    context: CredentialContext,
  ): EncryptedSigningSecret {
    if (!secret) {
      throw new Error('Signing secret is required');
    }

    const key = this.getEncryptionKey(CURRENT_KEY_VERSION);
    const iv = randomBytes(IV_LENGTH);

    const cipher = createCipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });

    cipher.setAAD(this.additionalData(context, CURRENT_KEY_VERSION));

    const ciphertext = Buffer.concat([
      cipher.update(secret, 'utf8'),
      cipher.final(),
    ]);

    return {
      ciphertext,
      iv,
      authTag: cipher.getAuthTag(),
      encryptionKeyVersion: CURRENT_KEY_VERSION,
    };
  }

  decryptSigningSecret(
    encrypted: EncryptedSigningSecret,
    context: CredentialContext,
  ): string {
    const key = this.getEncryptionKey(encrypted.encryptionKeyVersion);

    if (
      encrypted.iv.length !== IV_LENGTH ||
      encrypted.authTag.length !== AUTH_TAG_LENGTH ||
      encrypted.ciphertext.length === 0
    ) {
      throw new Error('Invalid encrypted credential');
    }

    try {
      const decipher = createDecipheriv(ALGORITHM, key, encrypted.iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });

      decipher.setAAD(
        this.additionalData(context, encrypted.encryptionKeyVersion),
      );

      decipher.setAuthTag(encrypted.authTag);

      return Buffer.concat([
        decipher.update(encrypted.ciphertext),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error('Unable to decrypt integration credential');
    }
  }
}
import { Injectable } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

export interface VerifyWebhookSignatureInput {
  rawBody: Buffer;
  timestamp: string;
  signature: string;
  signingSecret: string;
}

@Injectable()
export class WebhookSignatureService {
  private createDigest(
    rawBody: Buffer,
    timestamp: string,
    signingSecret: string,
  ): Buffer {
    return createHmac('sha256', signingSecret)
      .update(timestamp, 'utf8')
      .update('.', 'utf8')
      .update(rawBody)
      .digest();
  }

  verify(input: VerifyWebhookSignatureInput): boolean {
    const { rawBody, timestamp, signature, signingSecret } = input;

    if (
      !Buffer.isBuffer(rawBody) ||
      rawBody.length === 0 ||
      !signingSecret ||
      typeof timestamp !== 'string' ||
      typeof signature !== 'string'
    ) {
      return false;
    }

    if (!/^[1-9]\d{9}$/.test(timestamp)) {
      return false;
    }

    if (!/^v1=[a-f0-9]{64}$/.test(signature)) {
      return false;
    }

    const timestampSeconds = Number(timestamp);
    const currentSeconds = Math.floor(Date.now() / 1000);

    if (
      Math.abs(currentSeconds - timestampSeconds) >
      WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS
    ) {
      return false;
    }

    const expected = this.createDigest(rawBody, timestamp, signingSecret);

    const received = Buffer.from(signature.slice(3), 'hex');

    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  }

  payloadDigest(rawBody: Buffer): Buffer {
    return createHash('sha256').update(rawBody).digest();
  }
}
