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

const STATUS_RETRY_INTERVAL_MS = 5000;
const STREAM_RECONCILE_INTERVAL_MS = 60000;

const STREAM_RECONNECT_INITIAL_MS = 1000;
const STREAM_RECONNECT_MAX_MS = 30000;
const STREAM_STABILITY_MS = 15000;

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
  const [authorizationFailure, setAuthorizationFailure] = useState<
    "unauthenticated" | "forbidden" | null
  >(null);

  if (initialProcessing !== previousProcessing) {
    setPreviousProcessing(initialProcessing);
    setProcessing(initialProcessing);
    setRefreshFailed(false);
  }

  const pollingEnabled = shouldPoll(processing);

  const subscriptionEnabled =
    authorizationFailure === null && (streamingEnabled || pollingEnabled);

  const automaticRefreshEnabled =
    pollingEnabled ||
    (streamingEnabled &&
      processing?.status === "failed" &&
      !processing.failureId);

  const [streamConnected, setStreamConnected] = useState(false);

  const scheduleRefreshRef = useRef<(() => void) | null>(null);

  const needsAutomaticRefresh = useEffectEvent(() => {
    return automaticRefreshEnabled;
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

    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    let reconnectDelay = STREAM_RECONNECT_INITIAL_MS;

    let streamOpenedAt: number | undefined;

    let statusRetryRequired = false;
    let idleDisconnectChecked = false;

    let scheduledRefreshAt: number | undefined;

    function clearTimer() {
      clearTimeout(timer);

      timer = undefined;
      scheduledRefreshAt = undefined;
    }

    function clearReconnectTimer() {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }

    function scheduleReconnect() {
      if (
        disposed ||
        document.hidden ||
        !streamingEnabled ||
        reconnectTimer !== undefined ||
        source
      ) {
        return;
      }

      const delay = reconnectDelay;

      reconnectDelay = Math.min(reconnectDelay * 2, STREAM_RECONNECT_MAX_MS);

      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;

        openStream();
      }, delay);
    }

    function schedulePolling() {
      if (disposed || document.hidden || inFlight) {
        return;
      }

      let delay: number;

      if (statusRetryRequired) {
        delay = STATUS_RETRY_INTERVAL_MS;
      } else if (connected) {
        if (!needsAutomaticRefresh()) {
          clearTimer();
          return;
        }

        delay = STREAM_RECONCILE_INTERVAL_MS;
      } else {
        if (!needsAutomaticRefresh()) {
          clearTimer();
          return;
        }

        delay = POLLING_INTERVAL_MS;
      }

      const nextRefreshAt = performance.now() + delay;

      if (
        timer !== undefined &&
        scheduledRefreshAt !== undefined &&
        scheduledRefreshAt <= nextRefreshAt
      ) {
        return;
      }

      clearTimer();

      scheduledRefreshAt = nextRefreshAt;

      timer = setTimeout(() => {
        timer = undefined;
        scheduledRefreshAt = undefined;

        if (!statusRetryRequired && !needsAutomaticRefresh()) {
          return;
        }

        void reconcile();
      }, delay);
    }

    function stopForAuthorizationFailure(
      reason: "unauthenticated" | "forbidden",
    ) {
      disposed = true;
      pending = false;
      statusRetryRequired = false;

      scheduleRefreshRef.current = null;

      clearTimer();
      clearReconnectTimer();
      closeStream();

      setStreamConnected(false);
      setRefreshFailed(false);
      setAuthorizationFailure(reason);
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
        const result = await fetchProcessingStatus(feedbackId);

        if (disposed) return;

        if (result.kind === "unauthenticated" || result.kind === "forbidden") {
          stopForAuthorizationFailure(result.kind);
          return;
        }

        if (document.hidden) return;

        if (result.kind === "success") {
          statusRetryRequired = false;

          applyProcessingStatus(result.processing);
        } else {
          statusRetryRequired = true;

          setRefreshFailed(true);
        }
      } catch {
        if (!disposed && !document.hidden) {
          statusRetryRequired = true;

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
      if (
        streamOpenedAt !== undefined &&
        performance.now() - streamOpenedAt >= STREAM_STABILITY_MS
      ) {
        reconnectDelay = STREAM_RECONNECT_INITIAL_MS;
      }

      source?.close();

      source = undefined;
      streamOpenedAt = undefined;
      connected = false;
    }

    function openStream() {
      if (disposed || document.hidden || source) return;

      if (!streamingEnabled || typeof EventSource === "undefined") {
        schedulePolling();
        return;
      }

      clearReconnectTimer();

      try {
        const stream = new EventSource("/api/processing/events");

        source = stream;

        stream.onopen = () => {
          if (disposed || source !== stream) return;

          connected = true;
          idleDisconnectChecked = false;

          streamOpenedAt = performance.now();

          setStreamConnected(true);

          clearTimer();
          clearReconnectTimer();

          schedulePolling();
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

          closeStream();

          setStreamConnected(false);

          if (!needsAutomaticRefresh() && !idleDisconnectChecked) {
            idleDisconnectChecked = true;

            void reconcile();
          } else {
            schedulePolling();
          }

          scheduleReconnect();
        };

        // Keep polling available until the stream opens.
        schedulePolling();
      } catch {
        closeStream();

        setStreamConnected(false);

        schedulePolling();
        scheduleReconnect();
      }
    }

    function handleVisibilityChange() {
      clearTimer();
      clearReconnectTimer();

      if (document.hidden) {
        pending = false;

        closeStream();

        setStreamConnected(false);

        return;
      }

      reconnectDelay = STREAM_RECONNECT_INITIAL_MS;

      if (streamingEnabled) {
        openStream();
      }

      void reconcile();
    }

    scheduleRefreshRef.current = schedulePolling;

    document.addEventListener("visibilitychange", handleVisibilityChange);

    if (streamingEnabled) {
      openStream();
    } else {
      schedulePolling();
    }

    return () => {
      disposed = true;
      pending = false;

      scheduleRefreshRef.current = null;

      clearTimer();
      clearReconnectTimer();

      closeStream();

      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [feedbackId, streamingEnabled, subscriptionEnabled]);

  useEffect(() => {
    scheduleRefreshRef.current?.();
  }, [automaticRefreshEnabled, feedbackId, streamingEnabled]);

  function refreshStatus() {
    startTransition(() => {
      router.refresh();
    });
  }

  if (authorizationFailure !== null) {
    return (
      <section aria-labelledby="processing-heading">
        <div className={styles.processingHeader}>
          <h2 id="processing-heading">Background processing</h2>
        </div>

        <p role="alert" className={styles.processingAutoRefresh}>
          {authorizationFailure === "unauthenticated"
            ? "Your session has expired. Sign in again to resume processing updates."
            : "You no longer have access to this workspace. Processing updates have stopped."}
        </p>
      </section>
    );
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
