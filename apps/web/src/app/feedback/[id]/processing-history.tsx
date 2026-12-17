import type { ProcessingHistoryItem } from "../../../api/feedback";
import styles from "../../page.module.css";

type Props = {
  jobs: ProcessingHistoryItem[] | null;
};

const statusLabels: Record<ProcessingHistoryItem["status"], string> = {
  pending: "Pending",
  processing: "Processing",
  retrying: "Retrying",
  completed: "Completed",
  failed: "Failed",
  superseded: "Superseded",
};

function formatDate(value: string) {
  return new Date(value).toLocaleString();
}

export function ProcessingHistory({ jobs }: Props) {
  return (
    <section aria-labelledby="processing-history-heading">
      <h2 id="processing-history-heading">Processing history</h2>

      {jobs === null ? (
        <p role="alert">Couldn’t load processing history.</p>
      ) : jobs.length === 0 ? (
        <p>No processing jobs recorded yet.</p>
      ) : (
        <>
          <p>Showing up to 50 most recent processing jobs.</p>

          <ol className={styles.processingHistory}>
            {jobs.map((job, index) => (
              <li
                key={`${job.contentRevision}-${job.createdAt}-${index}`}
                className={styles.processingHistoryItem}
              >
                <div className={styles.processingHistoryHeader}>
                  <strong>
                    Revision {job.contentRevision}
                    {job.isReplay && " · Replay"}
                  </strong>

                  <span
                    className={styles.processingBadge}
                    data-status={job.status}
                  >
                    {statusLabels[job.status]}
                  </span>
                </div>

                <p className={styles.processingHistoryMeta}>
                  Attempt {job.attempt} ·{" "}
                  <time dateTime={job.createdAt}>
                    {formatDate(job.createdAt)}
                  </time>
                </p>

                {job.failedAttempts.length > 0 && (
                  <details className={styles.processingAttempts}>
                    <summary>
                      Failed attempts ({job.failedAttempts.length})
                    </summary>

                    <ol>
                      {job.failedAttempts.map((attempt) => (
                        <li key={attempt.attempt}>
                          <strong>Attempt {attempt.attempt}</strong>

                          <p>
                            <code>{attempt.errorCode}</code>
                          </p>

                          <p>
                            Failed at{" "}
                            <time dateTime={attempt.failedAt}>
                              {formatDate(attempt.failedAt)}
                            </time>
                          </p>

                          {attempt.retryAt && (
                            <p>
                              Retry scheduled for{" "}
                              <time dateTime={attempt.retryAt}>
                                {formatDate(attempt.retryAt)}
                              </time>
                            </p>
                          )}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
