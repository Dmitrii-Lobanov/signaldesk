export const PROCESSING_NOTIFICATION_CHANNEL = 'signaldesk_processing_v1';

export const PROCESSING_NOTIFICATION_MAX_BYTES = 1024;

export type ProcessingNotification = {
  schemaVersion: 1;
  workspaceId: string;
  feedbackId: string;
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseProcessingNotification(
  payload: string | undefined,
): ProcessingNotification | null {
  if (
    !payload ||
    Buffer.byteLength(payload, 'utf8') > PROCESSING_NOTIFICATION_MAX_BYTES
  ) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const value = parsed as Record<string, unknown>;

  if (
    Object.keys(value).length !== 3 ||
    value.schemaVersion !== 1 ||
    typeof value.workspaceId !== 'string' ||
    typeof value.feedbackId !== 'string' ||
    !uuidPattern.test(value.workspaceId) ||
    !uuidPattern.test(value.feedbackId)
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    workspaceId: value.workspaceId.toLowerCase(),
    feedbackId: value.feedbackId.toLowerCase(),
  };
}
