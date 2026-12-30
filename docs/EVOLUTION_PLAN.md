# SignalDesk evolution plan

Status: Epics 1–4 complete.
Epic 4.1 — Introduce real-time processing updates — in progress.
Subsequent epics remain planned.
Created: 2026-10-28.

## Goal

Evolve SignalDesk from a manual feedback inbox into a deployed feedback
platform that receives external events, processes them asynchronously,
and recovers from supported dependency failures.

Deliver the infrastructure and reliable event-processing workflow first.
Add AI enrichment and scheduled insights after that workflow is verified.

This document controls the next phase of delivery. The original
[roadmap](ROADMAP.md) and [backlog](BACKLOG.md) describe the earlier
portfolio slice.

## Current baseline

The repository implements:

- Next.js web application and NestJS API.
- PostgreSQL persistence with TypeORM migrations.
- Authentication, workspace isolation, and editor/viewer permissions.
- Manual feedback capture, search, filtering, and pagination.
- Manual classification, editing, and transactional audit history.
- Idempotent capture and stale-write protection.
- Automated checks and documented operational rehearsals.

The repository documents a protected EC2 deployment using Docker Compose.
Its current AWS state must be inspected before infrastructure changes.

RabbitMQ, background workers, webhook ingestion, Terraform management,
and scheduled insights are planned features. AI suggestions remain disabled.

## Delivery rules

- Preserve the existing manual feedback workflow.
- Keep implemented behavior separate from planned behavior.
- Verify each epic's completion criteria before marking it complete.
- Include authorization, accessibility, and failure states in each feature.
- Record architecture decisions and material limitations.
- Use synthetic data for development, demonstrations, and evaluations.
- Do not assign delivery dates until the baseline review is complete.

## Epic 1 — Verify the baseline and architecture

- [x] Run the application and existing applicable checks.
- [x] Inspect existing AWS resources and deployment status.
- [x] Record current operational gaps and unresolved failures.
- [x] Define the first asynchronous feedback-processing workflow.
- [x] Confirm process boundaries and event contracts.
- [x] Define supported failure scenarios and acceptance criteria.

Completion: the starting point, architecture, and verification scope
are documented and supported by evidence.

## Epic 2 — Manage AWS infrastructure with Terraform

- [x] Create documented Terraform configuration under infra/terraform.
- [x] Configure remote state with encryption, versioning, locking,
      and restricted access.
- [x] Define the existing AWS infrastructure in Terraform.
      Reference the existing VPC and subnet. Manage the EC2 instance, its
      root volume configuration, and the application security group and rules.
      The current instance has no IAM role. Deployment IAM is part of Epic 3.
- [x] Import existing resources that should remain in use.
- [x] Review plans and resolve unintended changes before applying them.
- [x] Add Terraform formatting and validation to CI.
- [x] Document infrastructure updates, recovery, and teardown.
- [x] Add resource tags and cost alerts.
      Applied SignalDesk tags to six Terraform-managed resources and verified
      a follow-up plan reported no changes. Configured a $10 monthly AWS
      account budget with email alerts and verified the recipient.

Completion: Terraform manages the intended AWS resources through a
reviewable workflow, with data preservation documented.

## Epic 3 — Establish repeatable application deployment

- [x] Build versioned container images and publish them to Amazon ECR.
      Published `signaldesk-api` and `signaldesk-web` for `linux/amd64` to
      private ECR repositories in `us-east-2` and verified both image
      digests for immutable tag `95c3b997e844`.
- [x] Configure GitHub Actions authentication to AWS using OIDC.
      Verified that the workflow on `main` assumes
      `SignalDeskGitHubEcrPublisher` using temporary AWS credentials.
      Evidence: GitHub Actions run `41852904585`, attempt 2.
- [x] Configure secure runtime secrets and application settings.
      Verified on EC2 on 2026-11-06: protected runtime environment file,
      successful migrations, healthy API/web containers, editor sign-in,
      and creation of “Deployment verification — November 6”.
      Access currently uses an SSH tunnel; HTTPS remains pending.
- [x] Configure a domain, HTTPS, and appropriate demo access.
      Verified Vercel frontend and DuckDNS HTTPS API on 2026-11-10.
      Editor created feedback; viewer saw all four records without capture controls.
- [x] Resolve the existing SSH-on-port-443 arrangement.
      SSH now listens on port 22; Caddy handles HTTPS on port 443.
- [x] Automate deployment, controlled migrations, and health checks.
      EC2 deployment passed with automatic backup, migration checks,
      application startup checks, and HTTPS API readiness.
