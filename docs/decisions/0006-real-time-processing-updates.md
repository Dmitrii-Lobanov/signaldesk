# ADR 0006: Real-time processing updates using SSE and PostgreSQL notifications

- Status: proposed
- Date: 2026-12-22

## Context

SignalDesk processes feedback asynchronously through a PostgreSQL
transactional outbox, RabbitMQ and independent processing workers.

The Epic 4 frontend retrieves processing status through authenticated
polling while a feedback item has active processing work.

Polling uses a five-second interval, suspends while the browser
document is hidden, and stops when processing reaches a terminal
state.

The existing approach provides a reliable baseline and supports
recovery from temporary connectivity failures.

Polling generates repeated requests during periods without state
changes. It also introduces a delay between committed processing
transitions and visible browser updates.

The application requires lower update latency while preserving
workspace isolation, session authorization and existing durable
processing guarantees.

## Decision

Introduce Server-Sent Events for authenticated, workspace-scoped
processing notifications.

Use PostgreSQL LISTEN/NOTIFY to distribute committed processing
state changes to running API instances.

Each API instance maintains a dedicated PostgreSQL listener
connection and manages its own authorized browser subscriptions.

The existing processing status API remains authoritative.

A notification tells the browser that processing state may have
changed. The browser retrieves the current state from the existing
authenticated API.

### Notification delivery

Processing state changes produce PostgreSQL notifications within
the transaction responsible for the state change.

PostgreSQL delivers notifications following successful transaction
commit.

Rolled-back transactions must produce no visible notification.

The initial notification contract contains:

- Schema version.
- Workspace identifier.
- Feedback identifier.

Notifications must exclude feedback content, user credentials,
internal exception details, provider responses and processing
results.

The initial PostgreSQL channel is `signaldesk_processing_v1`.

The initial SSE event name is `processing.changed`.

### Browser connection

The browser uses EventSource through a same-origin streaming route.

The API authenticates each subscription and verifies membership
of the requested workspace.

The streaming connection must enforce session expiration and
membership revocation throughout its lifetime.

Browser subscriptions are scoped to the authorized workspace.

The client reconciles authoritative processing state:

- After establishing a connection.
- After reconnecting.
- After returning to a visible document.
- After receiving a relevant processing notification.
- During periodic reconciliation.
- After recovering from streaming failure.

Concurrent reconciliation requests should be coalesced.

The existing polling mechanism remains available as a fallback
during streaming failures.

Streaming recovery must prevent duplicate subscriptions and
unnecessary concurrent polling.

### Listener lifecycle

Each API process owns a dedicated PostgreSQL listener connection.

The listener must reconnect with bounded backoff following
connection failure.

After reconnecting, the listener must re-establish its LISTEN
subscription and initiate reconciliation for affected clients.

Idle database connections returned to a general-purpose application
pool must not be used as persistent notification listeners.

API shutdown must release database listeners, subscriber resources,
heartbeat timers and active streaming connections.

### Reliability boundary

PostgreSQL notifications and browser streaming events are transient.

Notifications may be missed, duplicated or coalesced.

The frontend must tolerate these conditions by retrieving current
authoritative state.

Notification delivery must not replace processing receipts,
transactional outbox events, publisher confirmations, processing
leases, retries or quarantine.

Browser disconnection must not prevent feedback capture,
processing or authorized recovery.

The implementation must account for the availability implications
of producing database notifications inside business transactions,
including notification queue exhaustion.

## Alternatives considered

### Continue authenticated polling

Polling is operationally simple and already verified.

It remains useful as a fallback and provides the performance
baseline for the new implementation.

Its recurring request volume and update latency motivate the
real-time delivery improvement.

### WebSockets

WebSockets provide bidirectional communication.

The current requirement is server-to-client notification delivery.
Existing authenticated HTTP endpoints already support client
commands.

A bidirectional application protocol would introduce additional
connection management and message-handling responsibilities.

### RabbitMQ fanout notifications

RabbitMQ can distribute notifications through a fanout exchange
with independent subscriptions for API instances.

This introduces additional broker topology and coordination
between committed database changes and notification publication.

RabbitMQ remains responsible for durable asynchronous processing.

### Redis Pub/Sub

Redis Pub/Sub supports lightweight distributed notification
delivery.

It would introduce an additional infrastructure dependency for
the current deployment.

## Consequences

- Connected clients can receive lower-latency processing updates.
- Active browser sessions can reduce recurring status requests.
- Multiple API instances can receive committed state notifications.
- The existing status API remains the recovery mechanism.
- Missed notifications require explicit reconciliation.
- Persistent connections require resource limits and cleanup.
- Reverse proxies must support streaming without response buffering.
- Authorization must remain valid throughout a connection.
- Listener health and reconnect behavior require operational
  monitoring.
- PostgreSQL notification queue usage requires operational review.

## Validation

Compare the existing polling implementation with SSE using
equivalent browser journeys and processing state transitions.

Record:

- Active browser status request volume.
- Processing completion-to-visible latency.
- Hidden-document behavior.
- Terminal-state request behavior.
- Streaming connection counts.
- Database listener connection counts.
- Reconnection and fallback behavior.
- Resource consumption under representative concurrency.

Verify the following acceptance scenarios:

- A20 — Real-time processing notifications.
- A21 — Streaming interruption and recovery.
- A22 — Streaming authorization.
- A23 — Multiple API instances.

The target for connected clients is visible processing state
within two seconds under the documented local verification
conditions.

Existing Epic 4 processing acceptance guarantees must remain
satisfied.
