# Feedback processing acceptance criteria

Status: Epic 4 implementation and acceptance verification complete.
Original specification date: 2026-10-29.
Verification review: 2026-12-22.

Scope:

- Epic 4 — Durable event processing, A01–A19.
- Epic 4.1 — Real-time processing updates, A20–A23.

Design and implementation evidence:
[Feedback processing](../FEEDBACK_PROCESSING.md).

## Purpose

Define observable pass/fail criteria for durable feedback processing.

Run failure tests against an isolated environment with synthetic data.
Never interrupt the shared development deployment to run these tests.

Use real PostgreSQL and RabbitMQ for integration verification.
Use controlled failure hooks to reproduce precise crash windows.

## Evidence requirements

For every executed scenario, record:

- Application commit and container image identifiers.
- Relevant configuration, including retry and lease settings.
- Synthetic dataset and initial state.
- Failure introduced and recovery action.
- Observed database, queue, API, and UI results.
- Pass/fail outcome and remaining limitations.

Do not include secrets or raw customer data.

## Epic 4 acceptance matrix

The following matrix summarizes implementation and verification
evidence for the durable feedback processing milestone.

### Status definitions

- PASS — The relevant behavior has been verified through automated
  tests, controlled local failure injection or manual acceptance testing.
- PARTIAL — Supporting behavior has been demonstrated, but the complete
  acceptance scenario or required measurement is missing.
- PLANNED — The scenario belongs to a subsequent implementation milestone.

### Verification results

| ID  | Scenario                          | Status | Evidence                                     |
| --- | --------------------------------- | ------ | -------------------------------------------- |
| A01 | Atomic capture                    | PASS   | Injected audit failure and complete rollback |
| A02 | Repeated capture request          | PASS   | Reliable changes API integration tests       |
| A03 | Worker outage                     | PASS   | 20 records, 40 revisions, 727 ms recovery    |
| A04 | Broker outage                     | PASS   | 20 durable events, 6,506 ms recovery         |
| A05 | Relay crash after publication     | PASS   | Duplicate publication recovery               |
| A06 | Worker crash before commit        | PASS   | Durable interrupted-attempt recovery         |
| A07 | Worker crash after commit         | PASS   | Receipt-based duplicate suppression          |
| A08 | Database unavailable              | PASS   | Isolated database connectivity interruption  |
| A09 | Temporary processing failure      | PASS   | Controlled retry and successful recovery     |
| A10 | Attempts exhausted                | PASS   | Terminal failure and quarantine verification |
| A11 | Broker unavailable during handoff | PASS   | Isolated reliability verification            |
| A12 | Invalid message                   | PASS   | Pre-ACK quarantine and tenant isolation      |
| A13 | Stale result and expired lease    | PASS   | Revision and lease fencing verification      |
| A14 | Concurrent delivery and recovery  | PASS   | Concurrent worker and scheduler verification |
| A15 | Authorized replay                 | PASS   | Replay integration and manual verification   |
| A16 | Exact-duplicate candidates        | PASS   | Database, API and browser verification       |
| A17 | Existing feedback backfill        | PASS   | Idempotency and concurrent edit verification |
| A18 | Container and broker restart      | PASS   | Persistent queue and outbox recovery         |
| A19 | Automatic status refresh          | PASS   | Playwright and browser verification          |

### Additional reliability verification

| Scenario                        | Status |
| ------------------------------- | ------ |
| Graceful active worker shutdown | PASS   |
| Graceful idle relay shutdown    | PASS   |
| Graceful idle recorder shutdown | PASS   |
| Workspace admission control     | PASS   |
| Concurrent admission requests   | PASS   |
| Processing queue overflow       | PASS   |
| Rejected publication recovery   | PASS   |

### Final Epic 4 acceptance evidence

All 19 Epic 4 acceptance scenarios passed.

Final consolidated acceptance batch executed on 2026-12-22
using the isolated processing reliability environment.

Run ID: `a35bbc3d-0bb5-471c-9064-910ac3f950c5`.

#### A01 — Atomic capture

**PASS**

A temporary PostgreSQL constraint rejected the creation audit
for a specific synthetic feedback request.

The API returned HTTP 500.

Independent database assertions verified that the failed
transaction committed no additional feedback, audit events,
processing jobs or outbox events.

After removing the constraint, retrying the same request key
committed exactly one feedback record, one creation audit,
one processing job and one initial outbox event.

#### A03 — Worker outage

