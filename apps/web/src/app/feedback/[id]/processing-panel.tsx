"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import type { ProcessingStatus } from "../../../api/feedback";
import { fetchProcessingStatus, replayFeedbackProcessing } from "../../actions";
import styles from "../../page.module.css";

type Props = {
  processing: ProcessingStatus | null;
  feedbackId: string;
  streamingEnabled: boolean;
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

function isRelevantProcessingEvent(
  event: MessageEvent<string>,
  feedbackId: string,
): boolean {
  try {
    const payload: unknown = JSON.parse(event.data);

    if (
      typeof payload !== "object" ||
      payload === null ||
      !("schemaVersion" in payload) ||
      payload.schemaVersion !== 1
    ) {
      return false;
    }

    if (event.type === "processing.reconcile") {
      return true;
    }

    return (
      event.type === "processing.changed" &&
      "feedbackId" in payload &&
      payload.feedbackId === feedbackId
    );
  } catch {
    return false;
  }
}

export function ProcessingPanel({
  processing: initialProcessing,
  feedbackId,
  streamingEnabled,
}: Props) {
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

  const pollingEnabled = shouldPoll(processing);

  const subscriptionEnabled = streamingEnabled || pollingEnabled;

  const [streamConnected, setStreamConnected] = useState(false);

  const needsAutomaticRefresh = useEffectEvent(() => {
    return shouldPoll(processing);
  });

  const applyProcessingStatus = useEffectEvent((latest: ProcessingStatus) => {
    const historyChanged =
      latest.status !== processing?.status ||
      latest.attempt !== processing?.attempt ||
      latest.contentRevision !== processing?.contentRevision ||
      latest.failureId !== processing?.failureId;

    setProcessing(latest);
    setRefreshFailed(false);

    if (historyChanged) {
      router.refresh();
    }
  });

  useEffect(() => {
    if (!subscriptionEnabled) return;

    let disposed = false;
    let inFlight = false;
    let pending = false;
    let connected = false;

    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function clearTimer() {
      clearTimeout(timer);
      timer = undefined;
    }

    function schedulePolling() {
      clearTimer();

      if (
        disposed ||
        document.hidden ||
        connected ||
        !needsAutomaticRefresh()
      ) {
        return;
      }

      timer = setTimeout(() => {
        void reconcile();
      }, POLLING_INTERVAL_MS);
    }

    async function reconcile() {
      if (disposed || document.hidden) return;

      if (inFlight) {
        pending = true;
        return;
      }

      clearTimer();

      inFlight = true;

      try {
        const latest = await fetchProcessingStatus(feedbackId);

        if (disposed || document.hidden) return;

        if (latest) {
          applyProcessingStatus(latest);
        } else {
          setRefreshFailed(true);
        }
      } catch {
        if (!disposed) {
          setRefreshFailed(true);
        }
      } finally {
        inFlight = false;

        if (!disposed && !document.hidden) {
          if (pending) {
            pending = false;
            void reconcile();
          } else {
            schedulePolling();
          }
        }
      }
    }

    function closeStream() {
      source?.close();
      source = undefined;
      connected = false;
    }

    function openStream() {
      if (disposed || document.hidden || source) return;

      if (!streamingEnabled || typeof EventSource === "undefined") {
        schedulePolling();
        return;
      }

      try {
        const stream = new EventSource("/api/processing/events");

        source = stream;

        stream.onopen = () => {
          if (disposed || source !== stream) return;

          connected = true;
          setStreamConnected(true);

          clearTimer();
        };

        const handleEvent = (event: MessageEvent<string>) => {
          if (disposed || source !== stream) return;

          if (isRelevantProcessingEvent(event, feedbackId)) {
            void reconcile();
          }
        };

        stream.addEventListener("processing.reconcile", handleEvent);
        stream.addEventListener("processing.changed", handleEvent);

        stream.onerror = () => {
          if (disposed || source !== stream) return;

          connected = false;
          setStreamConnected(false);

          if (stream.readyState === EventSource.CLOSED) {
            closeStream();
          }

          schedulePolling();
        };

        // Preserve polling until the stream successfully opens.
        schedulePolling();
      } catch {
        closeStream();
        setStreamConnected(false);
        schedulePolling();
      }
    }

    function handleVisibilityChange() {
      clearTimer();

      if (document.hidden) {
        pending = false;
        closeStream();
        setStreamConnected(false);
        return;
      }

      if (streamingEnabled) {
        openStream();
      }

      void reconcile();
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    if (streamingEnabled) {
      openStream();
    } else {
      schedulePolling();
    }

    return () => {
      disposed = true;
      pending = false;

      clearTimer();
      closeStream();

      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [feedbackId, streamingEnabled, subscriptionEnabled]);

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
          {streamingEnabled && streamConnected
            ? "Live processing updates connected."
            : "Status updates automatically every 5 seconds."}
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
