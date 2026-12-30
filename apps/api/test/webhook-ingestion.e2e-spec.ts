import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import { ValidationPipe, type INestApplication } from '@nestjs/common';

import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { AppModule } from '../src/app.module.js';

import { IntegrationCryptoService } from '../src/integrations/integration-crypto.service.js';

import { SafeExceptionFilter } from '../src/operations/safe-exception.filter.js';

interface TestIntegration {
  workspaceId: string;
  integrationId: string;
  credentialId: string;
  secret: string;
}

interface AcceptanceResult {
  deliveryId: string;
  feedbackId: string;
  duplicate: boolean;
}

interface RecordCounts {
  feedback: number;
  deliveries: number;
  jobs: number;
  outbox: number;
}

describe('Webhook ingestion (e2e)', () => {
  let app: INestApplication;
  let database: DataSource;
  let cryptoService: IntegrationCryptoService;

  let integration: TestIntegration;
  let otherIntegration: TestIntegration;

  const workspaceIds: string[] = [];

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;

    if (!databaseUrl || new URL(databaseUrl).pathname !== '/signaldesk_test') {
      throw new Error('Webhook E2E tests require signaldesk_test');
    }

    vi.stubEnv(
      'INTEGRATION_ENCRYPTION_KEY_V1',
      randomBytes(32).toString('base64'),
    );

    vi.stubEnv('WEBHOOK_INGESTION_ENABLED', 'true');

    vi.stubEnv('WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE', '600');

    vi.stubEnv('WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE', '10');

    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication({
      bodyParser: false,
    });

    const { httpAdapter } = app.get(HttpAdapterHost);

    app.useGlobalFilters(new SafeExceptionFilter(httpAdapter));

    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );

    await app.init();

    database = app.get(DataSource);

    cryptoService = app.get(IntegrationCryptoService);
  }, 30000);

  async function createIntegration(): Promise<TestIntegration> {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    const credentialId = randomUUID();

    workspaceIds.push(workspaceId);

    const secret = cryptoService.generateSigningSecret();

    const encrypted = cryptoService.encryptSigningSecret(secret, {
      workspaceId,
      integrationId,
      credentialId,
    });

    await database.query(
      `INSERT INTO workspaces (id, name)
       VALUES ($1, $2)`,
      [workspaceId, 'Webhook E2E workspace'],
    );

    await database.query(
      `INSERT INTO integrations (
         id,
         workspace_id,
         name,
         created_by
       )
       VALUES ($1, $2, $3, $4)`,
      [integrationId, workspaceId, 'Webhook E2E integration', 'webhook-e2e'],
    );

    await database.query(
      `INSERT INTO integration_credentials (
         id,
         workspace_id,
         integration_id,
         secret_ciphertext,
         secret_iv,
         secret_auth_tag,
         encryption_key_version,
         created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        credentialId,
        workspaceId,
        integrationId,
        encrypted.ciphertext,
        encrypted.iv,
        encrypted.authTag,
        encrypted.encryptionKeyVersion,
        'webhook-e2e',
      ],
    );

    return {
      workspaceId,
      integrationId,
      credentialId,
      secret,
    };
  }

  beforeEach(async () => {
    integration = await createIntegration();
    otherIntegration = await createIntegration();
  });

  afterEach(async () => {
    if (!database || workspaceIds.length === 0) {
      return;
    }

    await database.query(
      `DELETE FROM webhook_deliveries
       WHERE workspace_id = ANY($1::uuid[])`,
      [workspaceIds],
    );

    await database.query(
      `DELETE FROM feedback
       WHERE workspace_id = ANY($1::uuid[])`,
      [workspaceIds],
    );

    await database.query(
      `DELETE FROM workspaces
       WHERE id = ANY($1::uuid[])`,
      [workspaceIds],
    );

    workspaceIds.length = 0;
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function createEvent() {
    return {
      eventId: randomUUID(),
      type: 'feedback.created',
      occurredAt: new Date().toISOString(),
      data: {
        content: 'Webhook integration test feedback',
        externalId: 'ticket-123',
      },
    };
  }

  function sign(secret: string, timestamp: string, rawBody: string): string {
    return `v1=${createHmac('sha256', secret)
      .update(`${timestamp}.`, 'utf8')
      .update(rawBody, 'utf8')
      .digest('hex')}`;
  }

  function sendWebhook(
    target: TestIntegration,
    rawBody: string,
    options: {
      timestamp?: string;
      secret?: string;
      signedBody?: string;
      contentType?: string;
    } = {},
  ) {
    const timestamp =
      options.timestamp ?? String(Math.floor(Date.now() / 1000));

    const signature = sign(
      options.secret ?? target.secret,
      timestamp,
      options.signedBody ?? rawBody,
    );

    return request(app.getHttpServer())
      .post(`/webhooks/v1/${target.integrationId}`)
      .set('Content-Type', options.contentType ?? 'application/json')
      .set('X-SignalDesk-Timestamp', timestamp)
      .set('X-SignalDesk-Signature', signature)
      .send(rawBody);
  }

  async function getCounts(workspaceId: string): Promise<RecordCounts> {
    const rows = (await database.query(
      `SELECT
         (
           SELECT COUNT(*)::integer
           FROM feedback
           WHERE workspace_id = $1
         ) AS feedback,
         (
           SELECT COUNT(*)::integer
           FROM webhook_deliveries
           WHERE workspace_id = $1
         ) AS deliveries,
         (
           SELECT COUNT(*)::integer
           FROM feedback_processing_jobs
           WHERE workspace_id = $1
         ) AS jobs,
         (
           SELECT COUNT(*)::integer
           FROM processing_outbox o
           JOIN feedback_processing_jobs j
             ON j.id = o.job_id
           WHERE j.workspace_id = $1
         ) AS outbox`,
      [workspaceId],
    )) as RecordCounts[];

    return rows[0];
  }

  async function expectCounts(workspaceId: string, count: number) {
    expect(await getCounts(workspaceId)).toEqual({
      feedback: count,
      deliveries: count,
      jobs: count,
      outbox: count,
    });
  }

  it('returns 429 with Retry-After when an integration exceeds its limit', async () => {
    const body = JSON.stringify(createEvent());

    await sendWebhook(integration, body).expect(201);

    for (let index = 0; index < 9; index += 1) {
      await sendWebhook(integration, body).expect(200);
    }

    const response = await sendWebhook(integration, body).expect(429);

    const retryAfter = Number(response.headers['retry-after']);

    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);

    expect(response.body).toMatchObject({
      statusCode: 429,
      error: 'Too Many Requests',
    });

    await expectCounts(integration.workspaceId, 1);
  });

  it('keeps other integrations available during throttling', async () => {
    const body = JSON.stringify(createEvent());

    await sendWebhook(integration, body).expect(201);

    for (let index = 0; index < 9; index += 1) {
      await sendWebhook(integration, body).expect(200);
    }

    await sendWebhook(integration, body).expect(429);

    await sendWebhook(otherIntegration, body).expect(201);

    await expectCounts(integration.workspaceId, 1);
    await expectCounts(otherIntegration.workspaceId, 1);
  });

  it('does not consume authenticated integration capacity for invalid signatures', async () => {
    const body = JSON.stringify(createEvent());

    for (let index = 0; index < 12; index += 1) {
      await sendWebhook(integration, body, {
        secret: 'incorrect-signing-secret',
      }).expect(401);
    }

    await expectCounts(integration.workspaceId, 0);

    await sendWebhook(integration, body).expect(201);

    await expectCounts(integration.workspaceId, 1);
  });

  it('accepts signed feedback and creates durable processing work', async () => {
    const event = createEvent();

    const response = await sendWebhook(
      integration,
      JSON.stringify(event),
    ).expect(201);

    const result = response.body as AcceptanceResult;

    expect(result).toEqual({
      deliveryId: expect.any(String),
      feedbackId: expect.any(String),
      duplicate: false,
    });

    const rows = (await database.query(
      `SELECT
         d.id AS delivery_id,
         d.source_event_id,
         d.external_id,
         d.integration_id,
         f.id AS feedback_id,
         f.content,
         f.source,
         j.id AS job_id,
         o.event_id AS outbox_event_id
       FROM webhook_deliveries d
       JOIN feedback f
         ON f.id = d.feedback_id
        AND f.workspace_id = d.workspace_id
       JOIN feedback_processing_jobs j
         ON j.feedback_id = f.id
        AND j.workspace_id = f.workspace_id
        AND j.content_revision = f.content_revision
       JOIN processing_outbox o
         ON o.job_id = j.id
       WHERE d.workspace_id = $1`,
      [integration.workspaceId],
    )) as Record<string, unknown>[];

    expect(rows).toHaveLength(1);

    expect(rows[0]).toMatchObject({
      delivery_id: result.deliveryId,
      feedback_id: result.feedbackId,
      integration_id: integration.integrationId,
      source_event_id: event.eventId,
      external_id: event.data.externalId,
      content: event.data.content,
      source: 'webhook',
      job_id: expect.any(String),
      outbox_event_id: expect.any(String),
    });

    await expectCounts(integration.workspaceId, 1);
    await expectCounts(otherIntegration.workspaceId, 0);
  });

  it('returns the original result for an identical replay', async () => {
    const body = JSON.stringify(createEvent());

    const first = await sendWebhook(integration, body).expect(201);

    const replay = await sendWebhook(integration, body).expect(200);

    expect(replay.body).toEqual({
      ...(first.body as AcceptanceResult),
      duplicate: true,
    });

    await expectCounts(integration.workspaceId, 1);
  });

  it('serializes eight concurrent deliveries of the same event', async () => {
    const body = JSON.stringify(createEvent());

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => sendWebhook(integration, body)),
    );

    const created = responses.filter((response) => response.status === 201);

    const duplicates = responses.filter((response) => response.status === 200);

    expect(created).toHaveLength(1);
    expect(duplicates).toHaveLength(7);

    const original = created[0].body as AcceptanceResult;

    expect(original.duplicate).toBe(false);

    for (const response of duplicates) {
      expect(response.body).toEqual({
        ...original,
        duplicate: true,
      });
    }

    await expectCounts(integration.workspaceId, 1);
  }, 15000);

  it('rejects event ID reuse with a changed payload', async () => {
    const event = createEvent();

    await sendWebhook(integration, JSON.stringify(event)).expect(201);

    event.data.content = 'Changed feedback';

    await sendWebhook(integration, JSON.stringify(event)).expect(409);

    await expectCounts(integration.workspaceId, 1);
  });

  it('rejects unsigned requests', async () => {
    await request(app.getHttpServer())
      .post(`/webhooks/v1/${integration.integrationId}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(createEvent()))
      .expect(401);

    await expectCounts(integration.workspaceId, 0);
  });

  it('rejects an invalid signing secret', async () => {
    await sendWebhook(integration, JSON.stringify(createEvent()), {
      secret: 'incorrect-signing-secret',
    }).expect(401);

    await expectCounts(integration.workspaceId, 0);
  });

  it.each([-600, 600])(
    'rejects a timestamp offset of %i seconds',
    async (offset) => {
      const timestamp = String(Math.floor(Date.now() / 1000) + offset);

      await sendWebhook(integration, JSON.stringify(createEvent()), {
        timestamp,
      }).expect(401);

      await expectCounts(integration.workspaceId, 0);
    },
  );

  it('verifies signatures against the original JSON bytes', async () => {
    const event = createEvent();

    const compact = JSON.stringify(event);
    const formatted = `${JSON.stringify(event, null, 2)}\n`;

    await sendWebhook(integration, formatted, {
      signedBody: compact,
    }).expect(401);

    await expectCounts(integration.workspaceId, 0);

    await sendWebhook(integration, formatted).expect(201);

    await expectCounts(integration.workspaceId, 1);
  });

  it('rejects an unknown integration', async () => {
    await sendWebhook(
      {
        ...integration,
        integrationId: randomUUID(),
      },
      JSON.stringify(createEvent()),
    ).expect(401);

    await expectCounts(integration.workspaceId, 0);
  });

  it('rejects a disabled integration', async () => {
    await database.query(
      `UPDATE integrations
       SET status = 'disabled',
           disabled_at = now()
       WHERE id = $1`,
      [integration.integrationId],
    );

    await sendWebhook(integration, JSON.stringify(createEvent())).expect(401);

    await expectCounts(integration.workspaceId, 0);
  });

  it('rejects a revoked credential', async () => {
    await database.query(
      `UPDATE integration_credentials
       SET revoked_at = now(),
           revoked_by = 'webhook-e2e'
       WHERE id = $1`,
      [integration.credentialId],
    );

    await sendWebhook(integration, JSON.stringify(createEvent())).expect(401);

    await expectCounts(integration.workspaceId, 0);
  });

  it('rejects workspace injection in a signed payload', async () => {
    const event = {
      ...createEvent(),
      workspaceId: otherIntegration.workspaceId,
    };

    await sendWebhook(integration, JSON.stringify(event)).expect(400);

    await expectCounts(integration.workspaceId, 0);
    await expectCounts(otherIntegration.workspaceId, 0);
  });

  it('rejects an unsupported content type', async () => {
    await sendWebhook(integration, JSON.stringify(createEvent()), {
      contentType: 'text/plain',
    }).expect(415);

    await expectCounts(integration.workspaceId, 0);
  });

  it('rejects oversized JSON before ingestion', async () => {
    const event = createEvent();

    event.data.content = 'x'.repeat(40 * 1024);

    await sendWebhook(integration, JSON.stringify(event)).expect(413);

    await expectCounts(integration.workspaceId, 0);
  });

  it('isolates signing credentials between workspaces', async () => {
    await sendWebhook(otherIntegration, JSON.stringify(createEvent()), {
      secret: integration.secret,
    }).expect(401);

    await expectCounts(integration.workspaceId, 0);
    await expectCounts(otherIntegration.workspaceId, 0);
  });

  it('accepts the same event ID independently across workspaces', async () => {
    const body = JSON.stringify(createEvent());

    const first = await sendWebhook(integration, body).expect(201);

    const second = await sendWebhook(otherIntegration, body).expect(201);

    const firstResult = first.body as AcceptanceResult;
    const secondResult = second.body as AcceptanceResult;

    expect(firstResult.feedbackId).not.toBe(secondResult.feedbackId);

    expect(firstResult.deliveryId).not.toBe(secondResult.deliveryId);

    await expectCounts(integration.workspaceId, 1);
    await expectCounts(otherIntegration.workspaceId, 1);
  });

  it('rolls back rejected processing work and preserves replay behavior', async () => {
    const previous = process.env.PROCESSING_MAX_OUTSTANDING_JOBS;

    process.env.PROCESSING_MAX_OUTSTANDING_JOBS = '1';

    try {
      const firstBody = JSON.stringify(createEvent());
      const secondBody = JSON.stringify(createEvent());

      const first = await sendWebhook(integration, firstBody).expect(201);

      await sendWebhook(integration, secondBody).expect(503);

      await expectCounts(integration.workspaceId, 1);

      const replay = await sendWebhook(integration, firstBody).expect(200);

      expect(replay.body).toEqual({
        ...(first.body as AcceptanceResult),
        duplicate: true,
      });

      await expectCounts(integration.workspaceId, 1);

      process.env.PROCESSING_MAX_OUTSTANDING_JOBS = '2';

      await sendWebhook(integration, secondBody).expect(201);

      await expectCounts(integration.workspaceId, 2);
    } finally {
      if (previous === undefined) {
        delete process.env.PROCESSING_MAX_OUTSTANDING_JOBS;
      } else {
        process.env.PROCESSING_MAX_OUTSTANDING_JOBS = previous;
      }
    }
  });
});