**PASS**

The processing worker remained stopped while the API and
outbox relay continued operating.

The verification captured 20 feedback records through the
authenticated API.

All 20 records remained readable, searchable, editable and
manually classifiable during the outage.

Each content edit created a subsequent content revision.
All 40 processing jobs remained pending before worker startup.

After starting the worker:

- 20 current revisions completed.
- 20 previous revisions were superseded.
- 40 processing receipts were committed.
- No processing jobs produced duplicate committed receipts.
- All current processing statuses were confirmed through the API.

Measured recovery duration: **727 ms**.

The measurement includes worker startup, processing completion
and authenticated status verification.

#### A04 — Broker outage

**PASS**

RabbitMQ was stopped while PostgreSQL, the API, the relay and
the worker remained available.

Both background processes entered reconnect mode.

The API accepted 20 feedback records during broker unavailability.

Each accepted record retained one durable unpublished outbox
event. No event was falsely marked published.

After RabbitMQ restoration:

- The relay and worker reconnected automatically.
- All 20 events were published.
- All 20 current revisions completed.
- Exactly 20 processing receipts were committed.
- No unpublished events remained.

Measured recovery duration: **6,506 ms**.

The measurement includes RabbitMQ container restoration, health
checks, background process reconnection, publication, processing
and authenticated status verification.

#### A12 — Invalid message

**PASS**

The worker received three invalid deliveries:

- Malformed JSON producing `INVALID_JSON`.
- Unsupported schema version producing `UNSUPPORTED_SCHEMA`.
- Mismatched workspace and persisted job identity producing
  `INVALID_EVENT`.

Test-only instrumentation confirmed rejection at the persisted
job identity validation checkpoint.

For each delivery, an independent PostgreSQL connection verified
durable quarantine and transactional failure delivery intent
before the worker acknowledged the RabbitMQ message.

Feedback, processing jobs, audit counts and processing receipts
remained unchanged during invalid delivery handling.

All three malformed-message failure events were subsequently
published and recorded by the failure recorder.

A healthy processing event completed successfully afterward.

#### Final consistency checks

| Check                                | Observed result |
| ------------------------------------ | --------------: |
| Completed processing jobs            |              41 |
| Superseded processing jobs           |              20 |
| Processing receipts                  |              61 |
| Invalid messages quarantined         |               3 |
| Malformed failures recorded          |               3 |
| Unpublished outbox events            |               0 |
| Ready processing deliveries          |               0 |
| Unacknowledged processing deliveries |               0 |
| Ready failure deliveries             |               0 |
| Unacknowledged failure deliveries    |               0 |

#### Verification limitations

Recovery durations are individual observations from the isolated
local Docker Compose environment.

They establish functional recovery under the tested conditions.
Production latency objectives, sustained throughput, percentile
latencies and multi-host availability require separate measurement.

The authenticated API rate limit remained enabled throughout
verification. The acceptance harness respected HTTP 429 responses
using bounded retries and the server-provided Retry-After header.

Rate-limit waits occurred before the measured recovery intervals.

#### A01 — Atomic capture

Existing integration coverage verifies successful transactional
capture, duplicate request handling, edit rollback and capacity
rejection.

The remaining acceptance evidence requires a controlled failure during
the creation audit or initial outbox write and verification that all
four originating records are absent after rollback.

#### A03 — Worker outage

Existing verification demonstrates pending feedback visibility and
successful processing after worker restoration.

The remaining evidence requires capturing 20 feedback records during
a worker outage, validating manual workflows and recording the
measured recovery duration.

#### A04 — Broker outage

Existing verification demonstrates durable publication intent,
reconnection and recovery after broker interruption.

The remaining evidence requires capturing 20 feedback records during
a broker outage and verifying successful publication and completion
after restoration.

#### A12 — Invalid message

The implementation includes durable operator-only quarantine and
malformed failure reconciliation.

The remaining evidence requires consolidated verification of malformed
JSON, unsupported schema versions and mismatched workspace identities,
including isolation and subsequent healthy processing.

### Evidence references

- [Processing design and verification](../FEEDBACK_PROCESSING.md)
- [Reliable API changes](../../apps/api/test/reliable-changes.e2e-spec.ts)
- [Backfill and duplicate detection](../../apps/api/test/processing-backfill.e2e-spec.ts)
- [Processing capacity](../../apps/api/test/processing-capacity.e2e-spec.ts)
- [Reliability verification](../../apps/api/scripts/testing/verify-processing-reliability.mjs)
- [Browser verification](../../apps/web/e2e/reliable-feedback.spec.mjs)