- [x] Verify rollback using compatible application and database versions.
      Switched EC2 images to 95c3b997e844 and returned to c6a2737.
      HTTP checks passed in both directions. Application source and schema
      were unchanged; rollback across schema changes was not tested.
- [x] Verify backup restoration in an isolated environment.
      November 6 archive restored on the Mac: 3 feedback records and
      6 migrations. Application sign-in against the restored DB was not tested.
- [x] Provide reproducible synthetic demo data and accounts.
      Fresh isolated database setup passed on 2026-11-10: migrations,
      one sample feedback record, and editor/viewer verification twice.

Completion: the current application can be deployed, accessed through
HTTPS, rolled back, and restored using documented procedures.

## Epic 4 — Build durable event processing

**Status: implementation and acceptance verification complete.**

All 19 durable event-processing acceptance scenarios passed.

Final consolidated acceptance verification completed on
2026-12-22 using the isolated Docker Compose reliability
environment.

Verified recovery observations:

- Worker outage: 20 feedback records and 40 processing jobs
  recovered in 727 ms.
- Broker outage: 20 durable unpublished events recovered
  in 6,506 ms.
- Invalid processing messages were durably quarantined before
  acknowledgement without modifying tenant feedback.
- Injected creation audit failure produced complete transaction
  rollback.

The final acceptance batch committed 61 processing receipts
across 41 completed and 20 superseded jobs.

No unpublished events or outstanding RabbitMQ deliveries
remained after verification.

See [Processing acceptance](operations/PROCESSING_ACCEPTANCE.md)
for scenario definitions, measured results, reproduction
instructions and operational limitations.

The durable background processing workflow is implemented and
available through the feedback application.

### Event and persistence architecture

- [x] Define versioned event envelopes with event ID, workspace ID,
      feedback ID, content revision, timestamp and correlation ID.
- [x] Add a PostgreSQL transactional outbox.
- [x] Save feedback, audit history, processing jobs and initial events
      within the originating transaction.
- [x] Add RabbitMQ with persistent storage.
- [x] Build a separate outbox relay with safe claiming, publisher
      confirms and mandatory routing.
- [x] Build a separate processing worker.
- [x] Commit processing results before acknowledging messages.
- [x] Deduplicate completed processing events using transactional
      receipts.

### Processing correctness and recovery

- [x] Normalize feedback and persist versioned derived information.
- [x] Identify exact-duplicate candidates within workspace boundaries
      while preserving original records.
- [x] Persist processing status and reject stale results.
- [x] Add durable processing leases and ownership validation.
- [x] Recover expired leases and interrupted attempts.
- [x] Implement bounded automatic retries with jitter.
- [x] Persist terminal failures through the transactional outbox.
- [x] Quarantine malformed and unsupported messages.
- [x] Support authorized and idempotent manual replay.
- [x] Add bounded concurrency and graceful shutdown.
- [x] Add workspace processing admission limits.
- [x] Provide configurable RabbitMQ queue overflow protection.

### Application integration

- [x] Expose revision-aware processing status.
- [x] Display processing state on the feedback detail page.
- [x] Display processing history and failed attempts.
- [x] Allow authorized editors to retry failed processing.
- [x] Refresh active processing status automatically.
- [x] Preserve unsaved editing drafts during automatic refresh.
- [x] Display exact-duplicate candidate counts.
- [x] Provide controlled and repeatable existing feedback backfill.

### Verification

- [x] Verify transactional processing and request idempotency.
- [x] Verify relay and worker crash recovery.
- [x] Verify database connectivity interruption and recovery.
- [x] Verify delayed retries and terminal failure handling.
- [x] Verify durable terminal failure handoff during broker outage.
- [x] Verify stale-result rejection and expired-lease fencing.
- [x] Verify concurrent delivery and recovery coordination.
- [x] Verify authorized replay and duplicate suppression.
- [x] Verify exact-duplicate detection and existing feedback backfill.
- [x] Verify persistent infrastructure restart recovery.
- [x] Verify automatic processing status refresh.
- [x] Verify graceful shutdown and processing admission limits.
- [x] Verify queue overflow rejection and publication recovery.

### Remaining acceptance evidence

- [ ] A01 — Record controlled creation audit or outbox write rollback.
- [ ] A03 — Record the 20-item worker outage and recovery duration.
- [ ] A04 — Record the 20-item broker outage and recovery result.
- [ ] A12 — Consolidate invalid message and workspace isolation evidence.

### Completion outcome

Manually captured feedback passes through a durable background
workflow with inspectable processing status, automatic failure
recovery and authorized manual replay.

