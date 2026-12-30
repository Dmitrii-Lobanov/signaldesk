export type IntegrationStatus = "active" | "disabled";

export interface IntegrationSummary {
  id: string;
  workspaceId: string;
  name: string;
  provider: "generic";
  status: IntegrationStatus;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

export interface WebhookDeliverySummary {
  id: string;
  integrationId: string;
  sourceEventId: string;
  eventType: "feedback.created";
  externalId: string | null;
  feedbackId: string;
  occurredAt: string;
  receivedAt: string;
}

export interface IntegrationPage<T> {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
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
