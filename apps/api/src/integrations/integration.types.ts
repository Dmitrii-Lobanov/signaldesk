export type IntegrationProvider = 'generic';

export type IntegrationStatus = 'active' | 'disabled';

export type WebhookEventType = 'feedback.created';

export interface IncomingFeedbackEvent {
  eventId: string;
  type: WebhookEventType;
  occurredAt: string;

  data: {
    content: string;
    externalId?: string;
  };
}

export interface IntegrationSummary {
  id: string;
  workspaceId: string;
  name: string;
  provider: IntegrationProvider;
  status: IntegrationStatus;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

export interface WebhookDeliverySummary {
  id: string;
  integrationId: string;
  sourceEventId: string;
  eventType: WebhookEventType;
  externalId: string | null;
  feedbackId: string;
  occurredAt: string;
  receivedAt: string;
}

export interface WebhookAcceptanceResult {
  deliveryId: string;
  feedbackId: string;
  duplicate: boolean;
}

export interface IssuedIntegrationCredential {
  credentialId: string;
  signingSecret: string;
  createdAt: string;
}

export interface IntegrationCreationResult {
  integration: IntegrationSummary;
  credential: IssuedIntegrationCredential;
}

export interface IntegrationPage<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
}
