import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  getDeliveries,
  getIntegrationAccount,
  isIntegrationId,
  parseOffset,
} from "../../integration-api";

import { Pagination } from "../../pagination";
import { SignOutButton } from "../../../sign-out-button";

import shared from "../../../page.module.css";
import styles from "../../integrations.module.css";

export const metadata: Metadata = {
  title: "Delivery history | SignalDesk",
};

interface DeliveryHistoryProps {
  params: Promise<{
    integrationId: string;
  }>;

  searchParams: Promise<{
    offset?: string | string[];
  }>;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value));
}

export default async function DeliveryHistoryPage({
  params,
  searchParams,
}: DeliveryHistoryProps) {
  const { integrationId } = await params;
  const query = await searchParams;

  if (!isIntegrationId(integrationId)) {
    notFound();
  }

  const offset = parseOffset(query.offset);

  const account = await getIntegrationAccount();

  if (!account.ok) {
    return (
      <div className={shared.page}>
        <main className={shared.main}>
          <Link href="/integrations">← Integrations</Link>

          <h1>Delivery history</h1>

          <p role="alert">{account.message}</p>

          <SignOutButton />
        </main>
      </div>
    );
  }

  const result = await getDeliveries(integrationId, offset);

  const path = `/integrations/${integrationId}/deliveries`;

  return (
    <div className={shared.page}>
      <main className={shared.main}>
        <Link href="/integrations">← Integrations</Link>

        <header className={shared.header}>
          <div>
            <p className={shared.eyebrow}>WEBHOOK INTEGRATION</p>

            <h1>Delivery history</h1>

            <p className={shared.intro}>
              Review accepted webhook events and open their corresponding
              feedback records.
            </p>
          </div>

          <div className={shared.account}>
            <span>{account.data.email}</span>
            <SignOutButton />
          </div>
        </header>

        <div className={styles.notice}>
          <p className={styles.integrationId}>
            Integration ID <code>{integrationId}</code>
          </p>

          <p>
            Times are shown in UTC. Rejected requests and duplicate attempts are
            excluded.
          </p>
        </div>

        <section className={shared.panel} aria-labelledby="deliveries-heading">
          <h2 id="deliveries-heading">Accepted deliveries</h2>

          {!result.ok ? (
            <div className={styles.empty}>
              <p role="alert">{result.message}</p>

              <Link href={`${path}?offset=${offset}`}>Try again</Link>
            </div>
          ) : (
            <>
              {result.data.items.length === 0 ? (
                <div className={styles.empty}>
                  <h3>
                    {offset === 0 ? "No deliveries yet" : "No more deliveries"}
                  </h3>

                  <p>Accepted webhook events will appear here.</p>
                </div>
              ) : (
                <ul className={styles.list}>
                  {result.data.items.map((delivery) => (
                    <li key={delivery.id} className={styles.delivery}>
                      <div className={styles.cardHeader}>
                        <div>
                          <h3>Feedback created</h3>

                          <p className={styles.muted}>
                            Received{" "}
                            <time dateTime={delivery.receivedAt}>
                              {formatDate(delivery.receivedAt)}
                            </time>
                          </p>
                        </div>

                        <span className={styles.active}>Accepted</span>
                      </div>

                      <dl className={styles.details}>
                        <div>
                          <dt>Source event ID</dt>
                          <dd>
                            <code>{delivery.sourceEventId}</code>
                          </dd>
                        </div>

                        <div>
                          <dt>External ID</dt>
                          <dd>{delivery.externalId ?? "—"}</dd>
                        </div>

                        <div>
                          <dt>Event occurred</dt>
                          <dd>
                            <time dateTime={delivery.occurredAt}>
                              {formatDate(delivery.occurredAt)}
                            </time>
                          </dd>
                        </div>

                        <div>
                          <dt>Delivery ID</dt>
                          <dd>
                            <code>{delivery.id}</code>
                          </dd>
                        </div>
                      </dl>

                      <Link
                        href={`/feedback/${delivery.feedbackId}`}
                        prefetch={false}
                      >
                        Open feedback →
                      </Link>
                    </li>
                  ))}
                </ul>
              )}

              <Pagination
                path={path}
                offset={result.data.offset}
                limit={result.data.limit}
                count={result.data.items.length}
                hasMore={result.data.hasMore}
                label="Delivery history pages"
              />
            </>
          )}
        </section>
      </main>
    </div>
  );
}
