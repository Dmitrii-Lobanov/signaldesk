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

  validateConfiguration(): void {
    this.getEncryptionKey(CURRENT_KEY_VERSION);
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
