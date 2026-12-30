# Feedback processing design

Status: implemented.
Original design date: 2026-10-29.
Implementation milestone: Epic 4 — Build durable event processing.
Verification review: 2026-12-21.

This document describes the implemented asynchronous feedback
processing architecture, persistence guarantees, failure recovery
mechanisms and local verification evidence.

The original design was established during Epic 1 and implemented
during Epic 4.

Acceptance criteria and verification status are maintained in
[Processing acceptance](operations/PROCESSING_ACCEPTANCE.md).

Epic 4.1 implements authenticated real-time processing notifications
with PostgreSQL LISTEN/NOTIFY, Server-Sent Events, authoritative
state reconciliation and automatic polling fallback.

## User outcome

Feedback is saved immediately and remains readable, searchable, editable,
and manually classifiable while background processing is unavailable.

Background processing adds normalized text, character and word counts,
and exact-duplicate candidates. It preserves the original feedback.

Start with manual capture. Webhook ingestion follows after the pipeline
is verified.

## System architecture

```mermaid
flowchart TD
    User[Workspace user]
    Web[Next.js frontend]
    API[NestJS API]

    subgraph Database["PostgreSQL"]
        Feedback[(Feedback)]
        Audit[(Audit history)]
        Jobs[(Processing jobs)]
        Outbox[(Transactional outbox)]
        Attempts[(Failed attempts)]
        Receipts[(Processing receipts)]
        Quarantine[(Failure quarantine)]
    end

    subgraph RelayProcess["Outbox relay process"]
        Relay[Outbox publisher]
        Recovery[Expired-lease recovery scheduler]
    end

    subgraph Broker["RabbitMQ"]
        Queue[Processing queue]
        DLQ[Dead-letter queue]
    end

    Worker[Processing worker]
    Recorder[Failure recorder]

    User --> Web
    Web -->|Authenticated requests| API
    API --> Feedback
    API --> Audit
    API --> Jobs
    API --> Outbox

    Outbox -->|Claim due events| Relay
    Relay -->|Processing events| Queue
    Relay -->|Failure events| DLQ

    Queue --> Worker
    Worker -->|Read content| Feedback
    Worker -->|Claim and complete| Jobs
    Worker --> Receipts
    Worker --> Attempts
    Worker -->|Schedule retries| Outbox

    Jobs -->|Expired leases| Recovery
    Recovery --> Attempts
    Recovery --> Receipts
    Recovery -->|Release lease| Jobs
    Recovery -->|Schedule recovery| Outbox

    DLQ --> Recorder
    Recorder --> Quarantine

    API -->|Inspect failures| Quarantine

    style Database fill:#172554,stroke:#60a5fa,color:#ffffff
    style Broker fill:#431407,stroke:#fb923c,color:#ffffff
    style RelayProcess fill:#052e16,stroke:#4ade80,color:#ffffff
    style Worker fill:#312e81,stroke:#a5b4fc,color:#ffffff
    style Recorder fill:#450a0a,stroke:#f87171,color:#ffffff
```

PostgreSQL stores authoritative processing state. RabbitMQ transports
delivery messages between asynchronous components.

The API commits feedback changes and delivery intent atomically.
Workers claim processing jobs using expiring leases. The relay publishes
due events and schedules recovery for abandoned jobs.

The frontend retrieves processing status through authenticated API
requests and automatically refreshes active jobs.

## Process responsibilities

### API

- Authenticate users and enforce workspace permissions.
- Validate feedback and preserve capture idempotency.
- Save feedback, audit history, pending processing state, and an outbox
  event in one PostgreSQL transaction.
- Return saved feedback after commit without waiting for RabbitMQ.
- Expose processing state and authorized recovery operations.

### Outbox relay

- Claim due outbox entries using expiring leases.
- Publish persistent messages to their configured exchange.
- Require publisher confirmation and detect unroutable messages.
- Mark publication complete only after successful confirmation and routing.
- Retry interrupted publication without changing the message ID.

### Processing worker

- Validate messages and enforce workspace-scoped database access.
- Claim a processing attempt with an expiring lease.
- Calculate derived results.
- Commit results and message deduplication atomically.
- Record retries or terminal failures durably before acknowledgement.
- Acknowledge completed, superseded, or durably handed-off messages.

### Recovery scheduler

- Find expired processing leases and due retries.
- Create replacement delivery messages through the outbox.
- Use locking and uniqueness constraints to prevent concurrent schedulers
  from creating duplicate scheduled attempts.

Initially run this loop in the relay process. Keep its responsibility
separate in code so it can be deployed independently later.

### Failure recorder

- Consume the dead-letter queue.
- Persist or reconcile quarantine records idempotently.
- Acknowledge only after the database transaction commits.
- Run as a separate consumer within the worker application.

### Web application

- Display feedback and processing state.
- Show failure summaries and attempt history in Activity.
- Permit recovery actions only through authorized API operations.
- Refresh active processing status automatically using polling.
- Preserve manual refresh and existing feedback editing workflows.
- Introduce server-sent events in Epic 4.1 after verifying the
  polling baseline.

  ## Processing status delivery

### Epic 4 — Polling baseline

The feedback detail page retrieves processing status through the
authenticated processing status endpoint.

Active processing jobs are refreshed approximately every five seconds.

Polling behavior:

- Poll pending, processing and retrying jobs.
- Stop polling completed jobs.
- Stop polling failed jobs and preserve manual refresh.
- Pause polling while the browser tab is hidden.
- Refresh when the browser tab becomes visible.
- Avoid overlapping automatic requests.
- Preserve unsaved feedback and classification drafts.
- Retain the last known state during temporary API failures.

### Epic 4.1 — Server-sent events

Introduce an authenticated workspace-level SSE connection for
server-to-client notifications.

PostgreSQL remains the authoritative source of processing state.

The implemented notification flow is:

1. A worker commits a processing state transition.
2. PostgreSQL delivers a notification after transaction commit.
3. NestJS receives the notification through a dedicated listener.
4. Authorized subscribers receive a lightweight SSE event.
5. The frontend retrieves the current state from the existing API.

Notifications contain only the identifiers and metadata required
for state reconciliation.

Raw feedback, credentials, internal errors and provider responses
must never be included in notification payloads.

### Reliability boundary

Notifications are transient and may be missed during disconnection.

The frontend retrieves authoritative state when connecting,
reconnecting or recovering from a streaming interruption.

Polling remains available when streaming is unavailable.

Periodic reconciliation must prevent permanently stale state
after missed notifications.

The transactional outbox, RabbitMQ delivery, processing receipts,
retry policy and quarantine guarantees remain independent of SSE.

### Future event consumers

The workspace event stream may later support:

- Webhook feedback ingestion.
- Feedback edits.
- Classification changes.
- Processing completion and failure.
- AI suggestion availability.

Each additional event type requires explicit authorization and
acceptance criteria.

## Persistence boundary

Use one PostgreSQL instance initially.

The API owns feedback and manual classification mutations.
Workers own derived results and processing attempts.
The relay owns publication leases and delivery bookkeeping.

Shared storage simplifies transactions but couples these processes to
the same database. They are separate processes, not independently owned
microservice databases.

Audit history records user and recovery actions.
Outbox records delivery intent.
Neither table substitutes for the other.

## Successful processing flow

1. API commits feedback, creation audit, processing job, and outbox event.
2. Relay publishes the event to RabbitMQ.
3. Worker claims the attempt and calculates derived information.
4. Worker transaction verifies the current content revision and lease.
5. It saves derived results, completes the job, and records the consumed
   message ID.
6. Worker acknowledges the message.

Retrying a successful capture with the same request key returns the
existing feedback without creating another creation event or job.

### Successful processing sequence

```mermaid
sequenceDiagram
    autonumber

    actor User
    participant Web as Next.js
    participant API as NestJS
    participant DB as PostgreSQL
    participant Relay as Outbox relay
    participant MQ as RabbitMQ
    participant Worker as Processing worker

    User->>Web: Capture feedback
    Web->>API: Submit feedback

    rect rgb(30, 58, 95)
        Note over API,DB: Transaction 1 — Atomic capture
        API->>DB: BEGIN
        API->>DB: Insert feedback
        API->>DB: Insert audit event
        API->>DB: Insert pending processing job
        API->>DB: Insert outbox event
        API->>DB: COMMIT
    end

    API-->>Web: Feedback saved
    Web-->>User: Display pending status

    Relay->>DB: Claim due outbox event
    Relay->>MQ: Publish persistent message
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Mark event published

    Worker->>MQ: Request delivery
    MQ-->>Worker: Processing event

    rect rgb(30, 70, 55)
        Note over Worker,DB: Transaction 2 — Durable claim
        Worker->>DB: BEGIN
        Worker->>DB: Validate event and check receipt
        Worker->>DB: Acquire 30-second processing lease
        Worker->>DB: COMMIT
    end

    Worker->>Worker: Normalize feedback and calculate result

    rect rgb(55, 40, 90)
        Note over Worker,DB: Transaction 3 — Protected completion
        Worker->>DB: BEGIN
        Worker->>DB: Verify content revision
        Worker->>DB: Validate lease ownership and expiration
        Worker->>DB: Persist result and release lease
        Worker->>DB: Insert processing receipt
        Worker->>DB: COMMIT
    end

    Worker->>MQ: Acknowledge delivery

    Web->>API: Refresh processing status
    API->>DB: Read current processing state
    DB-->>API: Completed
    API-->>Web: Processing result
    Web-->>User: Display completed status
```

Processing calculation takes place outside database transactions.

The claim transaction establishes durable ownership before calculation.
The completion transaction atomically persists the result, releases the
lease and records the processing receipt.

RabbitMQ acknowledgement occurs after successful completion of the
database transaction.

## Derived information

Normalization version 1:

- Apply Unicode NFC normalization.
- Trim leading and trailing whitespace.
- Collapse consecutive whitespace into one space.
- Preserve case and punctuation.

Store normalized text, its SHA-256 fingerprint, normalization version,
character count, and word count.

Count characters as Unicode code points in normalized text.
Count words as whitespace-separated tokens; this is a simple metric,
not language-aware tokenization.

Identify duplicate candidates within one workspace using fingerprints
and normalization version, then compare normalized text.

Preserve both source records. Do not automatically merge or delete them.
Repeated delivery of one event is handled separately by ingestion and
consumer deduplication.

## Event contract

Use feedback.processing.requested with schemaVersion 1.

Example:

    {
      "eventId": "f6c24e88-1706-4595-90f0-65a2aa221027",
      "type": "feedback.processing.requested",
      "schemaVersion": 1,
      "occurredAt": "2026-10-29T15:00:00.000Z",
      "workspaceId": "ee826552-a85a-4451-b0d6-e388a05bf510",
      "correlationId": "cff47998-c325-4100-a61e-03330b7adca9",
      "causationId": null,
      "data": {
        "feedbackId": "3265d596-be7f-4984-a51f-c0aaa508c777",
        "contentRevision": 1,
        "jobId": "a01a2ef0-8cc3-46b4-b507-63ad80da88f5",
        "attempt": 1,
        "processorVersion": "feedback-normalization-v1"
      }
    }

eventId identifies one logical message and stays unchanged across transport
redelivery. Set the AMQP messageId to this eventId.

jobId identifies a processing run.
attempt identifies a scheduled application attempt within that run.

A retry has a new eventId, the same jobId, an incremented attempt,
and causationId pointing to the previous message.

Preserve correlationId across the workflow.
It is an opaque trace identifier, not a credential.

Messages contain references rather than raw feedback or credentials.
Validate all identifiers, supported versions, timestamps, and bounded
attempt values at runtime. TypeScript types alone are insufficient.

The worker verifies that job, workspace, feedback, content revision,
and attempt match persisted records.

## Content edits and ordering

Introduce contentRevision separately from the existing feedback version.

The existing version protects user edits and classification changes.
contentRevision changes only when feedback text changes.

A content edit atomically increments contentRevision, marks processing
pending, creates a new job, and writes a new outbox event.

Before committing results, lock and verify the current revision and
processing lease. Older results cannot replace newer results.

A classification-only change does not trigger text processing.
Worker writes do not increment the user-facing feedback version.

Ordering is not guaranteed. Correctness depends on revision checks,
job identity, leases, and deduplication.

## RabbitMQ topology

Use durable direct exchanges and durable queues:

| Exchange              | Routing key                      | Queue                                 |
| --------------------- | -------------------------------- | ------------------------------------- |
| signaldesk.processing | feedback.processing.requested.v1 | signaldesk.feedback.processing.v1     |
| signaldesk.failures   | feedback.processing.failed.v1    | signaldesk.feedback.processing.dlq.v1 |

The relay publishes persistent messages using publisher confirms and
mandatory routing.

The processing worker and failure recorder retrieve deliveries through
sequential RabbitMQ `basic.get` operations with manual acknowledgements.

Each process handles one delivery at a time. Consumer subscription
prefetch is not applicable to this retrieval model.

The processing and failure queues are durable classic queues.

Queue capacity can be configured through RabbitMQ policies using
`max-length` and `reject-publish` overflow behavior.

Rejected publications remain recoverable through the transactional
outbox and publication lease mechanism.

The DLQ is consumed by the failure recorder. The database retains
inspection history after the queue message is acknowledged.

Terminal failure delivery uses an explicit transactional failure
outbox event. The failure recorder persists the resulting quarantine
record before acknowledging the delivery.

The implementation does not depend on implicit broker dead-letter
forwarding for durable terminal failure transfer.

A single broker on one EC2 host does not provide host-level high
availability.

## Temporary failures and delayed retries

Initial policy: at most five application attempts per job.
After attempts 1–4, schedule retries with base delays of
5 seconds, 30 seconds, 2 minutes, and 10 minutes, plus bounded jitter.

For a retryable failure, one database transaction:

1. Records the failed attempt with a sanitized error code.
2. Marks the job retrying.
3. Adds a retry message to the outbox with its available-at timestamp.
4. Records completion of the current message's handoff.

Then acknowledge the current message.
The relay publishes the retry only when it is due.

If that transaction fails, do not acknowledge. Pause consumption and
recover the connection with backoff rather than immediately requeueing
in a tight loop.

Transport redelivery is not a new application attempt.
An expired lease records an interrupted attempt and schedules recovery
within the same bounded attempt policy.

Lease tokens fence writes from workers whose claims have expired.

### Worker crash and expired-lease recovery

