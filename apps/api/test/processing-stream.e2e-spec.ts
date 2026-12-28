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

async function startApiProcess() {
  const port = await findAvailablePort();

  const apiUrl = `http://127.0.0.1:${port}`;

  const entryPoint = resolve(process.cwd(), 'dist/main.js');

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

  async function stop() {
    if (
      child.pid === undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      return;
    }

    child.kill('SIGTERM');

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 10000);
      });

      const stopped = await Promise.race([exited.then(() => true), timeout]);

      if (!stopped) {
        child.kill('SIGKILL');

        await exited;

        throw new Error(`API process ${child.pid} required forced termination`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const startupDeadline = Date.now() + 15000;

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
          return {
            apiUrl,
            child,
            exited,
            stop,
            getOutput: () => output,
          };
        }
      } catch {
        // The API may still be starting.
      }

      await sleep(100);
    }

    throw new Error(`API startup timed out:\n${output}`);
  } catch (error) {
    await stop();

    throw error;
  }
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

  it('A23.1 — delivers committed processing notifications across independent API instances', async () => {
    const instances: Awaited<ReturnType<typeof startApiProcess>>[] = [];

    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    const feedbackId = randomUUID();
    const jobId = randomUUID();

    try {
      // Start two independent API processes.
      const instanceA = await startApiProcess();

      instances.push(instanceA);

      const instanceB = await startApiProcess();

      instances.push(instanceB);

      expect(instanceA.child.pid).toBeDefined();
      expect(instanceB.child.pid).toBeDefined();

      expect(instanceA.child.pid).not.toBe(instanceB.child.pid);
      expect(instanceA.apiUrl).not.toBe(instanceB.apiUrl);

      console.log(
        '[A23.1] Independent API instances established ' +
          JSON.stringify({
            instanceA: {
              pid: instanceA.child.pid,
              url: instanceA.apiUrl,
            },
            instanceB: {
              pid: instanceB.child.pid,
              url: instanceB.apiUrl,
            },
          }),
      );

      // Connect an editor to instance A.
      const streamA = await connectStream(
        instanceA.apiUrl + path,
        fixture.editorCookie,
      );

      connections.push(streamA);

      // Connect a viewer to instance B.
      const streamB = await connectStream(
        instanceB.apiUrl + path,
        fixture.viewerCookie,
      );

      connections.push(streamB);

      // Both instances must independently establish subscriptions.
      for (const stream of connections) {
        expect(await stream.nextFrame()).toEqual({
          event: 'processing.reconcile',
          data: {
            schemaVersion: 1,
          },
        });
      }

      console.log('[A23.1] Both authenticated streams established');

      // Create a real feedback record in the isolated workspace.
      await fixture.database.query(
        `INSERT INTO feedback (
         id,
         workspace_id,
         content
       )
       VALUES ($1, $2, $3)`,
        [
          feedbackId,
          fixture.workspaceId,
          `A23.1 multi-instance feedback ${feedbackId}`,
        ],
      );

      // Commit a real processing job.
      // The existing PostgreSQL trigger publishes the notification.
      await fixture.database.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO feedback_processing_jobs (
           id,
           workspace_id,
           feedback_id,
           content_revision,
           processor_version
         )
         VALUES ($1, $2, $3, 1, $4)`,
          [jobId, fixture.workspaceId, feedbackId, 'feedback-normalization-v1'],
        );
      });

      const committedAt = performance.now();

      console.log('[A23.1] Processing job committed');

      // Read the independently delivered notifications.
      const [frameA, frameB] = await Promise.all([
        streamA.nextFrame(),
        streamB.nextFrame(),
      ]);

      const deliveryObservationMs = performance.now() - committedAt;

      const expectedFrame = {
        event: 'processing.changed',
        data: {
          schemaVersion: 1,
          feedbackId,
        },
      };

      expect(frameA).toEqual(expectedFrame);
      expect(frameB).toEqual(expectedFrame);

      console.log('[A23.1] Both instances delivered the notification');

      // Both APIs must expose the same authoritative processing state.
      const statusPath =
        `/workspaces/${fixture.workspaceId}` +
        `/feedback/${feedbackId}/processing`;

      const [responseA, responseB] = await Promise.all([
        fetch(instanceA.apiUrl + statusPath, {
          headers: {
            Cookie: fixture.editorCookie,
          },
          signal: AbortSignal.timeout(5000),
        }),
        fetch(instanceB.apiUrl + statusPath, {
          headers: {
            Cookie: fixture.viewerCookie,
          },
          signal: AbortSignal.timeout(5000),
        }),
      ]);

      expect(responseA.status).toBe(200);
      expect(responseB.status).toBe(200);

      const expectedStatus = {
        feedbackId,
        contentRevision: 1,
        status: 'pending',
      };

      expect(await responseA.json()).toMatchObject(expectedStatus);

      expect(await responseB.json()).toMatchObject(expectedStatus);

      console.log(
        '[PASS A23.1] Multi-instance notification delivery verified ' +
          JSON.stringify({
            feedbackId,
            jobId,
            independentProcesses: true,
            authenticatedStreams: connections.length,
            notificationsReceived: 2,
            authoritativeStatus: 'pending',
            deliveryObservationMs: Math.round(deliveryObservationMs),
          }),
      );
    } finally {
      for (const connection of connections) {
        connection.close();
      }

      await Promise.all(instances.map((instance) => instance.stop()));
    }
  }, 75000);

  it('A23.2 — preserves notification delivery during an API instance restart', async () => {
    const instances: Awaited<ReturnType<typeof startApiProcess>>[] = [];

    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    async function createProcessingJob() {
      const feedbackId = randomUUID();
      const jobId = randomUUID();

      await fixture.database.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO feedback (
           id,
           workspace_id,
           content
         )
         VALUES ($1, $2, $3)`,
          [
            feedbackId,
            fixture.workspaceId,
            `A23.2 restart verification ${feedbackId}`,
          ],
        );

        await manager.query(
          `INSERT INTO feedback_processing_jobs (
           id,
           workspace_id,
           feedback_id,
           content_revision,
           processor_version
         )
         VALUES ($1, $2, $3, 1, $4)`,
          [jobId, fixture.workspaceId, feedbackId, 'feedback-normalization-v1'],
        );
      });

      return feedbackId;
    }

    async function expectNotification(
      stream: Awaited<ReturnType<typeof connectStream>>,
      feedbackId: string,
    ) {
      expect(await stream.nextFrame()).toEqual({
        event: 'processing.changed',
        data: {
          schemaVersion: 1,
          feedbackId,
        },
      });
    }

    async function expectReconciliation(
      stream: Awaited<ReturnType<typeof connectStream>>,
    ) {
      expect(await stream.nextFrame()).toEqual({
        event: 'processing.reconcile',
        data: {
          schemaVersion: 1,
        },
      });
    }

    try {
      // Phase 1 — establish two healthy API instances.
      const instanceA = await startApiProcess();

      instances.push(instanceA);

      const instanceB = await startApiProcess();

      instances.push(instanceB);

      expect(instanceA.child.pid).toBeDefined();
      expect(instanceB.child.pid).toBeDefined();

      expect(instanceA.child.pid).not.toBe(instanceB.child.pid);

      const survivingPid = instanceB.child.pid;

      console.log(
        '[A23.2] Two API instances established ' +
          JSON.stringify({
            instanceA: instanceA.child.pid,
            instanceB: instanceB.child.pid,
          }),
      );

      const streamA = await connectStream(
        instanceA.apiUrl + path,
        fixture.editorCookie,
      );

      connections.push(streamA);

      const streamB = await connectStream(
        instanceB.apiUrl + path,
        fixture.viewerCookie,
      );

      connections.push(streamB);

      await Promise.all([
        expectReconciliation(streamA),
        expectReconciliation(streamB),
      ]);

      // Phase 2 — establish a positive delivery baseline.
      const beforeRestart = await createProcessingJob();

      await Promise.all([
        expectNotification(streamA, beforeRestart),
        expectNotification(streamB, beforeRestart),
      ]);

      console.log('[A23.2] Both instances received the initial notification');

      // Phase 3 — terminate instance A.
      const shutdownStartedAt = performance.now();

      const [closedFrame] = await Promise.all([
        streamA.nextFrame(),
        instanceA.stop(),
      ]);

      expect(closedFrame).toBeNull();

      const terminated = await instanceA.exited;

      expect(
        (terminated.code === 0 && terminated.signal === null) ||
          (terminated.code === null && terminated.signal === 'SIGTERM'),
      ).toBe(true);

      const shutdownDurationMs = performance.now() - shutdownStartedAt;

      console.log(
        '[A23.2] Instance A terminated gracefully ' +
          JSON.stringify({
            shutdownDurationMs: Math.round(shutdownDurationMs),
            exitCode: terminated.code,
            exitSignal: terminated.signal,
          }),
      );

      // Phase 4 — instance B must continue independently.
      expect(instanceB.child.pid).toBe(survivingPid);
      expect(instanceB.child.exitCode).toBeNull();
      expect(instanceB.child.signalCode).toBeNull();

      const duringRestart = await createProcessingJob();

      await expectNotification(streamB, duringRestart);

      console.log(
        '[A23.2] Surviving instance delivered notification during outage',
      );

      // Phase 5 — establish a replacement API process.
      const restartStartedAt = performance.now();

      const replacement = await startApiProcess();

      instances.push(replacement);

      expect(replacement.child.pid).toBeDefined();

      expect(replacement.child.pid).not.toBe(instanceA.child.pid);

      expect(replacement.child.pid).not.toBe(instanceB.child.pid);

      const replacementStream = await connectStream(
        replacement.apiUrl + path,
        fixture.editorCookie,
      );

      connections.push(replacementStream);

      await expectReconciliation(replacementStream);

      const replacementReadyMs = performance.now() - restartStartedAt;

      console.log(
        '[A23.2] Replacement instance ready ' +
          JSON.stringify({
            pid: replacement.child.pid,
            replacementReadyMs: Math.round(replacementReadyMs),
          }),
      );

      // Phase 6 — both instances must receive new notifications.
      const afterRestart = await createProcessingJob();

      await Promise.all([
        expectNotification(replacementStream, afterRestart),
        expectNotification(streamB, afterRestart),
      ]);

      // The surviving API process must still be the original process.
      expect(instanceB.child.pid).toBe(survivingPid);
      expect(instanceB.child.exitCode).toBeNull();
      expect(instanceB.child.signalCode).toBeNull();

      console.log(
        '[PASS A23.2] API restart and uninterrupted delivery verified ' +
          JSON.stringify({
            originalPid: instanceA.child.pid,
            survivingPid,
            replacementPid: replacement.child.pid,
            shutdownDurationMs: Math.round(shutdownDurationMs),
            replacementReadyMs: Math.round(replacementReadyMs),
            survivingStreamNotifications: 3,
            notificationsBeforeRestart: 2,
            notificationsDuringRestart: 1,
            notificationsAfterRestart: 2,
            replacementReconciled: true,
            survivingStreamPreserved: true,
          }),
      );
    } finally {
      for (const connection of connections) {
        connection.close();
      }

      await Promise.all(instances.map((instance) => instance.stop()));
    }
  }, 90000);

  it('A23.3 — recovers missed processing state through another API instance', async () => {
    const instances: Awaited<ReturnType<typeof startApiProcess>>[] = [];

    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    async function createProcessingJob() {
      const feedbackId = randomUUID();
      const jobId = randomUUID();

      await fixture.database.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO feedback (
           id,
           workspace_id,
           content
         )
         VALUES ($1, $2, $3)`,
          [feedbackId, fixture.workspaceId, 'Cross instance test'],
        );

        await manager.query(
          `INSERT INTO feedback_processing_jobs (
           id,
           workspace_id,
           feedback_id,
           content_revision,
           processor_version
         )
         VALUES ($1, $2, $3, 1, $4)`,
          [jobId, fixture.workspaceId, feedbackId, 'feedback-normalization-v1'],
        );
      });

      return { feedbackId, jobId };
    }

    async function expectNotification(
      stream: Awaited<ReturnType<typeof connectStream>>,
      feedbackId: string,
    ) {
      expect(await stream.nextFrame()).toEqual({
        event: 'processing.changed',
        data: {
          schemaVersion: 1,
          feedbackId,
        },
      });
    }

    async function expectReconciliation(
      stream: Awaited<ReturnType<typeof connectStream>>,
    ) {
      expect(await stream.nextFrame()).toEqual({
        event: 'processing.reconcile',
        data: {
          schemaVersion: 1,
        },
      });
    }

    async function readProcessingStatus(
      apiUrl: string,
      feedbackId: string,
      cookie: string,
    ) {
      const statusPath =
        `/workspaces/${fixture.workspaceId}` +
        `/feedback/${feedbackId}/processing`;

      const response = await fetch(apiUrl + statusPath, {
        headers: {
          Cookie: cookie,
        },
        signal: AbortSignal.timeout(5000),
      });

      expect(response.status).toBe(200);

      return response.json() as Promise<unknown>;
    }

    try {
      // Phase 1 — establish independent API instances.
      const instanceA = await startApiProcess();

      instances.push(instanceA);

      const instanceB = await startApiProcess();

      instances.push(instanceB);

      expect(instanceA.child.pid).toBeDefined();
      expect(instanceB.child.pid).toBeDefined();

      expect(instanceA.child.pid).not.toBe(instanceB.child.pid);

      const survivingPid = instanceB.child.pid;

      console.log(
        '[A23.3] Independent API instances established ' +
          JSON.stringify({
            originalPid: instanceA.child.pid,
            survivingPid,
          }),
      );

      // Phase 2 — connect the editor and viewer separately.
      const editorStream = await connectStream(
        instanceA.apiUrl + path,
        fixture.editorCookie,
      );

      connections.push(editorStream);

      const viewerStream = await connectStream(
        instanceB.apiUrl + path,
        fixture.viewerCookie,
      );

      connections.push(viewerStream);

      await Promise.all([
        expectReconciliation(editorStream),
        expectReconciliation(viewerStream),
      ]);

      // Establish the original pending processing state.
      const { feedbackId, jobId } = await createProcessingJob();

      await Promise.all([
        expectNotification(editorStream, feedbackId),
        expectNotification(viewerStream, feedbackId),
      ]);

      const originalStatus = await readProcessingStatus(
        instanceA.apiUrl,
        feedbackId,
        fixture.editorCookie,
      );

      expect(originalStatus).toMatchObject({
        feedbackId,
        contentRevision: 1,
        status: 'pending',
      });

      console.log('[A23.3] Original editor observed pending status');

      // Phase 3 — disconnect the editor by terminating instance A.
      const [closedFrame] = await Promise.all([
        editorStream.nextFrame(),
        instanceA.stop(),
      ]);

      expect(closedFrame).toBeNull();

      const terminated = await instanceA.exited;

      expect(
        (terminated.code === 0 && terminated.signal === null) ||
          (terminated.code === null && terminated.signal === 'SIGTERM'),
      ).toBe(true);

      console.log('[A23.3] Original API terminated and editor disconnected');

      // Phase 4 — complete processing while the editor is disconnected.
      await fixture.database.transaction(async (manager) => {
        const completed = await manager.query(
          `UPDATE feedback_processing_jobs
         SET status = 'completed',
             result = $2::jsonb
         WHERE id = $1
           AND status = 'pending'
         RETURNING id`,
          [
            jobId,
            JSON.stringify({
              processorVersion: 'feedback-normalization-v1',
              wordCount: 3,
              characterCount: 19,
            }),
          ],
        );

        expect(completed[1]).toBe(1);
      });

      // The surviving viewer provides evidence that the completion
      // notification was delivered before the editor reconnected.
      await expectNotification(viewerStream, feedbackId);

      console.log(
        '[A23.3] Completion committed and observed by surviving viewer',
      );

      const completedStatus = {
        feedbackId,
        contentRevision: 1,
        status: 'completed',
        wordCount: 3,
        characterCount: 19,
      };

      const viewerStatus = await readProcessingStatus(
        instanceB.apiUrl,
        feedbackId,
        fixture.viewerCookie,
      );

      expect(viewerStatus).toMatchObject(completedStatus);

      // Phase 5 — reconnect the same editor through instance B.
      const recoveryStartedAt = performance.now();

      const recoveredEditorStream = await connectStream(
        instanceB.apiUrl + path,
        fixture.editorCookie,
      );

      connections.push(recoveredEditorStream);

      await expectReconciliation(recoveredEditorStream);

      // Recover authoritative state after reconciliation.
      const recoveredStatus = await readProcessingStatus(
        instanceB.apiUrl,
        feedbackId,
        fixture.editorCookie,
      );

      expect(recoveredStatus).toMatchObject(completedStatus);

      const recoveryDurationMs = performance.now() - recoveryStartedAt;

      console.log(
        '[A23.3] Missed processing state recovered ' +
          JSON.stringify({
            feedbackId,
            recoveryDurationMs: Math.round(recoveryDurationMs),
          }),
      );

      // Phase 6 — prove that both connections remain operational.
      const subsequentJob = await createProcessingJob();

      await Promise.all([
        expectNotification(recoveredEditorStream, subsequentJob.feedbackId),
        expectNotification(viewerStream, subsequentJob.feedbackId),
      ]);

      expect(instanceB.child.pid).toBe(survivingPid);
      expect(instanceB.child.exitCode).toBeNull();
      expect(instanceB.child.signalCode).toBeNull();

      console.log(
        '[PASS A23.3] Cross-instance reconciliation verified ' +
          JSON.stringify({
            feedbackId,
            originalPid: instanceA.child.pid,
            survivingPid,
            originalStatus: 'pending',
            recoveredStatus: 'completed',
            recoveryDurationMs: Math.round(recoveryDurationMs),
            sameEditorSession: true,
            missedCompletionRecovered: true,
            subsequentDeliveryVerified: true,
            survivingStreamPreserved: true,
          }),
      );
    } finally {
      for (const connection of connections) {
        connection.close();
      }

      await Promise.all(instances.map((instance) => instance.stop()));
    }
  }, 90000);

  it('gracefully closes active SSE streams when the API receives SIGTERM', async () => {
    const instance = await startApiProcess();

    const { apiUrl, child, exited } = instance;

    const connections: Awaited<ReturnType<typeof connectStream>>[] = [];

    try {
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
            reject(
              new Error(
                `API shutdown exceeded 10 seconds:\n${instance.getOutput()}`,
              ),
            );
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

      await instance.stop();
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
