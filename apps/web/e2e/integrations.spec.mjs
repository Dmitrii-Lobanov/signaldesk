import { createHmac, randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { betterAuth } from "better-auth";
import pg from "pg";

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl || new URL(databaseUrl).pathname !== "/signaldesk_test") {
  throw new Error("Integration browser tests require signaldesk_test");
}

const workspaceId = "11111111-1111-4111-8111-111111111111";

const runId = randomUUID();

const editorEmail = `integration-editor-${runId}@example.invalid`;

const viewerEmail = `integration-viewer-${runId}@example.invalid`;

const password = "Browser-test-only-password-123!";

const integrationPrefix = `Integration E2E ${runId}`;

const pool = new Pool({
  connectionString: databaseUrl,
});

const apiBaseUrl = "http://localhost:3101";

test.use({
  trace: "off",
  screenshot: "off",
  video: "off",
});

test.beforeAll(async () => {
  await pool.query(
    `INSERT INTO workspaces (id, name)
     VALUES ($1, 'Browser test workspace')
     ON CONFLICT (id) DO NOTHING`,
    [workspaceId],
  );

  const auth = betterAuth({
    database: pool,
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: "http://localhost:3100",
    emailAndPassword: {
      enabled: true,
      autoSignIn: false,
    },
  });

  for (const [email, role] of [
    [editorEmail, "editor"],
    [viewerEmail, "viewer"],
  ]) {
    await auth.api.signUpEmail({
      body: {
        name: `Integration browser ${role}`,
        email,
        password,
      },
    });

    const user = await pool.query(
      `SELECT id
       FROM "user"
       WHERE email = $1`,
      [email],
    );

    if (!user.rows[0]) {
      throw new Error("Integration browser user was not created");
    }

    await pool.query(
      `INSERT INTO workspace_memberships (
         workspace_id,
         user_id,
         role
       )
       VALUES ($1, $2, $3)`,
      [workspaceId, user.rows[0].id, role],
    );
  }
});

test.afterAll(async () => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const deliveries = await client.query(
      `DELETE FROM webhook_deliveries d
       USING integrations i
       WHERE d.integration_id = i.id
         AND d.workspace_id = i.workspace_id
         AND i.workspace_id = $1
         AND i.name LIKE $2
       RETURNING d.feedback_id`,
      [workspaceId, `${integrationPrefix}%`],
    );

    const feedbackIds = deliveries.rows.map((row) => row.feedback_id);

    if (feedbackIds.length > 0) {
      await client.query(
        `DELETE FROM audit_events
         WHERE workspace_id = $1
           AND feedback_id = ANY($2::uuid[])`,
        [workspaceId, feedbackIds],
      );

      await client.query(
        `DELETE FROM feedback
         WHERE workspace_id = $1
           AND id = ANY($2::uuid[])`,
        [workspaceId, feedbackIds],
      );
    }

    await client.query(
      `DELETE FROM integrations
       WHERE workspace_id = $1
         AND name LIKE $2`,
      [workspaceId, `${integrationPrefix}%`],
    );

    await client.query(
      `DELETE FROM "user"
       WHERE email = ANY($1::text[])`,
      [[editorEmail, viewerEmail]],
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
});

async function signIn(page, email) {
  await page.goto("/sign-in");

  await page.getByRole("textbox", { name: "Email" }).fill(email);

  await page.getByLabel("Password").fill(password);

  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL("http://localhost:3100/");
}

async function openIntegrations(page) {
  await page
    .getByRole("link", {
      name: "Integrations",
      exact: true,
    })
    .click();

  await expect(page).toHaveURL("http://localhost:3100/integrations");

  await expect(
    page.getByRole("heading", {
      name: "Integrations",
      exact: true,
    }),
  ).toBeVisible();
}

function integrationCard(page, name) {
  return page.getByRole("listitem").filter({
    has: page.getByRole("heading", {
      name,
      exact: true,
    }),
  });
}

async function readIssuedCredential(dialog) {
  const values = await dialog.locator("code").allTextContents();

  if (values.length !== 2) {
    throw new Error("Expected a webhook URL and signing secret");
  }

  const [webhookUrl, secret] = values;

  if (!webhookUrl.startsWith(`${apiBaseUrl}/webhooks/v1/`)) {
    throw new Error("Unexpected webhook endpoint");
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new Error("Unexpected signing secret format");
  }

  return { webhookUrl, secret };
}

async function acknowledgeCredential(dialog) {
  const done = dialog.getByRole("button", {
    name: "Done",
  });

  await expect(done).toBeDisabled();

  await dialog
    .getByRole("checkbox", {
      name: "I have saved the signing secret securely.",
    })
    .check();

  await expect(done).toBeEnabled();

  await done.click();

  await expect(dialog).not.toBeVisible();
}