```mermaid
sequenceDiagram
    autonumber

    participant MQ as RabbitMQ
    participant A as Worker A
    participant DB as PostgreSQL
    participant Scheduler as Recovery scheduler
    participant Relay as Outbox publisher
    participant B as Worker B

    MQ-->>A: Deliver event E1, attempt 1

    A->>DB: Claim processing job
    A->>DB: Set lease token A
    A->>DB: Set expiration to 30 seconds
    A->>DB: COMMIT

    Note over A: Worker crashes before result commit

    MQ->>MQ: Requeue unacknowledged delivery

    Note over DB: Job remains processing
    Note over DB: Lease expires

    Scheduler->>DB: Find expired processing lease
    Scheduler->>DB: Lock job with SKIP LOCKED

    rect rgb(75, 45, 20)
        Note over Scheduler,DB: Atomic recovery transaction
        Scheduler->>DB: Validate original event and lease
        Scheduler->>DB: Record PROCESSING_INTERRUPTED
        Scheduler->>DB: Set status to retrying
        Scheduler->>DB: Advance to attempt 2
        Scheduler->>DB: Release expired lease
        Scheduler->>DB: Insert delayed outbox event E2
        Scheduler->>DB: Record receipt for E1
        Scheduler->>DB: COMMIT
    end

    opt Original delivery remains queued
        MQ-->>B: Redeliver event E1
        B->>DB: Check processing receipt
        DB-->>B: Already consumed
        B->>MQ: Acknowledge duplicate
    end

    Note over Relay: Retry becomes due

    Relay->>DB: Claim event E2
    Relay->>MQ: Publish attempt 2
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Mark event published

    MQ-->>B: Deliver event E2

    B->>DB: Acquire new processing lease
    B->>B: Calculate processing result
    B->>DB: Commit result and receipt
    B->>MQ: Acknowledge delivery

    Note over DB: Completed on attempt 2
```

A processing claim survives worker termination because it is committed
before result calculation.

An expired lease consumes one application attempt. The recovery scheduler
records the interruption and schedules the next attempt using the existing
bounded retry policy.

If the original event is redelivered while its durable claim still exists,
the worker acknowledges it as already claimed. If it is redelivered after
recovery, the processing receipt identifies it as a duplicate.

Concurrent schedulers use row-level locking with SKIP LOCKED to prevent
duplicate recovery of the same expired lease.

### Processing job lifecycle

```mermaid
stateDiagram-v2
    [*] --> Pending: Feedback captured or edited

    Pending --> Processing: Acquire lease
    Retrying --> Processing: Retry delivered and claimed

    Processing --> Completed: Result committed
    Processing --> Superseded: Content revision changed

    Processing --> Retrying: Temporary failure with attempts remaining
    Processing --> Retrying: Expired lease with attempts remaining

    Processing --> Failed: Retry budget exhausted
    Processing --> Failed: Final processing lease expired

    Completed --> [*]
    Superseded --> [*]
    Failed --> [*]

    note right of Processing
        Durable lease token
        Original event ID
        30-second expiration
        Protected result writes
    end note

    note right of Retrying
        Failed attempt recorded
        Delayed outbox event created
        Processing lease released
    end note

    note right of Failed
        Terminal failure recorded
        Failure event scheduled
        Eligible for authorized replay
        after failure recording
    end note
```

A processing job represents work for one feedback content revision and
processor version.

Automatic retries advance the attempt number within the same job.
Manual replay creates a separate job linked to the original failure.

Completed, superseded and failed jobs retain their historical state.

## Terminal failures and the dead-letter queue

Invalid supported input and exhausted retries are terminal failures.

For a valid processing message, one database transaction:

1. Records the terminal failure and attempt history.
2. Marks the current job failed.
3. Writes a failure envelope to the outbox.
4. Records completion of the original message's handoff.

Then acknowledge the original message.

The relay eventually publishes the failure envelope to the DLQ.
If RabbitMQ is unavailable, that envelope remains in the outbox.

A failure envelope includes:

- failureId and its own eventId.
- Original event ID, job ID, and correlation ID.
- Validated workspace, feedback, and content revision identifiers.
- Attempt count, failure timestamp, and sanitized error code.

Never copy raw feedback, credentials, or provider responses into errors.

For malformed or unsupported messages, record an operator-only quarantine
entry and failure outbox message before acknowledgement.

Do not trust malformed workspace identifiers or expose such records in a
tenant's Activity view. Use a bounded payload digest and validated transport
identity to recognize redelivery.

The failure recorder deduplicates by failureId and reconciles the
quarantine record. It does not retry processing automatically.

## Inspection and replay

Show Needs attention only when the current content revision's job failed.
Historical failures remain visible in Activity without marking newer
successful revisions failed.

An authorized replay:

1. Checks workspace permission and current processing state.
2. Creates a new job and event for the current content revision.
3. Links the new job to the original failure.
4. Writes an audit record in the same transaction.

The replay endpoint requires an idempotency key and prevents concurrent
active jobs for the same feedback revision and processor version.

Replay preserves the original failure history.
It does not blindly republish arbitrary DLQ payloads.

### Terminal failure and manual replay

```mermaid
flowchart TD
    Processing[Processing job]
    Failure[Retryable failure or expired lease]
    Budget{Attempts remaining?}

    Retry[Record failed attempt]
    Delay[Create delayed outbox event]
    Next[Deliver next attempt]

    Terminal[Mark job failed]
    FailureEvent[Create terminal failure outbox event]
    DLQ[Dead-letter queue]
    Recorder[Failure recorder]
    Quarantine[(Failure quarantine)]

    UI[Display Needs attention]
    Editor[Editor requests replay]
    Auth{Authorized and eligible?}
    Reject[Reject replay request]

    Replay[Create new processing job]
    Audit[Record replay audit event]
    Outbox[Create new outbox event]
    Worker[Process replay]
    Completed[Completed]
    History[Preserve original failure history]

    Processing --> Failure
    Failure --> Budget

    Budget -->|Yes| Retry
    Retry --> Delay
    Delay --> Next
    Next --> Processing

    Budget -->|No| Terminal
    Terminal --> FailureEvent
    FailureEvent --> DLQ
    DLQ --> Recorder
    Recorder --> Quarantine

    Quarantine --> UI
    UI --> Editor
    Editor --> Auth

    Auth -->|No| Reject
    Auth -->|Yes| Replay

    Replay --> Audit
    Replay --> Outbox
    Outbox --> Worker

    Worker -->|Success| Completed
    Worker -->|Failure| Failure

    Completed --> History
    Terminal --> History

    style Completed fill:#14532d,stroke:#4ade80,color:#ffffff
    style Terminal fill:#7f1d1d,stroke:#f87171,color:#ffffff
    style Retry fill:#78350f,stroke:#fbbf24,color:#ffffff
    style Replay fill:#1e3a8a,stroke:#60a5fa,color:#ffffff
```

An exhausted processing job generates a terminal failure event through
the transactional outbox.

The failure recorder persists the failure before acknowledging the
dead-letter delivery.

Authorized replay creates a new job, audit record and outbox event
atomically. The original job and its failed attempts remain available
for inspection.

Replay requests use idempotency keys to prevent duplicate recovery
actions.

## Existing feedback and AI

Existing feedback remains usable and displays Not processed until a
controlled, repeatable backfill schedules jobs through the same outbox.

The existing request-driven AI experiment remains separate.
Future background AI processing uses its own queue and human-review flow.

## Failure boundaries

- Worker down: accepted feedback waits.
- Broker down: delivery intent waits in PostgreSQL, within capacity limits.
- Database down: capture fails; workers do not acknowledge unfinished work.
- Duplicate message: no duplicate committed processing effect.
- Stale event: no overwrite of newer results.
- Terminal failure: durable inspection record and eventual DLQ delivery.
- Entire host down: the initial deployment is unavailable.

Detailed acceptance tests are defined in Epic 1, Step 6.

## Local retry and dead-letter verification

Verified on 2026-12-14 using PostgreSQL, RabbitMQ, the continuous
outbox relay, and the continuous processing worker.

Controlled temporary failures were injected locally. Retry delays
were reduced to three seconds for testing while preserving the
five-attempt limit.

### Temporary failure recovery

Feedback content: `Test temporary failure`

- Attempt 1 failed with `PROCESSING_TEMPORARILY_UNAVAILABLE`.
- A retry was scheduled through the transactional outbox.
- Attempt 2 completed automatically.
- The processing result contained three words.
- PostgreSQL retained one failed attempt and two processing receipts.
- No dead-letter message was published for this job.

Result: PASS.

### Exhausted retries

Feedback content: `Test exhausted retries`

- Attempts 1–4 failed and scheduled delayed retries.
- Attempt 5 exhausted the retry policy.
- The job transitioned to `failed`.
- PostgreSQL retained five failed attempts and five processing receipts.
- The terminal attempt received a failure identifier.
- The relay published one failure event to the dead-letter queue.

Result: PASS.

### Final RabbitMQ state

| Queue                                 | Ready | Unacknowledged |
| ------------------------------------- | ----- | -------------- |
| signaldesk.feedback.processing.v1     | 0     | 0              |
| signaldesk.feedback.processing.dlq.v1 | 1     | 0              |

### Verification scope

This exercise verified automatic retry scheduling, successful
recovery, bounded attempts, failure history, and terminal
dead-letter publication.

The production retry delays and jitter were covered separately
by unit tests. The local failure simulation and accelerated
retry delays were removed after verification.

## Duplicate dead-letter delivery verification

Verified locally on 2026-12-14.

An existing terminal failure event was republished twice using
its original event ID, failure ID, job ID, and message payload.

The failure recorder consumed both duplicate deliveries.

### Verified behavior

- Both deliveries were identified as duplicates.
- Both deliveries were acknowledged successfully.
- Exactly one quarantine record remained in PostgreSQL.
- The original quarantine timestamp remained unchanged.
- Both RabbitMQ queues returned to zero ready and
  unacknowledged messages.

Result: PASS.

This verifies idempotent failure recording under duplicate
publication. An actual process crash between database commit
and broker acknowledgement remains a separate recovery test.

## Authorized manual replay verification

Verified locally on 2026-12-15 using an existing quarantined
terminal failure and an authenticated editor account.

### Verified behavior

- An authorized replay created a new processing job.
- The original failed job retained its five attempts.
- The new job referenced the original failure.
- Repeating the request with the same idempotency key returned
  the existing replay job.
- A different request key for the same failure returned HTTP 409.
- Exactly one replay audit event was recorded.
- Exactly one replay outbox event was published.
- The processing worker completed the replay on attempt one.
- Exactly one processing receipt was persisted.
- Both RabbitMQ queues returned to zero ready and
  unacknowledged messages.

Result: PASS.

## Processing history and recovery verification

Verified locally on 2026-12-17 using the SignalDesk web interface,
PostgreSQL, RabbitMQ, the continuous outbox relay, processing worker
and failure recorder.

Controlled retryable failures were injected into the local worker.
Retry delays were temporarily reduced to ten seconds while preserving
the five-attempt limit.

### Temporary failure recovery

Feedback content: `History test temporary failure`

- Attempts 1 and 2 failed with PROCESSING_TEMPORARILY_UNAVAILABLE.
- Both failures scheduled automatic retries.
- Attempt 3 completed successfully.
- Processing history retained both failed attempts.
- Failed attempts displayed failure timestamps and scheduled retry times.
- Automatic status refresh reflected successful recovery.
- Polling stopped after completion.
- Manual replay was unavailable for the completed job.

Result: PASS.

### Exhausted retries

Feedback content: `History test exhausted retries`

- Attempts 1–4 failed and scheduled automatic retries.
- Attempt 5 exhausted the retry policy.
- The job transitioned to failed.
- The failure recorder persisted the terminal failure.
- Processing history displayed all five failed attempts in descending order.
- Only attempts 1–4 displayed scheduled retry timestamps.
- No sixth automatic attempt occurred.
- An authorized editor could initiate manual replay.

Result: PASS.

### Successful manual replay

The temporary failure injection was removed and the normal
processing worker was restarted.

- An editor requested replay through the web interface.
- A new processing job was created for the same content revision.
- The replay completed successfully on attempt 1.
- Processing history displayed the replay above the original failed job.
- The original job retained all five failed attempts.
- The replay was identified separately from the original job.
- Change history recorded the replay action and actor.
- The retry action disappeared after successful completion.

Result: PASS.

### Final processing state

| Scenario          | Revision | Status    | Attempt | Replay | Failed attempts |
| ----------------- | -------- | --------- | ------- | ------ | --------------- |
| Temporary failure | 1        | completed | 3       | No     | 2               |
| Exhausted retries | 1        | failed    | 5       | No     | 5               |
| Successful replay | 1        | completed | 1       | Yes    | 0               |

### Verified guarantees

- Successful recovery preserves historical failure information.
- Automatic retries belong to the original processing job.
- Manual replay creates a separate processing job.
- Replay preserves the feedback content revision.
- Processing history distinguishes original jobs from replays.
- Users can inspect failed attempts without direct database access.
- Automatic refresh reflects processing state transitions.

Temporary failure injection and shortened retry delays were removed
after verification.

Result: PASS.

## A07 — Worker crash after commit before acknowledgement

Verified locally on 2026-12-17 using PostgreSQL, RabbitMQ,
the continuous outbox relay and the processing worker.

### Objective

Verify that an abrupt worker termination after committing a processing
result but before acknowledging the RabbitMQ delivery does not cause
duplicate processing effects.

### Test configuration

- Application baseline: 863956e.
- Synthetic feedback: `Worker crash after commit verification`.
- Initial processing queue and dead-letter queue were empty.
- Temporary crash injection used SIGKILL immediately after the
  PostgreSQL transaction committed and before RabbitMQ acknowledgement.

### Failure injection

- The relay published the processing event.
- The worker received and processed the message.
- PostgreSQL committed the processing result and receipt.
- The worker terminated before acknowledging the delivery.
- RabbitMQ detected the disconnected worker and requeued the message.

### State after worker termination

| Component            | Observed state |
| -------------------- | -------------- |
| Processing status    | completed      |
| Processing attempt   | 1              |
| Processing receipts  | 1              |
| Processing result    | Persisted      |
| Ready messages       | 1              |
| Unacknowledged       | 0              |
| Dead-letter messages | 0              |

### Recovery verification

The worker was restarted without crash injection.

- RabbitMQ redelivered the original event.
- The worker recognized the existing processing receipt.
- The delivery was acknowledged as a duplicate.
- The original processing result remained unchanged.
- The original receipt timestamp remained unchanged.
- No additional processing attempt was scheduled.
- No duplicate processing history entry was created.
- The frontend continued to display completed processing.
- Both RabbitMQ queues returned to zero ready and
  unacknowledged messages.

### Verified guarantees

- Committed processing results survive abrupt worker termination.
- Unacknowledged deliveries remain recoverable.
- Processing receipts prevent duplicate committed effects.
- Broker redelivery does not consume an application retry attempt.
- Processing results and receipts are committed atomically.

This verification demonstrates idempotent consumption under
at-least-once message delivery for the tested crash window.

Temporary crash instrumentation was removed after verification.

Result: PASS.

## A06 — Worker crash before result commit

Verified locally on 2026-12-17 using PostgreSQL, RabbitMQ,
the continuous outbox relay and the processing worker.

### Objective

