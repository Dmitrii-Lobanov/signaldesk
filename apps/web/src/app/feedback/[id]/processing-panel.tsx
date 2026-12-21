"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ProcessingStatus } from "../../../api/feedback";
import { fetchProcessingStatus, replayFeedbackProcessing } from "../../actions";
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

const POLLING_INTERVAL_MS = 5000;

function shouldPoll(processing: ProcessingStatus | null): boolean {
  if (!processing) return false;

  return (
    processing.status === "pending" ||
    processing.status === "processing" ||
    processing.status === "retrying"
  );
}

export function ProcessingPanel({ processing: initialProcessing }: Props) {
  const router = useRouter();

  const [processing, setProcessing] = useState<ProcessingStatus | null>(
    initialProcessing,
  );

  const [previousProcessing, setPreviousProcessing] =
    useState(initialProcessing);

  const [isRefreshing, startTransition] = useTransition();
  const [refreshFailed, setRefreshFailed] = useState(false);

  if (initialProcessing !== previousProcessing) {
    setPreviousProcessing(initialProcessing);
    setProcessing(initialProcessing);
    setRefreshFailed(false);
  }

  const feedbackId = processing?.feedbackId;
  const pollingEnabled = shouldPoll(processing);

  useEffect(() => {
    if (!pollingEnabled || !feedbackId) return;

    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function scheduleNext() {
      if (disposed || document.hidden) return;

      clearTimeout(timer);
      timer = setTimeout(poll, POLLING_INTERVAL_MS);
    }

    async function poll() {
      if (disposed || document.hidden || inFlight) return;

      inFlight = true;

      try {
        const latest = await fetchProcessingStatus(feedbackId!);

        if (disposed) return;

        if (latest) {
          const historyChanged =
            latest.status !== initialProcessing?.status ||
            latest.attempt !== initialProcessing?.attempt ||
            latest.contentRevision !== initialProcessing?.contentRevision ||
            latest.failureId !== initialProcessing?.failureId;

          setProcessing(latest);
          setRefreshFailed(false);

          if (historyChanged) {
            router.refresh();
          }

          if (!shouldPoll(latest)) return;
        } else {
          setRefreshFailed(true);
        }
      } catch {
        if (!disposed) {
          setRefreshFailed(true);
        }
      } finally {
        inFlight = false;
      }

      scheduleNext();
    }

    function handleVisibilityChange() {
      clearTimeout(timer);

      if (!document.hidden && !inFlight) {
        void poll();
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    scheduleNext();

    return () => {
      disposed = true;
      clearTimeout(timer);

      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [feedbackId, pollingEnabled, initialProcessing, router]);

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

            {processing.duplicateCandidateCount !== null && (
              <>
                <dt>Duplicate candidates</dt>
                <dd>{processing.duplicateCandidateCount}</dd>
              </>
            )}
          </dl>

          {processing.duplicateCandidateCount !== null &&
            processing.duplicateCandidateCount > 0 && (
              <p className={styles.processingMessage}>
                {processing.duplicateCandidateCount === 1
                  ? "One other feedback item has identical normalized text."
                  : `${processing.duplicateCandidateCount} other feedback items have identical normalized text.`}{" "}
                All original feedback records are preserved.
              </p>
            )}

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

      {pollingEnabled && !refreshFailed && (
        <p className={styles.processingAutoRefresh}>
          Status updates automatically every 5 seconds.
        </p>
      )}

      {pollingEnabled && refreshFailed && (
        <p role="status" className={styles.processingAutoRefresh}>
          Couldn’t refresh processing status. Retrying automatically.
        </p>
      )}

      {processing?.status === "failed" && !processing.canReplay && (
        <p className={styles.processingAutoRefresh}>
          Refresh the status to check for available recovery actions.
        </p>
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
