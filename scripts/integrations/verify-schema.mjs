import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

import { WebhookIntegrations1792600000000 } from "../../apps/api/dist/migrations/1792600000000-WebhookIntegrations.js";

const { Client } = pg;

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const database = new URL(databaseUrl);

if (
  !["postgres:", "postgresql:"].includes(database.protocol) ||
  database.hostname !== "127.0.0.1" ||
  database.port !== "5548" ||
  database.pathname !== "/signaldesk_processing_test" ||
  database.search ||
  database.hash
) {
  throw new Error("Verification requires the isolated test database");
}

const client = new Client({
  connectionString: databaseUrl,
});

const workspaceA = randomUUID();
const workspaceB = randomUUID();

const integrationA = randomUUID();
const integrationB = randomUUID();

const feedbackA = randomUUID();
const feedbackB = randomUUID();
const feedbackC = randomUUID();

const actor = `schema-test-${randomUUID()}`;

let passed = 0;

function pass(description) {
  passed++;
  console.log(`PASS ${description}`);
}

async function expectConstraint(description, constraint, operation) {
  await client.query("SAVEPOINT constraint_check");

  try {
    await operation();

    assert.fail(`Expected constraint violation: ${constraint}`);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT constraint_check");

    assert.equal(error.constraint, constraint);

    pass(description);
  } finally {
    await client.query("RELEASE SAVEPOINT constraint_check");
  }
}

async function createCredential(workspaceId, integrationId) {
  return client.query(
    `INSERT INTO integration_credentials (
       workspace_id,
       integration_id,
       secret_ciphertext,
       secret_iv,
       secret_auth_tag,
       encryption_key_version,
       created_by
     )
     VALUES ($1, $2, $3, $4, $5, 1, $6)
     RETURNING id`,
    [
      workspaceId,
      integrationId,
      Buffer.alloc(32, 1),
      Buffer.alloc(12, 2),
      Buffer.alloc(16, 3),
      actor,
    ],
  );
}

async function createDelivery(workspaceId, integrationId, feedbackId, eventId) {
  return client.query(
    `INSERT INTO webhook_deliveries (
       workspace_id,
       integration_id,
       source_event_id,
       event_type,
       feedback_id,
       payload_sha256,
       occurred_at
     )
     VALUES ($1, $2, $3, 'feedback.created', $4, $5, now())
     RETURNING id`,
    [workspaceId, integrationId, eventId, feedbackId, Buffer.alloc(32, 4)],
  );
}