Verify that an abrupt worker termination before committing processing
results does not leave partially persisted data or cause message loss.

### Test configuration

- Application baseline: be72dd2.
- Synthetic feedback: `Worker crash before commit verification`.
- Initial processing queue and dead-letter queue were empty.
- Temporary crash injection used SIGKILL after executing the processing
  result update and receipt insertion but before PostgreSQL COMMIT.

### Failure injection

- The relay published the processing event.
- The worker received the message and began a database transaction.
- The worker calculated the processing result.
- The worker executed the processing job update.
- The worker inserted the processing receipt.
- The worker terminated before committing the transaction.
- PostgreSQL rolled back the abandoned transaction.
- RabbitMQ detected the disconnected worker and requeued the message.

### Observed database state

| Property            | Initial | After crash | After recovery |
| ------------------- | ------- | ----------- | -------------- |
| Processing status   | pending | pending     | completed      |
| Processing attempt  | 1       | 1           | 1              |
| Result persisted    | No      | No          | Yes            |
| Processing receipts | 0       | 0           | 1              |
| Failed attempts     | 0       | 0           | 0              |

### Observed RabbitMQ state

| Property                | Initial | After crash | After recovery |
| ----------------------- | ------- | ----------- | -------------- |
| Ready processing events | 1       | 1           | 0              |
| Unacknowledged events   | 0       | 0           | 0              |
| Dead-letter events      | 0       | 0           | 0              |

### Recovery verification

The worker was restarted without crash injection.

- RabbitMQ redelivered the original event.
- No committed processing receipt existed for the interrupted delivery.
- The worker processed the event successfully.
- The processing result and receipt were committed atomically.
- The worker acknowledged the delivery with the completed outcome.
- The frontend automatically refreshed to completed status.
- Processing history contained exactly one processing job.
- Both RabbitMQ queues returned to zero ready and
  unacknowledged messages.

### Verified guarantees

- Uncommitted processing results do not survive worker termination.
- Uncommitted processing receipts do not prevent subsequent recovery.
- PostgreSQL transaction rollback preserves database consistency.
- RabbitMQ redelivery enables recovery without message loss.
- Successful recovery produces one committed processing result.
- Interrupted processing does not leave the job permanently stuck.

### Reliability gap identified during initial verification

The initial implementation relied on RabbitMQ redelivery to recover
from abrupt worker termination before transaction commit.

Repeated worker crashes could cause repeated broker redeliveries
without consuming the application retry budget.

This verification identified the need for durable processing claims,
expired-lease recovery and interrupted-attempt tracking.

These mechanisms were subsequently implemented in commit `3d2b2b2`
and verified through the A06 recovery scenario documented below.

Temporary crash instrumentation was removed after verification.

Initial result: PARTIAL PASS.

Subsequent result: PASS for interrupted-attempt recovery.

## Durable processing lease verification

Verified locally on 2026-12-17 using PostgreSQL, RabbitMQ,
the continuous outbox relay, processing worker and web interface.

### Objective

Verify that workers establish durable ownership of processing jobs
before calculating results and release ownership atomically upon
successful completion.

### Test configuration

- Lease schema migration: 1792300000000.
- Processing lease duration: 30 seconds.
- Worker concurrency: one delivery at a time.
- Temporary processing pause: 15 seconds after claim.
- Automatic frontend polling interval: five seconds.
- Initial processing and dead-letter queues were empty.

### Normal processing

Feedback content: `Durable processing lease verification`

- The feedback API created a pending processing job.
- The outbox relay published the processing event.
- The worker claimed the job and established a processing lease.
- The worker calculated and persisted the processing result.
- The processing receipt was committed.
- All lease fields were cleared upon completion.
- RabbitMQ acknowledged the completed delivery.
- The frontend automatically displayed completed status.

Result: PASS.

### Active lease observation

Feedback content: `Observe active processing lease`

A temporary 15-second pause was introduced after committing
the processing claim and before calculating the result.

PostgreSQL was inspected continuously during processing.

| Property          | Before claim | During processing | After completion |
| ----------------- | ------------ | ----------------- | ---------------- |
| Status            | pending      | processing        | completed        |
| Attempt           | 1            | 1                 | 1                |
| Lease token       | Absent       | Present           | Absent           |
| Lease event ID    | Absent       | Present           | Absent           |
| Lease expiration  | Absent       | Present           | Absent           |
| Processing result | Absent       | Absent            | Present          |
| Receipts          | 0            | 0                 | 1                |

The lease expiration countdown was observable while processing
was paused. The frontend displayed the intermediate processing
state and automatically refreshed after completion.

Result: PASS.

### Final processing state

| Scenario          | Status    | Attempt | Receipts | Failures |
| ----------------- | --------- | ------- | -------- | -------- |
| Normal processing | completed | 1       | 1        | 0        |
| Paused processing | completed | 1       | 1        | 0        |

Both RabbitMQ queues returned to zero ready and unacknowledged
messages.

### Verified guarantees

- Processing ownership is persisted before result calculation.
- Active processing leases are observable through PostgreSQL.
- Processing results remain absent until completion.
- Successful completion clears all processing lease fields.
- Each completed job retains exactly one processing receipt.
- Normal processing does not consume additional retry attempts.
- The frontend reflects processing state transitions automatically.

### Verification scope

This initial verification established that processing leases are
persisted before calculation and released upon successful completion.

Worker termination and interrupted-attempt recovery were subsequently
verified through the repeated A06 acceptance scenario.

The following scenarios require additional verification:

- Rejection of results from expired or replaced lease owners
  was subsequently verified in A13.
- Concurrent recovery scheduler execution.
- Retry budget enforcement across repeated worker crashes.

Result: PASS for normal processing and active lease observation.

## A06 — Durable recovery of interrupted worker attempts

Verified locally on 2026-12-18.

### Objective

Verify that abrupt worker termination before result commit preserves
durable processing ownership, prevents partial result persistence,
records the interrupted attempt and schedules automatic recovery.

### Test configuration

- Application baseline: `2e1fd79`.
- Processing implementation: `3d2b2b2`.
- Synthetic feedback: `A06 durable lease crash recovery test`.
- PostgreSQL with durable processing lease migration applied.
- RabbitMQ with persistent processing and dead-letter queues.
- Processing lease duration: 30 seconds.
- Maximum application attempts: five.
- Initial retry delay: five seconds plus bounded jitter.
- Frontend polling interval: five seconds.
- Initial processing queues, active leases and unpublished outbox
  events were empty.

### Failure injection

Temporary crash instrumentation terminated the worker using SIGKILL
after executing the processing result update and receipt insertion,
but before committing the completion transaction.

The processing claim had already been committed in a separate
transaction.

The relay was temporarily stopped after publishing the original
event to allow independent inspection of the expired lease.

### Observed recovery sequence

```mermaid
sequenceDiagram
    autonumber

    participant MQ as RabbitMQ
    participant Worker as Processing worker
    participant DB as PostgreSQL
    participant Relay as Recovery scheduler and relay

    MQ-->>Worker: Deliver original event
    Worker->>DB: Commit processing claim
    Worker->>DB: Begin completion transaction
    Worker->>DB: Write result and receipt

    Note over Worker: SIGKILL before COMMIT

    DB->>DB: Roll back completion transaction
    MQ->>MQ: Requeue original delivery

    Note over DB: Durable claim survives
    Note over DB: 30-second lease expires

    Relay->>DB: Lock expired job
    Relay->>DB: Record PROCESSING_INTERRUPTED
    Relay->>DB: Schedule attempt 2 through outbox
    Relay->>DB: Record original event receipt
    Relay->>DB: Release lease and commit

    MQ-->>Worker: Redeliver original event
    Worker->>DB: Find existing receipt
    Worker->>MQ: Acknowledge duplicate

    Relay->>MQ: Publish replacement event
    MQ-->>Worker: Deliver attempt 2

    Worker->>DB: Commit new processing claim
    Worker->>DB: Commit result and receipt
    Worker->>MQ: Acknowledge completed delivery

    Note over DB: Completed with one recorded interruption
```

### Database state transitions

| Property           | Initial | After crash | After recovery scheduling | Final     |
| ------------------ | ------- | ----------- | ------------------------- | --------- |
| Status             | pending | processing  | retrying                  | completed |
| Attempt            | 1       | 1           | 2                         | 2         |
| Lease present      | No      | Yes         | No                        | No        |
| Result persisted   | No      | No          | No                        | Yes       |
| Receipts           | 0       | 0           | 1                         | 2         |
| Failed attempts    | 0       | 0           | 1                         | 1         |
| Interrupted events | 0       | 0           | 1                         | 1         |

### Transaction rollback verification

- The durable processing claim survived worker termination.
- PostgreSQL rolled back the uncommitted processing result.
- PostgreSQL rolled back the uncommitted processing receipt.
- RabbitMQ restored the unacknowledged delivery.
- The processing lease remained observable after worker termination.
- The lease expired according to the database clock.

### Recovery scheduler verification

The relay was executed once after lease expiration.

- The scheduler detected the abandoned processing job.
- The expired job was locked for recovery.
- Attempt 1 was recorded with PROCESSING_INTERRUPTED.
- The processing job advanced to attempt 2.
- All expired lease fields were cleared.
- A delayed replacement event was created through the outbox.
- The original event received a durable processing receipt.
- The replacement event retained the original job identity.
- The replacement event referenced the original event as its cause.

Recovery scheduling committed atomically.

### Duplicate delivery verification

The original RabbitMQ delivery was consumed before publishing the
replacement event.

- The worker recognized the original processing receipt.
- The original event was acknowledged as a duplicate.
- No additional processing attempt was created.
- No additional interrupted-attempt record was created.
- The scheduled replacement event remained available for publication.

### Successful replacement processing

The continuous relay was restarted and published the replacement
event after its scheduled availability time.

- The worker claimed attempt 2 using a new processing lease.
- Processing completed successfully.
- The result and replacement event receipt were committed.
- All processing lease fields were cleared.
- The worker acknowledged the replacement delivery.

### Final database state

| Property                    | Observed value |
| --------------------------- | -------------- |
| Processing jobs             | 1              |
| Content revision            | 1              |
| Final status                | completed      |
| Final attempt               | 2              |
| Processing results          | 1              |
| Processing receipts         | 2              |
| Interrupted attempts        | 1              |
| Processing outbox events    | 2              |
| Unpublished outbox events   | 0              |
| Remaining processing leases | 0              |

### Final RabbitMQ state

| Queue                                 | Ready | Unacknowledged |
| ------------------------------------- | ----- | -------------- |
| signaldesk.feedback.processing.v1     | 0     | 0              |
| signaldesk.feedback.processing.dlq.v1 | 0     | 0              |

### Frontend verification

The feedback detail page reflected the processing lifecycle through
automatic status refresh.

- Pending status appeared before processing.
- Processing status remained visible after worker termination.
- Retrying status appeared after recovery scheduling.
- Completed status appeared after successful replacement processing.
- Processing history retained the interrupted first attempt.
- The interruption displayed PROCESSING_INTERRUPTED and its retry time.
- The original content revision remained unchanged.
- No manual replay was required.

### Verified guarantees

- Processing ownership survives abrupt worker termination.
- Incomplete result transactions cannot persist partial effects.
- Expired processing leases enable recovery of abandoned work.
- Interrupted attempts consume the application retry budget.
- Recovery creates a replacement delivery through the transactional outbox.
- Original event receipts prevent duplicate processing after recovery.
- Successful recovery preserves interrupted-attempt history.
- Abandoned jobs can return to normal processing without manual
  database intervention.

### Verification limitations

The scheduler was started manually after lease expiration to inspect
each intermediate state independently.

Stale worker rejection was subsequently verified in A13.
Concurrent scheduler execution and repeated worker crashes through
retry exhaustion require separate acceptance tests.

Temporary crash instrumentation was removed after verification.

Result: PASS.

## A13 — Stale result and expired lease protection

Verified locally on 2026-12-18.

### Objective

Verify that obsolete processing workers cannot overwrite newer
feedback revisions or processing results committed by replacement
workers.

### Test configuration

- Application baseline: `7b4bcb7`.
- Processing implementation: `3d2b2b2`.
- PostgreSQL with durable processing leases.
- RabbitMQ with persistent processing and dead-letter queues.
- Continuous outbox relay and expired-lease recovery scheduler.
- Two independently controlled processing workers.
- Normal processing lease duration: 30 seconds.
- Temporary extended lease duration: 600 seconds.
- Temporary pause injection before result persistence.
- Automatic frontend polling interval: five seconds.

The temporary pause allowed workers to retain their RabbitMQ
connections while delaying result submission.

### A13.1 — Stale content revision

Synthetic feedback:

- Revision 1: `A13 original feedback`.
- Revision 2: `A13 updated feedback contains additional words`.

Worker A claimed revision 1 using an extended lease and paused
after calculating the processing result.

The feedback was edited while Worker A remained paused.
The edit created revision 2 and a separate processing job.

Worker B processed revision 2 successfully before Worker A resumed.

```mermaid
sequenceDiagram
    autonumber

    actor Editor
    participant API as Feedback API
    participant DB as PostgreSQL
    participant A as Worker A
    participant B as Worker B

    Editor->>API: Create revision 1
    API->>DB: Store revision 1 and processing job

    A->>DB: Claim revision 1
    A->>A: Calculate result

    Note over A: Paused before result submission

    Editor->>API: Edit feedback
    API->>DB: Store revision 2 and processing job

    B->>DB: Claim revision 2
    B->>B: Calculate result
    B->>DB: Commit revision 2 result

    Note over DB: Revision 2 completed

    A->>DB: Resume and verify current revision
    DB-->>A: Current revision is 2

    A->>DB: Mark revision 1 superseded
    A->>DB: Release lease and record receipt

    Note over DB: Revision 2 result remains unchanged
```

### Observed revision state

| Property            | Revision 1 | Revision 2 |
| ------------------- | ---------- | ---------- |
| Final status        | superseded | completed  |
| Processing attempt  | 1          | 1          |
| Result persisted    | No         | Yes        |
| Word count          | —          | 6          |
| Processing receipts | 1          | 1          |
| Failed attempts     | 0          | 0          |
| Lease released      | Yes        | Yes        |

### Verified behavior

- Revision 2 completed while revision 1 remained in progress.
- Worker A detected that its content revision was obsolete.
- The obsolete calculation was discarded.
- Revision 1 was recorded as superseded.
- Revision 2 retained its successful processing result.
- Both processing leases were released.
- No unnecessary retry was scheduled.
- Processing history preserved both revisions.
- The frontend displayed the current revision's processing result.

Content revision validation protects newer feedback from delayed
processing results.

Result: PASS.

### A13.2 — Expired processing lease

Synthetic feedback: `A13 expired lease fencing test`.

Worker A claimed attempt 1 using the normal 30-second lease and
paused before result submission.

The worker remained alive while its lease expired.

