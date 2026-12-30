# Webhook integrations

SignalDesk accepts signed external feedback events through
workspace-scoped webhook integrations.

## Architecture

Each integration belongs to a single workspace and has an
independent signing credential.

The integration determines the destination workspace.

Webhook ingestion uses the existing transactional feedback
processing infrastructure.

The architecture decision is documented in
[ADR 0007](decisions/0007-webhook-ingestion.md).

## Management API

All management endpoints require an authenticated user session.

Base path

`/workspaces/:workspaceId/integrations`

| Method | Path                         | Purpose                    |
| ------ | ---------------------------- | -------------------------- |
| GET    | `/`                          | List integrations          |
| POST   | `/`                          | Create an integration      |
| POST   | `/:integrationId/rotate`     | Rotate signing credentials |
| POST   | `/:integrationId/disable`    | Disable an integration     |
| GET    | `/:integrationId/deliveries` | List accepted deliveries   |

## Authorization

| Operation             | Viewer | Editor |
| --------------------- | ------ | ------ |
| List integrations     | Yes    | Yes    |
| Read delivery history | Yes    | Yes    |
| Create integrations   | No     | Yes    |
| Rotate credentials    | No     | Yes    |
| Disable integrations  | No     | Yes    |

Membership and permissions are checked against the database.

Management queries are scoped to the requested workspace.

## Credential lifecycle

Each signing secret is generated using a cryptographically
secure random source.

Signing credentials are encrypted using AES-256-GCM.

Authenticated encryption binds each credential to its
workspace, integration and credential identifiers.

The plaintext signing secret is returned only during initial
issuance and successful rotation.

Credential issuance responses include Cache-Control no-store.

Rotation revokes the existing active credential and creates
its replacement within one database transaction.

A failed rotation preserves the previous credential.

Concurrent rotations are serialized using integration row locks.
Only the most recently committed credential remains active.

Clients should avoid concurrent rotation requests.

Disabling an integration revokes its active credential and
preserves accepted delivery history.

Repeated disabling is idempotent.

## Webhook endpoint

`POST /webhooks/v1/:integrationId`

Requests require application/json and the following headers.

- `X-SignalDesk-Timestamp`
- `X-SignalDesk-Signature`

The timestamp contains Unix time in seconds.

The signature uses HMAC-SHA256 over the timestamp, a period
and the exact original request body bytes.

The signature header uses the v1 prefix followed by an equals
sign and a lowercase hexadecimal digest.

The accepted timestamp tolerance is 300 seconds.

### Example event

    {
      "eventId": "ticket-123-created",
      "type": "feedback.created",
      "occurredAt": "2026-12-30T10:00:00.000Z",
      "data": {
        "content": "Customer cannot access the dashboard",
        "externalId": "ticket-123"
      }
    }

## Delivery semantics

Accepted events create the following records within one
database transaction.

- Feedback
- Feedback processing job
- Processing outbox event
- Webhook delivery

The API acknowledges successful acceptance after the database
transaction commits.

Background processing remains asynchronous.

Delivery identity is scoped to the integration and source
event identifier.

Replaying identical request bytes with the same event identifier
returns the existing delivery and feedback identifiers.

Reusing an event identifier with different request bytes
returns a conflict.

Credential rotation preserves delivery idempotency.

## HTTP responses

| Status | Meaning                                                   |
| ------ | --------------------------------------------------------- |
| 200    | Previously accepted delivery                              |
| 201    | Newly accepted delivery                                   |
| 400    | Invalid event or request                                  |
| 401    | Invalid credentials, signature or timestamp               |
| 404    | Webhook ingestion disabled for an otherwise valid request |
| 409    | Conflicting event payload                                 |
| 413    | Request exceeds the configured body limit                 |
| 415    | Unsupported content type or encoding                      |
| 429    | Request limit reached                                     |
| 503    | Processing capacity exhausted                             |

Senders should preserve the original event identifier and
request bytes when retrying delivery.

Each retry should use a current timestamp and corresponding
signature.

Rate-limited clients should respect the Retry-After header.

## Pagination

Integration listing and accepted delivery history support
limit and offset query parameters.

| Parameter | Default | Maximum |
| --------- | ------- | ------- |
| limit     | 25      | 100     |
| offset    | 0       | 100000  |

Results are ordered newest first with a UUID tie-breaker.

Offset pagination can shift when new records arrive.

Delivery history excludes raw request payloads, signing secrets,
encrypted credentials and payload digests.

## Configuration

| Variable                                | Default |
| --------------------------------------- | ------- |
| WEBHOOK_INGESTION_ENABLED               | false   |
| WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE      | 600     |
| WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE | 60      |
| INTEGRATION_ENCRYPTION_KEY_V1           | Unset   |

The encryption key must contain exactly 32 random bytes
encoded as canonical Base64.

Provision the key through the deployment secret-management
mechanism.

All API replicas handling the same credentials must use
the same persistent encryption key.

Do not replace an existing encryption key without a credential
migration or key-version transition procedure.

The API validates encryption configuration at startup when
webhook ingestion is enabled.

Creating integrations and rotating credentials require valid
encryption configuration even when ingestion is disabled.

Disabling public ingestion does not disable authenticated
management endpoints.

## Operational limitations

- Rate-limit counters are maintained independently per API process.
- Restarting an API instance resets its counters.
- Additional replicas increase aggregate admission capacity.
- The global limiter can affect unrelated integrations.
- Request body parsing occurs before application-level throttling.
- Edge traffic protection requires separate infrastructure controls.
- Delivery history contains accepted deliveries.
- Rejected attempts are not persisted as delivery records.
- Disabled integrations cannot currently be reactivated.
- Credential rotation immediately invalidates the previous secret.

## Verification

Automated coverage includes the following suites.

- [Webhook ingestion E2E tests](../apps/api/test/webhook-ingestion.e2e-spec.ts)
- [Integration management E2E tests](../apps/api/test/integration-management.e2e-spec.ts)
- [Credential encryption tests](../apps/api/src/integrations/integration-crypto.service.spec.ts)
- [Signature verification tests](../apps/api/src/integrations/webhook-signature.service.spec.ts)
- [Rate limit tests](../apps/api/src/integrations/webhook-rate-limit.service.spec.ts)
- [Permission tests](../apps/api/src/integrations/integration.permissions.spec.ts)

## Browser management

The Integrations screen is available from the feedback inbox.

Editors can create integrations, copy webhook URLs, rotate
signing credentials and disable integrations.

Viewers can inspect integration metadata and accepted delivery
history without access to management controls.

Signing secrets are displayed immediately following successful
issuance or rotation. Users must acknowledge that they have
saved the secret before dismissing the dialog normally.

The interface does not intentionally persist signing secrets
in URLs, local storage or session storage.

Clipboard contents remain under the user's control.

Accepted deliveries link directly to their associated feedback
records.

## Browser verification

The Playwright integration suite exercises management workflows
against real authentication, PostgreSQL and signed HTTP requests.

Coverage includes:

- Unauthenticated navigation.
- Creation validation and cancellation.
- One-time signing secret presentation.
- Signed external delivery and duplicate handling.
- Feedback navigation.
- Credential rotation and previous-secret rejection.
- Disabling and delivery retention.
- Viewer restrictions.
- Mobile layout and keyboard dismissal.

The suite uses a temporary encryption key and uniquely named
test integrations. Cleanup targets records created by the run.

Automatic trace, video and screenshot collection is disabled
for credential management tests.

[Integration browser verification](../apps/web/e2e/integrations.spec.mjs)

The external simulator, authenticated test-event action and
deployment acceptance rehearsal remain scheduled for Epic 5.5.