### Epic 4.1 acceptance scope

| ID  | Scenario                            | Status |
| --- | ----------------------------------- | ------ |
| A20 | Real-time processing notifications  | PASS   |
| A21 | Streaming interruption and recovery | PASS   |
| A22 | Streaming authorization             | PASS   |
| A23 | Multiple API instances              | PASS   |

Epic 4.1 scenarios do not form part of the Epic 4 implementation
completion criteria.

## A01 — Atomic capture

Action:
Force the creation audit write or outbox write to fail.

Pass:
No feedback, creation audit, processing job, or outbox event from that
request remains committed. The API reports failure.

Repeat without the injected failure.

Pass:
Exactly one feedback record, creation audit, initial job, and initial
outbox event are committed together.

## A02 — Repeated capture request

Action:
Submit the same capture request twice using the same request key.

Pass:
Both successful responses identify the same feedback record.
Only one creation audit, initial job, and initial event exist.

Reuse the key with different content.

Pass:
The API rejects the conflicting request without changing saved data.

## A03 — Worker outage

Action:
Stop the processing worker and create 20 feedback records.

Pass:
All accepted records remain readable, searchable, editable, and manually
classifiable. Their processing remains pending.

Restart the worker and allow the configured recovery window.

Pass:
All current revisions complete without duplicate results.
Record the measured recovery duration.

## A04 — Broker outage

Action:
Stop RabbitMQ while PostgreSQL and the API remain available.
Create 20 feedback records.

Pass:
Capture succeeds within configured capacity limits.
Each accepted record has durable outbox delivery intent.
No event is falsely marked published.

Restore RabbitMQ.

Pass:
Pending events publish and current revisions complete.

## A05 — Relay crash after publication

Action:
Terminate the relay after RabbitMQ confirms a message but before the
relay records publication success.

Restart the relay.

Pass:
The event may be delivered again with the same event ID.
The consumer produces only one committed result for that job.
No accepted work is lost.

## A06 — Worker crash before result commit

Action:
Terminate a worker after claiming work but before committing results.

Pass:
No partial result is committed.

Restart processing and allow the lease to expire where necessary.

Pass:
The interrupted attempt is recorded and recovery is scheduled.
The job completes or reaches the configured terminal attempt limit.
It does not remain permanently marked processing.

## A07 — Worker crash after commit

Action:
Terminate a worker after its result transaction commits but before
acknowledging the message.

Pass:
Redelivery is recognized as completed.
No duplicate result or duplicate completion effect is committed.

## A08 — Database unavailable during processing

Action:
Interrupt database connectivity while a worker is processing.

Pass:
The worker does not acknowledge unfinished work.
It pauses or reconnects with backoff without a tight redelivery loop.
No partial result is committed.

Restore connectivity.

Pass:
Processing resumes through redelivery or lease recovery.

## A09 — Temporary processing failure

Action:
Inject a retryable failure for the first two application attempts,
then permit success.

Pass:
Attempts and sanitized failure codes are recorded.
Retries are not published before their scheduled available-at times.
Attempt three completes.
No terminal failure or DLQ envelope is created.

Transport redelivery alone does not increment the application attempt.

## A10 — Attempts exhausted

Action:
Inject a retryable failure on every application attempt.

Pass:
The job stops after five application attempts.
A terminal failure and failure outbox envelope are committed.
The current feedback revision displays Needs attention.
Healthy jobs continue processing.

The failure envelope eventually reaches the DLQ and the failure recorder
persists or reconciles it without duplicating failure history.

## A11 — Broker unavailable during failure handoff

Action:
Make the broker unavailable as a worker records a terminal failure.

Pass:
The failure record and outgoing failure envelope commit together.
The original message is acknowledged only after that commit.

Restore the broker.

Pass:
The relay publishes the stored failure envelope to the DLQ.
Inspection history remains available throughout the broker outage.

## A12 — Invalid message

Action:
Publish malformed JSON, an unsupported schema version, and a message
whose persisted job does not match its supplied workspace.

Pass:
Invalid messages do not mutate feedback or another workspace's data.
They are durably quarantined before acknowledgement.
Healthy messages continue processing.

Untrusted workspace identifiers do not expose quarantine records through
tenant-facing Activity views.