The implementation uses at-least-once message delivery and protects
committed processing effects through transactional receipts, revision
validation and durable processing leases.

The application remains usable during processing interruptions within
configured admission and infrastructure capacity.

### References

- [Feedback processing architecture and verification](FEEDBACK_PROCESSING.md)
- [Processing acceptance criteria](operations/PROCESSING_ACCEPTANCE.md)
- [Isolated reliability infrastructure](../compose.processing-test.yaml)

### Subsequent work

Real-time processing notifications, streaming authorization,
reconnection reconciliation and multi-instance notification delivery
are assigned to Epic 4.1.

Production workload sizing, storage retention, multi-host availability
and disaster recovery require separate operational validation.

## Epic 4.1 — Introduce real-time processing updates

Goal: deliver processing status changes to connected users with
low latency while preserving the existing recovery guarantees.

### Baseline

Epic 4 uses authenticated polling to refresh active processing jobs.
Polling provides a working baseline and remains available as a
fallback during streaming failures.

### Implementation

- [x] Record the architectural decision for SSE and notification delivery.
- [x] Measure baseline polling request volume and update latency.
- [x] Implement PostgreSQL LISTEN/NOTIFY for committed state changes.
- [x] Implement a dedicated NestJS PostgreSQL notification listener.
- [x] Expose an authenticated, workspace-scoped SSE endpoint.
- [x] Enforce workspace authorization and session expiration.
- [x] Implement browser EventSource integration.
- [x] Reconcile processing state after connection and reconnection.
- [x] Implement automatic polling fallback during streaming failures.
- [x] Support connection cleanup and graceful shutdown.
- [x] Verify disconnected clients and connection capacity recovery.
- [x] Configure and verify reverse-proxy streaming behavior.
- [x] Verify processing notification delivery across multiple API instances.
- [x] Compare request volume, resource consumption and update latency.
- [x] Document operational limits and deployment behavior.

### Completion criteria

Connected users receive processing updates without manual refresh.

Missed notifications are recovered from authoritative API state.

Streaming failures do not prevent feedback capture, processing,
inspection or authorized recovery.

Workspace isolation is preserved across all subscriptions.

### Completion record

Epic 4.1 is complete within the documented verification scope.

Authenticated Server-Sent Events provide processing change
notifications with authoritative state reconciliation and automatic
polling fallback.

Verification includes browser behavior, authorization, connection
lifecycle, graceful shutdown, multiple API instances, reverse-proxy
delivery and local concurrent workloads.

The largest repeated delivery workload established 500 concurrent
subscriptions and observed 5,000 successful deliveries without
missing notifications.

Extended production capacity and long-duration resilience testing
remain follow-up operational work.

Evidence:

- [Feedback processing](FEEDBACK_PROCESSING.md)
- [Processing acceptance](operations/PROCESSING_ACCEPTANCE.md)
- [Real-time processing architecture](decisions/0006-real-time-processing-updates.md)
- [SSE benchmark](../scripts/processing/sse-load.mjs)
- [Polling benchmark](../scripts/processing/polling-load.mjs)

## Epic 5 — Add webhook ingestion and integrations

- [x] Define a source-neutral incoming feedback format.
- [x] Add workspace-scoped integration credentials.
- [x] Verify signatures and timestamps; validate and limit payloads.
- [x] Deduplicate deliveries by integration and source event ID.
- [x] Acknowledge receipt only after durable database acceptance.
- [ ] Build a support-system simulator for repeatable demonstrations.
- [ ] Add an Integrations screen with setup, delivery history,
      and a test-event action.
- [x] Define and enforce permissions for integration management.

Completion: an external simulator can securely submit feedback, and
repeated deliveries do not create duplicate feedback records.

### Epic 5.1 — Integration persistence and architecture

- [x] Define the incoming feedback event contract.
- [x] Design workspace-scoped integration ownership.
- [x] Add integration persistence and lifecycle constraints.
- [x] Add encrypted credential storage columns.
- [x] Enforce one active credential per integration.
- [x] Add accepted webhook delivery persistence.
- [x] Enforce integration-scoped event uniqueness.
- [x] Enforce workspace consistency through composite foreign keys.
- [x] Define integration management permissions.
- [x] Add permission unit tests.
- [x] Add database constraint and migration verification tooling.
- [x] Record the webhook ingestion architecture decision.

Implementation references:

- [ADR 0007](decisions/0007-webhook-ingestion.md)
- [Database migration](../apps/api/src/migrations/1792600000000-WebhookIntegrations.ts)
- [Integration contracts](../apps/api/src/integrations/integration.types.ts)
- [Integration permissions](../apps/api/src/integrations/integration.permissions.ts)
- [Schema verification](../scripts/integrations/verify-schema.mjs)

