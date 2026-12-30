import { createHmac, randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebhookSignatureService } from './webhook-signature.service.js';

describe('WebhookSignatureService', () => {
  const service = new WebhookSignatureService();

  const now = 1798502400;

  const secret = randomBytes(32).toString('base64url');

  const body = Buffer.from(
    JSON.stringify({
      eventId: 'ticket-123',
      type: 'feedback.created',
      data: {
        content: 'Export button does not work',
      },
    }),
  );

  function sign(
    rawBody: Buffer,
    timestamp: string,
    signingSecret = secret,
  ): string {
    const digest = createHmac('sha256', signingSecret)
      .update(Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]))
      .digest('hex');

    return `v1=${digest}`;
  }

  function verifyAt(offsetSeconds: number): boolean {
    const timestamp = String(now + offsetSeconds);

    return service.verify({
      rawBody: body,
      timestamp,
      signature: sign(body, timestamp),
      signingSecret: secret,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now * 1000));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('accepts a valid signature', () => {
    expect(verifyAt(0)).toBe(true);
  });

  it('accepts the lower timestamp boundary', () => {
    expect(verifyAt(-300)).toBe(true);
  });

  it('accepts the upper timestamp boundary', () => {
    expect(verifyAt(300)).toBe(true);
  });

  it('rejects expired timestamps', () => {
    expect(verifyAt(-301)).toBe(false);
  });

  it('rejects excessive future timestamps', () => {
    expect(verifyAt(301)).toBe(false);
  });

  it('rejects modified request bodies', () => {
    const timestamp = String(now);

    expect(
      service.verify({
        rawBody: Buffer.from('{"modified":true}'),
        timestamp,
        signature: sign(body, timestamp),
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it('rejects a different signing secret', () => {
    const timestamp = String(now);

    expect(
      service.verify({
        rawBody: body,
        timestamp,
        signature: sign(body, timestamp),
        signingSecret: 'different-secret',
      }),
    ).toBe(false);
  });

  it('rejects modified timestamps', () => {
    expect(
      service.verify({
        rawBody: body,
        timestamp: String(now + 1),
        signature: sign(body, String(now)),
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it('verifies the exact original request bytes', () => {
    const timestamp = String(now);

    const original = Buffer.from('{"value":1}');
    const reformatted = Buffer.from('{ "value": 1 }');

    expect(
      service.verify({
        rawBody: reformatted,
        timestamp,
        signature: sign(original, timestamp),
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it.each([
    '',
    'invalid',
    'v1=1234',
    `v2=${'a'.repeat(64)}`,
    `v1=${'z'.repeat(64)}`,
    `v1=${'a'.repeat(65)}`,
  ])('rejects malformed signature %s', (signature) => {
    expect(
      service.verify({
        rawBody: body,
        timestamp: String(now),
        signature,
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it.each(['', 'invalid', '123.5', '-100', '1798502400000'])(
    'rejects malformed timestamp %s',
    (timestamp) => {
      expect(
        service.verify({
          rawBody: body,
          timestamp,
          signature: sign(body, timestamp),
          signingSecret: secret,
        }),
      ).toBe(false);
    },
  );

  it('rejects empty request bodies', () => {
    const timestamp = String(now);
    const empty = Buffer.alloc(0);

    expect(
      service.verify({
        rawBody: empty,
        timestamp,
        signature: sign(empty, timestamp),
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it('rejects empty signing secrets', () => {
    const timestamp = String(now);

    expect(
      service.verify({
        rawBody: body,
        timestamp,
        signature: sign(body, timestamp, ''),
        signingSecret: '',
      }),
    ).toBe(false);
  });

  it('produces a stable 32-byte payload digest', () => {
    const first = service.payloadDigest(body);
    const second = service.payloadDigest(body);

    expect(first).toHaveLength(32);
    expect(first.equals(second)).toBe(true);
  });

  it('produces different digests for different payloads', () => {
    const first = service.payloadDigest(body);

    const second = service.payloadDigest(Buffer.from('{"different":true}'));

    expect(first.equals(second)).toBe(false);
  });
});
