import { randomUUID } from 'node:crypto';
import { parseProcessingNotification } from './processing-notification.js';

describe('parseProcessingNotification', () => {
  const valid = {
    schemaVersion: 1,
    workspaceId: randomUUID(),
    feedbackId: randomUUID(),
  };

  it('accepts a valid processing notification', () => {
    expect(parseProcessingNotification(JSON.stringify(valid))).toEqual(valid);
  });

  it('normalizes uppercase identifiers', () => {
    const payload = {
      ...valid,
      workspaceId: valid.workspaceId.toUpperCase(),
      feedbackId: valid.feedbackId.toUpperCase(),
    };

    expect(parseProcessingNotification(JSON.stringify(payload))).toEqual(valid);
  });

  it('rejects missing payloads', () => {
    expect(parseProcessingNotification(undefined)).toBeNull();
    expect(parseProcessingNotification('')).toBeNull();
  });

  it('rejects malformed JSON', () => {
    expect(parseProcessingNotification('{"broken":')).toBeNull();
  });

  it('rejects unsupported schema versions', () => {
    expect(
      parseProcessingNotification(
        JSON.stringify({
          ...valid,
          schemaVersion: 2,
        }),
      ),
    ).toBeNull();
  });

  it('rejects invalid workspace identifiers', () => {
    expect(
      parseProcessingNotification(
        JSON.stringify({
          ...valid,
          workspaceId: 'invalid',
        }),
      ),
    ).toBeNull();
  });

  it('rejects invalid feedback identifiers', () => {
    expect(
      parseProcessingNotification(
        JSON.stringify({
          ...valid,
          feedbackId: 'invalid',
        }),
      ),
    ).toBeNull();
  });

  it('rejects unexpected fields', () => {
    expect(
      parseProcessingNotification(
        JSON.stringify({
          ...valid,
          content: 'Private feedback',
        }),
      ),
    ).toBeNull();
  });

  it('rejects oversized payloads', () => {
    const payload = `${JSON.stringify(valid)}${' '.repeat(1024)}`;

    expect(parseProcessingNotification(payload)).toBeNull();
  });

  it('rejects non-object JSON values', () => {
    for (const payload of ['null', '[]', 'true', '42', '"text"']) {
      expect(parseProcessingNotification(payload)).toBeNull();
    }
  });
});