The recovery scheduler detected the expired claim, recorded the
interruption and scheduled attempt 2 through the transactional outbox.

Worker B acquired a replacement lease and completed processing before
Worker A resumed.

```mermaid
sequenceDiagram
    autonumber

    participant A as Worker A
    participant DB as PostgreSQL
    participant Scheduler as Recovery scheduler
    participant MQ as RabbitMQ
    participant B as Worker B

    A->>DB: Claim attempt 1 with lease A
    A->>A: Calculate result

    Note over A: Paused before result submission
    Note over DB: Lease A expires

    Scheduler->>DB: Lock expired job
    Scheduler->>DB: Record PROCESSING_INTERRUPTED
    Scheduler->>DB: Schedule attempt 2
    Scheduler->>DB: Release expired lease
    Scheduler->>DB: Record original event receipt

    Note over Scheduler,MQ: Relay publishes replacement event

    MQ-->>B: Deliver attempt 2
    B->>DB: Claim attempt 2 with lease B

    Note over A,B: Both workers remain alive

    B->>DB: Commit protected processing result
    B->>MQ: Acknowledge replacement event

    A->>DB: Attempt result write using obsolete lease A
    DB-->>A: Zero rows updated

    Note over A: Stale result rejected
    Note over DB: Worker B result remains authoritative

    MQ-->>B: Redeliver original event
    B->>DB: Check original event receipt
    DB-->>B: Already consumed
    B->>MQ: Acknowledge duplicate
```

### Observed processing state

| Stage                   | Status     | Attempt | Lease | Receipts | Failures |
| ----------------------- | ---------- | ------- | ----- | -------- | -------- |
| Worker A claimed        | processing | 1       | A     | 0        | 0        |
| Recovery scheduled      | retrying   | 2       | None  | 1        | 1        |
| Worker B claimed        | processing | 2       | B     | 1        | 1        |
| Worker B completed      | completed  | 2       | None  | 2        | 1        |
| Worker A write rejected | completed  | 2       | None  | 2        | 1        |

### Lease fencing verification

The protected result update requires all of the following conditions:

- Matching processing job ID.
- Current processing status.
- Matching lease token.
- Matching processing event ID.
- Matching application attempt number.
- Unexpired lease according to the PostgreSQL clock.

Worker A resumed with obsolete ownership information after Worker B
had completed processing.

The protected update rejected the obsolete result and the completion
transaction rolled back.

### Final database state

| Property                    | Observed value         |
| --------------------------- | ---------------------- |
| Processing jobs             | 1                      |
| Content revision            | 1                      |
| Final processing status     | completed              |
| Final processing attempt    | 2                      |
| Word count                  | 5                      |
| Processing results          | 1                      |
| Processing receipts         | 2                      |
| Interrupted attempts        | 1                      |
| Interruption error code     | PROCESSING_INTERRUPTED |
| Processing outbox events    | 2                      |
| Remaining processing leases | 0                      |

### Duplicate delivery verification

- Worker A exited without acknowledging its obsolete delivery.
- RabbitMQ restored the original delivery.
- The replacement worker recognized the original processing receipt.
- The original event was acknowledged as a duplicate.
- No additional processing attempt was created.
- No additional failure record was created.
- No additional outbox event was scheduled.

### Final RabbitMQ state

| Queue                                 | Ready | Unacknowledged |
| ------------------------------------- | ----- | -------------- |
| signaldesk.feedback.processing.v1     | 0     | 0              |
| signaldesk.feedback.processing.dlq.v1 | 0     | 0              |

### Verified guarantees

- Content revision validation prevents stale content results.
- Durable leases allow recovery while an obsolete worker remains alive.
- Replacement workers acquire independent lease tokens.
- Protected writes reject obsolete processing ownership.
- Interrupted attempts remain visible in processing history.
- Duplicate deliveries do not create additional processing effects.
- Successful replacement results survive obsolete worker execution.

### Verification limitations

The expired worker resumed after the replacement worker completed.

An additional concurrency test can verify rejection while the
replacement worker still holds an active lease, independently of
the completed-status condition.

Concurrent recovery scheduler execution is covered by A14.

Temporary pause instrumentation, diagnostic logging and extended
test lease configuration were removed after verification.

Result: PASS.

## A14 — Concurrent delivery and recovery

### Objective

Verify that concurrent worker deliveries and competing recovery
schedulers preserve processing correctness and prevent duplicate
committed effects.

### A14.1 — Concurrent worker delivery

Synthetic feedback: `A14 concurrent worker delivery test`.

A single processing event was published twice using the same
event ID and message envelope.

Worker A acquired a processing lease and temporarily paused.
Worker B received the duplicate delivery while the original
processing claim remained active.

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant A as Worker A
    participant DB as PostgreSQL
    participant B as Worker B

    MQ->>A: Deliver event E1
    A->>DB: Acquire processing lease
    DB-->>A: Claim committed

    Note over A: Processing temporarily paused

    MQ->>B: Deliver duplicate E1
    B->>DB: Inspect processing job
    DB-->>B: Existing durable claim
    B->>MQ: Acknowledge already_claimed

    A->>DB: Commit result and receipt
    A->>MQ: Acknowledge completed delivery
```

### Observed worker state

| Property            | Observed value |
| ------------------- | -------------- |
| Processing jobs     | 1              |
| Final status        | completed      |
| Processing attempt  | 1              |
| Processing receipts | 1              |
| Failed attempts     | 0              |
| Outbox events       | 1              |
| Remaining leases    | 0              |

Only one worker committed the processing result.
Duplicate delivery did not create an additional application attempt.

Result: PASS.

### A14.2 — Concurrent recovery schedulers

Synthetic feedback: `A14 concurrent scheduler recovery test`.

A worker acquired a processing lease and terminated before processing
completed. The lease was allowed to expire.

Two recovery scheduler instances attempted recovery of the same job.
The first scheduler temporarily paused while holding the database
row lock.

```mermaid
sequenceDiagram
    participant A as Scheduler A
    participant DB as PostgreSQL
    participant B as Scheduler B

    A->>DB: Lock expired job
    DB-->>A: Row lock acquired

    Note over A: Recovery temporarily paused

    B->>DB: Find expired jobs using SKIP LOCKED
    DB-->>B: No eligible unlocked jobs

    Note over B: Scheduler B finishes

    A->>DB: Record interrupted attempt
    A->>DB: Schedule replacement event
    A->>DB: Release lease and commit

    Note over DB: Exactly one replacement event
```

### Observed recovery state

| Property             | Observed value |
| -------------------- | -------------- |
| Processing jobs      | 1              |
| Final status         | completed      |
| Final attempt        | 2              |
| Processing receipts  | 2              |
| Interrupted attempts | 1              |
| Total outbox events  | 2              |
| Replacement events   | 1              |
| Remaining leases     | 0              |
| Unpublished events   | 0              |

### Verified guarantees

- Concurrent deliveries preserve exclusive processing ownership.
- Duplicate deliveries do not create duplicate committed results.
- Row-level locking prevents competing recovery transactions
  from scheduling duplicate replacement attempts.
- Interrupted processing consumes exactly one application attempt.
- Successful recovery releases processing leases.
- Both RabbitMQ queues return to zero ready and unacknowledged
  messages.

### Verification limitations

These scenarios exercise controlled concurrency with two workers
and two recovery scheduler instances.

Sustained load, higher concurrency and multi-host recovery remain
separate operational verification activities.

Temporary concurrency instrumentation was removed after testing.

Result: PASS.

## A05 — Relay crash after publication

Verified locally on 2026-12-21.

### Objective

Verify that relay termination after RabbitMQ publication confirmation
but before recording publication success in PostgreSQL does not
cause lost work or duplicate committed processing effects.

### Test configuration

- Application baseline: `f9bdaa4`.
- PostgreSQL image: `postgres:18-alpine`.
- RabbitMQ image: `rabbitmq:4-management`.
- Synthetic feedback: `A05 relay crash after publication`.
- Publication lease duration: 30 seconds.
- Initial processing and dead-letter queues were empty.

### Failure injection

Temporary SIGKILL instrumentation terminated the relay immediately
after RabbitMQ confirmed successful publication and before the
outbox publication timestamp was persisted.

```mermaid
sequenceDiagram
    participant DB as PostgreSQL
    participant Relay as Outbox relay
    participant MQ as RabbitMQ
    participant Worker as Processing worker

    Relay->>DB: Claim outbox event E1
    Relay->>MQ: Publish E1
    MQ-->>Relay: Publisher confirmation

    Note over Relay: SIGKILL before publication bookkeeping
    Note over DB: Event remains unpublished
    Note over MQ: First delivery retained

    Note over DB: Publication lease expires

    Relay->>DB: Reclaim original event E1
    Relay->>MQ: Republish E1
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Record publication success

    Note over MQ: Two messages with identical event ID

    MQ-->>Worker: First delivery
    Worker->>DB: Commit result and processing receipt
    Worker->>MQ: Acknowledge completed delivery

    MQ-->>Worker: Duplicate delivery
    Worker->>DB: Check processing receipt
    DB-->>Worker: Already consumed
    Worker->>MQ: Acknowledge duplicate

    Note over DB: Exactly one committed processing result
```

### Observed state transitions

| Stage                    | Published | Ready messages | Receipts |
| ------------------------ | --------- | -------------- | -------- |
| Initial capture          | No        | 0              | 0        |
| Relay crash              | No        | 1              | 0        |
| Successful republication | Yes       | 2              | 0        |
| First delivery           | Yes       | 1              | 1        |
| Duplicate delivery       | Yes       | 0              | 1        |

### Recovery verification

- RabbitMQ retained the original confirmed publication.
- PostgreSQL retained the unpublished outbox event.
- The publication lease expired and permitted reclamation.
- The restarted relay published the same event ID.
- Publication bookkeeping completed successfully.
- RabbitMQ contained two deliveries for one logical event.
- The first delivery completed processing successfully.
- The second delivery was recognized as a duplicate.
- No additional processing attempt was scheduled.

### Final database state

| Property                  | Observed value |
| ------------------------- | -------------- |
| Processing jobs           | 1              |
| Processing status         | completed      |
| Processing attempt        | 1              |
| Processing receipts       | 1              |
| Failed attempts           | 0              |
| Outbox events             | 1              |
| Unpublished events        | 0              |
| Active publication leases | 0              |

### Verified guarantees

- Confirmed publication survives relay termination.
- Unpublished outbox events remain recoverable.
- Republication preserves event identity.
- Duplicate deliveries produce no additional committed result.
- Transport duplication does not consume application retry attempts.
- Accepted feedback remains available throughout recovery.

Temporary crash instrumentation was removed after verification.

Result: PASS.

## A08 — Database unavailable during processing

The manual test interrupted the worker's PostgreSQL connection after it
committed the claim for attempt 1 and calculated the result, before it
began the result transaction. A temporary TCP proxy isolated the outage
to the worker. PostgreSQL remained available to the API and for inspection.

### Observed state transitions

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant W as Worker
    participant DB as PostgreSQL
    participant R as Relay

    MQ->>W: Deliver attempt 1
    W->>DB: Commit 30-second lease
    Note over W,DB: Stop the worker's database proxy
    W--xDB: Cannot start result transaction
    W->>MQ: Close session without ACK
    MQ->>MQ: Requeue delivery
    Note over W: Reconnect with exponential backoff and jitter
    Note over W,DB: Restore proxy
    MQ->>W: Redeliver attempt 1
    W->>DB: Confirm existing claim
    W->>MQ: ACK already_claimed
    Note over R,DB: Restart relay after lease expiry
    R->>DB: Record interruption, receipt and retry atomically
    R->>MQ: Publish attempt 2 when due
    MQ->>W: Deliver attempt 2
    W->>DB: Commit result and receipt, clear lease
    W->>MQ: ACK completed
```

### Recovery verification

- During the outage, the worker closed its RabbitMQ session without
  acknowledging unfinished work. Reconnect delays increased with jitter,
  avoiding a tight redelivery loop.
- The job remained in `processing` on attempt 1 with its durable claim
  intact. PostgreSQL contained no result, failure record or receipt.
- After connectivity returned, the worker recognized the redelivered
  event as `already_claimed`. The durable claim remained available for
  recovery after the worker acknowledged that delivery.
- The relay was paused during inspection. Once restarted, it recovered
  the expired lease, recorded `PROCESSING_INTERRUPTED` for attempt 1
  and scheduled attempt 2 through the outbox.
- The same worker completed attempt 2 without a restart or manual replay.

### Final database state

| Property                 | Observed value |
| ------------------------ | -------------- |
| Content revision         | 1              |
| Processing jobs          | 1              |
| Processing status        | completed      |
| Processing attempt       | 2              |
| Interrupted attempts     | 1              |
| Processing receipts      | 2              |
| Published outbox events  | 2              |
| Active processing leases | 0              |

The first receipt covered the interrupted event. The second accompanied
the committed result. Both the processing and dead-letter queues were empty.

Temporary worker instrumentation was removed after verification.

Result: PASS.

## A16 — Exact-duplicate candidate verification

Result: PASS.

### Objective

Verify that SignalDesk identifies feedback records with identical
normalized content while preserving workspace isolation, revision
correctness and original source records.

### Implementation

The processing worker persists normalized text, a SHA-256 fingerprint
and the processor version as part of the processing result.

Duplicate candidates are calculated when processing status is retrieved.

The lookup:

- Restricts candidates to the current workspace.
- Excludes the feedback record itself.
- Requires a completed processing job.
- Requires the current content revision.
- Requires a compatible processor version.
- Matches SHA-256 fingerprints.
- Confirms equality by comparing normalized text.
- Counts distinct feedback records.

A partial PostgreSQL expression index supports fingerprint lookup among
completed processing jobs.

Duplicate relationships are derived dynamically, avoiding additional
relationship maintenance when feedback is edited.

### Duplicate detection flow

```mermaid
flowchart TD
    A[Feedback content] --> B[Normalize text]
    B --> C[Calculate SHA-256 fingerprint]
    C --> D[(Persist processing result)]

    E[Processing status request] --> F[Verify workspace membership]
    F --> G[Load current processing result]
    G --> H{Processing completed?}

    H -->|No| I[Return null duplicate count]
    H -->|Yes| J[Find matching fingerprints]

    D --> J

    J --> K[Restrict workspace and processor version]
    K --> L[Exclude obsolete revisions and self]
    L --> M[Compare normalized text]
    M --> N[Count distinct feedback records]
    N --> O[Return duplicate candidate count]
```

### Verification dataset

Four synthetic feedback records were created in the same workspace.

| Record | Content                                   | Duplicate candidates |
| ------ | ----------------------------------------- | -------------------- |
| 1      | `A16 Export monthly reports to CSV`       | 1                    |
| 2      | `A16 Export    monthly reports    to CSV` | 1                    |
| 3      | `A16 export monthly reports to CSV`       | 0                    |
| 4      | `A16 Export monthly reports to CSV.`      | 0                    |

