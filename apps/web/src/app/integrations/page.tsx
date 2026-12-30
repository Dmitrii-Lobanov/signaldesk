import type { Metadata } from "next";
import Link from "next/link";
import { SignOutButton } from "../sign-out-button";
import {
  getIntegrationAccount,
  getIntegrations,
  getWebhookUrl,
  parseOffset,
} from "./integration-api";
import { CopyButton } from "./copy-button";
import { IntegrationDialog } from "./integration-dialog";
import { Pagination } from "./pagination";
import shared from "../page.module.css";
import styles from "./integrations.module.css";

export const metadata: Metadata = {
  title: "Integrations | SignalDesk",
};

interface IntegrationsPageProps {
  searchParams: Promise<{
    offset?: string | string[];
  }>;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value));
}

export default async function IntegrationsPage({
  searchParams,
}: IntegrationsPageProps) {
  const params = await searchParams;
  const offset = parseOffset(params.offset);

  const account = await getIntegrationAccount();

  if (!account.ok) {
    return (
      <div className={shared.page}>
        <main className={shared.main}>
          <Link href="/">← Feedback inbox</Link>

          <h1>Integrations</h1>

          <p role="alert">{account.message}</p>

          <SignOutButton />
        </main>
      </div>
    );
  }

  const result = await getIntegrations(offset);

  return (
    <div className={shared.page}>
      <main className={shared.main}>
        <Link href="/">← Feedback inbox</Link>

        <header className={shared.header}>
          <div>
            <p className={shared.eyebrow}>WORKSPACE SETTINGS</p>

            <h1>Integrations</h1>

            <p className={shared.intro}>
              Connect external applications to SignalDesk and receive customer
              feedback automatically.
            </p>
          </div>

          <div className={shared.account}>
            <span>{account.data.email}</span>

            <span className={styles.role}>
              {account.data.role === "editor" ? "Editor" : "Viewer"}
            </span>

            <SignOutButton />
          </div>
        </header>

        {account.data.role === "viewer" && (
          <p className={styles.notice}>
            You can view integrations and delivery history. An editor can manage
            webhook credentials.
          </p>
        )}

        <section className={shared.panel} aria-labelledby="webhooks-heading">
          <div className={styles.sectionHeader}>
            <h2 id="webhooks-heading">Webhook integrations</h2>

            {account.data.role === "editor" && (
              <IntegrationDialog mode="create" />
            )}
          </div>

          {!result.ok ? (
            <div className={styles.empty}>
              <p role="alert">{result.message}</p>

              <Link href={`/integrations?offset=${offset}`}>Try again</Link>
            </div>
          ) : (
            <>
              {result.data.items.length === 0 ? (
                <div className={styles.empty}>
                  <h3>
                    {offset === 0
                      ? "No integrations yet"
                      : "No more integrations"}
                  </h3>

                  <p>
                    {offset === 0
                      ? "Your workspace has no connected webhook sources."
                      : "Return to the previous page to see integrations."}
                  </p>
                </div>
              ) : (
                <ul className={styles.list}>
                  {result.data.items.map((integration) => {
                    const webhookUrl = getWebhookUrl(integration.id);

                    return (
                      <li key={integration.id} className={styles.integration}>
                        <div className={styles.cardHeader}>
                          <div>
                            <h3>{integration.name}</h3>

                            <p className={styles.muted}>
                              Generic webhook · Created{" "}
                              {formatDate(integration.createdAt)}
                            </p>
                          </div>

                          <span
                            className={
                              integration.status === "active"
                                ? styles.active
                                : styles.disabled
                            }
                          >
                            {integration.status === "active"
                              ? "Active"
                              : "Disabled"}
                          </span>
                        </div>

                        {integration.status === "active" && (
                          <div className={styles.endpoint}>
                            <p className={styles.label}>Webhook URL</p>

                            {webhookUrl ? (
                              <div className={styles.copyRow}>
                                <code className={styles.code}>
                                  {webhookUrl}
                                </code>

                                <CopyButton
                                  value={webhookUrl}
                                  label={`Copy webhook URL for ${integration.name}`}
                                />
                              </div>
                            ) : (
                              <p className={styles.muted}>
                                The public webhook URL has not been configured.
                              </p>
                            )}
                          </div>
                        )}

                        {integration.disabledAt && (
                          <p className={styles.muted}>
                            Disabled {formatDate(integration.disabledAt)}. New
                            deliveries are rejected.
                          </p>
                        )}

                        <div className={styles.actions}>
                          <Link
                            href={`/integrations/${integration.id}/deliveries`}
                            prefetch={false}
                          >
                            View delivery history →
                          </Link>

                          {account.data.role === "editor" &&
                            integration.status === "active" && (
                              <div className={styles.managementActions}>
                                <IntegrationDialog
                                  mode="rotate"
                                  integrationId={integration.id}
                                  integrationName={integration.name}
                                />

                                <IntegrationDialog
                                  mode="disable"
                                  integrationId={integration.id}
                                  integrationName={integration.name}
                                />
                              </div>
                            )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              <Pagination
                path="/integrations"
                offset={result.data.offset}
                limit={result.data.limit}
                count={result.data.items.length}
                hasMore={result.data.hasMore}
                label="Integration pages"
              />
            </>
          )}
        </section>

        <section className={shared.panel}>
          <h2>How webhooks work</h2>

          <ol className={styles.instructions}>
            <li>
              Create an integration to receive a webhook URL and signing secret.
            </li>

            <li>
              Configure your external application to send signed feedback
              events.
            </li>

            <li>
              Accepted feedback appears in your inbox and is processed
              automatically.
            </li>
          </ol>
        </section>
      </main>
    </div>
  );
}
