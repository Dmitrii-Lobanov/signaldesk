# ADR 0007: Workspace-scoped webhook ingestion

- Status: accepted
- Date: 2026-12-30

## Context

SignalDesk currently accepts manually created feedback and processes
it asynchronously through PostgreSQL, a transactional outbox,
RabbitMQ and independent processing workers.

External systems need a reliable mechanism for submitting feedback.

External providers may retry requests, deliver duplicate events,
operate independently of browser sessions and become temporarily
unable to reach SignalDesk.

The ingestion architecture must preserve workspace isolation,
durable acceptance and the existing manual feedback workflow.

## Decision

Introduce workspace-scoped webhook integrations using a
source-neutral incoming feedback contract.

The initial supported provider is generic.

The initial supported event type is feedback.created.

### Integration ownership

Each integration belongs to exactly one workspace.

The integration determines the destination workspace.

Incoming payloads cannot select or override the destination workspace.

Integration identifiers are UUIDs.

Integrations support active and disabled lifecycle states.

### Authentication

Incoming webhook requests will use HMAC-SHA256 signatures with a
per-integration signing secret.

Signature verification will use the original request body and a
signed timestamp.

The API will reject invalid signatures, expired timestamps,
unsupported event types and invalid payloads.

Signing keys will be generated using a cryptographically secure
random number generator.

The API will use established Node.js cryptographic primitives.

### Credential storage

Signing secrets must remain available for signature verification.

Credentials will be encrypted using AES-256-GCM before persistence.

Each encryption operation requires a fresh initialization vector.

Credential encryption will bind the encrypted secret to its
integration and workspace through authenticated additional data.

The encryption key will be managed separately from PostgreSQL.

Credential records contain:

- Encrypted signing secret.
- Initialization vector.
- Authentication tag.
- Encryption key version.
- Creation metadata.
- Revocation metadata.

A partial unique index permits one active credential per integration.

Rotation will revoke the active credential and create its replacement
within one database transaction.

Plaintext signing secrets will be returned only during initial
issuance and rotation.

Credentials must be excluded from application logs, standard API
responses and delivery history.

### Incoming event contract

The initial contract contains:

- eventId
- type
- occurredAt
- data.content
- data.externalId, when available

The content limit follows the existing manual feedback limit of
5,000 characters.

External identifiers remain scoped to their integration.

### Durable acceptance

The ingestion service will perform the following operations within
one PostgreSQL transaction:

1. Verify integration eligibility.
2. Enforce delivery idempotency.
3. Create the feedback record with webhook source attribution.
4. Create the processing job.
5. Create the transactional outbox event.
6. Record the accepted webhook delivery.
7. Commit the transaction.

Successful acceptance will be acknowledged only after commit.

RabbitMQ publication and processing remain asynchronous.

A failure before commit must leave no partially accepted feedback,
processing job or outbox event.

### Idempotency

PostgreSQL enforces a unique constraint on:

    (integration_id, source_event_id)

Repeated delivery of an accepted event with identical payload bytes
will return the original acceptance result.

Reuse of an accepted event identifier with a different payload
digest will produce a conflict response.

Concurrent duplicate requests must produce one accepted feedback
record and one processing workflow.

The payload digest is recorded using SHA-256.

The delivery table does not retain an additional raw payload copy.

### Workspace isolation

Composite foreign keys enforce workspace consistency between:

- Integrations and credentials.
- Integrations and webhook deliveries.
- Webhook deliveries and feedback.

Application services must independently verify workspace membership
and permissions for management operations.

### Authorization

| Operation                       | Viewer | Editor |
| ------------------------------- | ------ | ------ |
| Read integration metadata       | Yes    | Yes    |
| Read sanitized delivery history | Yes    | Yes    |
| Create integration              | No     | Yes    |
| Disable integration             | No     | Yes    |
| Rotate credentials              | No     | Yes    |
| Send test events                | No     | Yes    |

Webhook authentication is independent of interactive user sessions.

### Delivery history

Accepted deliveries preserve the relationship between the source
event, integration and feedback record.

Delivery records include the source event identifier, event type,
optional external identifier, occurrence time, receipt time and
payload digest.

Duplicate attempts and rejected requests may generate sanitized
operational logs.

Disabling an integration preserves accepted delivery history.

### Existing processing infrastructure

Webhook ingestion reuses the existing:

- Feedback model.
- Processing jobs.
- Transactional outbox.
- RabbitMQ delivery.
- Worker processing.
- Retry and recovery mechanisms.
- PostgreSQL processing notifications.
- SSE browser updates.
- Polling fallback.

## Alternatives considered

### Direct publication to RabbitMQ

Direct publication introduces a consistency boundary between
database persistence and message publication.

The transactional outbox already addresses this failure scenario.

### Application-only duplicate detection

Concurrent requests can pass independent application-level checks.

Database-enforced uniqueness provides a persistent concurrency
boundary.

### Plaintext credential storage

Persisting plaintext signing secrets would expose integration
credentials following database disclosure.

Application-level encryption separates stored ciphertext from
the encryption key.

### One shared signing secret

A shared credential increases the impact of credential disclosure
and complicates integration-specific revocation.

Per-integration credentials permit independent rotation and
revocation.

## Consequences

The application requires secure encryption-key provisioning,
credential rotation procedures and explicit key-version management.

Delivery history introduces additional persistent storage
requirements.

The unique delivery constraint requires deterministic duplicate
and conflicting-payload handling.

Immediate credential rotation invalidates requests signed with
the previous credential.

Accepted delivery relationships restrict hard deletion of associated
feedback and integrations.

Retention and deletion policies must account for these relationships.

## Validation

The database foundation is verified through:

- Workspace isolation constraint tests.
- Duplicate event rejection.
- Independent integration event namespaces.
- Credential uniqueness and rotation.
- Integration lifecycle constraints.
- Accepted delivery retention.
- Migration creation, rollback and reapplication.
- Workspace permission unit tests.

Subsequent implementation batches must verify:

- Signature validation.
- Timestamp validation.
- Payload size enforcement.
- Runtime contract validation.
- Concurrent duplicate delivery.
- Atomic feedback and outbox persistence.
- Disabled integration rejection.
- Credential rotation through the management API.
- Management endpoint authorization.
- End-to-end external event processing.

## Implementation scope

Epic 5.1 establishes the database schema, TypeScript contracts,
permission definitions and verification tooling.

Webhook HTTP ingestion, credential encryption, management endpoints,
frontend screens and external simulation are implemented in
subsequent Epic 5 batches.