### Epic 5.2 — Secure webhook ingestion

- [x] Implement credential encryption and decryption.
- [x] Implement signing secret generation.
- [x] Preserve the original HTTP request body for verification.
- [x] Verify webhook signatures and timestamps.
- [x] Enforce payload size and runtime validation.
- [x] Implement integration-scoped idempotency.
- [x] Implement conflicting payload detection.
- [x] Create feedback, processing jobs and outbox events atomically.
- [x] Reject disabled integrations and revoked credentials.
- [x] Verify successful, duplicate, concurrent and rejected deliveries.
- [x] Implement global and authenticated integration rate limits.
- [x] Add opt-in deployment configuration.
- [x] Validate encryption configuration when ingestion is enabled.

### Epic 5.3 — Integration management API

- [x] Implement authenticated integration management endpoints.
- [x] Enforce workspace membership and role-based permissions.
- [x] Create integrations and issue encrypted signing credentials.
- [x] Return plaintext signing secrets only during issuance and rotation.
- [x] Implement transactional credential rotation.
- [x] Serialize concurrent credential rotations.
- [x] Implement idempotent integration disabling.
- [x] Preserve accepted delivery history after disabling.
- [x] Implement bounded integration and delivery history pagination.
- [x] Verify authorization and cross-workspace isolation.
- [x] Verify credential issuance and rotation rollback.
- [x] Verify end-to-end webhook delivery through managed credentials.
- [x] Document the API contract and operational limitations.

Implementation references:

- [Webhook integrations](WEBHOOK_INTEGRATIONS.md)
- [Management controller](../apps/api/src/integrations/integration-management.controller.ts)
- [Management service](../apps/api/src/integrations/integration-management.service.ts)
- [Ingestion verification](../apps/api/test/webhook-ingestion.e2e-spec.ts)
- [Management verification](../apps/api/test/integration-management.e2e-spec.ts)

### Epic 5.4 — Integration management interface

- [x] Add workspace integration navigation.
- [x] List active and disabled integrations.
- [x] Create integrations through an authenticated form.
- [x] Display the webhook URL and one-time signing secret.
- [x] Support credential rotation with confirmation.
- [x] Support disabling integrations with confirmation.
- [x] Display accepted delivery history.
- [x] Link accepted deliveries to feedback details.
- [x] Enforce viewer and editor interface permissions.
- [x] Verify browser workflows and secret handling.
- [x] Verify mobile layout and keyboard dismissal.
- [x] Verify signed webhook delivery through browser-created credentials.

Implementation references:

- [Integration management UI](../apps/web/src/app/integrations/page.tsx)
- [Management server actions](../apps/web/src/app/integrations/actions.ts)
- [Credential management dialogs](../apps/web/src/app/integrations/integration-dialog.tsx)
- [Browser verification](../apps/web/e2e/integrations.spec.mjs)

### Epic 5.5 — External simulator and operational acceptance

- [ ] Implement a repeatable support-system simulator.
- [ ] Implement authenticated test-event submission for editors.
- [ ] Verify external event ingestion and processing.
- [ ] Verify retries and duplicate delivery behavior.
- [ ] Verify credential rotation with a simulated sender.
- [ ] Verify ingestion through the deployment proxy.
- [ ] Rehearse feature enablement and rollback.
- [ ] Record operational acceptance evidence.

## Epic 6 — Add recovery controls and processing screens

- [ ] Implement bounded retries with backoff and jitter.
- [ ] Distinguish retryable failures from invalid events.
- [ ] Add dead-letter handling and inspectable failure details.
- [ ] Implement authorized, audited replay with explicit replay semantics.
- [ ] Add an Activity screen for pending, completed, retrying,
      and failed processing.
- [ ] Extend the inbox with source information and processing statuses.
- [ ] Extend feedback detail with a processing timeline.
- [ ] Add accessible loading, empty, error, and recovery states.

Completion: users can understand processing state and authorized users
can recover eligible failed work without duplicating completed effects.

## Epic 7 — Verify resilience and operations

- [ ] Test with real PostgreSQL and RabbitMQ.
- [ ] Verify capture continues during worker downtime.
- [ ] Verify outbox recovery after broker downtime.
- [ ] Verify redelivery after a worker commits but fails before acknowledgement.
- [ ] Verify duplicates, invalid events, replay, and stale-event handling.
- [ ] Correlate requests, events, and processing attempts in logs.
- [ ] Measure backlog size, oldest pending work, latency, retries,
      and permanent failures.