## A13 — Stale result and expired lease

Action:
Pause processing of content revision 1, then edit feedback to revision 2.
Allow revision 2 to complete, then resume the older worker.

Pass:
Revision 1 cannot overwrite revision 2's result or processing status.
The obsolete outcome is recorded.

Repeat with a worker whose lease has expired and been replaced.

Pass:
Its obsolete lease token cannot authorize a result write.

## A14 — Concurrent delivery and recovery

Action:
Deliver the same event concurrently to two workers.
Run two recovery scheduler instances against the same expired lease.

Pass:
Only one valid claim performs committed processing.
Only one next application attempt is scheduled for that recovery.
Uniqueness constraints and locking preserve these invariants.

## A15 — Authorized replay

Action:
Replay a failed job as an authorized editor.
Repeat the request with the same replay idempotency key.

Pass:
One new job and initial event are created for the current content revision.
The original failure remains linked and inspectable.
The replay is audited.

Attempt replay as a viewer or a user from another workspace.

Pass:
The API rejects the request without changing jobs, events, or audit history.

Attempt a second replay while an equivalent job is active.

Pass:
No competing active job is created.

## A16 — Exact-duplicate candidates

Action:
Process two matching normalized texts in one workspace.
Process the same text in another workspace.
Also process texts that differ in case or punctuation.

Pass:
Only matching normalized text within the same workspace is identified
as an exact-duplicate candidate.
Original records remain unchanged.
No cross-workspace information is exposed.

## A17 — Existing feedback backfill

Action:
Run backfill twice over existing feedback while editing one record.

Pass:
Backfill does not create competing jobs for the same revision and
processor version. The edited record eventually has a result for its
current revision. Existing manual workflows remain usable.

## A18 — Container and broker restart

Action:
Restart the broker and application processes while accepted work is
pending, preserving their storage.

Pass:
Pending work recovers without duplicate committed effects.

This scenario does not simulate permanent disk loss.

## A19 — Automatic processing status refresh

Scope: Epic 4.

1. Stop the processing worker.
2. Capture feedback through the web application.
3. Open its detail page.
4. Verify that pending status is visible.
5. Verify that automatic polling occurs.
6. Restart the processing worker.
7. Verify that completed status appears without manual refresh.
8. Verify that automatic polling stops after completion.
9. Verify that hidden browser tabs pause polling.
10. Verify that unsaved editing drafts remain unchanged.

Pass: processing state remains accurate without requiring manual
page reloads or losing unsaved user input.

## A20 — Real-time processing notifications

Scope: Epic 4.1.

1. Establish an authenticated SSE connection.
2. Capture feedback and complete processing.
3. Verify that the browser receives a notification.
4. Verify that the browser retrieves current processing state.
5. Verify that completed status becomes visible.

Target: a processing transition becomes visible within two seconds
under normal local test conditions.

Pass: active streaming delivers updates without continuous
five-second polling.

## A21 — Streaming interruption and recovery

Scope: Epic 4.1.

1. Establish an SSE connection.
2. Interrupt the connection.
3. Complete processing during the interruption.
4. Restore connectivity.
5. Verify that the client reconciles missed state changes.
6. Verify that polling fallback works during prolonged interruptions.
7. Verify that normal streaming resumes without duplicate subscriptions.

Pass: missed notifications do not leave permanently stale UI state.

## A22 — Streaming authorization

Scope: Epic 4.1.

1. Attempt an unauthenticated subscription.
2. Attempt a subscription to an unauthorized workspace.
3. Establish an authorized subscription.
4. Generate events in another workspace.
5. Revoke membership or expire the session.
6. Verify that unauthorized delivery stops.

Pass: clients receive only authorized notifications.

### Verification evidence — PASS

Verified against the isolated local processing test environment
using PostgreSQL, the NestJS API, a production Next.js build and
Chromium through Playwright.

The API streaming integration suite passed all 10 tests.
The consolidated A22.1–A22.3 browser regression passed all
three scenarios.

| Scenario                            | Observed result                  | Status |
| ----------------------------------- | -------------------------------- | ------ |
| Anonymous subscription              | HTTP 401                         | PASS   |
| Unauthorized workspace subscription | HTTP 403                         | PASS   |
| Authorized subscription             | Stream established               | PASS   |
| Authorized notification             | 1 received                       | PASS   |
| Foreign workspace notification      | 0 received                       | PASS   |
| Minimal notification payload        | Verified                         | PASS   |
| Active membership revocation        | Stream disconnected in 107 ms    | PASS   |
| Post-revocation notification        | 0 received                       | PASS   |
| Revoked membership resubscription   | HTTP 403                         | PASS   |
| Idle session expiration             | Stream disconnected in 15,037 ms | PASS   |
| Expired session reconnection        | HTTP 401                         | PASS   |
| Additional events after expiration  | 0                                | PASS   |