async function verifyConstraints() {
  await client.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, $2), ($3, $4)`,
    [
      workspaceA,
      `Integration A ${workspaceA}`,
      workspaceB,
      `Integration B ${workspaceB}`,
    ],
  );

  await client.query(
    `INSERT INTO integrations (
       id,
       workspace_id,
       name,
       created_by
     )
     VALUES
       ($1, $2, 'Support system A', $5),
       ($3, $4, 'Support system B', $5)`,
    [integrationA, workspaceA, integrationB, workspaceB, actor],
  );

  pass("Workspace-scoped integrations created");

  await client.query(
    `INSERT INTO feedback (id, workspace_id, content)
     VALUES
       ($1, $2, 'Synthetic feedback A'),
       ($3, $4, 'Synthetic feedback B'),
       ($5, $2, 'Synthetic feedback C')`,
    [feedbackA, workspaceA, feedbackB, workspaceB, feedbackC],
  );

  const manual = await client.query(
    `SELECT source FROM feedback WHERE id = $1`,
    [feedbackA],
  );

  assert.equal(manual.rows[0].source, "manual");

  pass("Existing manual feedback default preserved");

  const credential = await createCredential(workspaceA, integrationA);

  assert.equal(credential.rowCount, 1);

  pass("Active credential created");

  await expectConstraint(
    "Second active credential rejected",
    "uq_integration_credentials_active",
    () => createCredential(workspaceA, integrationA),
  );

  await expectConstraint(
    "Cross-workspace credential rejected",
    "fk_integration_credentials_integration",
    () => createCredential(workspaceA, integrationB),
  );

  await client.query(
    `UPDATE integration_credentials
     SET revoked_at = now(),
         revoked_by = $2
     WHERE id = $1`,
    [credential.rows[0].id, actor],
  );

  await createCredential(workspaceA, integrationA);

  const active = await client.query(
    `SELECT count(*)::int AS count
     FROM integration_credentials
     WHERE integration_id = $1
       AND revoked_at IS NULL`,
    [integrationA],
  );

  assert.equal(active.rows[0].count, 1);

  pass("Credential rotation preserves one active credential");

  await createDelivery(workspaceA, integrationA, feedbackA, "event-001");

  pass("Webhook delivery accepted");

  await expectConstraint(
    "Duplicate source event rejected",
    "uq_webhook_deliveries_event",
    () => createDelivery(workspaceA, integrationA, feedbackC, "event-001"),
  );

  await expectConstraint(
    "Duplicate feedback attribution rejected",
    "uq_webhook_deliveries_feedback",
    () => createDelivery(workspaceA, integrationA, feedbackA, "event-002"),
  );

  await expectConstraint(
    "Cross-workspace feedback rejected",
    "fk_webhook_deliveries_feedback",
    () => createDelivery(workspaceA, integrationA, feedbackB, "event-003"),
  );

  await expectConstraint(
    "Cross-workspace delivery integration rejected",
    "fk_webhook_deliveries_integration",
    () => createDelivery(workspaceA, integrationB, feedbackC, "event-004"),
  );

  await createDelivery(workspaceB, integrationB, feedbackB, "event-001");

  pass("Independent integrations can reuse source event IDs");

  await expectConstraint(
    "Invalid integration lifecycle rejected",
    "chk_integrations_disabled_at",
    () =>
      client.query(
        `UPDATE integrations
         SET status = 'disabled'
         WHERE id = $1`,
        [integrationA],
      ),
  );

  await client.query(
    `UPDATE integrations
     SET status = 'disabled',
         disabled_at = now(),
         updated_at = now()
     WHERE id = $1`,
    [integrationA],
  );

  pass("Integration disabled successfully");

  await expectConstraint(
    "Accepted feedback protected from deletion",
    "fk_webhook_deliveries_feedback",
    () => client.query("DELETE FROM feedback WHERE id = $1", [feedbackA]),
  );

  await expectConstraint(
    "Accepted delivery history protects integration",
    "fk_webhook_deliveries_integration",
    () =>
      client.query("DELETE FROM integrations WHERE id = $1", [integrationA]),
  );
}

async function verifyMigration() {
  const schema = `webhook_test_${randomUUID().replaceAll("-", "")}`;

  await client.query(`CREATE SCHEMA "${schema}"`);

  await client.query(`SET LOCAL search_path TO "${schema}", public`);

  await client.query(`
    CREATE TABLE workspaces (
      id uuid PRIMARY KEY
    )
  `);

  await client.query(`
    CREATE TABLE feedback (
      id uuid PRIMARY KEY,
      workspace_id uuid NOT NULL,
      UNIQUE (workspace_id, id)
    )
  `);

  const migration = new WebhookIntegrations1792600000000();

  const runner = {
    query: (sql, params) => client.query(sql, params),
  };

  async function countTables() {
    const result = await client.query(
      `SELECT count(*)::int AS count
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_name IN (
           'integrations',
           'integration_credentials',
           'webhook_deliveries'
         )`,
      [schema],
    );

    return result.rows[0].count;
  }

  await migration.up(runner);

  assert.equal(await countTables(), 3);

  pass("Migration creates all three integration tables");

  await client.query(`SET LOCAL search_path TO "${schema}"`);

  await migration.down(runner);

  assert.equal(await countTables(), 0);

  pass("Migration rollback removes all three tables");

  await client.query(`SET LOCAL search_path TO "${schema}", public`);

  await migration.up(runner);

  assert.equal(await countTables(), 3);

  pass("Migration reapplies successfully after rollback");
}

async function main() {
  await client.connect();

  try {
    await client.query("BEGIN");

    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '15s'");

    const result = await client.query("SELECT current_database() AS database");

    assert.equal(result.rows[0].database, "signaldesk_processing_test");

    console.log("\n--- Integration constraints ---\n");

    await verifyConstraints();

    console.log("\n--- Migration reversibility ---\n");

    await verifyMigration();

    console.log(`\n${passed} verification checks passed`);
  } finally {
    try {
      await client.query("ROLLBACK");

      console.log("Verification transaction rolled back");
    } finally {
      await client.end();
    }
  }
}

await main();