Records 1 and 2 produced identical normalized text despite differences
in whitespace.

Records 3 and 4 remained distinct because normalization preserves case
and punctuation.

### Revision invalidation

Record 2 was edited to contain different feedback.

The edit created content revision 2 and scheduled a new processing job.

After processing completed, the duplicate count for record 1 returned
to zero.

| Record | Current revision | Duplicate candidates |
| ------ | ---------------- | -------------------- |
| 1      | 1                | 0                    |
| 2      | 2                | 0                    |

The historical processing result for revision 1 remained available
for inspection and was excluded from current duplicate detection.

### Automated verification

Integration tests verified:

- Identical normalized text within one workspace.
- Whitespace normalization.
- Case and punctuation sensitivity.
- Cross-workspace isolation.
- Exclusion of obsolete content revisions.
- Exclusion of incompatible processor versions.
- Normalized text comparison after fingerprint matching.
- Preservation of original feedback content.

### API and UI verification

The processing status response exposes `duplicateCandidateCount`.

| Value    | Meaning                             |
| -------- | ----------------------------------- |
| `null`   | Processing has not completed        |
| `0`      | No matching feedback records        |
| Positive | Number of matching feedback records |

The feedback detail page displays the duplicate candidate count and
an explanatory message when matching records exist.

Completed feedback retrieves updated duplicate counts when its status
is refreshed or the detail page is reopened.

### Verified guarantees

- Duplicate detection is workspace-scoped.
- Feedback cannot match itself.
- Only current completed processing results participate.
- Fingerprint equality alone is insufficient to establish a match.
- Historical results cannot introduce obsolete duplicate candidates.
- Each matching feedback record is counted once.
- Original feedback records remain unchanged.
- Duplicate detection performs no automatic merging or deletion.

Exact-duplicate detection remains separate from message deduplication
and capture request idempotency.

Result: PASS.

## A17 — Existing feedback backfill verification

Result: PASS.

### Objective

Verify that feedback created before the introduction of background
processing can be processed safely through the existing transactional
outbox and worker infrastructure.

The backfill must support repeated execution, concurrent execution and
feedback editing without creating competing processing jobs or
invalidating current processing results.

### Implementation

A workspace-scoped operator command schedules processing for feedback
records that have no existing job for their current content revision
and processor version.

Backfill execution reuses `enqueueFeedbackProcessing`, ensuring that
backfilled records follow the same processing contract as newly
captured feedback.

The implementation supports:

- Dry-run execution by default.
- Explicit execution through `--apply`.
- Workspace-specific processing.
- Bounded transaction sizes.
- Concurrent execution through `FOR UPDATE SKIP LOCKED`.
- Existing job detection.
- Transactional job and outbox creation.
- Existing retry, recovery and replay mechanisms.

### Backfill architecture

```mermaid
flowchart TD
    A[Operator backfill command] --> B[Validate workspace and batch size]
    B --> C[Find eligible feedback records]
    C --> D{Dry run?}

    D -->|Yes| E[Report eligible records without writes]
    D -->|No| F[Lock bounded batch using SKIP LOCKED]

    F --> G[Recheck existing processing jobs]
    G --> H{Current job exists?}

    H -->|Yes| I[Skip feedback]
    H -->|No| J[Enqueue feedback processing]

    J --> K[(Processing job)]
    J --> L[(Transactional outbox)]

    K --> M[Commit transaction]
    L --> M

    M --> N[Outbox relay]
    N --> O[RabbitMQ]
    O --> P[Processing worker]
    P --> Q[(Processing result and receipt)]
```

### Operator configuration

| Option           | Behavior                       |
| ---------------- | ------------------------------ |
| `--workspace-id` | Required workspace UUID        |
| `--batch-size`   | Number of records per batch    |
| `--apply`        | Enable processing job creation |
| Default mode     | Dry run                        |
| Default batch    | 50 records                     |
| Maximum batch    | 500 records                    |

Each invocation processes one bounded batch.

Operators can repeat execution until no eligible feedback remains.
Records temporarily skipped because of concurrent locks can be
processed by subsequent executions.

### Dry-run verification

The backfill command was initially executed without `--apply`.

```bash
env -u DATABASE_URL node --env-file=.env \
  apps/api/scripts/backfill-feedback-processing.mjs \
  --workspace-id "$WORKSPACE_ID" \
  --batch-size 50
```

The command identified eligible feedback without creating processing
jobs or outbox events.

The original feedback remained accessible through the existing
application workflows.

### Backfill execution

Processing was enabled explicitly.

```bash
env -u DATABASE_URL node --env-file=.env \
  apps/api/scripts/backfill-feedback-processing.mjs \
  --workspace-id "$WORKSPACE_ID" \
  --batch-size 50 \
  --apply
```

The backfill scheduled eligible records through the transactional
outbox.

The existing relay published the events to RabbitMQ, and the existing
worker completed processing.

No dedicated backfill queue or additional processing worker was
required.

### Repeated execution verification

The backfill command was executed again after eligible records had
been scheduled.

| Execution            | Observed behavior                   |
| -------------------- | ----------------------------------- |
| Dry run              | Eligible records identified         |
| Initial application  | Missing processing jobs scheduled   |
| Repeated application | Existing processing jobs preserved  |
| Final verification   | No competing original jobs detected |

Repeated execution did not create additional jobs for an existing
feedback revision and processor version.

### Existing job handling

| Existing state                  | Backfill behavior         |
| ------------------------------- | ------------------------- |
| No processing job               | Schedule processing       |
| Pending                         | Skip                      |
| Processing                      | Skip                      |
| Retrying                        | Skip                      |
| Completed                       | Skip                      |
| Failed                          | Skip                      |
| Previous content revision only  | Schedule current revision |
| Previous processor version only | Schedule current version  |

Failed jobs remain subject to the existing authorized replay policy.

Backfill cannot be used to bypass retry limits or manual replay
authorization.

### Concurrent editing verification

A synthetic legacy feedback record was edited while backfill
execution was being exercised.

```mermaid
sequenceDiagram
    participant Operator
    participant API
    participant DB as PostgreSQL
    participant Relay
    participant Worker

    Operator->>DB: Select legacy feedback for backfill

    alt Backfill acquires lock first
        Operator->>DB: Create revision 1 job and outbox event
        Operator->>DB: Commit transaction
        API->>DB: Save content revision 2
        API->>DB: Create revision 2 job and outbox event
    else Edit acquires lock first
        API->>DB: Lock and update feedback
        Operator->>DB: Skip locked feedback
        API->>DB: Commit revision 2 and processing job
    end

    Relay->>Worker: Deliver scheduled processing events
    Worker->>DB: Validate current content revision
    Worker->>DB: Persist current processing result

    Note over DB: Revision 2 remains authoritative
```

The edited feedback retained its current content revision and
eventually received a completed processing result for revision 2.

Historical processing results remained subject to the existing
revision validation and stale-result protection mechanisms.

### Automated verification

Integration tests verified:

- Dry runs create no processing jobs or outbox events.
- Repeated execution schedules eligible feedback exactly once.
- Workspace boundaries are preserved.
- Completed and failed jobs remain unchanged.
- Concurrent backfill executions do not create competing jobs.
- Locked feedback records are skipped.
- Edited feedback retains its current processing revision.
- Configured batch sizes are respected.
- Invalid batch sizes are rejected.

### Final database verification

Database inspection confirmed that no competing original processing
jobs existed for the same combination of:

- Workspace ID.
- Feedback ID.
- Content revision.
- Processor version.

Authorized replay jobs were excluded from this uniqueness
verification because replay intentionally creates a separate job
with explicit failure lineage.

### Verified guarantees

- Existing feedback remains usable before and during backfill.
- Backfill preserves original feedback content.
- Job creation and outbox publication intent are atomic.
- Repeated execution is idempotent.
- Concurrent executions safely coordinate through PostgreSQL row locks.
- Backfill does not interfere with authorized replay.
- Current feedback revisions remain authoritative.
- Backfilled records use the existing processing infrastructure.
- Processing results are visible through the existing API and
  feedback detail page.

Result: PASS.

## A11 — Broker unavailable during terminal failure handoff

Result: PASS.

### Objective

Verify that terminal processing failures remain durable when RabbitMQ
becomes unavailable after a worker has acquired its processing lease
and before the terminal failure transaction completes.

### Verification environment

The scenario was exercised using isolated PostgreSQL and RabbitMQ
containers with persistent storage.

A test-only Node.js module hook introduced a controlled retryable
failure and paused the worker after acquisition of its final processing
attempt.

The automated scenario initialized the synthetic processing job at
attempt 5 to exercise the terminal handoff boundary independently of
the full retry schedule.

Production worker source files remained unchanged.

### Failure sequence

```mermaid
sequenceDiagram
    participant Test as Test orchestrator
    participant Worker
    participant DB as PostgreSQL
    participant MQ as RabbitMQ
    participant Relay
    participant Recorder as Failure recorder

    Relay->>MQ: Publish processing event
    MQ->>Worker: Deliver attempt 5
    Worker->>DB: Commit processing lease

    Test->>MQ: Stop broker

    Worker->>DB: Begin terminal failure transaction
    Worker->>DB: Persist terminal failure
    Worker->>DB: Persist failure outbox event
    Worker->>DB: Persist original event receipt
    Worker->>DB: Commit transaction

    Worker--xMQ: Acknowledgement unavailable

    Test->>DB: Verify durable failure handoff

    Test->>MQ: Restore broker

    MQ->>Worker: Redeliver original processing event
    Worker->>DB: Find existing receipt
    Worker->>MQ: Acknowledge duplicate

    Relay->>MQ: Publish stored failure envelope
    MQ->>Recorder: Deliver failure envelope
    Recorder->>DB: Persist quarantine record
    Recorder->>MQ: Acknowledge failure
```

### Observed database state

| Property                  | Before failure | During outage | After recovery |
| ------------------------- | -------------- | ------------- | -------------- |
| Processing status         | processing     | failed        | failed         |
| Processing attempt        | 5              | 5             | 5              |
| Active processing lease   | Yes            | No            | No             |
| Processing receipts       | 0              | 1             | 1              |
| Recorded failed attempts  | 0              | 1             | 1              |
| Outbox events             | 1              | 2             | 2              |
| Unpublished outbox events | 0              | 1             | 0              |
| Quarantine records        | 0              | 0             | 1              |

The isolated scenario seeded the final attempt directly. Its failed
attempt count therefore represents the injected terminal attempt only.

### Verified guarantees

- Terminal failure state survives broker unavailability.
- Failure history and failure publication intent commit atomically.
- The original event receipt commits with the terminal failure.
- Original delivery recovery does not duplicate failure effects.
- Failure publication resumes after broker restoration.
- The failure recorder persists exactly one quarantine record.
- Processing inspection remains available through PostgreSQL.
- No sixth automatic processing attempt is created.

### Automated verification

The scenario is maintained in:

- `apps/api/scripts/testing/processing-test-hook.mjs`
- `apps/api/scripts/testing/verify-processing-reliability.mjs`
- `compose.processing-test.yaml`

Result: PASS.

## A18 — Container and broker restart verification

Result: PASS.

### Objective

Verify recovery of accepted processing work after restarting
application processes and infrastructure containers while retaining
persistent storage.

### Verification dataset

Two independent synthetic feedback records were prepared.

| Record | State before restart                    |
| ------ | --------------------------------------- |
| A      | Processing event published to RabbitMQ  |
| B      | Processing event retained in the outbox |

The processing worker remained stopped while the test established
both persistence boundaries.

### Recovery sequence

```mermaid
sequenceDiagram
    participant API
    participant DB as PostgreSQL
    participant Relay
    participant MQ as RabbitMQ
    participant Worker

    API->>DB: Commit feedback A and outbox event A
    Relay->>MQ: Publish persistent event A
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Record publication A

    API->>DB: Commit feedback B and outbox event B

    Note over DB,MQ: Restart containers with storage retained

    DB-->>Relay: Unpublished event B remains available
    MQ-->>Worker: Persistent event A remains available

    Relay->>MQ: Publish event B

    MQ->>Worker: Deliver event A
    Worker->>DB: Commit result A and receipt A
    Worker->>MQ: Acknowledge event A

    MQ->>Worker: Deliver event B
    Worker->>DB: Commit result B and receipt B
    Worker->>MQ: Acknowledge event B
```

### Observed final state

| Property                  | Published record | Unpublished record |
| ------------------------- | ---------------- | ------------------ |
| Processing status         | completed        | completed          |
| Processing attempt        | 1                | 1                  |
| Processing results        | 1                | 1                  |
| Processing receipts       | 1                | 1                  |
| Failed attempts           | 0                | 0                  |
| Unpublished outbox events | 0                | 0                  |
| Active processing leases  | 0                | 0                  |

### Verified guarantees

- Persistent RabbitMQ messages survive broker restart.
- Unpublished PostgreSQL outbox events survive database restart.
- The relay resumes publication of accepted pending work.
- The worker completes recovered deliveries.
- Each delivery produces one committed processing result.
- Restart recovery preserves processing attempt identity.
- No manual replay is required.

### Scope limitation

The scenario preserves PostgreSQL and RabbitMQ storage.

Permanent disk loss, complete host loss, multi-host failover and
regional disaster recovery require separate infrastructure
verification.

Result: PASS.

## A19 — Automatic processing status refresh

Result: PASS.

### Objective

Verify that active background processing becomes visible to users
without manually reloading the feedback detail page or losing unsaved
editing state.

### Implementation

The feedback detail page uses authenticated processing status
requests through a Next.js server action.

Polling is enabled while the current processing state is:

- `pending`
- `processing`
- `retrying`

Polling stops when processing reaches a terminal state or no active
processing job exists.

### Polling behavior

```mermaid
flowchart TD
    A[Open feedback detail] --> B[Load processing status]
    B --> C{Active processing state?}

    C -->|No| D[Display current status]
    C -->|Yes| E{Document visible?}

    E -->|No| F[Pause polling]
    F -->|Visibility restored| G[Fetch latest status]

    E -->|Yes| H[Wait five seconds]
    H --> G

    G --> I[Update processing panel]
    I --> J{History changed?}

    J -->|Yes| K[Refresh server-rendered history]
    J -->|No| L[Preserve current page state]

    K --> L
    L --> C
```

### Automated browser verification

The existing Playwright feedback journey was extended to verify:

- Active status requests occur automatically.
- The automatic refresh message is displayed.
- Polling pauses when the document becomes hidden.
- Polling resumes when visibility is restored.
- An unsaved editing draft survives polling.
- Successful processing becomes visible automatically.
- Processing history reflects the updated outcome.
- Polling stops after successful completion.

The automated visibility scenario simulates the Page Visibility API
in Chromium. Worker completion is simulated through the isolated
browser-test database.

