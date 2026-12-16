"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ProcessingStatus } from "../../../api/feedback";
import { replayFeedbackProcessing } from "../../actions";
import styles from "../../page.module.css";

type Props = {
  processing: ProcessingStatus | null;
};

const statusLabels: Record<ProcessingStatus["status"], string> = {
  not_started: "Not processed yet",
  pending: "Pending",
  processing: "Processing",
  retrying: "Retrying",
  completed: "Completed",
  failed: "Needs attention",
};

type RetryProcessingProps = {
  feedbackId: string;
  failureId: string;
};

function RetryProcessing({ feedbackId, failureId }: RetryProcessingProps) {
  const router = useRouter();
  const requestKey = useRef<string | null>(null);
  const submitting = useRef(false);

  const [isPending, startTransition] = useTransition();
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleRetry() {
    if (submitting.current || submitted) return;

    submitting.current = true;
    setError(null);

    requestKey.current ??= crypto.randomUUID();

    const key = requestKey.current;

    startTransition(async () => {
      try {
        const result = await replayFeedbackProcessing(
          feedbackId,
          failureId,
          key,
        );

        if (!result.success) {
          setError(result.message);
          return;
        }

        setSubmitted(true);
        router.refresh();
      } catch {
        setError("Could not confirm the retry. Please try again.");
      } finally {
        submitting.current = false;
      }
    });
  }

  return (
    <div className={styles.processingRetry}>
      <button
        type="button"
        className={styles.processingRetryButton}
        onClick={handleRetry}
        disabled={isPending || submitted}
      >
        {isPending
          ? "Requesting retry…"
          : submitted
            ? "Retry requested"
            : "Retry processing"}
      </button>

      {error && (
        <p role="alert" className={styles.processingRetryError}>
          {error}
        </p>
      )}

      {submitted && <p role="status">Processing retry requested.</p>}
    </div>
  );
}

export function ProcessingPanel({ processing }: Props) {
  const router = useRouter();
  const [isRefreshing, startTransition] = useTransition();

  function refreshStatus() {
    startTransition(() => {
      router.refresh();
    });
  }

  return (
    <section aria-labelledby="processing-heading" aria-busy={isRefreshing}>
      <div className={styles.processingHeader}>
        <h2 id="processing-heading">Background processing</h2>

        {processing && (
          <span
            className={styles.processingBadge}
            data-status={processing.status}
            role="status"
          >
            {statusLabels[processing.status]}
          </span>
        )}
      </div>

      {!processing ? (
        <p role="alert">Processing status is temporarily unavailable.</p>
      ) : (
        <>
          <dl>
            <dt>Content revision</dt>
            <dd>{processing.contentRevision}</dd>

            {processing.attempt !== null && (
              <>
                <dt>Attempt</dt>
                <dd>{processing.attempt}</dd>
              </>
            )}

            {processing.wordCount !== null && (
              <>
                <dt>Words</dt>
                <dd>{processing.wordCount}</dd>
              </>
            )}

            {processing.characterCount !== null && (
              <>
                <dt>Characters</dt>
                <dd>{processing.characterCount}</dd>
              </>
            )}
          </dl>

          {processing.status === "not_started" && (
            <p className={styles.processingMessage}>
              This feedback has not been processed yet.
            </p>
          )}

          {processing.status === "pending" && (
            <p className={styles.processingMessage}>
              Waiting for background processing.
            </p>
          )}

          {processing.status === "processing" && (
            <p className={styles.processingMessage}>
              Feedback processing is in progress.
            </p>
          )}

          {processing.status === "retrying" && (
            <p className={styles.processingMessage}>
              A temporary problem occurred. Processing will retry automatically.
              {processing.retryAt && (
                <>
                  {" "}
                  Next attempt:{" "}
                  <time dateTime={processing.retryAt} suppressHydrationWarning>
                    {new Date(processing.retryAt).toLocaleString()}
                  </time>
                </>
              )}
            </p>
          )}

          {processing.status === "failed" && (
            <p className={styles.processingMessage}>
              Processing could not be completed. Your feedback is still saved
              and available.
            </p>
          )}

          {processing.status === "failed" &&
            processing.canReplay &&
            processing.failureId && (
              <RetryProcessing
                key={processing.failureId}
                feedbackId={processing.feedbackId}
                failureId={processing.failureId}
              />
            )}
        </>
      )}

      <button
        type="button"
        className={styles.processingRefresh}
        onClick={refreshStatus}
        disabled={isRefreshing}
      >
        {isRefreshing ? "Refreshing…" : "Refresh status"}
      </button>
    </section>
  );
}
