import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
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

async function findAvailablePort(): Promise<number> {
  const server = createServer();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);

    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();

  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });

  if (!address || typeof address === 'string') {
    throw new Error('Unable to allocate an API test port');
  }

  return address.port;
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

  it('releases per-user capacity after a client disconnects', async () => {
    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    try {
      // Occupy all five available connections.
      for (let index = 0; index < 5; index++) {
        const stream = await connectStream(
          baseUrl + path,
          fixture.editorCookie,
        );

        connections.push(stream);

        expect(await stream.nextFrame()).toEqual({
          event: 'processing.reconcile',
          data: {
            schemaVersion: 1,
          },
        });
      }

      expect(streams.getConnectionCount()).toBe(5);

      // Confirm that the connection limit is enforced.
      await request(fixture.app.getHttpServer())
        .get(path)
        .set('Cookie', fixture.editorCookie)
        .expect(429);

      // Disconnect one client.
      const disconnected = connections.pop();

      if (!disconnected) {
        throw new Error('Expected an active stream');
      }

      disconnected.close();

      await waitFor(
        'released connection capacity',
        () => streams.getConnectionCount() === 4,
      );

      // A replacement connection must now be accepted.
      const replacement = await connectStream(
        baseUrl + path,
        fixture.editorCookie,
      );

      connections.push(replacement);

      expect(await replacement.nextFrame()).toEqual({
        event: 'processing.reconcile',
        data: {
          schemaVersion: 1,
        },
      });

      expect(streams.getConnectionCount()).toBe(5);

      // Verify that all remaining connections still work.
      const feedbackId = randomUUID();

      await publish(fixture.workspaceId, feedbackId);

      const frames = await Promise.all(
        connections.map((connection) => connection.nextFrame()),
      );

      for (const frame of frames) {
        expect(frame).toEqual({
          event: 'processing.changed',
          data: {
            schemaVersion: 1,
            feedbackId,
          },
        });
      }

      // The limit must still apply after replacement.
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
      'all replacement connections to close',
      () => streams.getConnectionCount() === 0,
    );
  }, 20000);

  it('releases connections across repeated subscription cycles', async () => {
    const cycles = 20;

    for (let index = 0; index < cycles; index++) {
      const stream = await connectStream(baseUrl + path, fixture.editorCookie);

      try {
        expect(await stream.nextFrame()).toEqual({
          event: 'processing.reconcile',
          data: {
            schemaVersion: 1,
          },
        });

        expect(streams.getConnectionCount()).toBe(1);

        const feedbackId = randomUUID();

        await publish(fixture.workspaceId, feedbackId);

        expect(await stream.nextFrame()).toEqual({
          event: 'processing.changed',
          data: {
            schemaVersion: 1,
            feedbackId,
          },
        });
      } finally {
        stream.close();
      }

      await waitFor(
        `connection cleanup after cycle ${index + 1}`,
        () => streams.getConnectionCount() === 0,
      );
    }

    expect(streams.getConnectionCount()).toBe(0);
  }, 30000);

  it('gracefully closes active SSE streams when the API receives SIGTERM', async () => {
    const port = await findAvailablePort();

    const apiUrl = `http://127.0.0.1:${port}`;

    const entryPoint = resolve(process.cwd(), 'dist/main.js');

    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    const child = spawn(process.execPath, [entryPoint], {
      env: {
        ...process.env,
        PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let startupError: Error | undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });

    child.once('error', (error) => {
      startupError = error;
    });

    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once('exit', (code, signal) => {
        resolve({ code, signal });
      });
    });

    try {
      // Wait for the real API and PostgreSQL listener.
      const startupDeadline = Date.now() + 15000;

      let ready = false;

      while (Date.now() < startupDeadline) {
        if (startupError) {
          throw startupError;
        }

        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`API exited during startup:\n${output}`);
        }

        try {
          const response = await fetch(`${apiUrl}/`, {
            signal: AbortSignal.timeout(1000),
          });

          await response.body?.cancel();

          if (
            response.ok &&
            output.includes('Processing notification listener connected.')
          ) {
            ready = true;
            break;
          }
        } catch {
          // The API may still be starting.
        }

        await sleep(100);
      }

      if (!ready) {
        throw new Error(`API startup timed out:\n${output}`);
      }

      console.log('[4.1.7.3] API process and notification listener ready');

      // Establish authenticated SSE connections.
      for (const cookie of [
        fixture.editorCookie,
        fixture.editorCookie,
        fixture.viewerCookie,
      ]) {
        const stream = await connectStream(apiUrl + path, cookie);

        connections.push(stream);

        expect(await stream.nextFrame()).toEqual({
          event: 'processing.reconcile',
          data: {
            schemaVersion: 1,
          },
        });
      }

      console.log('[4.1.7.3] Three active streams established');

      // Prove that the streams work before shutdown.
      const feedbackId = randomUUID();

      await publish(fixture.workspaceId, feedbackId);

      const frames = await Promise.all(
        connections.map((connection) => connection.nextFrame()),
      );

      for (const frame of frames) {
        expect(frame).toEqual({
          event: 'processing.changed',
          data: {
            schemaVersion: 1,
            feedbackId,
          },
        });
      }

      console.log('[4.1.7.3] Notification delivery verified');

      // Start observing stream completion before sending SIGTERM.
      const completedStreams = Promise.all(
        connections.map((connection) => connection.nextFrame()),
      );

      const shutdownStartedAt = performance.now();

      expect(child.kill('SIGTERM')).toBe(true);

      console.log('[4.1.7.3] SIGTERM sent');

      let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeout = new Promise<never>((_, reject) => {
          shutdownTimer = setTimeout(() => {
            reject(new Error(`API shutdown exceeded 10 seconds:\n${output}`));
          }, 10000);
        });

        const [results, exit] = await Promise.race([
          Promise.all([completedStreams, exited]),
          timeout,
        ]);

        const shutdownDurationMs = performance.now() - shutdownStartedAt;

        expect(results).toEqual([null, null, null]);

        expect(shutdownDurationMs).toBeLessThan(10000);

        expect(
          (exit.code === 0 && exit.signal === null) ||
            (exit.code === null && exit.signal === 'SIGTERM'),
        ).toBe(true);

        console.log(
          '[PASS 4.1.7.3] Graceful API shutdown verified ' +
            JSON.stringify({
              activeStreams: connections.length,
              cleanlyClosedStreams: results.length,
              shutdownDurationMs: Math.round(shutdownDurationMs),
              exitCode: exit.code,
              exitSignal: exit.signal,
              forcedTermination: false,
            }),
        );
      } finally {
        clearTimeout(shutdownTimer);
      }
    } finally {
      for (const connection of connections) {
        connection.close();
      }

      // Only force termination if this test's child process is still alive.
      if (
        child.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        child.kill('SIGKILL');

        await exited;
      }
    }
  }, 45000);

  it('closes all active streams and rejects subscriptions during shutdown', async () => {
    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    try {
      for (const cookie of [
        fixture.editorCookie,
        fixture.editorCookie,
        fixture.viewerCookie,
      ]) {
        const stream = await connectStream(baseUrl + path, cookie);

        connections.push(stream);

        expect(await stream.nextFrame()).toEqual({
          event: 'processing.reconcile',
          data: {
            schemaVersion: 1,
          },
        });
      }

      expect(streams.getConnectionCount()).toBe(3);

      // Begin service shutdown.
      streams.onModuleDestroy();

      const results = await Promise.all(
        connections.map((connection) => connection.nextFrame()),
      );

      expect(results).toEqual([null, null, null]);

      expect(streams.getConnectionCount()).toBe(0);

      // New subscriptions must be rejected during shutdown.
      await request(fixture.app.getHttpServer())
        .get(path)
        .set('Cookie', fixture.editorCookie)
        .expect(503);

      // Repeated shutdown must remain safe.
      streams.onModuleDestroy();

      expect(streams.getConnectionCount()).toBe(0);
    } finally {
      for (const connection of connections) {
        connection.close();
      }
    }
  }, 15000);
});
