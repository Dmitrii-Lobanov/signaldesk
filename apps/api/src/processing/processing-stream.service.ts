import {
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Response } from 'express';
import { Subscription } from 'rxjs';
import {
  ProcessingStreamAccessService,
  type ProcessingStreamIdentity,
} from './processing-stream-access.service.js';
import { ProcessingNotificationListenerService } from './processing-notification-listener.service.js';

const HEARTBEAT_MS = 15000;
const MAX_STREAMS = 500;
const MAX_STREAMS_PER_USER = 5;
const MAX_PENDING_FEEDBACK = 100;

@Injectable()
export class ProcessingStreamService implements OnModuleDestroy {
  private readonly connections = new Set<() => void>();

  private readonly userConnections = new Map<string, number>();

  private stopping = false;

  constructor(
    private readonly listener: ProcessingNotificationListenerService,
    private readonly access: ProcessingStreamAccessService,
  ) {}

  getConnectionCount(): number {
    return this.connections.size;
  }

  async open(
    identity: ProcessingStreamIdentity,
    response: Response,
  ): Promise<void> {
    if (this.stopping) {
      throw new ServiceUnavailableException();
    }

    let authorized: boolean;

    try {
      authorized = await this.access.isAuthorized(identity);
    } catch {
      throw new ServiceUnavailableException('Stream authorization unavailable');
    }

    if (!authorized) {
      throw new ForbiddenException('Workspace access denied');
    }

    if (response.destroyed || response.writableEnded) {
      return;
    }

    if (this.stopping) {
      throw new ServiceUnavailableException();
    }

    const current = this.userConnections.get(identity.userId) ?? 0;

    if (
      current >= MAX_STREAMS_PER_USER ||
      this.connections.size >= MAX_STREAMS
    ) {
      response.setHeader('Retry-After', '15');

      throw new HttpException(
        'Processing stream connection limit reached',
        429,
      );
    }

    const subscriptions = new Subscription();

    const pending = new Set<string>();

    let heartbeat: ReturnType<typeof setInterval> | undefined;

    let closed = false;
    let sending = false;
    let reconcile = true;
    let heartbeatPending = false;

    const close = () => {
      if (closed) return;

      closed = true;

      clearInterval(heartbeat);

      subscriptions.unsubscribe();

      pending.clear();

      response.off('close', close);
      response.off('error', close);

      this.connections.delete(close);

      const remaining = (this.userConnections.get(identity.userId) ?? 1) - 1;

      if (remaining > 0) {
        this.userConnections.set(identity.userId, remaining);
      } else {
        this.userConnections.delete(identity.userId);
      }

      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    };

    const write = (frame: string): boolean => {
      if (closed || response.destroyed || response.writableEnded) {
        close();
        return false;
      }

      if (!response.write(frame)) {
        // Disconnect slow consumers instead of accumulating
        // an unbounded response buffer.
        response.destroy();
        close();
        return false;
      }

      return true;
    };

    const flush = async (): Promise<void> => {
      if (closed || sending) return;

      sending = true;

      try {
        while (!closed && (reconcile || pending.size > 0 || heartbeatPending)) {
          const allowed = await this.access.isAuthorized(identity);

          if (!allowed || closed) {
            close();
            return;
          }

          if (reconcile) {
            reconcile = false;
            pending.clear();
            heartbeatPending = false;

            if (
              !write(
                'event: processing.reconcile\n' +
                  'data: {"schemaVersion":1}\n\n',
              )
            ) {
              return;
            }

            continue;
          }

          const feedbackId = pending.values().next().value;

          if (feedbackId !== undefined) {
            pending.delete(feedbackId);

            const payload = JSON.stringify({
              schemaVersion: 1,
              feedbackId,
            });

            if (
              !write(`event: processing.changed\n` + `data: ${payload}\n\n`)
            ) {
              return;
            }

            continue;
          }

          heartbeatPending = false;

          if (!write(': heartbeat\n\n')) {
            return;
          }
        }
      } catch {
        close();
      } finally {
        sending = false;
      }
    };

    this.connections.add(close);

    this.userConnections.set(identity.userId, current + 1);

    response.once('close', close);
    response.once('error', close);

    try {
      response.status(200);

      response.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });

      response.flushHeaders();

      subscriptions.add(
        this.listener.notifications$.subscribe({
          next: (notification) => {
            if (closed || notification.workspaceId !== identity.workspaceId) {
              return;
            }

            if (!reconcile) {
              pending.add(notification.feedbackId);

              if (pending.size > MAX_PENDING_FEEDBACK) {
                pending.clear();
                reconcile = true;
              }
            }

            void flush();
          },
          complete: close,
          error: close,
        }),
      );

      subscriptions.add(
        this.listener.reconciliation$.subscribe({
          next: () => {
            if (closed) return;

            reconcile = true;

            void flush();
          },
          complete: close,
          error: close,
        }),
      );

      if (closed) return;

      heartbeat = setInterval(() => {
        heartbeatPending = true;

        void flush();
      }, HEARTBEAT_MS);

      void flush();
    } catch {
      close();
    }
  }

  onModuleDestroy(): void {
    this.stopping = true;

    for (const close of [...this.connections]) {
      close();
    }
  }
}
