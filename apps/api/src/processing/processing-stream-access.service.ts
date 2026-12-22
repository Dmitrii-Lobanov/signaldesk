import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';

export type ProcessingStreamIdentity = {
  userId: string;
  sessionId: string;
  workspaceId: string;
};

@Injectable()
export class ProcessingStreamAccessService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.getOrThrow<string>('DATABASE_URL'),
      application_name: 'signaldesk-stream-authorization',
      max: 5,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      query_timeout: 5000,
      idleTimeoutMillis: 10000,
    });

    this.pool.on('error', () => {
      // Individual authorization requests fail closed.
    });
  }

  async isAuthorized(identity: ProcessingStreamIdentity): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1
       FROM "session" s
       JOIN workspace_memberships m
         ON m.user_id = s."userId"
       WHERE s.id = $1
         AND s."userId" = $2
         AND s."expiresAt" > clock_timestamp()
         AND m.workspace_id = $3
         AND m.role IN ('editor', 'viewer')
       LIMIT 1`,
      [identity.sessionId, identity.userId, identity.workspaceId],
    );

    return result.rowCount === 1;
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