### User-visible guarantees

- Processing status remains inspectable throughout the workflow.
- Users can continue editing feedback while processing runs.
- Automatic refresh preserves unsaved editing drafts.
- Background tabs avoid unnecessary polling.
- Completed jobs stop generating periodic status requests.
- Manual refresh remains available.

### Future evolution

Authenticated polling establishes the Epic 4 baseline.

Epic 4.1 introduces Server-Sent Events, reconnection reconciliation
and polling fallback while retaining the existing processing status API.

Result: PASS.

## Graceful shutdown and bounded concurrency verification

Result: PASS.

### Objective

Verify that termination signals stop additional delivery acquisition
while allowing active processing to complete safely.

### Worker shutdown sequence

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant Worker
    participant DB as PostgreSQL
    participant OS as Operating system

    MQ->>Worker: Deliver event A
    Worker->>DB: Commit processing lease A

    Note over MQ: Event B remains queued

    OS->>Worker: SIGTERM
    Worker->>Worker: Stop additional delivery acquisition

    Worker->>DB: Commit result A and receipt A
    Worker->>MQ: Acknowledge event A
    Worker->>MQ: Close connection
    Worker-->>OS: Exit successfully

    Note over MQ: Event B remains available

    MQ->>Worker: Deliver event B to replacement worker
    Worker->>DB: Commit result B and receipt B
    Worker->>MQ: Acknowledge event B
```

### Observed behavior

| Component        | Scenario                   | Result |
| ---------------- | -------------------------- | ------ |
| Worker           | SIGTERM during active work | PASS   |
| Worker           | Additional queued delivery | PASS   |
| Relay            | SIGTERM while idle         | PASS   |
| Failure recorder | SIGTERM while idle         | PASS   |

The active worker completed its current processing transaction and
acknowledged its delivery before exiting successfully.

The second delivery remained pending and was subsequently completed
by another worker execution.

### Concurrency model

| Component         | Concurrent operations per process |
| ----------------- | --------------------------------- |
| Processing worker | 1 delivery                        |
| Outbox relay      | 1 publication                     |
| Failure recorder  | 1 delivery                        |

Sequential `basic.get` operations bound worker delivery concurrency.

Multiple worker processes may operate concurrently. PostgreSQL row
locking, durable leases and processing receipts coordinate ownership
and committed effects.

### Scope limitation

The shutdown verification covers active worker processing and idle
relay and failure recorder termination.

Forced termination remains subject to durable lease recovery and
message redelivery.

Result: PASS.

## Capacity protection and backpressure

Result: PASS for verified local admission and queue overflow scenarios.

### Objective

Prevent new work from exceeding configured processing admission
limits while preserving previously accepted processing work.

### Workspace admission control

The API enforces a configurable limit on outstanding processing jobs
per workspace.

The default configuration is:

```dotenv
PROCESSING_MAX_OUTSTANDING_JOBS=10000
```

Capacity admission is serialized using a transaction-scoped PostgreSQL
advisory lock derived from the workspace identifier.

Outstanding work includes:

- Pending processing jobs.
- Processing jobs with active claims.
- Jobs awaiting automatic retries.
- Jobs with unpublished outbox events.

The admission check executes within the originating transaction.

When capacity is exhausted, the API returns HTTP 503 and rolls back
the attempted operation.

Previously accepted processing jobs retain their existing retry,
recovery and failure handoff mechanisms.

### Admission flow

```mermaid
flowchart TD
    A[New processing request] --> B[Begin transaction]
    B --> C[Acquire workspace advisory lock]
    C --> D[Count outstanding processing jobs]
    D --> E{Capacity available?}

    E -->|Yes| F[Create processing job]
    F --> G[Insert transactional outbox event]
    G --> H[Commit originating transaction]

    E -->|No| I[Return service unavailable]
    I --> J[Roll back originating transaction]
```

### RabbitMQ queue capacity

Queue capacity is configured using a RabbitMQ policy.

| Setting         | Configured target |
| --------------- | ----------------- |
| Ready messages  | 10,000 per queue  |
| Overflow policy | reject-publish    |

The policy applies to both processing and failure queues.

The configuration script is:

```bash
bash scripts/configure-processing-queue-capacity.sh development 10000
```

Deployment environments must independently apply and verify the
corresponding broker policy.

### Queue overflow verification

The isolated processing queue capacity was temporarily reduced to one
ready message.

Two synthetic feedback records were accepted.

The first publication filled the queue. The second publication received
a negative publisher confirmation.

The second event remained unpublished in PostgreSQL.

After the worker consumed the first message and the publication lease
expired, the relay reclaimed and successfully published the second
event.

```mermaid
sequenceDiagram
    participant DB as PostgreSQL
    participant Relay
    participant MQ as RabbitMQ
    participant Worker

    Relay->>MQ: Publish event A
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Record publication A

    Relay->>MQ: Publish event B
    MQ-->>Relay: Negative publisher confirmation

    Note over DB: Event B remains unpublished

    MQ->>Worker: Deliver event A
    Worker->>DB: Commit result A
    Worker->>MQ: Acknowledge event A

    Note over DB: Publication lease expires

    Relay->>DB: Reclaim event B
    Relay->>MQ: Republish event B
    MQ-->>Relay: Publisher confirmation
    Relay->>DB: Record publication B

    MQ->>Worker: Deliver event B
    Worker->>DB: Commit result B
    Worker->>MQ: Acknowledge event B
```

### Verified behavior

- Requests exceeding workspace admission capacity return HTTP 503.
- Rejected captures leave no partially accepted feedback.
- Concurrent capture requests respect the configured admission limit.
- Admission resumes when outstanding work decreases.
- Queue overflow rejects additional publications.
- Previously accepted queue messages remain available.
- Rejected publications retain their durable outbox records.
- Publication resumes after capacity becomes available.
- Both synthetic feedback records eventually complete.

### Capacity limitations

The current admission limit bounds outstanding processing jobs per
workspace.

It does not establish a global PostgreSQL storage limit, a byte-based
outbox limit or a retention policy for historical processing records.

RabbitMQ ready-message limits do not bound total disk usage or
unacknowledged deliveries.

The configured limits are initial engineering defaults. Production
capacity requires workload measurements, storage monitoring and
operational alerting.

## Epic 4 — Implemented architecture

Epic 4 establishes a durable asynchronous processing pipeline for
manually captured feedback.

### End-to-end architecture

```mermaid
flowchart TD
    User[User] --> Web[Next.js frontend]
    Web --> API[NestJS API]

    API --> Auth[Authentication and workspace authorization]
    Auth --> Capacity[Workspace admission control]

    subgraph PostgreSQL
        Feedback[(Feedback)]
        Audit[(Audit events)]
        Jobs[(Processing jobs)]
        Outbox[(Transactional outbox)]
        Attempts[(Processing attempts)]
        Receipts[(Processing receipts)]
        Quarantine[(Failure quarantine)]
        Malformed[(Malformed messages)]
    end

    Capacity --> Feedback
    Capacity --> Audit
    Capacity --> Jobs
    Capacity --> Outbox

    Outbox --> Relay[Outbox relay]
    Relay --> Recovery[Expired lease recovery]
    Recovery --> Jobs
    Recovery --> Attempts
    Recovery --> Outbox

    Relay --> ProcessingQueue[RabbitMQ processing queue]
    ProcessingQueue --> Worker[Processing worker]

    Worker --> Jobs
    Worker --> Attempts
    Worker --> Receipts
    Worker --> Outbox

    Relay --> FailureQueue[RabbitMQ failure queue]
    FailureQueue --> Recorder[Failure recorder]

    Recorder --> Quarantine
    Recorder --> Malformed

    API --> Jobs
    API --> Attempts
    API --> Quarantine

    Web --> Status[Automatic status refresh]
    Status --> API
