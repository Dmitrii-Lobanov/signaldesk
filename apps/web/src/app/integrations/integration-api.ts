import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import type {
  IntegrationPage,
  IntegrationSummary,
  WebhookDeliverySummary,
} from "@/api/integrations";

export const workspaceId = "11111111-1111-4111-8111-111111111111";

export const pageSize = 20;

const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";

interface CurrentUser {
  email: string;
  memberships: Array<{
    workspaceId: string;
    role: "editor" | "viewer";
  }>;
}

export interface IntegrationAccount {
  email: string;
  role: "editor" | "viewer";
}

export type ApiResult<T> =
  { ok: true; data: T } | { ok: false; message: string };

export function isIntegrationId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export function parseOffset(value: string | string[] | undefined): number {
  const raw = Array.isArray(value) ? value[0] : value;

  if (!raw || !/^\d+$/.test(raw)) {
    return 0;
  }

  const offset = Number(raw);

  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
    return 0;
  }

  return offset;
}

async function getApi<T>(path: string): Promise<ApiResult<T>> {
  const cookie = (await headers()).get("cookie") ?? "";

  if (!cookie) {
    redirect("/sign-in");
  }

  let response: Response;

  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      headers: {
        Cookie: cookie,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
  } catch {
    return {
      ok: false,
      message: "Couldn't reach SignalDesk. Please try again.",
    };
  }

  if (response.status === 401) {
    redirect("/sign-in");
  }

  if (response.status === 403) {
    return {
      ok: false,
      message: "You don't have access to these integrations.",
    };
  }

  if (response.status === 404) {
    return {
      ok: false,
      message: "This integration could not be found.",
    };
  }

  if (response.status === 429) {
    return {
      ok: false,
      message: "Too many requests. Please try again shortly.",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      message: "Couldn't load integrations. Please try again.",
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
      message: "SignalDesk returned an unexpected response.",
    };
  }
}

export async function getIntegrationAccount(): Promise<
  ApiResult<IntegrationAccount>
> {
  const result = await getApi<CurrentUser>("/me");

  if (!result.ok) {
    return result;
  }

  const membership = result.data.memberships.find(
    (item) => item.workspaceId === workspaceId,
  );

  if (!membership) {
    return {
      ok: false,
      message: "You do not belong to this workspace.",
    };
  }

  return {
    ok: true,
    data: {
      email: result.data.email,
      role: membership.role,
    },
  };
}

export async function getIntegrations(
  offset: number,
): Promise<ApiResult<IntegrationPage<IntegrationSummary>>> {
  const params = new URLSearchParams({
    limit: String(pageSize),
    offset: String(offset),
  });

  return getApi(`/workspaces/${workspaceId}/integrations?${params}`);
}

export async function getDeliveries(
  integrationId: string,
  offset: number,
): Promise<ApiResult<IntegrationPage<WebhookDeliverySummary>>> {
  if (!isIntegrationId(integrationId)) {
    return {
      ok: false,
      message: "Invalid integration identifier.",
    };
  }

  const params = new URLSearchParams({
    limit: String(pageSize),
    offset: String(offset),
  });

  return getApi(
    `/workspaces/${workspaceId}/integrations/${integrationId}/deliveries?${params}`,
  );
}

export function getWebhookUrl(integrationId: string): string | null {
  const configured = process.env.WEBHOOK_PUBLIC_BASE_URL;

  if (!configured || !isIntegrationId(integrationId)) {
    return null;
  }

  try {
    const url = new URL(configured);

    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";

    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      return null;
    }

    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      return null;
    }

    return `${url.origin}/webhooks/v1/${integrationId}`;
  } catch {
    return null;
  }
}
