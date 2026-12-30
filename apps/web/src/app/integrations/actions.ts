"use server";

import { headers } from "next/headers";

import type {
  IntegrationCreationResult,
  IssuedIntegrationCredential,
} from "@/api/integrations";

import { getWebhookUrl, isIntegrationId, workspaceId } from "./integration-api";

type MutationResult<T> = { ok: true; data: T } | { ok: false; message: string };

type IssuedSecret = {
  signingSecret: string;
  webhookUrl: string | null;
};

const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";

const integrationsPath = `/workspaces/${workspaceId}/integrations`;

async function postIntegration<T>(
  path: string,
  body?: Record<string, string>,
): Promise<MutationResult<T>> {
  const cookie = (await headers()).get("cookie") ?? "";

  if (!cookie) {
    return {
      ok: false,
      message: "Your session expired. Please sign in again.",
    };
  }

  let response: Response;

  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return {
      ok: false,
      message:
        "Couldn't confirm the result. Refresh the integration list before trying again. If a signing secret was lost, rotate it to issue a replacement.",
    };
  }

  if (response.status === 401) {
    return {
      ok: false,
      message: "Your session expired. Please sign in again.",
    };
  }

  if (response.status === 403) {
    return {
      ok: false,
      message: "You don't have permission to manage integrations.",
    };
  }

  if (response.status === 404) {
    return {
      ok: false,
      message: "This integration could not be found. Refresh the page.",
    };
  }

  if (response.status === 400) {
    return {
      ok: false,
      message: "The request was invalid. Check your input and try again.",
    };
  }

  if (response.status === 409) {
    return {
      ok: false,
      message: "This integration is disabled. Credentials cannot be rotated.",
    };
  }

  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");

    const seconds =
      retryAfter && /^\d{1,3}$/.test(retryAfter) ? retryAfter : "60";

    return {
      ok: false,
      message: `Too many requests. Try again in ${seconds} seconds.`,
    };
  }

  if (response.status === 503) {
    return {
      ok: false,
      message:
        "Integration management is temporarily unavailable. Contact your administrator if this continues.",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      message:
        "Couldn't complete the operation. Refresh the page before trying again.",
    };
  }

  try {
    return {
      ok: true,
      data: (await response.json()) as T,
    };
  } catch {
    return {
      ok: false,
      message:
        "The operation may have completed. Refresh the page to check its status.",
    };
  }
}

export async function createIntegration(
  name: string,
): Promise<MutationResult<IssuedSecret>> {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
    return {
      ok: false,
      message: "Enter an integration name between 1 and 120 characters.",
    };
  }

  const result = await postIntegration<IntegrationCreationResult>(
    integrationsPath,
    { name: name.trim() },
  );

  if (!result.ok) {
    return result;
  }

  return {
    ok: true,
    data: {
      signingSecret: result.data.credential.signingSecret,
      webhookUrl: getWebhookUrl(result.data.integration.id),
    },
  };
}

export async function rotateIntegrationCredential(
  integrationId: string,
): Promise<MutationResult<IssuedSecret>> {
  if (typeof integrationId !== "string" || !isIntegrationId(integrationId)) {
    return {
      ok: false,
      message: "Invalid integration identifier.",
    };
  }

  const result = await postIntegration<IssuedIntegrationCredential>(
    `${integrationsPath}/${integrationId}/rotate`,
  );

  if (!result.ok) {
    return result;
  }

  return {
    ok: true,
    data: {
      signingSecret: result.data.signingSecret,
      webhookUrl: getWebhookUrl(integrationId),
    },
  };
}

export async function disableIntegration(
  integrationId: string,
): Promise<MutationResult<null>> {
  if (typeof integrationId !== "string" || !isIntegrationId(integrationId)) {
    return {
      ok: false,
      message: "Invalid integration identifier.",
    };
  }

  const result = await postIntegration<unknown>(
    `${integrationsPath}/${integrationId}/disable`,
  );

  if (!result.ok) {
    return result;
  }

  return {
    ok: true,
    data: null,
  };
}
