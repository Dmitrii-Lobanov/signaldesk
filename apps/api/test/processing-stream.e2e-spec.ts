import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import {
  useFeedbackFixture,
  type FeedbackFixture,
} from './support/feedback-fixture.js';
import { ProcessingStreamService } from '../src/processing/processing-stream.service.js';
import { ProcessingNotificationListenerService } from '../src/processing/processing-notification-listener.service.js';
import { PROCESSING_NOTIFICATION_CHANNEL } from '../src/processing/processing-notification.js';

type StreamFrame = {
  event: string;
  data: unknown;
};

async function waitFor(
  description: string,
  condition: () => boolean,
  timeout = 5000,
) {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    if (condition()) return;

    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${description}`);
}

async function connectStream(url: string, cookie: string) {
  const controller = new AbortController();

  const response = await fetch(url, {
    headers: {
      Cookie: cookie,
      Accept: 'text/event-stream',
    },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
  });

  if (response.status !== 200 || !response.body) {
    controller.abort();

    throw new Error(`Unexpected stream response: ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let buffer = '';

  async function nextFrame(): Promise<StreamFrame | null> {
    while (true) {
      const boundary = buffer.indexOf('\n\n');

      if (boundary >= 0) {
        const raw = buffer.slice(0, boundary);

        buffer = buffer.slice(boundary + 2);

        if (raw.startsWith(':')) {
          continue;
        }

        const lines = raw.split('\n');

        const event = lines
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim();

        const data = lines
          .find((line) => line.startsWith('data:'))
          ?.slice(5)
          .trim();

        if (!event || !data) {
          throw new Error('Invalid SSE frame');
        }

        return {
          event,
          data: JSON.parse(data) as unknown,
        };
      }

      const result = await reader.read();

      if (result.done) return null;

      buffer += decoder.decode(result.value, {
        stream: true,
      });
    }
  }

  return {
    response,
    nextFrame,
    close() {
      controller.abort();
    },
  };
}

describe('Processing SSE endpoint (e2e)', () => {
  let fixture: FeedbackFixture;
  let streams: ProcessingStreamService;
  let baseUrl: string;
  let path: string;

  useFeedbackFixture((value) => {
    fixture = value;
  }, 'test');

  beforeEach(async () => {
    await fixture.app.listen(0, '127.0.0.1');

    baseUrl = await fixture.app.getUrl();

    path = `/workspaces/${fixture.workspaceId}` + '/processing/events';

    streams = fixture.app.get(ProcessingStreamService);

    const listener = fixture.app.get(ProcessingNotificationListenerService);

    await waitFor(
      'PostgreSQL listener',
      () => listener.getHealth().state === 'listening',
    );
  });

  async function publish(workspaceId: string, feedbackId: string) {
    await fixture.database.query('SELECT pg_notify($1, $2)', [
      PROCESSING_NOTIFICATION_CHANNEL,
      JSON.stringify({
        schemaVersion: 1,
        workspaceId,
        feedbackId,
      }),
    ]);
  }

  it('rejects unauthenticated subscriptions', async () => {
    await request(fixture.app.getHttpServer()).get(path).expect(401);

    expect(streams.getConnectionCount()).toBe(0);
  });

  it('rejects subscriptions to another workspace', async () => {
    await request(fixture.app.getHttpServer())
      .get(`/workspaces/${fixture.otherWorkspaceId}/processing/events`)
      .set('Cookie', fixture.editorCookie)
      .expect(403);

    expect(streams.getConnectionCount()).toBe(0);
  });

  it('rejects invalid workspace identifiers', async () => {
    await request(fixture.app.getHttpServer())
      .get('/workspaces/invalid/processing/events')
      .set('Cookie', fixture.editorCookie)
      .expect(400);
  });

  it('opens an editor stream and sends initial reconciliation', async () => {
    const stream = await connectStream(baseUrl + path, fixture.editorCookie);

    try {
      expect(stream.response.headers.get('content-type')).toContain(
        'text/event-stream',
      );

      expect(stream.response.headers.get('x-accel-buffering')).toBe('no');

      expect(await stream.nextFrame()).toEqual({
        event: 'processing.reconcile',
        data: {
          schemaVersion: 1,
        },
      });

      expect(streams.getConnectionCount()).toBe(1);
    } finally {
      stream.close();
    }

    await waitFor(
      'editor stream cleanup',
      () => streams.getConnectionCount() === 0,
    );
  }, 10000);

  it('allows viewer subscriptions', async () => {
    const stream = await connectStream(baseUrl + path, fixture.viewerCookie);

    try {
      expect(await stream.nextFrame()).toEqual({
        event: 'processing.reconcile',
        data: {
          schemaVersion: 1,
        },
      });
    } finally {
      stream.close();
    }
  }, 10000);

  it('delivers only notifications for the authorized workspace', async () => {
    const stream = await connectStream(baseUrl + path, fixture.editorCookie);

    try {
      await stream.nextFrame();

      const foreignId = randomUUID();
      const ownId = randomUUID();

      await publish(fixture.otherWorkspaceId, foreignId);

      await publish(fixture.workspaceId, ownId);

      expect(await stream.nextFrame()).toEqual({
        event: 'processing.changed',
        data: {
          schemaVersion: 1,
          feedbackId: ownId,
        },
      });
    } finally {
      stream.close();
    }
  }, 10000);

  it('stops delivery after workspace membership revocation', async () => {
    const stream = await connectStream(baseUrl + path, fixture.editorCookie);

    try {
      await stream.nextFrame();

      await fixture.database.query(
        `DELETE FROM workspace_memberships
         WHERE workspace_id = $1
           AND user_id = (
             SELECT id FROM "user"
             WHERE email = $2
           )`,
        [fixture.workspaceId, fixture.editorEmail],
      );

      await publish(fixture.workspaceId, randomUUID());

      expect(await stream.nextFrame()).toBeNull();

      expect(streams.getConnectionCount()).toBe(0);
    } finally {
      stream.close();
    }
  }, 10000);

  it('stops delivery after session expiration', async () => {
    const stream = await connectStream(baseUrl + path, fixture.editorCookie);

    try {
      await stream.nextFrame();

      await fixture.database.query(
        `UPDATE "session"
         SET "expiresAt" = now() - interval '1 minute'
         WHERE "userId" = (
           SELECT id FROM "user"
           WHERE email = $1
         )`,
        [fixture.editorEmail],
      );

      await publish(fixture.workspaceId, randomUUID());

      expect(await stream.nextFrame()).toBeNull();

      expect(streams.getConnectionCount()).toBe(0);
    } finally {
      stream.close();
    }
  }, 10000);

  it('limits concurrent streams per user', async () => {
    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    try {
      for (let index = 0; index < 5; index++) {
        const stream = await connectStream(
          baseUrl + path,
          fixture.editorCookie,
        );

        connections.push(stream);

        await stream.nextFrame();
      }

      expect(streams.getConnectionCount()).toBe(5);

      await request(fixture.app.getHttpServer())
        .get(path)
        .set('Cookie', fixture.editorCookie)
        .expect(429);
    } finally {
      for (const connection of connections) {
        connection.close();
      }
    }

    await waitFor(
      'connection limit cleanup',
      () => streams.getConnectionCount() === 0,
    );
  }, 15000);

  it('closes active streams during service shutdown', async () => {
    const stream = await connectStream(baseUrl + path, fixture.editorCookie);

    try {
      await stream.nextFrame();

      streams.onModuleDestroy();

      expect(await stream.nextFrame()).toBeNull();

      expect(streams.getConnectionCount()).toBe(0);
    } finally {
      stream.close();
    }
  }, 10000);
});
