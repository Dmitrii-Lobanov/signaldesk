import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { parseWebhookPayload } from './webhook-payload.js';

describe('Webhook payload validation', () => {
  function validEvent() {
    return {
      eventId: 'ticket-123',
      type: 'feedback.created',
      occurredAt: '2026-12-30T10:00:00Z',
      data: {
        content: 'Export button does not work',
        externalId: 'ticket-123',
      },
    };
  }

  it('accepts a valid event', () => {
    const event = parseWebhookPayload(validEvent());

    expect(event.eventId).toBe('ticket-123');
    expect(event.type).toBe('feedback.created');

    expect(event.occurredAt).toBe('2026-12-30T10:00:00.000Z');

    expect(event.data.externalId).toBe('ticket-123');
  });

  it('accepts feedback without an external ID', () => {
    const event = parseWebhookPayload({
      ...validEvent(),
      data: { content: 'Feedback' },
    });

    expect(event.data.externalId).toBeUndefined();
  });

  it('trims feedback content', () => {
    const event = parseWebhookPayload({
      ...validEvent(),
      data: { content: '  Feedback  ' },
    });

    expect(event.data.content).toBe('Feedback');
  });

  it('accepts 5000 characters', () => {
    const event = parseWebhookPayload({
      ...validEvent(),
      data: { content: 'a'.repeat(5000) },
    });

    expect(event.data.content).toHaveLength(5000);
  });

  it('rejects unsupported event types', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        type: 'feedback.deleted',
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects workspace overrides', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        workspaceId: 'another-workspace',
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects unexpected nested properties', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        data: {
          content: 'Feedback',
          role: 'editor',
        },
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects invalid dates', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        occurredAt: '2026-02-31T10:00:00Z',
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects timestamps without a timezone', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        occurredAt: '2026-12-30T10:00:00',
      }),
    ).toThrow(BadRequestException);
  });

  it.each(['', '   ', 'a'.repeat(5001), 'invalid\u0000content'])(
    'rejects invalid feedback content',
    (content) => {
      expect(() =>
        parseWebhookPayload({
          ...validEvent(),
          data: { content },
        }),
      ).toThrow(BadRequestException);
    },
  );

  it.each(['', '   ', ' leading-space', 'a'.repeat(256)])(
    'rejects invalid source event IDs',
    (eventId) => {
      expect(() =>
        parseWebhookPayload({
          ...validEvent(),
          eventId,
        }),
      ).toThrow(BadRequestException);
    },
  );

  it('rejects missing data', () => {
    expect(() =>
      parseWebhookPayload({
        ...validEvent(),
        data: undefined,
      }),
    ).toThrow(BadRequestException);
  });

  it('rejects an array payload', () => {
    expect(() => parseWebhookPayload([])).toThrow(BadRequestException);
  });

  it('rejects a null payload', () => {
    expect(() => parseWebhookPayload(null)).toThrow(BadRequestException);
  });
});
