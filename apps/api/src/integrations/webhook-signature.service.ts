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