- [ ] Add actionable alerts and operational dashboards.
- [ ] Measure recovery under a documented synthetic workload.
- [ ] Rehearse deployment recovery and isolated backup restoration.
- [ ] Document incident response and remaining limitations.

Completion: supported recovery claims have reproducible evidence and
failures are detectable and diagnosable.

## Epic 8 — Publish portfolio evidence

- [ ] Polish the Inbox, Integrations, and Activity journeys.
- [ ] Prepare realistic synthetic demonstration data.
- [ ] Update setup instructions, architecture diagrams, and decisions.
- [ ] Write a case study with measured results and limitations.
- [ ] Prepare a reproducible failure-and-recovery demonstration.
- [ ] Record a 4–5 minute product and architecture video.
- [ ] Add captions, transcript, and a README video link.
- [ ] Verify the hosted demo and tag the release.

Completion: a reviewer can understand, try, and verify the resilient
feedback workflow.

## Epic 9 — Add AI enrichment

Start after the event-driven release is verified.

- [ ] Review the existing classification experiment and evaluation data.
- [ ] Define suggested product areas, tags, and short summaries.
- [ ] Add an AI worker with a separate queue.
- [ ] Validate outputs against authorized workspace options.
- [ ] Record feedback, model, and prompt versions plus usage and latency.
- [ ] Add provider timeouts, bounded retries, and spending limits.
- [ ] Store suggestions separately from approved classification.
- [ ] Add authorized accept/reject controls and stale-result handling.
- [ ] Evaluate held-out examples before enabling suggestions.

Completion: evaluated suggestions support human review without blocking
feedback capture or deterministic processing.

## Epic 10 — Add scheduled insights

- [ ] Define weekly reports with counts, changes, and supporting feedback.
- [ ] Add a scheduler that enqueues durable jobs.
- [ ] Prevent duplicate reports per workspace and reporting period.
- [ ] Define catch-up behavior for missed scheduled runs.
- [ ] Calculate counts deterministically and use AI for summaries.
- [ ] Link report claims to supporting feedback.
- [ ] Add an Insights screen with report history.
- [ ] Evaluate report quality and monitor failures and costs.
- [ ] Update the case study and record an AI workflow demonstration.

Completion: scheduled reports recover from interrupted execution and
contain inspectable evidence.

## Reliability boundaries

- Worker downtime: accepted feedback waits for processing.
- Broker downtime: accepted feedback waits in the PostgreSQL outbox,
  subject to available storage and configured backlog limits.
- Database downtime: requests fail explicitly; receipt is not acknowledged.
- Duplicate delivery: consumers prevent duplicate committed database effects.
- Invalid events: failed work is isolated without blocking healthy work.
- Stale events: older results cannot overwrite newer feedback state.
- Single-host outage: a deployment on one EC2 instance becomes unavailable.

The target is at-least-once delivery with idempotent database effects.
External side effects require their own deduplication or reconciliation.

## Delivery milestones

1. AWS foundation: Epics 1–3.
2. Resilient portfolio release: Epics 4–8.
3. AI and scheduled intelligence: Epics 9–10.

## Outside this phase

CSV import, vector search, semantic clustering, opportunity scoring,
full decision tracking, Kubernetes, and elaborate membership administration
remain outside this plan.

## Checkpoint — 2026-11-06

- GitHub Actions published API/web images tagged
  c6a2737f3e1228f0de59af476d3ad676b8119316.
- EC2 pulled images using SignalDeskEc2EcrReader.
- Deployment completed; no migrations were pending.
- Verified HTTP 200, editor sign-in, and all three existing feedback records.
- Pre-deployment backup:
  /home/ubuntu/signaldesk-backups/pre-ecr-20261106T195816Z.dump
  Archive listing check passed; restoration was not tested.
- Next: fix startup HTTP-check retries, persist deployed image selection,
  then verify viewer access, rollback, isolated restore, and HTTPS.

## Checkpoint — 2026-11-10

- On November 9, saved API/web image selections in EC2 `.env.deploy`,
  reran deployment successfully, and verified viewer sign-in with read-only UI.
- Copied the November 6 database archive off EC2 to the operator Mac.
- Added deployment backup, isolated restore, and schema-compatible rollback
  commands. See [release operations](operations/RELEASE_OPERATIONS.md).
- Isolated restore passed on November 10: 3 feedback records, 6 migrations;
  temporary container removed.
- Remaining gates: protected rollback rehearsal,
  fresh synthetic setup verification, domain/HTTPS and SSH port resolution.
