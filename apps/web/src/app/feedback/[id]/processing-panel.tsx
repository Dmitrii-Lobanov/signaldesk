"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ProcessingStatus } from "../../../api/feedback";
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