```

### Implemented capabilities

- Versioned processing event envelopes.
- Transactional feedback capture and audit persistence.
- PostgreSQL transactional outbox.
- Persistent RabbitMQ delivery.
- Publisher confirms and mandatory routing.
- Durable processing claims and lease validation.
- Protected processing result writes.
- Idempotent event consumption.
- Bounded delayed retries with jitter.
- Expired-lease recovery.
- Terminal failure handoff.
- Malformed message quarantine.
- Authorized and idempotent replay.
- Revision-aware processing status.
- Processing history and failed attempt inspection.
- Automatic processing status refresh.
- Exact-duplicate candidate detection.
- Repeatable existing feedback backfill.
- Graceful worker shutdown.
- Workspace admission limits.
- RabbitMQ queue overflow protection through configurable policies.

### Processing delivery guarantees

The system uses at-least-once message delivery.

Duplicate publication and redelivery are expected during recovery.

Processing receipts, transactional state changes, revision validation,
lease ownership and database constraints protect committed application
effects from duplicate execution.

The implementation does not claim exactly-once message delivery.

### Operational timing

| Parameter                       | Configuration              |
| ------------------------------- | -------------------------- |
| Worker concurrency              | 1 delivery per process     |
| Relay publication concurrency   | 1 publication per process  |
| Failure recorder concurrency    | 1 delivery per process     |
| Processing lease                | 30 seconds                 |
| Processing lease renewal        | None                       |
| Publication lease               | 30 seconds                 |
| Idle polling interval           | 1 second                   |
| Publisher confirmation timeout  | 10 seconds                 |
| Database connection timeout     | 5 seconds                  |
| Database statement timeout      | 10 seconds                 |
| Maximum processing attempts     | 5                          |
| Retry base delays               | 5s, 30s, 120s, 600s        |
| Retry jitter                    | Up to 20% additional delay |
| Maximum reconnect backoff       | 30 seconds                 |
| Browser status polling interval | 5 seconds                  |
| Default workspace admission     | 10,000 outstanding jobs    |
| Queue policy target             | 10,000 ready messages      |
| Default backfill batch          | 50 feedback records        |
| Maximum backfill batch          | 500 feedback records       |

### Reliability verification tooling

The isolated reliability environment uses:

- `compose.processing-test.yaml`
- `apps/api/scripts/testing/processing-test-hook.mjs`
- `apps/api/scripts/testing/verify-processing-reliability.mjs`
- `apps/api/scripts/testing/seed-reliability-editor.mjs`
- `scripts/configure-processing-queue-capacity.sh`

The production worker remains free of test-specific failure injection
branches.

### Remaining operational boundaries

- Single-host infrastructure does not provide host-level availability.
- Permanent storage loss requires independent backup and recovery.
- Processing operations must fit within the current lease duration.
- Long-running processors may require lease renewal.
- Historical data retention requires a separate operational policy.
- Capacity defaults require production workload validation.
- Deployment environments must install the required broker policies.
- Sustained throughput and multi-host recovery require separate tests.

### Next milestone

Epic 4.1 introduces authenticated Server-Sent Events for low-latency
processing status notifications.

The existing processing status API remains authoritative.

Polling remains available as a fallback and recovery mechanism.

## Epic 4.1 — PostgreSQL processing notifications

Migration `1792500000000-FeedbackProcessingNotifications`
introduces transaction-aware PostgreSQL processing notifications.

### Notification sources

| Source                         | Operation                 |
| ------------------------------ | ------------------------- |
| feedback_processing_jobs       | INSERT                    |
| feedback_processing_jobs       | Changed status or attempt |
| feedback_processing_quarantine | INSERT                    |

The quarantine trigger covers the separate failure-recorder
transaction that makes terminal failures available for replay.

### Notification contract

Channel: `signaldesk_processing_v1`.

```json
{
  "schemaVersion": 1,
  "workspaceId": "11111111-1111-4111-8111-111111111111",
  "feedbackId": "22222222-2222-4222-8222-222222222222"
}
```

Notifications contain identifiers required for reconciliation.

Feedback content, authentication credentials, processing results
and internal errors are excluded.

### Transaction behavior

Notification triggers invoke PostgreSQL pg_notify within the
transaction responsible for the state change.

Committed transactions release notifications to connected
listeners. Rolled-back transactions discard their notifications.

Repeated updates assigning unchanged status and attempt values
do not emit processing notifications.

### Reliability boundary

Notifications are transient and may be missed during connection
interruptions.

The existing processing status API remains authoritative.

The browser must reconcile state after connection, reconnection
and recovery from streaming interruption.

Notification delivery does not replace the transactional outbox,
RabbitMQ, processing receipts, retry scheduling or quarantine.

PostgreSQL notification queue exhaustion can affect notifying
transactions at commit. Notification queue usage and listener
transaction duration require operational monitoring.

### Automated verification

The processing notification integration suite verifies:

- Initial job creation notifications.
- Committed processing transitions.
- Transaction rollback.
- Suppression of unchanged updates.
- Processing attempt changes.
- Terminal failure quarantine availability.

### PostgreSQL notification verification evidence

Verification date: 2026-12-22.

Implementation commit: `a3ce774`.

The PostgreSQL notification integration suite passed all six
automated scenarios using independent writer and listener
connections against the operations test database.

| Scenario                                        | Result |
| ----------------------------------------------- | ------ |
| Initial job creation and exact payload contract | PASS   |
| Committed status transition                     | PASS   |
| Transaction rollback suppression                | PASS   |
| Unchanged status and attempt suppression        | PASS   |
| Processing attempt change                       | PASS   |
| Terminal failure quarantine availability        | PASS   |

The integration tests use a separate notification barrier to
verify the absence of notifications following rollback and
unchanged updates.

Test fixtures explicitly delete feedback before deleting their
workspace, respecting the existing workspace foreign-key
restriction.

The database notification layer is verified independently of
the NestJS listener and browser streaming implementation.

### Epic 4.1 — Polling performance baseline

Verification date: 2026-12-22.

Instrumentation commit: `6cce136`.

Playwright run ID:
`a9ef6618-6f7e-4c01-8bde-9475bbff13ee`.

The authenticated browser journey passed using the existing
five-second processing polling implementation.

| Metric                                    | Observed value |
| ----------------------------------------- | -------------: |
| Sampled requests                          |              6 |
| Measured intervals                        |              5 |
| Observation duration                      |      25,128 ms |
| Average polling interval                  |       5,026 ms |
| Minimum polling interval                  |       5,012 ms |
| Maximum polling interval                  |       5,053 ms |
| Estimated requests per active minute      |          11.94 |
| Completion-to-visible latency             |       4,864 ms |
| Hidden-document requests over 6.5 seconds |              0 |
| Terminal-state requests over 6.5 seconds  |              0 |

The completion measurement started after the simulated worker
database update was acknowledged and ended when Playwright
observed the completed processing status.

The transition was deliberately scheduled shortly after a
processing status request. This represents a controlled
near-full polling interval.

The observation does not establish average or percentile
latency across randomly timed processing transitions.

The request measurement covers browser Server Action requests
during the controlled processing-status observation period.

The existing browser journey also verified unsaved draft
preservation, hidden-document polling suspension and
terminal-state polling termination.

These measurements establish the comparison baseline for
Server-Sent Events.

### Notification test isolation and regression verification

Verification date: 2026-12-22.

The PostgreSQL notification integration tests identify their
writer connection through pg_backend_pid().

Incoming notifications are filtered by PostgreSQL backend
process ID before payload parsing.

This isolates database trigger verification from malformed
notifications deliberately published by concurrent listener
integration tests on the shared notification channel.

The production listener continues to accept notifications
from all database writers.

| Verification                               | Result     | Duration |
| ------------------------------------------ | ---------- | -------: |
| Concurrent notification integration suites | 12/12 PASS |   3.56 s |
| Complete API integration regression        | 62/62 PASS |   6.16 s |
| API integration test files                 | 10/10 PASS |          |

The notification suites passed with Vitest's default file
parallelism enabled.

The listener implementation and database notification
integration are verified independently of the forthcoming
authenticated SSE endpoint.

## Epic 4.1 — Authenticated processing event stream

The NestJS API exposes a workspace-scoped Server-Sent Events
endpoint.

GET /workspaces/:workspaceId/processing/events

The endpoint requires a valid Better Auth session and active
workspace membership.

Both viewers and editors may subscribe.

### Event contract

| Event                 | Purpose                                        |
| --------------------- | ---------------------------------------------- |
| processing.reconcile  | Retrieve authoritative processing state        |
| processing.changed    | Retrieve state for the identified feedback     |
| SSE heartbeat comment | Maintain idle connection and revalidate access |

The initial stream event requests reconciliation.

Processing change events contain the notification schema
version and feedback identifier.

Feedback content, processing results, credentials and internal
error details are excluded.

### Authorization lifecycle

Authorization is checked before streaming begins, before
application event delivery and during idle heartbeat processing.

Revoked membership, expired sessions, deleted sessions and
authorization failures terminate the stream.

### Initial resource limits

| Setting                                     |      Value |
| ------------------------------------------- | ---------: |
| Heartbeat interval                          | 15 seconds |
| Per-user connection limit per API instance  |          5 |
| Total connections per API instance          |        500 |
| Authorization database pool maximum         |          5 |
| Authorization query timeout                 |  5 seconds |
| Pending feedback identifiers per connection |        100 |

Repeated pending feedback identifiers are coalesced.

Overflow requests authoritative reconciliation.

Slow consumers that exhaust the writable response buffer are
disconnected.

### Operational limitations

Connection limits and notification distribution are local to
each API process.

The endpoint performs database authorization queries during
streaming. High-concurrency behavior requires workload testing.

PostgreSQL notifications remain transient.

Browser reconnection, polling fallback and periodic
reconciliation are required for missed-update recovery.

### SSE endpoint verification

Verified on 2026-12-22.

Implementation commit: `d2dbcd3`.

| Verification          | Result                       | Duration |
| --------------------- | ---------------------------- | -------- |
| Processing stream E2E | 10/10 passed                 | 3.54s    |
| API regression suite  | 72/72 passed across 11 files | 8.89s    |

Verified behavior:

- Unauthenticated subscriptions are rejected.
- Invalid workspace identifiers are rejected.
- Cross-workspace subscriptions and notification delivery are prevented.
- Editors and viewers can subscribe.
- Initial reconciliation is delivered.
- Membership revocation terminates active delivery.
- Session expiration terminates active delivery.
- Per-user connection limits are enforced.
- Service shutdown closes active streams.

Browser integration is verified below.

### Browser EventSource verification

Verified on 2026-12-23.

The browser subscribes to authenticated processing notifications
through the same-origin Next.js streaming route.

The PROCESSING_SSE_ENABLED feature flag defaults to false.

#### A19 and A20 measurements

| Metric                                        | A19 polling | A20 SSE |
| --------------------------------------------- | ----------: | ------: |
| Completion-to-visible latency                 |     5364 ms |   64 ms |
| Average polling interval                      |     5022 ms |     N/A |
| Estimated polling requests per minute         |       11.95 |     N/A |
| Additional terminal requests over 6.5 seconds |           0 |       0 |

A19 passed in 57.7 seconds.
A20 passed in 30.3 seconds.

A20 verified the following behavior.

- Authenticated EventSource connection.
- Initial reconciliation notification.
- One observed streaming connection.
- Zero additional status requests during 11 seconds of idle processing.
- Matching processing.changed notification.
- One additional status request following completion.
- Completed processing visible within the two-second target.
- Processing history refreshed.
- Unsaved editing draft preserved.
- No additional terminal polling requests.

The browser test simulates worker completion through a committed
database update. Latency is measured from database acknowledgement
to the Playwright visibility assertion.

These measurements represent individual local verification runs.

### Streaming interruption and recovery verification

Verified on 2026-12-24 and 2026-12-25.

Implementation and verification commits:

- `7b196a4` — SSE reconnection, periodic reconciliation and automatic retries.
- `574ae98` — Polling fallback and missed-state recovery verification.

#### Recovery policy

| Mechanism                        | Configuration |
| -------------------------------- | ------------: |
| Ordinary polling interval        |     5 seconds |
| Failed status retrieval retry    |     5 seconds |
| Periodic reconciliation interval |    60 seconds |
| Initial reconnection delay       |      1 second |
| Maximum reconnection delay       |    30 seconds |
| Connection stability threshold   |    15 seconds |

The browser manages polling and reconnection using independent
timers. Reconnection attempts use bounded exponential backoff.

Concurrent status retrieval requests are coalesced.

#### A21.1 — Periodic reconciliation and automatic retry

Playwright interrupted one periodic status retrieval while the
authenticated SSE connection remained available.

| Measurement                                                 |   Result |
| ----------------------------------------------------------- | -------: |
| Remaining reconciliation interval after initial observation | 47917 ms |
| Automatic retry delay                                       |  5022 ms |
| Status retrieval attempts                                   |        2 |
| Successful SSE connections                                  |        1 |

The browser displayed the retrieval failure, retried automatically
and restored the processing panel without recreating the stream.

Unsaved feedback edits were preserved.

Result — PASS.

#### A21.2 — Streaming interruption and polling fallback

Playwright interrupted the active EventSource connection and
blocked subsequent streaming requests while ordinary HTTP
requests remained available.

| Measurement                          |  Result |
| ------------------------------------ | ------: |
| Blocked reconnection attempts        |       4 |
| First fallback poll                  | 5011 ms |
| Fallback polling interval            | 5076 ms |
| Total fallback requests              |       3 |
| Completion-to-visible latency        | 4404 ms |
| Additional terminal polling requests |       0 |

Processing completion was recovered through HTTP polling without
receiving a matching SSE completion notification.

Processing history and unsaved edits were preserved.

Result — PASS.

#### A21.3 — Reconnection and missed-state recovery

Playwright interrupted the active stream and held the replacement
connection request until processing completion was committed.

After the connection was released, the browser received a
reconciliation event and retrieved authoritative processing state.

| Measurement                                 |  Result |
| ------------------------------------------- | ------: |
| Initial reconnection delay                  | 1007 ms |
| Outage-to-visible latency                   | 1251 ms |
| Connectivity restoration-to-visible latency |   55 ms |
| Reconnection attempts                       |       1 |
| Total successful stream connections         |       2 |
| Additional recovery status requests         |       1 |

The browser recovered completion before the first fallback poll.

A subsequent PostgreSQL notification produced exactly one
observed processing notification and one status retrieval.

No duplicate browser subscriptions were observed.

Result — PASS.

#### Verification boundaries

These scenarios use controlled browser-level network interruption
and committed database updates to simulate worker completion.

Measurements represent individual local verification runs.

Connection lifecycle and multi-instance notification delivery
are covered by the subsequent verification sections.

Deployment reverse-proxy behavior and infrastructure-level
failure scenarios require separate verification.

### A22 — Streaming authorization and access revocation

Status: PASS.

The processing event stream requires an authenticated session
and membership of the requested workspace.

Authorization is evaluated when establishing a subscription and
revalidated during notification delivery and idle heartbeat
processing.

The browser receives only notifications associated with its
authorized workspace.

#### Authorization lifecycle

1. An anonymous subscription is rejected with HTTP 401.
2. An authenticated user without workspace membership receives
   HTTP 403.
3. An authorized client establishes an SSE connection.
4. Processing notifications are filtered by workspace.
5. Membership revocation or session expiration terminates the
   active stream when the server next detects the authorization
   change.
6. Subsequent unauthorized subscriptions are rejected.

#### Production browser recovery policy

The browser distinguishes temporary connectivity failures from
confirmed authorization failures through the authenticated
processing status request.

| Result                      | Browser behavior                                            |
| --------------------------- | ----------------------------------------------------------- |
| Successful status retrieval | Apply authoritative processing state                        |
| HTTP 401                    | Stop automatic requests and display sign-in guidance        |
| HTTP 403                    | Stop automatic requests and display workspace access denial |
| Temporary API failure       | Continue bounded-delay recovery                             |
| Streaming interruption      | Retain polling fallback and reconnection                    |

The processing status server action returns a discriminated
result with four possible outcomes:

- success
- unauthenticated
- forbidden
- unavailable

Confirmed authorization loss cancels scheduled polling,
reconnection timers and pending reconciliation work.
The active EventSource is closed.

The processing panel displays an authorization message and
removes its refresh and retry controls.

The surrounding feedback editor remains mounted to preserve
unsaved user input.

Changing document visibility does not restart automatic
requests after authorization loss has been confirmed.

#### Verification results

The API streaming integration suite passed 10 tests.

Browser verification covered anonymous access, workspace
isolation, active membership revocation, idle session expiration
and production browser retry termination.

| Measurement                                           | Observed result |
| ----------------------------------------------------- | --------------: |
| Foreign workspace notifications received              |               0 |
| Unauthorized notifications after revocation           |               0 |
| Active stream revocation detection                    |          107 ms |
| Idle session expiration detection                     |       15,037 ms |
| Production browser session expiration detection       |        5,347 ms |
| Production browser membership revocation detection    |        5,348 ms |
| Automatic requests after confirmed authorization loss |               0 |

Measurements represent individual local verification runs.

Detailed acceptance evidence is recorded in
[Processing acceptance criteria](operations/PROCESSING_ACCEPTANCE.md#a22--streaming-authorization).

### Epic 4.1.7 — Connection lifecycle and graceful shutdown

Status: PASS.

SSE connections are long-lived resources. Each connection owns
notification subscriptions, reconciliation subscriptions,
heartbeat scheduling, pending notification state and connection
accounting.

The API releases these resources when the client disconnects,
authorization is lost, the response fails or application shutdown
begins.

#### Connection limits

| Resource                                 | Configured limit |
| ---------------------------------------- | ---------------: |
| Concurrent streams per API instance      |              500 |
| Concurrent streams per user per instance |                5 |
| Pending feedback identifiers per stream  |              100 |
| Heartbeat interval                       |       15 seconds |

Connections exceeding the configured capacity receive HTTP 429
with a Retry-After header.

Slow consumers that exceed the response buffer capacity are
disconnected to prevent unbounded buffering.

#### Connection cleanup

The streaming service uses an idempotent cleanup function.

Cleanup performs the following operations:

1. Mark the connection as closed.
2. Cancel heartbeat scheduling.
3. Unsubscribe from notification and reconciliation observables.
4. Clear pending notification state.
5. Remove response event listeners.
6. Release global and per-user connection capacity.
7. End the response when it remains writable.

Repeated cleanup calls are safe.

#### Browser and proxy cancellation

The browser connects to the same-origin Next.js processing
events route.

The route forwards the incoming request cancellation signal
to the upstream API request and streams the upstream response
body to the browser.

```mermaid
sequenceDiagram
    participant Browser
    participant Web as Next.js proxy
    participant API as NestJS API

    Browser->>Web: Open EventSource
    Web->>API: Open authenticated SSE request
    API-->>Web: Initial reconciliation
    Web-->>Browser: Initial reconciliation

    Browser->>Web: Close EventSource or browser tab
    Web->>API: Cancel upstream request
    API->>API: Release subscriptions and timers
    API->>API: Release connection capacity

    Browser->>Web: Open replacement connection
    Web->>API: Open authenticated SSE request
    API-->>Browser: Stream available through proxy
```

#### Graceful process shutdown

NestJS shutdown hooks are enabled during application bootstrap.

When shutdown begins, the streaming service stops accepting
new subscriptions and closes its active responses.

The PostgreSQL notification listener implements its own
shutdown hook to stop notification listening and reconnect
activity.

New subscriptions reaching the stopping streaming service
receive HTTP 503.

Clients recover through the existing reconnection and
authoritative state reconciliation mechanisms when service
becomes available again.

#### 4.1.7.1 — API connection lifecycle verification

Verified against the isolated PostgreSQL integration environment.

| Scenario                                       | Result |
| ---------------------------------------------- | ------ |
| Five concurrent subscriptions                  | PASS   |
| Sixth subscription rejected with HTTP 429      | PASS   |
| Disconnected client releases capacity          | PASS   |
| Replacement connection accepted                | PASS   |
| Notification delivery to all five connections  | PASS   |
| Twenty consecutive subscription cycles         | PASS   |
| Registered connections return to zero          | PASS   |
| Multiple streams close during service shutdown | PASS   |
| New subscriptions rejected with HTTP 503       | PASS   |
| Repeated shutdown invocation                   | PASS   |

The streaming endpoint suite passed 12 tests.
The combined notification, listener and streaming regression
passed 24 tests at this stage.

#### 4.1.7.2 — Browser and Next.js proxy verification

Verified using Chromium, Playwright, a production Next.js build
and the NestJS API.

The test established five subscriptions, confirmed connection
limit enforcement, explicitly disconnected one EventSource
and established a replacement subscription.

The browser tab was subsequently closed with five active
subscriptions. A second authenticated tab recovered all five
connection slots.

Notification delivery was verified before and after capacity
recovery.

| Run      | Explicit disconnect recovery | Tab closure recovery |
| -------- | ---------------------------: | -------------------: |
| Isolated |                        11 ms |                93 ms |
| Repeat 1 |                        14 ms |                49 ms |
| Repeat 2 |                         8 ms |                42 ms |
| Repeat 3 |                        13 ms |                42 ms |
| Repeat 4 |                        18 ms |                37 ms |
| Repeat 5 |                         8 ms |                54 ms |
| Average  |                        12 ms |              52.8 ms |

All six browser lifecycle runs passed.

Measurements include replacement subscription establishment
and initial reconciliation delivery.

The previously observed Next.js destination stream closure
diagnostic did not occur during these six dedicated runs.
Its cause remains under investigation.

#### 4.1.7.3 — Real API process termination

The integration test started a separate compiled NestJS API
process connected to the isolated test database.

Two editor subscriptions and one viewer subscription were
established. Each received the initial reconciliation event
and a subsequent processing notification.

The test sent SIGTERM to the child process and observed
response stream completion and process termination.

| Measurement                 | Isolated run | Regression run |
| --------------------------- | -----------: | -------------: |
| Active SSE streams          |            3 |              3 |
| Cleanly completed streams   |            3 |              3 |
| Shutdown duration           |        39 ms |          26 ms |
| Verification deadline       |    10,000 ms |      10,000 ms |
| Exit signal                 |      SIGTERM |        SIGTERM |
| Forced termination required |           No |             No |

The final combined regression passed all 25 tests across
three integration test files.

The verification confirms clean client-visible stream
completion and bounded API process termination.

Measurements represent individual local verification runs.
They do not establish production shutdown latency under
representative concurrent workloads or independently measure
database listener disconnection timing.

### A23 — Multiple API instances

Status: PASS.

SignalDesk supports processing notification delivery across
independent API instances sharing the same PostgreSQL database
and authentication configuration.

Each API instance maintains its own PostgreSQL notification
listener and local collection of authenticated SSE connections.

Processing notifications are distributed through PostgreSQL
LISTEN/NOTIFY.

#### Multi-instance notification architecture

```mermaid
flowchart TD
    Worker[Processing worker]
    Database[(PostgreSQL)]
    Notify[Committed processing notification]

    Worker -->|Commit processing state| Database
    Database --> Notify

    Notify --> ListenerA[API A PostgreSQL listener]
    Notify --> ListenerB[API B PostgreSQL listener]

    ListenerA --> StreamA[API A SSE service]
    ListenerB --> StreamB[API B SSE service]

    StreamA -->|Authorized notifications| Editor[Editor client]
    StreamB -->|Authorized notifications| Viewer[Viewer client]

    Editor -->|Read processing status| APIA[API A]
    Viewer -->|Read processing status| APIB[API B]

    APIA --> Database
    APIB --> Database