Consolidated browser regression run ID:
`97a1a825-f648-458f-88c3-b27f8e72e730`.

### Production browser authorization failure handling

Verified authorization loss using the production processing panel
with an active pending job, an established SSE connection and an
unsaved feedback draft.

| Metric                                     | Session expiration | Membership revocation |
| ------------------------------------------ | ------------------ | --------------------- |
| Detection delay                            | 5,347 ms           | 5,348 ms              |
| Reconnection attempts before detection     | 2                  | 2                     |
| Additional status requests after detection | 0                  | 0                     |
| Additional subscriptions after detection   | 0                  | 0                     |
| Visibility change restarted requests       | No                 | No                    |
| Unsaved draft preserved                    | Yes                | Yes                   |
| Authorization message displayed            | Yes                | Yes                   |

Session expiration run ID:
`617cb9c4-626c-41dc-8746-91a154505503`.

Membership revocation run ID:
`209a82a6-9f3c-472d-9c70-d29dcc8a26c0`.

Both scenarios included an 11-second observation period after
authorization loss, a simulated hidden-to-visible document
transition and a further 32-second observation period exceeding
the maximum configured SSE reconnection delay.

The revoked test membership was restored during cleanup.

The A21.2 temporary streaming interruption regression also passed,
confirming that authorization failure handling preserves automatic
polling fallback.

### Remaining limitations

- Authorization changes during an already prolonged idle streaming
  outage require additional verification.
- Intermittent Next.js destination stream closure diagnostics
  remain under investigation.
- Multi-instance delivery and reverse-proxy behavior are verified
  separately.

  ## Supporting verification — SSE connection lifecycle

Scope: Epic 4.1.

Status: PASS.

Verification covered direct API disconnection, browser
EventSource cancellation, Next.js proxy cancellation
propagation and real API process termination.

### Connection capacity recovery

1. Establish five authenticated streams for one user.
2. Verify that a sixth subscription receives HTTP 429.
3. Disconnect one stream.
4. Establish a replacement subscription.
5. Verify notification delivery to all five active streams.
6. Disconnect all clients and verify zero registered connections.
7. Repeat subscription and disconnection for twenty cycles.

Result: PASS.

### Browser cancellation propagation

Verified explicit EventSource closure and complete browser
tab termination through the production Next.js application.

All six browser lifecycle runs recovered the full connection
capacity and verified subsequent notification delivery.

| Measurement                            | Observed result |
| -------------------------------------- | --------------: |
| Successful browser lifecycle runs      |             6/6 |
| Mean explicit disconnect recovery      |           12 ms |
| Mean full tab closure recovery         |         52.8 ms |
| Maximum observed tab closure recovery  |           93 ms |
| Destination stream closure diagnostics |               0 |

### Application shutdown

Verified service-level shutdown and actual SIGTERM delivery
to a separate compiled API process.

| Acceptance criterion                               | Result |
| -------------------------------------------------- | ------ |
| Three authenticated active streams                 | PASS   |
| Notification delivery before shutdown              | PASS   |
| All responses complete cleanly                     | PASS   |
| New subscriptions rejected during service shutdown | PASS   |
| Repeated service shutdown remains safe             | PASS   |
| Process exits within ten seconds                   | PASS   |
| Forced termination unnecessary                     | PASS   |

Observed process shutdown durations were 39 ms and 26 ms.

The final regression passed 25 tests across PostgreSQL
notifications, notification listener recovery and SSE
endpoint lifecycle integration suites.

### Verification environment and evidence

- Isolated signaldesk_test PostgreSQL database.
- Compiled NestJS API.
- Production Next.js build and Chromium through Playwright.
- Synthetic editor and viewer accounts.
- API connection lifecycle commit: `37a3946`.
- Browser cancellation verification commit: `1d26c4b`.

