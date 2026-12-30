import { BadRequestException } from '@nestjs/common';
import { isISO8601 } from 'class-validator';

import type { IncomingFeedbackEvent } from './integration.types.js';

function invalidPayload(): never {
  throw new BadRequestException('Invalid webhook payload');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    invalidPayload();
  }
}

function readIdentifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    invalidPayload();
  }

  return value;
}

export function parseWebhookPayload(value: unknown): IncomingFeedbackEvent {
  if (!isRecord(value)) {
    invalidPayload();
  }

  assertAllowedKeys(value, ['eventId', 'type', 'occurredAt', 'data']);

  const eventId = readIdentifier(value.eventId);

  if (value.type !== 'feedback.created') {
    invalidPayload();
  }

  const occurredAt = value.occurredAt;

  if (
    typeof occurredAt !== 'string' ||
    occurredAt.length > 40 ||
    !isISO8601(occurredAt, {
      strict: true,
      strictSeparator: true,
    }) ||
    !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(occurredAt) ||
    !Number.isFinite(Date.parse(occurredAt))
  ) {
    invalidPayload();
  }

  if (!isRecord(value.data)) {
    invalidPayload();
  }

  assertAllowedKeys(value.data, ['content', 'externalId']);

  const content = value.data.content;

  if (
    typeof content !== 'string' ||
    content.trim().length === 0 ||
    Array.from(content).length > 5000 ||
    content.includes('\u0000')
  ) {
    invalidPayload();
  }

  const externalId =
    value.data.externalId === undefined
      ? undefined
      : readIdentifier(value.data.externalId);

  return {
    eventId,
    type: 'feedback.created',
    occurredAt: new Date(occurredAt).toISOString(),
    data: {
      content: content.trim(),
      ...(externalId === undefined ? {} : { externalId }),
    },
  };
}
