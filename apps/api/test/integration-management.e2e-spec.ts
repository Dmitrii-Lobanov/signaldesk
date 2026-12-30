import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import request from 'supertest';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  useFeedbackFixture,
  type FeedbackFixture,
} from './support/feedback-fixture.js';

import { IntegrationCryptoService } from '../src/integrations/integration-crypto.service.js';

import type {
  IntegrationCreationResult,
  IntegrationPage,
  IntegrationSummary,
  IssuedIntegrationCredential,
  WebhookAcceptanceResult,
  WebhookDeliverySummary,
} from '../src/integrations/integration.types.js';

describe('Integration management (e2e)', () => {
  let fixture: FeedbackFixture;

  beforeAll(() => {
    vi.stubEnv(
      'INTEGRATION_ENCRYPTION_KEY_V1',
      randomBytes(32).toString('base64'),
    );

    vi.stubEnv('WEBHOOK_INGESTION_ENABLED', 'true');

    vi.stubEnv('WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE', '600');

    vi.stubEnv('WEBHOOK_INTEGRATION_REQUESTS_PER_MINUTE', '60');
  });

  useFeedbackFixture((current) => {
    fixture = current;
  }, 'test');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  function api() {
    return request(fixture.app.getHttpServer());
  }

  function baseUrl(workspaceId = fixture.workspaceId): string {
    return `/workspaces/${workspaceId}/integrations`;
  }

  async function createIntegration(
    name = 'Customer support platform',
  ): Promise<IntegrationCreationResult> {
    const response = await api()
      .post(baseUrl())
      .set('Cookie', fixture.editorCookie)
      .send({ name })
      .expect(201);

    expect(response.headers['cache-control']).toBe('no-store');

    return response.body as IntegrationCreationResult;
  }

  async function rotateCredential(
    integrationId: string,
  ): Promise<IssuedIntegrationCredential> {
    const response = await api()
      .post(`${baseUrl()}/${integrationId}/rotate`)
      .set('Cookie', fixture.editorCookie)
      .expect(200);

    expect(response.headers['cache-control']).toBe('no-store');

    return response.body as IssuedIntegrationCredential;
  }

  function disableIntegration(integrationId: string) {
    return api()
      .post(`${baseUrl()}/${integrationId}/disable`)
      .set('Cookie', fixture.editorCookie);
  }

  function createEvent() {
    return {
      eventId: randomUUID(),
      type: 'feedback.created',
      occurredAt: new Date().toISOString(),
      data: {
        content: 'Customer cannot access the dashboard',
        externalId: `ticket-${randomUUID()}`,
      },
    };
  }

  function sendWebhook(
    integrationId: string,
    secret: string,
    event = createEvent(),
  ) {
    const body = JSON.stringify(event);

    const timestamp = String(Math.floor(Date.now() / 1000));

    const signature = createHmac('sha256', secret)
      .update(`${timestamp}.`, 'utf8')
      .update(body, 'utf8')
      .digest('hex');

    return api()
      .post(`/webhooks/v1/${integrationId}`)
      .set('Content-Type', 'application/json')
      .set('X-SignalDesk-Timestamp', timestamp)
      .set('X-SignalDesk-Signature', `v1=${signature}`)
      .send(body);
  }

  async function getCredentialCounts(integrationId: string) {
    const rows = (await fixture.database.query(
      `SELECT
         COUNT(*)::integer AS total,
         COUNT(*) FILTER (
           WHERE revoked_at IS NULL
         )::integer AS active,
         COUNT(*) FILTER (
           WHERE revoked_at IS NOT NULL
         )::integer AS revoked
       FROM integration_credentials
       WHERE workspace_id = $1
         AND integration_id = $2`,
      [fixture.workspaceId, integrationId],
    )) as Array<{
      total: number;
      active: number;
      revoked: number;
    }>;

    return rows[0];
  }

  function expectSanitized(body: unknown, secret: string): void {
    const serialized = JSON.stringify(body);

    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('signingSecret');
    expect(serialized).not.toContain('secret_ciphertext');
    expect(serialized).not.toContain('secret_iv');
    expect(serialized).not.toContain('secret_auth_tag');
    expect(serialized).not.toContain('payload_sha256');
    expect(serialized).not.toContain('encryptionKeyVersion');
  }

  it('rejects unauthenticated management requests', async () => {
    const id = randomUUID();

    await api().get(baseUrl()).expect(401);

    await api()
      .post(baseUrl())
      .send({ name: 'Unauthorized integration' })
      .expect(401);

    await api().post(`${baseUrl()}/${id}/rotate`).expect(401);

    await api().post(`${baseUrl()}/${id}/disable`).expect(401);

    await api().get(`${baseUrl()}/${id}/deliveries`).expect(401);
  });

  it('creates an integration with one encrypted signing credential', async () => {
    const result = await createIntegration();

    expect(result.integration).toMatchObject({
      id: expect.any(String),
      workspaceId: fixture.workspaceId,
      name: 'Customer support platform',
      provider: 'generic',
      status: 'active',
      disabledAt: null,
    });

    expect(result.credential).toEqual({
      credentialId: expect.any(String),
      signingSecret: expect.any(String),
      createdAt: expect.any(String),
    });

    expect(result.credential.signingSecret.length).toBeGreaterThanOrEqual(40);

    const rows = (await fixture.database.query(
      `SELECT
         secret_ciphertext,
         secret_iv,
         secret_auth_tag,
         encryption_key_version
       FROM integration_credentials
       WHERE id = $1
         AND workspace_id = $2
         AND integration_id = $3`,
      [
        result.credential.credentialId,
        fixture.workspaceId,
        result.integration.id,
      ],
    )) as Array<{
      secret_ciphertext: Buffer;
      secret_iv: Buffer;
      secret_auth_tag: Buffer;
      encryption_key_version: number;
    }>;

    expect(rows).toHaveLength(1);

    expect(
      rows[0].secret_ciphertext.equals(
        Buffer.from(result.credential.signingSecret),
      ),
    ).toBe(false);

    expect(rows[0].secret_iv).toHaveLength(12);
    expect(rows[0].secret_auth_tag).toHaveLength(16);
    expect(rows[0].encryption_key_version).toBe(1);

    expect(await getCredentialCounts(result.integration.id)).toEqual({
      total: 1,
      active: 1,
      revoked: 0,
    });
  });

  it('allows viewers to read sanitized integration metadata', async () => {
    const result = await createIntegration();

    const response = await api()
      .get(baseUrl())
      .set('Cookie', fixture.viewerCookie)
      .expect(200);

    const page = response.body as IntegrationPage<IntegrationSummary>;

    expect(page.items).toHaveLength(1);

    expect(page.items[0]).toEqual(result.integration);

    expectSanitized(response.body, result.credential.signingSecret);
  });

  it('prevents viewers from managing integrations', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    await api()
      .post(baseUrl())
      .set('Cookie', fixture.viewerCookie)
      .send({ name: 'Forbidden integration' })
      .expect(403);

    await api()
      .post(`${baseUrl()}/${id}/rotate`)
      .set('Cookie', fixture.viewerCookie)
      .expect(403);

    await api()
      .post(`${baseUrl()}/${id}/disable`)
      .set('Cookie', fixture.viewerCookie)
      .expect(403);

    expect(await getCredentialCounts(id)).toEqual({
      total: 1,
      active: 1,
      revoked: 0,
    });
  });

  it('rejects access to an unrelated workspace', async () => {
    const result = await createIntegration();

    const otherUrl = baseUrl(fixture.otherWorkspaceId);

    const id = result.integration.id;

    await api().get(otherUrl).set('Cookie', fixture.editorCookie).expect(403);

    await api()
      .post(otherUrl)
      .set('Cookie', fixture.editorCookie)
      .send({ name: 'Foreign integration' })
      .expect(403);

    await api()
      .post(`${otherUrl}/${id}/rotate`)
      .set('Cookie', fixture.editorCookie)
      .expect(403);

    await api()
      .post(`${otherUrl}/${id}/disable`)
      .set('Cookie', fixture.editorCookie)
      .expect(403);

    await api()
      .get(`${otherUrl}/${id}/deliveries`)
      .set('Cookie', fixture.editorCookie)
      .expect(403);
  });

  it('hides integrations belonging to another workspace', async () => {
    const foreignId = randomUUID();

    await fixture.database.query(
      `INSERT INTO integrations (
         id,
         workspace_id,
         name,
         created_by
       )
       VALUES ($1, $2, $3, $4)`,
      [foreignId, fixture.otherWorkspaceId, 'Foreign integration', 'e2e-test'],
    );

    await api()
      .post(`${baseUrl()}/${foreignId}/rotate`)
      .set('Cookie', fixture.editorCookie)
      .expect(404);

    await api()
      .post(`${baseUrl()}/${foreignId}/disable`)
      .set('Cookie', fixture.editorCookie)
      .expect(404);

    await api()
      .get(`${baseUrl()}/${foreignId}/deliveries`)
      .set('Cookie', fixture.editorCookie)
      .expect(404);

    const response = await api()
      .get(baseUrl())
      .set('Cookie', fixture.editorCookie)
      .expect(200);

    const page = response.body as IntegrationPage<IntegrationSummary>;

    expect(page.items).toHaveLength(0);
  });

  it('rejects invalid integration names and unexpected fields', async () => {
    const invalidBodies = [
      {},
      { name: '' },
      { name: '    ' },
      { name: 'x'.repeat(121) },
      { name: 123 },
      {
        name: 'Invalid workspace',
        workspaceId: fixture.otherWorkspaceId,
      },
      {
        name: 'Invalid status',
        status: 'disabled',
      },
    ];

    for (const body of invalidBodies) {
      await api()
        .post(baseUrl())
        .set('Cookie', fixture.editorCookie)
        .send(body)
        .expect(400);
    }

    const response = await api()
      .get(baseUrl())
      .set('Cookie', fixture.editorCookie)
      .expect(200);

    const page = response.body as IntegrationPage<IntegrationSummary>;

    expect(page.items).toHaveLength(0);
  });

  it('rotates credentials and immediately invalidates the old secret', async () => {
    const result = await createIntegration();

    const id = result.integration.id;
    const original = result.credential;

    await sendWebhook(id, original.signingSecret).expect(201);

    const replacement = await rotateCredential(id);

    expect(replacement.credentialId).not.toBe(original.credentialId);

    expect(replacement.signingSecret).not.toBe(original.signingSecret);

    await sendWebhook(id, original.signingSecret).expect(401);

    await sendWebhook(id, replacement.signingSecret).expect(201);

    expect(await getCredentialCounts(id)).toEqual({
      total: 2,
      active: 1,
      revoked: 1,
    });
  });

  it('preserves delivery idempotency across credential rotation', async () => {
    const result = await createIntegration();

    const id = result.integration.id;
    const event = createEvent();

    const first = await sendWebhook(
      id,
      result.credential.signingSecret,
      event,
    ).expect(201);

    const replacement = await rotateCredential(id);

    const replay = await sendWebhook(
      id,
      replacement.signingSecret,
      event,
    ).expect(200);

    expect(replay.body).toEqual({
      ...(first.body as WebhookAcceptanceResult),
      duplicate: true,
    });
  });

  it('serializes concurrent credential rotations', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    const replacements = await Promise.all([
      rotateCredential(id),
      rotateCredential(id),
      rotateCredential(id),
    ]);

    expect(
      new Set(replacements.map((credential) => credential.credentialId)).size,
    ).toBe(3);

    expect(await getCredentialCounts(id)).toEqual({
      total: 4,
      active: 1,
      revoked: 3,
    });

    const responses = await Promise.all(
      replacements.map((credential) =>
        sendWebhook(id, credential.signingSecret),
      ),
    );

    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(1);

    expect(
      responses.filter((response) => response.status === 401),
    ).toHaveLength(2);

    await sendWebhook(id, result.credential.signingSecret).expect(401);
  });

  it('rolls back credential revocation when replacement issuance fails', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    const cryptoService = fixture.app.get(IntegrationCryptoService);

    const encryption = vi
      .spyOn(cryptoService, 'encryptSigningSecret')
      .mockImplementationOnce(() => {
        throw new Error('Simulated credential encryption failure');
      });

    try {
      await api()
        .post(`${baseUrl()}/${id}/rotate`)
        .set('Cookie', fixture.editorCookie)
        .expect(500);

      expect(encryption).toHaveBeenCalledOnce();
    } finally {
      encryption.mockRestore();
    }

    expect(await getCredentialCounts(id)).toEqual({
      total: 1,
      active: 1,
      revoked: 0,
    });

    await sendWebhook(id, result.credential.signingSecret).expect(201);
  });

  it('rolls back integration creation when credential issuance fails', async () => {
    const cryptoService = fixture.app.get(IntegrationCryptoService);

    const encryption = vi
      .spyOn(cryptoService, 'encryptSigningSecret')
      .mockImplementationOnce(() => {
        throw new Error('Simulated credential encryption failure');
      });

    try {
      await api()
        .post(baseUrl())
        .set('Cookie', fixture.editorCookie)
        .send({ name: 'Failed integration' })
        .expect(500);

      expect(encryption).toHaveBeenCalledOnce();
    } finally {
      encryption.mockRestore();
    }

    const rows = (await fixture.database.query(
      `SELECT COUNT(*)::integer AS count
       FROM integrations
       WHERE workspace_id = $1`,
      [fixture.workspaceId],
    )) as Array<{ count: number }>;

    expect(rows[0].count).toBe(0);
  });

  it('disables integrations and revokes their active credentials', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    const response = await disableIntegration(id).expect(200);

    const disabled = response.body as IntegrationSummary;

    expect(disabled.status).toBe('disabled');
    expect(disabled.disabledAt).toEqual(expect.any(String));

    expectSanitized(response.body, result.credential.signingSecret);

    expect(await getCredentialCounts(id)).toEqual({
      total: 1,
      active: 0,
      revoked: 1,
    });

    await sendWebhook(id, result.credential.signingSecret).expect(401);

    await api()
      .post(`${baseUrl()}/${id}/rotate`)
      .set('Cookie', fixture.editorCookie)
      .expect(409);
  });

  it('supports repeated disabling without changing the original timestamp', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    const first = await disableIntegration(id).expect(200);

    const second = await disableIntegration(id).expect(200);

    expect(second.body).toEqual(first.body);

    expect(await getCredentialCounts(id)).toEqual({
      total: 1,
      active: 0,
      revoked: 1,
    });
  });

  it('preserves sanitized delivery history after disabling', async () => {
    const result = await createIntegration();

    const id = result.integration.id;
    const event = createEvent();

    const accepted = await sendWebhook(
      id,
      result.credential.signingSecret,
      event,
    ).expect(201);

    const acceptance = accepted.body as WebhookAcceptanceResult;

    await disableIntegration(id).expect(200);

    const response = await api()
      .get(`${baseUrl()}/${id}/deliveries`)
      .set('Cookie', fixture.viewerCookie)
      .expect(200);

    const page = response.body as IntegrationPage<WebhookDeliverySummary>;

    expect(page.items).toHaveLength(1);

    expect(page.items[0]).toEqual({
      id: acceptance.deliveryId,
      integrationId: id,
      sourceEventId: event.eventId,
      eventType: event.type,
      externalId: event.data.externalId,
      feedbackId: acceptance.feedbackId,
      occurredAt: event.occurredAt,
      receivedAt: expect.any(String),
    });

    expectSanitized(response.body, result.credential.signingSecret);

    expect(JSON.stringify(response.body)).not.toContain(event.data.content);
  });

  it('paginates integrations without overlapping results', async () => {
    await createIntegration('Integration A');
    await createIntegration('Integration B');
    await createIntegration('Integration C');

    const first = await api()
      .get(`${baseUrl()}?limit=2&offset=0`)
      .set('Cookie', fixture.editorCookie)
      .expect(200);

    const second = await api()
      .get(`${baseUrl()}?limit=2&offset=2`)
      .set('Cookie', fixture.editorCookie)
      .expect(200);

    const firstPage = first.body as IntegrationPage<IntegrationSummary>;

    const secondPage = second.body as IntegrationPage<IntegrationSummary>;

    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.hasMore).toBe(true);

    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.hasMore).toBe(false);

    const items = [...firstPage.items, ...secondPage.items];

    expect(new Set(items.map((item) => item.id)).size).toBe(3);

    expect(items.map((item) => item.name)).toEqual([
      'Integration C',
      'Integration B',
      'Integration A',
    ]);
  });

  it('paginates accepted deliveries in reverse chronological order', async () => {
    const result = await createIntegration();

    const id = result.integration.id;

    const events = [createEvent(), createEvent(), createEvent()];

    for (const event of events) {
      await sendWebhook(id, result.credential.signingSecret, event).expect(201);
    }

    const first = await api()
      .get(`${baseUrl()}/${id}/deliveries?limit=2&offset=0`)
      .set('Cookie', fixture.viewerCookie)
      .expect(200);

    const second = await api()
      .get(`${baseUrl()}/${id}/deliveries?limit=2&offset=2`)
      .set('Cookie', fixture.viewerCookie)
      .expect(200);

    const firstPage = first.body as IntegrationPage<WebhookDeliverySummary>;

    const secondPage = second.body as IntegrationPage<WebhookDeliverySummary>;

    expect(firstPage.hasMore).toBe(true);
    expect(secondPage.hasMore).toBe(false);

    const items = [...firstPage.items, ...secondPage.items];

    expect(items.map((item) => item.sourceEventId)).toEqual(
      events.map((event) => event.eventId).reverse(),
    );
  });

  it('rejects invalid pagination and malformed identifiers', async () => {
    const result = await createIntegration();

    for (const query of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'offset=-1',
      'offset=100001',
      'unexpected=true',
    ]) {
      await api()
        .get(`${baseUrl()}?${query}`)
        .set('Cookie', fixture.editorCookie)
        .expect(400);

      await api()
        .get(`${baseUrl()}/${result.integration.id}/deliveries?${query}`)
        .set('Cookie', fixture.editorCookie)
        .expect(400);
    }

    await api()
      .post(`${baseUrl()}/invalid-uuid/rotate`)
      .set('Cookie', fixture.editorCookie)
      .expect(400);
  });
});