Detailed implementation and measurement evidence is recorded
in [Feedback processing](../FEEDBACK_PROCESSING.md#epic-417--connection-lifecycle-and-graceful-shutdown).

### Verification boundaries

Multi-instance delivery and recovery are verified in A23.

Deployment reverse-proxy behavior and resource consumption
under representative concurrency require separate verification.

## A23 — Multiple API instances

Scope: Epic 4.1.

1. Start two API instances connected to the same database.
2. Connect separate authenticated clients to each instance.
3. Commit a processing state change.
4. Verify that authorized clients on both instances receive updates.
5. Restart one instance and verify recovery.

Pass: notification delivery and reconciliation work across API
instances without requiring sticky sessions.

### Verification evidence — PASS

Verified on 2026-12-28 using independent compiled NestJS API
processes connected to the same isolated PostgreSQL database.

Each API process used its own HTTP port, PostgreSQL notification
listener, connection registry and in-memory subscriptions.

Authenticated editor and viewer sessions were created using
synthetic test accounts.

### A23.1 — Independent notification delivery

Two independent API processes established authenticated SSE
subscriptions for the same workspace.

A processing job was inserted through a committed PostgreSQL
transaction. The existing database notification trigger
published the processing change.

Both instances delivered the expected notification and returned
the same authoritative pending processing state.

| Acceptance criterion                             | Result |
| ------------------------------------------------ | ------ |
| Independent API process identifiers              | PASS   |
| Independent HTTP ports                           | PASS   |
| Authenticated subscriptions                      | PASS   |
| Initial reconciliation on both instances         | PASS   |
| Committed notification delivered to both clients | PASS   |
| Consistent processing status through both APIs   | PASS   |

Implementation commit: `e279e8a`.

### A23.2 — API instance replacement

Two API instances received an initial processing notification.

Instance A was terminated using SIGTERM while instance B
retained its original authenticated SSE connection.

A second processing job was committed during the outage.
Instance B continued delivering notifications.

A replacement API process established a new PostgreSQL listener
and accepted an authenticated subscription.

A subsequent processing job was delivered through both the
surviving and replacement instances.

| Measurement                    | Acceptance run | Regression run |
| ------------------------------ | -------------: | -------------: |
| Original instance shutdown     |          13 ms |          15 ms |
| Replacement readiness          |         671 ms |         532 ms |
| Notifications before restart   |              2 |              2 |
| Notifications during restart   |              1 |              1 |
| Notifications after restart    |              2 |              2 |
| Surviving stream notifications |              3 |              3 |

The surviving client retained its original connection throughout
the verification.

Implementation commit: `b93774f`.

### A23.3 — Cross-instance reconciliation

An authenticated editor connected to instance A and observed
a pending processing job.

An authenticated viewer connected to instance B.

Instance A was terminated. Processing completion was committed
while the editor was disconnected.

The viewer received the completion notification before the
editor reconnected, establishing that the editor missed the
original completion event.

The editor subsequently connected to instance B using the same
authentication cookie, received initial reconciliation and
retrieved the completed processing result.

Both clients received a subsequent processing notification.

| Measurement                                      | Result    |
| ------------------------------------------------ | --------- |
| Original editor status                           | pending   |
| Recovered editor status                          | completed |
| Recovered word count                             | 3         |
| Recovered character count                        | 19        |
| Existing authentication session reused           | PASS      |
| Completion recovered without notification replay | PASS      |
| Subsequent delivery to both subscribers          | PASS      |
| Original surviving connection preserved          | PASS      |

| Recovery measurement    | Duration |
| ----------------------- | -------: |
| Isolated verification   |    10 ms |
| Consolidated acceptance |    10 ms |
| Final regression        |     9 ms |

Recovery duration includes SSE connection establishment,
initial reconciliation and authoritative status retrieval.

## A24 — Reverse-proxy streaming and cancellation

### Objective

Verify that authenticated processing subscriptions remain functional
through reverse proxies and release upstream resources when clients
disconnect.

### Verification

- Establish an authenticated subscription through Caddy.
- Verify initial processing reconciliation.
- Verify processing notification delivery.
- Verify heartbeat delivery.
- Verify upstream cleanup following client cancellation.
- Verify authenticated streaming through the deployed web and API path.
- Verify repeated navigation without exhausting per-user stream capacity.

### Evidence

The isolated Caddy verification covered delivery, heartbeat timing
and connection cleanup.

Vercel request cancellation was enabled for the processing events
route following observed upstream subscription accumulation.

Nine subsequent navigation checks completed without HTTP 429 errors.

A deployed authenticated stream remained connected for 120 seconds.

Extended hosting timeout recovery remains deferred.

Result — PASS within the observed deployment scope.

## A25 — Concurrent streaming and resource recovery

### Objective

Verify concurrent authenticated subscriptions, repeated notification
delivery, heartbeat continuity and resource recovery.

### Implementation

`scripts/processing/sse-load.mjs`

### Acceptance criteria

- All requested subscriptions are established.
- All subscriptions complete the measurement window.
- Every subscription receives at least three heartbeats.
- Every published test notification reaches every subscription.
- Missing deliveries cause verification failure.
- Resource consumption is recorded during the workload.
- Resource recovery is observed after disconnection.
- Synthetic test records are cleaned up.

### Evidence

| Concurrent streams | Expected deliveries | Successful deliveries | Missing |
| ------------------ | ------------------: | --------------------: | ------: |
| 10                 |                 100 |                   100 |       0 |
| 100                |               1,000 |                 1,000 |       0 |
| 500                |               5,000 |                 5,000 |       0 |

All workloads used gradual connection establishment.

The largest workload recorded a p95 notification delivery latency
of 69.50 milliseconds.

Database connections returned to one after the recovery period
in all three workloads.

Result — PASS.

## A26 — Polling and streaming comparison

### Objective

Establish the request volume and resource consumption of authenticated
polling and compare observed browser update behavior with SSE.

### Implementation

- `scripts/processing/polling-load.mjs`
- `scripts/processing/sse-load.mjs`
- A19 and A20 browser acceptance scenarios.

### Evidence

| Measurement                           |     Result |
| ------------------------------------- | ---------: |
| Concurrent polling clients            |         10 |
| Polling duration                      | 60 seconds |
| Successful status requests            |        120 |
| Failed status requests                |          0 |
| Average HTTP response latency         |   14.45 ms |
| Polling completion-to-visible latency |   5,364 ms |
| SSE completion-to-visible latency     |      64 ms |

The browser observations establish the measured update behavior
for the individual acceptance scenarios.

The concurrent workload measurements provide local resource and
request-volume evidence.

Larger polling workloads and production capacity certification
remain outside the measured scope.

Detailed measurements and limitations are recorded in
[Feedback processing](../FEEDBACK_PROCESSING.md).

Result — PASS within the documented comparison scope.

### Consolidated regression

| Test suite                                     | Passed |
| ---------------------------------------------- | -----: |
| PostgreSQL processing notifications            |      6 |
| PostgreSQL notification listener               |      6 |
| SSE endpoint, lifecycle and multiple instances |     16 |
| Total                                          |     28 |

All three A23 acceptance scenarios passed independently
within the consolidated acceptance run.

The complete regression passed all 28 tests in 19.06 seconds.

### Verification boundaries

The scenarios exercised independent local API processes
sharing PostgreSQL and authentication configuration.

Processing transitions were introduced through controlled
database transactions.

Cross-instance reconnection was exercised directly through
the authenticated API protocol.

Production load-balancer routing, deployment reverse-proxy
behavior and representative concurrent workloads require
separate verification.

## Timing and capacity

### Runtime configuration

| Setting                        | Value                       |
| ------------------------------ | --------------------------- |
| Worker concurrency             | 1 delivery per process      |
| Consumer subscription prefetch | Not applicable to basic.get |
| Relay publication concurrency  | 1 publication per process   |
| Processing lease duration      | 30 seconds                  |
| Lease renewal                  | None                        |
| Publication lease duration     | 30 seconds                  |
| Idle relay polling interval    | 1 second                    |
| Idle worker polling interval   | 1 second                    |
| Publisher confirmation timeout | 10 seconds                  |
| PostgreSQL connection timeout  | 5 seconds                   |
| PostgreSQL statement timeout   | 10 seconds                  |
| Maximum application attempts   | 5                           |
| Automatic retry base delays    | 5s, 30s, 120s, 600s         |
| Automatic retry jitter         | 0–20% additional delay      |
| Reconnect backoff              | Exponential, capped at 30s  |
| Browser polling interval       | 5 seconds                   |
| Workspace admission limit      | 10,000 outstanding jobs     |
| RabbitMQ queue policy target   | 10,000 ready messages       |
| RabbitMQ overflow behavior     | reject-publish              |
| Default backfill batch         | 50                          |
| Maximum backfill batch         | 500                         |

### Automated verification timeouts

| Verification                       | Timeout     |
| ---------------------------------- | ----------- |
| Default reliability condition wait | 15 seconds  |
| Default child process completion   | 20 seconds  |
| Docker Compose operation           | 150 seconds |
| Browser feedback journey           | 120 seconds |
| Browser polling detection          | 12 seconds  |
| Browser polling inactivity check   | 6.5 seconds |

Timeouts are verification bounds. Measured recovery durations must be
recorded independently where required by an acceptance scenario.

### Backpressure requirements

New processing requests exceeding workspace admission capacity must
return HTTP 503 and roll back their originating transaction.

Existing accepted processing work must retain its recovery and
terminal failure handoff paths.

RabbitMQ queue overflow must reject additional publications while
preserving existing queued work.

An unconfirmed publication must remain recoverable through the
transactional outbox.

Workspace admission and ready-message limits do not establish a
global byte-based storage limit.

### Reliability environment

The dedicated acceptance infrastructure is defined in
`compose.processing-test.yaml`.

| Component       | Configuration              |
| --------------- | -------------------------- |
| PostgreSQL      | postgres:18-alpine         |
| PostgreSQL port | 5548                       |
| Database        | signaldesk_processing_test |
| RabbitMQ        | rabbitmq:4-management      |
| RabbitMQ port   | 5674                       |
| Management port | 15674                      |
| Storage         | Persistent Docker volumes  |

### Reproduction

Build the processing implementation:

```bash
npm run build --workspace=apps/api
```

Start the isolated infrastructure:

```bash
docker compose \
  -p signaldesk-processing-test \
  -f compose.processing-test.yaml \
  up -d --wait
```

Apply migrations against the isolated reliability database using
its test-only database URL.

Ensure the isolated queues contain no pending deliveries and no
independent workers or relays are running.

Run the dedicated reliability scenarios:

```bash
node apps/api/scripts/testing/verify-processing-reliability.mjs
```

Run the standard regression suite:

```bash
bash scripts/verify-project.sh
```

The dedicated reliability harness requires Docker and the isolated
RabbitMQ environment. It is executed separately from the standard
project verification suite.

### Final Epic 4 acceptance batch

The final acceptance batch exercises A01, A03, A04 and A12 using
the isolated PostgreSQL and RabbitMQ infrastructure.

It uses the compiled NestJS application, authenticated Supertest
requests, the existing relay and worker processes, and isolated
test-only worker instrumentation.

Seed the reliability editor:

```bash
node apps/api/scripts/testing/seed-reliability-editor.mjs
```

Run the final acceptance batch:

```bash
node apps/api/scripts/testing/verify-processing-reliability.mjs \
  --final-acceptance
```

The batch requires an isolated environment with no independent
processing processes, pending deliveries or unpublished events.

The verification covers:

- A01 — rejected creation audit, complete transaction rollback
  and successful capture using the same request key.
- A03 — 20 captures during worker unavailability, authenticated
  reads, searches, edits, manual classifications, durable pending
  work and measured recovery.
- A04 — 20 captures during RabbitMQ unavailability, durable
  unpublished delivery intent and automatic recovery.
- A12 — malformed JSON, unsupported schema version and mismatched
  workspace/job identity, with committed quarantine verified
  before acknowledgement.

Recovery verification uses a 120-second timeout. Actual recovery
durations must be recorded separately.

The test-only acknowledgement checkpoint is loaded through
`processing-test-hook.mjs`. It does not change the production
worker implementation.

The batch retains synthetic records for subsequent inspection.

### Verification record

| Property                   | Value                |
| -------------------------- | -------------------- |
| Implementation commit      | `77c72c4`            |
| Reliability tooling commit | `8bd934f`            |
| Verification platform      | Local Docker Compose |
| Node.js version            | `v24.17.0`           |
| PostgreSQL version         | `18.6`               |
| PostgreSQL image ID        | `77f585114c32`       |
| RabbitMQ version           | `4.4.1`              |
| RabbitMQ image ID          | `73dca939cbad`       |
| Project verification       | PASS                 |
| Reliability verification   | PASS                 |

The verification record applies to the final consolidated local
verification run. Earlier scenario-specific evidence remains in the
processing design document.

## Scope boundary

These tests target process interruption, dependency downtime, duplicate
delivery, and recovery with persistent storage retained.

They do not establish multi-host high availability, recovery from
permanent disk loss, or correctness of future AI analysis.

The initial single-EC2 deployment remains unavailable during host outage.
