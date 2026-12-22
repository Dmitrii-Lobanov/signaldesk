import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, type Notification } from 'pg';
import { BehaviorSubject, Subject } from 'rxjs';
import {
  parseProcessingNotification,
  PROCESSING_NOTIFICATION_CHANNEL,
  type ProcessingNotification,
} from './processing-notification.js';

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const STABLE_CONNECTION_MS = 30000;
const HEALTH_PROBE_MS = 30000;

export type ProcessingListenerState =
  'connecting' | 'listening' | 'backoff' | 'stopped';

@Injectable()
export class ProcessingNotificationListenerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(
    ProcessingNotificationListenerService.name,
  );

  private readonly notifications = new Subject<ProcessingNotification>();

  private readonly reconciliation = new Subject<void>();

  private readonly state = new BehaviorSubject<ProcessingListenerState>(
    'stopped',
  );

  readonly notifications$ = this.notifications.asObservable();

  readonly reconciliation$ = this.reconciliation.asObservable();

  readonly state$ = this.state.asObservable();

  private readonly shutdown = new AbortController();

  private readonly databaseUrl: string;

  private session: AbortController | undefined;

  private task: Promise<void> | undefined;

  private successfulConnections = 0;

  private rejectedNotifications = 0;

  constructor(config: ConfigService) {
    this.databaseUrl = config.getOrThrow<string>('DATABASE_URL');
  }

  onModuleInit(): void {
    if (this.task || this.shutdown.signal.aborted) {
      return;
    }

    this.task = this.run();
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    this.session?.abort();

    await this.task;

    this.state.next('stopped');

    this.notifications.complete();
    this.reconciliation.complete();
    this.state.complete();
  }

  getHealth() {
    return {
      state: this.state.value,
      successfulConnections: this.successfulConnections,
      rejectedNotifications: this.rejectedNotifications,
    };
  }

  protected createClient(): Client {
    return new Client({
      connectionString: this.databaseUrl,
      application_name: 'signaldesk-processing-listener',
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      query_timeout: 10000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });
  }

  private receive(message: Notification): void {
    if (message.channel !== PROCESSING_NOTIFICATION_CHANNEL) {
      return;
    }

    const notification = parseProcessingNotification(message.payload);

    if (!notification) {
      this.rejectedNotifications += 1;

      if (
        this.rejectedNotifications === 1 ||
        this.rejectedNotifications % 100 === 0
      ) {
        this.logger.warn(
          `Rejected processing notifications: ${this.rejectedNotifications}`,
        );
      }

      return;
    }

    this.notifications.next(notification);
  }

  private reconnectDelay(failures: number): number {
    const ceiling = Math.min(
      MAX_BACKOFF_MS,
      INITIAL_BACKOFF_MS * 2 ** Math.min(failures - 1, 10),
    );

    return Math.floor(ceiling * (0.8 + Math.random() * 0.2));
  }

  private async pause(
    milliseconds: number,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await sleep(milliseconds, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }

  private async run(): Promise<void> {
    let failures = 0;

    while (!this.shutdown.signal.aborted) {
      this.state.next('connecting');

      const session = new AbortController();

      this.session = session;

      let client: Client | undefined;
      let connectedAt: number | undefined;

      const disconnect = () => {
        session.abort();
      };

      const receive = (message: Notification) => {
        if (!session.signal.aborted && !this.shutdown.signal.aborted) {
          this.receive(message);
        }
      };

      try {
        client = this.createClient();

        client.on('error', disconnect);
        client.on('end', disconnect);
        client.on('notification', receive);

        await client.connect();

        if (!session.signal.aborted && !this.shutdown.signal.aborted) {
          await client.query(`LISTEN ${PROCESSING_NOTIFICATION_CHANNEL}`);
        }

        if (!session.signal.aborted && !this.shutdown.signal.aborted) {
          connectedAt = Date.now();

          this.successfulConnections += 1;

          this.state.next('listening');

          this.logger.log('Processing notification listener connected.');

          // Reconcile changes missed before LISTEN became active.
          this.reconciliation.next();

          while (!session.signal.aborted && !this.shutdown.signal.aborted) {
            await this.pause(HEALTH_PROBE_MS, session.signal);

            if (session.signal.aborted || this.shutdown.signal.aborted) {
              break;
            }

            await client.query('SELECT 1');
          }
        }
      } catch {
        if (!this.shutdown.signal.aborted) {
          this.logger.warn('Processing notification connection interrupted.');
        }
      } finally {
        session.abort();

        if (!this.shutdown.signal.aborted) {
          this.state.next('backoff');
        }

        if (client) {
          client.off('notification', receive);

          await client.end().catch(() => {
            this.logger.warn(
              'Processing notification connection cleanup failed.',
            );
          });

          client.off('error', disconnect);
          client.off('end', disconnect);
        }

        this.session = undefined;
      }

      if (this.shutdown.signal.aborted) {
        break;
      }

      if (
        connectedAt !== undefined &&
        Date.now() - connectedAt >= STABLE_CONNECTION_MS
      ) {
        failures = 0;
      }

      failures += 1;

      const delay = this.reconnectDelay(failures);

      this.logger.warn(
        `Processing notification listener reconnecting in ${delay} ms.`,
      );

      await this.pause(delay, this.shutdown.signal);
    }
  }
}
