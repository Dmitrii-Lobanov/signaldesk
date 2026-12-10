export const PROCESSING_EVENT_TYPE = 'feedback.processing.requested';
export const PROCESSOR_VERSION = 'feedback-normalization-v1';

export interface FeedbackProcessingRequested {
  eventId: string;
  type: typeof PROCESSING_EVENT_TYPE;
  schemaVersion: 1;
  occurredAt: string;
  workspaceId: string;
  correlationId: string;
  causationId: string | null;
  data: {
    feedbackId: string;
    contentRevision: number;
    jobId: string;
    attempt: number;
    processorVersion: typeof PROCESSOR_VERSION;
  };
}