async function createIntegration(page, name) {
  await page
    .getByRole("button", {
      name: "Create integration",
      exact: true,
    })
    .click();

  const dialog = page.getByRole("dialog");

  await expect(dialog).toBeVisible();

  await dialog.getByLabel("Integration name").fill(name);

  await dialog
    .getByRole("button", {
      name: "Create integration",
      exact: true,
    })
    .click();

  await expect(
    dialog.getByRole("heading", {
      name: "Integration created",
    }),
  ).toBeVisible();

  const credential = await readIssuedCredential(dialog);

  await acknowledgeCredential(dialog);

  await expect(integrationCard(page, name)).toBeVisible();

  return credential;
}

function createEvent() {
  return {
    eventId: randomUUID(),
    type: "feedback.created",
    occurredAt: new Date().toISOString(),
    data: {
      content: `Browser webhook feedback ${randomUUID()}`,
      externalId: `ticket-${randomUUID()}`,
    },
  };
}

async function sendWebhook(request, credential, event) {
  const timestamp = String(Math.floor(Date.now() / 1000));

  const body = JSON.stringify(event);

  const signature = createHmac("sha256", credential.secret)
    .update(`${timestamp}.`, "utf8")
    .update(body, "utf8")
    .digest("hex");

  return request.post(credential.webhookUrl, {
    headers: {
      "Content-Type": "application/json",
      "X-SignalDesk-Timestamp": timestamp,
      "X-SignalDesk-Signature": `v1=${signature}`,
    },
    data: body,
  });
}

async function assertSecretAbsent(page, secret) {
  const leaked = await page.evaluate((value) => {
    return (
      document.documentElement.innerHTML.includes(value) ||
      window.location.href.includes(value) ||
      JSON.stringify(localStorage).includes(value) ||
      JSON.stringify(sessionStorage).includes(value)
    );
  }, secret);

  expect(leaked).toBe(false);
}

test("unauthenticated users are redirected to sign-in", async ({ page }) => {
  await page.goto("/integrations");

  await expect(page).toHaveURL(/\/sign-in/);
});

test("editor can validate and cancel integration creation", async ({
  page,
}) => {
  await signIn(page, editorEmail);
  await openIntegrations(page);

  await page
    .getByRole("button", {
      name: "Create integration",
    })
    .click();

  const dialog = page.getByRole("dialog");

  await expect(dialog).toHaveAccessibleName("Create integration");

  const name = dialog.getByLabel("Integration name");

  await name.fill("   ");

  await dialog
    .getByRole("button", {
      name: "Create integration",
    })
    .click();

  await expect(dialog.getByRole("alert")).toContainText(
    "Enter an integration name",
  );

  await page.keyboard.press("Escape");

  await expect(dialog).not.toBeVisible();

  await expect(
    page.getByRole("button", {
      name: "Create integration",
    }),
  ).toBeFocused();
});

test("editor creates an integration and receives a one-time signing secret", async ({
  page,
}) => {
  const name = `${integrationPrefix} creation`;

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const credential = await createIntegration(page, name);

  const card = integrationCard(page, name);

  await expect(card.getByText("Active", { exact: true })).toBeVisible();

  await expect(
    card.getByText(credential.webhookUrl, {
      exact: true,
    }),
  ).toBeVisible();

  await assertSecretAbsent(page, credential.secret);

  await page.reload();

  await expect(integrationCard(page, name)).toBeVisible();

  await assertSecretAbsent(page, credential.secret);
});

test("signed webhook creates a delivery linked to feedback", async ({
  page,
  request,
}) => {
  const name = `${integrationPrefix} delivery`;

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const credential = await createIntegration(page, name);

  const event = createEvent();

  const response = await sendWebhook(request, credential, event);

  expect(response.status()).toBe(201);

  const accepted = await response.json();

  const replay = await sendWebhook(request, credential, event);

  expect(replay.status()).toBe(200);

  await integrationCard(page, name)
    .getByRole("link", {
      name: /View delivery history/,
    })
    .click();

  await expect(
    page.getByRole("heading", {
      name: "Delivery history",
    }),
  ).toBeVisible();

  await expect(
    page.getByText(event.eventId, {
      exact: true,
    }),
  ).toHaveCount(1);

  await expect(
    page.getByText(event.data.externalId, {
      exact: true,
    }),
  ).toBeVisible();

  await assertSecretAbsent(page, credential.secret);

  await page
    .getByRole("link", {
      name: /Open feedback/,
    })
    .click();

  await expect(page).toHaveURL(
    `http://localhost:3100/feedback/${accepted.feedbackId}`,
  );

  await expect(
    page
      .getByText(event.data.content, {
        exact: true,
      })
      .first(),
  ).toBeVisible();
});

