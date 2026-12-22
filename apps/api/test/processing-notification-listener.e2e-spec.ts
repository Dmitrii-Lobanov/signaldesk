import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { ProcessingNotificationListenerService } from '../src/processing/processing-notification-listener.service.js';
import {
  PROCESSING_NOTIFICATION_CHANNEL,
  type ProcessingNotification,
} from '../src/processing/processing-notification.js';

class TestProcessingListener extends ProcessingNotificationListenerService {
  readonly clients: Client[] = [];

  failNextConnection = false;

  protected override createClient(): Client {
    if (this.failNextConnection) {
      this.failNextConnection = false;

      throw new Error('Simulated listener connection failure');
    }

    const client = super.createClient();

    this.clients.push(client);

    return client;
  }
}

async function waitFor(
  description: string,
  condition: () => boolean,
  timeout = 6000,
) {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }

    await sleep(20);
  }

  throw new Error(`Timed out waiting for ${description}`);
}

describe('Processing notification listener (e2e)', () => {
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl || new URL(databaseUrl).pathname !== '/signaldesk_test') {
    throw new Error('Listener tests require the signaldesk_test database');
  }

  let listener: TestProcessingListener;
  let writer: Client;

  let workspaceId: string;
  let received: ProcessingNotification[];
  let reconciliations: number;

  function notification(): ProcessingNotification {
    return {
      schemaVersion: 1,
      workspaceId,
      feedbackId: randomUUID(),
    };
  }

  async function publish(payload: string) {
    await writer.query('SELECT pg_notify($1, $2)', [
      PROCESSING_NOTIFICATION_CHANNEL,
      payload,
    ]);
  }

  async function start() {
    listener.onModuleInit();

    await waitFor(
      'listener startup',
      () => listener.getHealth().state === 'listening',
    );
  }

  beforeEach(async () => {
    workspaceId = randomUUID();
    received = [];
    reconciliations = 0;

    writer = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
    });

    await writer.connect();

    listener = new TestProcessingListener(
      new ConfigService({
        DATABASE_URL: databaseUrl,
      }),
    );

    listener.notifications$.subscribe((message) => {
      if (message.workspaceId === workspaceId) {
        received.push(message);
      }
    });

    listener.reconciliation$.subscribe(() => {
      reconciliations += 1;
    });
  });

  afterEach(async () => {
    try {
      await listener.onModuleDestroy();
    } finally {
      await writer.end();
    }
  });

  it('connects once and receives valid notifications', async () => {
    await start();

    listener.onModuleInit();

    const message = notification();

    await publish(JSON.stringify(message));

    await waitFor('valid notification', () => received.length === 1);

    expect(received).toEqual([message]);

    expect(listener.clients).toHaveLength(1);
    expect(reconciliations).toBe(1);

    expect(listener.getHealth()).toMatchObject({
      state: 'listening',
      successfulConnections: 1,
    });
  });

  it('rejects invalid notifications and continues receiving valid events', async () => {
    await start();

    const before = listener.getHealth().rejectedNotifications;

    await publish('{"broken":');

    await publish(
      JSON.stringify({
        ...notification(),
        schemaVersion: 999,
      }),
    );

    await publish(
      JSON.stringify({
        ...notification(),
        content: 'Unexpected private content',
      }),
    );

    const healthy = notification();

    await publish(JSON.stringify(healthy));

    await waitFor(
      'healthy notification after invalid deliveries',
      () => received.length === 1,
    );

    expect(received).toEqual([healthy]);

    expect(listener.getHealth().rejectedNotifications).toBeGreaterThanOrEqual(
      before + 3,
    );

    expect(listener.getHealth().state).toBe('listening');
  });

  it('reconnects, restores LISTEN and requests reconciliation', async () => {
    await start();

    const first = notification();

    await publish(JSON.stringify(first));

    await waitFor('first notification', () => received.length === 1);

    await listener.clients[0].end();

    await waitFor(
      'listener backoff',
      () => listener.getHealth().state === 'backoff',
    );

    const missed = notification();

    await publish(JSON.stringify(missed));

    await waitFor(
      'listener reconnection',
      () =>
        listener.getHealth().state === 'listening' &&
        listener.getHealth().successfulConnections === 2,
    );

    expect(reconciliations).toBe(2);

    const second = notification();

    await publish(JSON.stringify(second));

    await waitFor(
      'notification after reconnection',
      () => received.length === 2,
    );

    expect(received).toEqual([first, second]);

    expect(listener.clients).toHaveLength(2);
  }, 10000);

  it('recovers from an initial connection failure', async () => {
    listener.failNextConnection = true;

    listener.onModuleInit();

    await waitFor(
      'initial connection backoff',
      () => listener.getHealth().state === 'backoff',
    );

    await waitFor(
      'successful listener startup after failure',
      () => listener.getHealth().state === 'listening',
    );

    const message = notification();

    await publish(JSON.stringify(message));

    await waitFor(
      'notification after startup recovery',
      () => received.length === 1,
    );

    expect(received).toEqual([message]);

    expect(reconciliations).toBe(1);
  }, 10000);

  it('closes the connection and completes observable streams', async () => {
    await start();

    let notificationsCompleted = false;
    let reconciliationCompleted = false;
    let stateCompleted = false;

    listener.notifications$.subscribe({
      complete: () => {
        notificationsCompleted = true;
      },
    });

    listener.reconciliation$.subscribe({
      complete: () => {
        reconciliationCompleted = true;
      },
    });

    listener.state$.subscribe({
      complete: () => {
        stateCompleted = true;
      },
    });

    await listener.onModuleDestroy();

    expect(listener.getHealth().state).toBe('stopped');

    expect(notificationsCompleted).toBe(true);
    expect(reconciliationCompleted).toBe(true);
    expect(stateCompleted).toBe(true);

    await expect(listener.clients[0].query('SELECT 1')).rejects.toThrow();
  });

  it('cancels reconnect backoff during shutdown', async () => {
    await start();

    await listener.clients[0].end();

    await waitFor(
      'reconnect backoff',
      () => listener.getHealth().state === 'backoff',
    );

    await listener.onModuleDestroy();

    await sleep(1200);

    expect(listener.getHealth().state).toBe('stopped');

    expect(listener.clients).toHaveLength(1);
    expect(reconciliations).toBe(1);
  });
});