```

#### Notification distribution

A committed processing transition invokes the PostgreSQL
notification trigger.

Every connected API listener receives the notification.
Each API instance independently evaluates its subscriptions
and delivers eligible notifications to authorized clients.

The notification payload identifies the affected feedback
record. Processing results remain available through the
authenticated processing status endpoint.

API instances do not require a shared in-memory subscriber
registry.

RabbitMQ remains responsible for durable processing work.
PostgreSQL notifications provide transient processing state
change signals.

#### Instance replacement

When an API instance terminates, its active subscriptions
are closed.

Other API instances continue serving their existing clients
through their independent PostgreSQL listeners.

A replacement instance establishes its own database listener
and accepts new authenticated subscriptions.

The surviving instance does not require a restart or subscriber
registry reconstruction.

#### Cross-instance recovery

PostgreSQL notifications are transient. A disconnected client
can miss processing changes committed during its absence.

The recovery protocol relies on initial reconciliation and
authoritative processing state retrieval.

```mermaid
sequenceDiagram
    participant Editor
    participant A as API instance A
    participant DB as PostgreSQL
    participant B as API instance B
    participant Viewer

    Editor->>A: Subscribe using existing session
    A-->>Editor: processing.reconcile
    Viewer->>B: Subscribe
    B-->>Viewer: processing.reconcile

    DB-->>A: Processing job created
    DB-->>B: Processing job created

    A-->>Editor: processing.changed
    B-->>Viewer: processing.changed

    Editor->>A: Read processing status
    A-->>Editor: Pending

    Note over A: SIGTERM
    A-->>Editor: Stream closes

    Note over DB: Processing completion committed
    DB-->>B: Completion notification
    B-->>Viewer: processing.changed

    Editor->>B: Reconnect using original session
    B-->>Editor: processing.reconcile

    Editor->>B: Read processing status
    B->>DB: Retrieve authoritative state
    DB-->>B: Completed result
    B-->>Editor: Completed
```

The reconnecting client does not require notification replay
or access to its original API process.

The same authentication session can be used through another
healthy instance sharing the authentication configuration.

#### Session affinity

Processing notification recovery does not require sticky
sessions at the API protocol level.

An authenticated client can establish a replacement SSE
connection through another healthy API instance and recover
the latest committed processing state.

Each established SSE connection remains associated with the
instance serving that HTTP response for its lifetime.

#### Verification results

| Scenario                                  | Result |
| ----------------------------------------- | ------ |
| Independent API processes                 | PASS   |
| Committed notification distribution       | PASS   |
| Consistent authoritative processing state | PASS   |
| Graceful instance replacement             | PASS   |
| Uninterrupted surviving subscription      | PASS   |
| Replacement listener readiness            | PASS   |
| Cross-instance authentication continuity  | PASS   |
| Missed completion recovery                | PASS   |
| Subsequent notification delivery          | PASS   |

| Local measurement                               | Observed result |
| ----------------------------------------------- | --------------: |
| Instance shutdown during acceptance             |           13 ms |
| Replacement readiness during acceptance         |          671 ms |
| Cross-instance recovery during acceptance       |           10 ms |
| Cross-instance recovery during final regression |            9 ms |
| Combined regression tests passed                |              28 |

Measurements represent individual local integration runs.

#### Scaling considerations

Each additional API instance introduces another dedicated
PostgreSQL notification listener.

Connection limits are currently enforced independently
within each API process.

A per-user connection limit applied by one instance does not
represent a deployment-wide connection limit.

Production capacity planning must account for the number of
API replicas, database connections, active SSE subscriptions,
heartbeat authorization queries and notification distribution
cost.

Detailed verification evidence is recorded in
[Processing acceptance criteria](operations/PROCESSING_ACCEPTANCE.md#a23--multiple-api-instances).

### Epic 4.1.8 — Reverse-proxy and deployment verification

Authenticated processing streams were verified through an isolated
Caddy reverse proxy and the deployed Vercel, Caddy and EC2 API path.

The isolated Caddy verification covered notification delivery,
heartbeat timing and connection cleanup.

Deployment verification established that authenticated subscriptions
received initial reconciliation events.

Repeated browser navigation initially exhausted the per-user stream
limit because upstream subscriptions remained open.

Request cancellation was enabled for the Vercel processing events
function through `apps/web/vercel.json`.

Following deployment, nine sequential navigation checks returned
successful streaming responses without HTTP 429 errors.

An authenticated stream remained connected for 120 seconds during
the observed deployment verification.

Relevant implementation commits:

- `c62b19a` — Caddy streaming verification.
- `27e033c` — Deployment feature flag configuration.
- `a812a15` — Vercel request cancellation.

### Epic 4.1.9 — Workload and resource measurements

#### Verification environment

- Local macOS development environment.
- Node.js v24.17.0.
- Compiled NestJS API.
- Isolated PostgreSQL processing test database.
- Synthetic authenticated workspace members.
- Direct API connections.
- Five concurrent clients per authenticated user.
- Sixty-second measurement window.
- Five-second resource sampling interval.
- Thirty-second resource recovery period.

Benchmark implementations:

- `scripts/processing/sse-load.mjs`
- `scripts/processing/polling-load.mjs`

#### Concurrent SSE delivery

The benchmark established connections gradually in batches of
25 connections every 500 milliseconds.

After all subscriptions were established, ten synthetic PostgreSQL
notifications were published at five-second intervals.

Each notification was expected to reach every subscribed client.

| Metric                     |   10 streams |  100 streams |  500 streams |
| -------------------------- | -----------: | -----------: | -----------: |
| Authenticated users        |            2 |           20 |          100 |
| Established streams        |           10 |          100 |          500 |
| Completed streams          |           10 |          100 |          500 |
| Published notifications    |           10 |           10 |           10 |
| Expected deliveries        |          100 |        1,000 |        5,000 |
| Successful deliveries      |          100 |        1,000 |        5,000 |
| Missing deliveries         |            0 |            0 |            0 |
| Delivery rate              |         100% |         100% |         100% |
| Average delivery latency   |     12.33 ms |     12.25 ms |     41.42 ms |
| p95 delivery latency       |     22.03 ms |     23.28 ms |     69.50 ms |
| Maximum delivery latency   |     22.38 ms |     28.38 ms |     86.98 ms |
| Heartbeats received        |           30 |          388 |        2,000 |
| Average heartbeat interval | 15,003.59 ms | 15,000.01 ms | 15,001.16 ms |

Delivery latency includes PostgreSQL notification publication and
receipt of the corresponding SSE event by the benchmark client.

The measurement excludes subsequent status retrieval and browser
rendering.

#### SSE resource consumption

| Metric                         | 10 streams | 100 streams | 500 streams |
| ------------------------------ | ---------: | ----------: | ----------: |
| Average CPU                    |      2.64% |       0.88% |       4.15% |
| Maximum sampled CPU            |      24.5% |        4.2% |        6.2% |
| Average RSS                    |  54.90 MiB |   91.18 MiB |  127.85 MiB |
| Maximum sampled RSS            | 103.66 MiB |  109.45 MiB |  155.73 MiB |
| Average DB connections         |       7.50 |        7.83 |        7.67 |
| Maximum sampled DB connections |         15 |          17 |          16 |
| Recovery CPU                   |         0% |          0% |          0% |
| Recovery RSS                   |  34.48 MiB |   35.23 MiB |   39.16 MiB |
| Recovery DB connections        |          1 |           1 |           1 |

All three workloads completed successfully.

Database connection counts include observed client backends in the
isolated test database, excluding the monitoring query itself.

Resource measurements are sampled observations. Short-lived peaks
may occur between samples.

#### Authenticated polling workload

Ten concurrent clients requested the processing status of a pending
feedback job using the existing authenticated status endpoint.

Requests were staggered across the five-second polling interval.

| Metric                         |     Result |
| ------------------------------ | ---------: |
| Concurrent clients             |         10 |
| Authenticated users            |          2 |
| Duration                       | 60 seconds |
| Polling interval               |  5 seconds |
| Total requests                 |        120 |
| Successful requests            |        120 |
| Failed requests                |          0 |
| Requests per second            |          2 |
| Requests per client            |         12 |
| Average response latency       |   14.45 ms |
| p95 response latency           |   25.53 ms |
| Maximum response latency       |   64.85 ms |
| Average CPU                    |      2.51% |
| Maximum sampled CPU            |      25.5% |
| Average RSS                    |  67.85 MiB |
| Maximum sampled RSS            |  99.84 MiB |
| Maximum sampled DB connections |          4 |
| Recovery CPU                   |         0% |
| Recovery RSS                   |  35.14 MiB |
| Recovery DB connections        |          1 |

Polling HTTP response latency measures the duration of individual
requests. Processing change detection also depends on the time
remaining before the next scheduled request.

#### Browser update latency comparison

Previously recorded A19 and A20 browser acceptance scenarios
measured processing completion through visible browser updates.

| Metric                               |  Polling |   SSE |
| ------------------------------------ | -------: | ----: |
| Completion-to-visible latency        | 5,364 ms | 64 ms |
| Additional terminal polling requests |        0 |     0 |

The SSE browser scenario observed zero additional status requests
during an eleven-second idle processing period and one additional
status request following processing completion.

The polling fallback scenario recovered processing completion
within 4,404 milliseconds during a streaming interruption.

These results demonstrate the potential responsiveness benefit of
event-driven reconciliation under the verified conditions.

#### Request volume comparison

Continuous five-second polling produces approximately twelve status
requests per active client per minute, assuming negligible response
time.

| Active clients | Estimated polling requests per minute |
| -------------- | ------------------------------------: |
| 10             |                                   120 |
| 100            |                                 1,200 |
| 500            |                                 6,000 |

The ten-client workload confirmed the estimated request volume.

The larger polling workloads are projections.

SSE maintains persistent subscriptions and performs authoritative
status retrieval following relevant notifications, initial
reconciliation, reconnection and periodic safety reconciliation.

Actual request savings depend on processing activity, connection
stability and the number of relevant notifications.

#### Measurement limitations

- The workload measurements were performed locally.
- Production infrastructure was not subjected to equivalent load.
- The largest measured polling workload contained ten clients.
- SSE and polling resource measurements used different workloads.
- SSE publication measurements exclude browser rendering.
- Initial simultaneous creation of 500 connections produced local
  connection resets.
- Gradual connection establishment subsequently succeeded.
- An earlier single-notification workload recorded a maximum delivery
  latency of 960.34 milliseconds at 500 connections.
- The cause of the earlier latency variation remains unconfirmed.
- The benchmark does not establish sustained production capacity,
  long-duration memory stability or a service-level guarantee.

### Epic 4.1.10 — Operational limits and deployment behavior

| Setting                                         | Value                  |
| ----------------------------------------------- | ---------------------- |
| Maximum streams per API process                 | 500                    |
| Maximum streams per user per API process        | 5                      |
| Maximum pending feedback identifiers per stream | 100                    |
| Heartbeat interval                              | 15 seconds             |
| Polling fallback interval                       | 5 seconds              |
| Connected active-state reconciliation interval  | 60 seconds             |
| Initial reconnection delay                      | 1 second               |
| Maximum reconnection delay                      | 30 seconds             |
| Streaming feature flag                          | PROCESSING_SSE_ENABLED |
| Default streaming feature flag                  | false                  |

Connection limits are enforced independently by each API instance.

Excessive pending feedback identifiers trigger authoritative state
reconciliation.

Each API process maintains its own PostgreSQL notification listener.

Production capacity planning must account for:

- API replica count.
- Database connection budgets.
- Concurrent subscriptions.
- File descriptor limits.
- Heartbeat authorization queries.
- Notification distribution costs.
- Reverse-proxy timeouts.
- Hosting platform execution limits.
- Reconnection bursts.

#### Deployment and rollback

Enable streaming through PROCESSING_SSE_ENABLED in the applicable
deployment environment.

Verify authenticated stream establishment, initial reconciliation,
heartbeat delivery, browser cancellation and polling recovery.

Disable the feature flag and redeploy affected components to restore
the polling-based frontend behavior.

Existing processing jobs, transactional outbox events and RabbitMQ
delivery remain independent of the selected browser update transport.

#### Deferred operational verification

The following items remain available for subsequent resilience work:

- Extended production streaming timeout and recovery verification.
- Long-duration resource stability testing.
- Production-equivalent workload testing.
- Authorization changes during prolonged streaming outages.
- Investigation of the intermittent Next.js destination stream
  closure diagnostic.

### Epic 4.1 — Completion

The verified implementation provides:

- Authenticated workspace-scoped real-time processing updates.
- Transactionally published PostgreSQL notifications.
- Automatic browser state reconciliation.
- Polling fallback during streaming interruption.
- Session expiration and membership revocation handling.
- Connection cleanup and graceful shutdown.
- Multi-instance notification delivery.
- Reverse-proxy streaming support.
- Configurable deployment behavior.
- Reproducible local workload benchmarks.

PostgreSQL remains the authoritative processing state store.

RabbitMQ remains responsible for durable asynchronous work.

SSE provides transient processing change notifications.

Result — PASS within the documented verification scope.