test("credential rotation supports cancellation and invalidates the previous secret", async ({
  page,
  request,
}) => {
  const name = `${integrationPrefix} rotation`;

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const original = await createIntegration(page, name);

  const card = integrationCard(page, name);

  await card.getByRole("button", { name: "Rotate secret" }).click();

  const dialog = page.getByRole("dialog");

  await expect(dialog).toHaveAccessibleName("Rotate signing secret");

  await dialog.getByRole("button", { name: "Cancel" }).click();

  const before = await sendWebhook(request, original, createEvent());

  expect(before.status()).toBe(201);

  await card.getByRole("button", { name: "Rotate secret" }).click();

  await dialog.getByRole("button", { name: "Rotate secret" }).click();

  await expect(
    dialog.getByRole("heading", {
      name: "Signing secret rotated",
    }),
  ).toBeVisible();

  const replacement = await readIssuedCredential(dialog);

  expect(replacement.secret === original.secret).toBe(false);

  expect(replacement.webhookUrl).toBe(original.webhookUrl);

  await acknowledgeCredential(dialog);

  const rejected = await sendWebhook(request, original, createEvent());

  expect(rejected.status()).toBe(401);

  const accepted = await sendWebhook(request, replacement, createEvent());

  expect(accepted.status()).toBe(201);

  await page.reload();

  await expect(card).toBeVisible();

  await assertSecretAbsent(page, original.secret);
  await assertSecretAbsent(page, replacement.secret);
});

test("disabling preserves previous delivery history", async ({
  page,
  request,
}) => {
  const name = `${integrationPrefix} disabling`;

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const credential = await createIntegration(page, name);

  const card = integrationCard(page, name);

  await card
    .getByRole("button", {
      name: "Disable",
      exact: true,
    })
    .click();

  const dialog = page.getByRole("dialog");

  await dialog.getByRole("button", { name: "Cancel" }).click();

  const event = createEvent();

  const accepted = await sendWebhook(request, credential, event);

  expect(accepted.status()).toBe(201);

  await card
    .getByRole("button", {
      name: "Disable",
      exact: true,
    })
    .click();

  await dialog
    .getByRole("button", {
      name: "Disable integration",
    })
    .click();

  await expect(
    dialog.getByRole("heading", {
      name: "Integration disabled",
    }),
  ).toBeVisible();

  await dialog.getByRole("button", { name: "Done" }).click();

  await expect(card.getByText("Disabled", { exact: true })).toBeVisible();

  await expect(
    card.getByRole("button", {
      name: "Rotate secret",
    }),
  ).toHaveCount(0);

  const rejected = await sendWebhook(request, credential, createEvent());

  expect(rejected.status()).toBe(401);

  await card
    .getByRole("link", {
      name: /View delivery history/,
    })
    .click();

  await expect(
    page.getByText(event.eventId, {
      exact: true,
    }),
  ).toBeVisible();
});

test("viewer can read integrations and delivery history without management controls", async ({
  page,
  browser,
  request,
}) => {
  const name = `${integrationPrefix} viewer`;

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const credential = await createIntegration(page, name);
  const event = createEvent();

  const accepted = await sendWebhook(request, credential, event);

  expect(accepted.status()).toBe(201);

  const viewer = await browser.newContext({
    baseURL: "http://localhost:3100",
  });

  try {
    const viewerPage = await viewer.newPage();

    await signIn(viewerPage, viewerEmail);
    await openIntegrations(viewerPage);

    await expect(
      viewerPage.getByRole("button", {
        name: "Create integration",
      }),
    ).toHaveCount(0);

    const card = integrationCard(viewerPage, name);

    await expect(card).toBeVisible();

    await expect(
      card.getByRole("button", {
        name: "Rotate secret",
      }),
    ).toHaveCount(0);

    await expect(
      card.getByRole("button", {
        name: "Disable",
        exact: true,
      }),
    ).toHaveCount(0);

    await assertSecretAbsent(viewerPage, credential.secret);

    await card
      .getByRole("link", {
        name: /View delivery history/,
      })
      .click();

    await expect(
      viewerPage.getByText(event.eventId, {
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    await viewer.close();
  }
});

test("integration management fits a mobile viewport", async ({ page }) => {
  await page.setViewportSize({
    width: 390,
    height: 844,
  });

  await signIn(page, editorEmail);
  await openIntegrations(page);

  const name = `${integrationPrefix} mobile`;

  const credential = await createIntegration(page, name);

  await expect(integrationCard(page, name)).toBeVisible();

  const overflowing = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth + 1,
  );

  expect(overflowing).toBe(false);

  await assertSecretAbsent(page, credential.secret);
});
