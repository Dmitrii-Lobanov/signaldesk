import { betterAuth } from 'better-auth';
import pg from 'pg';

const databaseUrl =
  'postgresql://signaldesk:processing-test-only-password@127.0.0.1:5548/signaldesk_processing_test';

const workspaceId = '11111111-1111-4111-8111-111111111111';

const email = 'reliability-editor@example.invalid';

const password = 'Reliability-test-only-123!';

const pool = new pg.Pool({
  connectionString: databaseUrl,
});

try {
  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, 'Reliability verification workspace')
     ON CONFLICT (id) DO NOTHING`,
    [workspaceId],
  );

  const auth = betterAuth({
    database: pool,
    secret: 'processing-local-test-secret-at-least-32-characters',
    baseURL: 'http://localhost:3200',
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
    },
  });

  const existing = await pool.query('SELECT id FROM "user" WHERE email = $1', [
    email,
  ]);

  if (existing.rowCount === 0) {
    await auth.api.signUpEmail({
      body: {
        name: 'Reliability editor',
        email,
        password,
      },
    });
  }

  const user = await pool.query('SELECT id FROM "user" WHERE email = $1', [
    email,
  ]);

  if (user.rowCount !== 1) {
    throw new Error('Could not create reliability editor');
  }

  await pool.query(
    `INSERT INTO workspace_memberships (
       workspace_id,
       user_id,
       role
     )
     VALUES ($1, $2, 'editor')
     ON CONFLICT DO NOTHING`,
    [workspaceId, user.rows[0].id],
  );

  console.log('[seed] Reliability editor is ready.');
} finally {
  await pool.end();
}
