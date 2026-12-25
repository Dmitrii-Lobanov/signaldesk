"use server";

import { headers } from "next/headers";
import type {
  ClassificationSuggestion,
  ProcessingStatus,
  UpdateFeedbackClassification,
} from "../api/feedback";

const workspaceId = "11111111-1111-4111-8111-111111111111";

function recordApiFailure(
  operation: "edit_feedback",
  response: Response,
): string | undefined {
  const header = response.headers.get("x-request-id");
  const requestId =
    header &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      header,
    )
      ? header
      : undefined;

  const entry = JSON.stringify({
    event: "api_request_failed",
    operation,
    statusCode: response.status,
    requestId: requestId ?? null,
  });

  if (response.status >= 500) {
    console.error(entry);
  } else {
    console.warn(entry);
  }

  return requestId;
}

function rateLimitMessage(response: Response): string {
  const value = response.headers.get("retry-after");
  const seconds = value && /^\d{1,2}$/.test(value) ? Number(value) : 60;
  const wait = seconds >= 1 && seconds <= 60 ? seconds : 60;

  return `Too many requests. Your input is still here. Wait ${wait} seconds, then try again.`;
}

export async function createFeedback(
  content: string,
  requestKey: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (typeof content !== "string" || !content.trim()) {
    return { ok: false, message: "Feedback must not be empty." };
  }

  const trimmedContent = content.trim();
  if (trimmedContent.length > 5000) {
    return { ok: false, message: "Feedback must be 5000 characters or fewer." };
  }

  if (
    typeof requestKey !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      requestKey,
    )
  ) {
    return { ok: false, message: "Invalid submission. Please try again." };
  }

  const cookie = (await headers()).get("cookie") ?? "";
  if (!cookie) {
    return {
      ok: false,
      message: "Your session expired. Please sign in again.",
    };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";
    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({ content: trimmedContent, requestKey }),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      },
    );

    if (!response.ok) {
      if (response.status === 429) {
        return {
          ok: false,
          message: rateLimitMessage(response),
        };
      }

      const message =
        response.status === 401
          ? "Your session expired. Please sign in again."
          : response.status === 403
            ? "You cannot add feedback in this workspace."
            : response.status === 400
              ? "Please check your feedback and try again."
              : response.status === 409
                ? "This submission key was used for different feedback. Start a new submission."
                : "Couldn’t confirm whether feedback was saved. Try again.";

      return { ok: false, message };
    }

    return { ok: true };
  } catch {
    return {
      ok: false,
      message: "Couldn’t confirm whether feedback was saved. Try again.",
    };
  }
}

export async function editFeedback(
  feedbackId: string,
  content: string,
  expectedVersion: number,
): Promise<
  | { ok: true; version: number }
  | {
      ok: false;
      kind: "conflict" | "error";
      message: string;
      requestId?: string;
    }
> {
  if (
    typeof content !== "string" ||
    !content.trim() ||
    content.trim().length > 5000 ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    return {
      ok: false,
      kind: "error",
      message: "Enter feedback of 1–5000 characters and try again.",
    };
  }

  const cookie = (await headers()).get("cookie") ?? "";
  if (!cookie) {
    return {
      ok: false,
      kind: "error",
      message: "Your session expired. Please sign in again.",
    };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";
    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback/${encodeURIComponent(feedbackId)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({
          content: content.trim(),
          expectedVersion,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      },
    );

    const requestId = response.ok
      ? undefined
      : recordApiFailure("edit_feedback", response);

    if (response.status === 429) {
      return {
        ok: false,
        kind: "error",
        requestId,
        message: rateLimitMessage(response),
      };
    }

    if (response.status === 409) {
      return {
        ok: false,
        kind: "conflict",
        requestId,
        message:
          "Someone changed this feedback after you opened it. Your text is still here. Copy it, then reload to review the latest version.",
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        kind: "error",
        requestId,
        message:
          response.status === 401
            ? "Your session expired. Please sign in again."
            : response.status === 403
              ? "You cannot edit feedback in this workspace."
              : response.status === 404
                ? "This feedback item is unavailable."
                : response.status === 400
                  ? "Check the feedback text and try again."
                  : "Couldn’t save the edit. Your text is still here; try again.",
      };
    }

    const saved = (await response.json()) as { version: number };
    return { ok: true, version: saved.version };
  } catch {
    return {
      ok: false,
      kind: "error",
      message: "Couldn’t confirm the edit. Your text is still here; try again.",
    };
  }
}

export async function saveFeedbackClassification(
  feedbackId: string,
  selection: UpdateFeedbackClassification,
): Promise<{ ok: true; version: number } | { ok: false; message: string }> {
  const cookie = (await headers()).get("cookie") ?? "";

  if (!cookie) {
    return {
      ok: false,
      message: "Your session expired. Please sign in again.",
    };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";

    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback/${encodeURIComponent(feedbackId)}/classification`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify(selection),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      },
    );

    if (!response.ok) {
      if (response.status === 429) {
        return {
          ok: false,
          message: rateLimitMessage(response),
        };
      }

      const message =
        response.status === 401
          ? "Your session expired. Please sign in again."
          : response.status === 403
            ? "You cannot classify feedback in this workspace."
            : response.status === 404
              ? "This feedback or one of its classification choices is unavailable."
              : response.status === 409
                ? "Someone changed this feedback after you opened it. Your choices are still here. Review the latest version before saving."
                : response.status === 400
                  ? "Check the selected area and tags, then try again."
                  : "Couldn’t save classification. Your choices are still here; try again.";

      return { ok: false, message };
    }

    const saved = (await response.json()) as { version: number };
    return { ok: true, version: saved.version };
  } catch {
    return {
      ok: false,
      message:
        "Couldn’t confirm the classification. Your choices are still here; try again.",
    };
  }
}

export async function requestClassificationSuggestion(
  feedbackId: string,
): Promise<
  | { ok: true; suggestion: ClassificationSuggestion }
  | { ok: false; message: string }
> {
  if (process.env.AI_SUGGESTIONS_ENABLED !== "true") {
    return {
      ok: false,
      message: "Suggestions are deferred. Classify manually.",
    };
  }

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      feedbackId,
    )
  ) {
    return { ok: false, message: "Invalid feedback item." };
  }

  const cookie = (await headers()).get("cookie") ?? "";
  if (!cookie) {
    return {
      ok: false,
      message: "Your session expired. Please sign in again.",
    };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";
    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback/${feedbackId}/classification-suggestion`,
      {
        method: "POST",
        headers: { Cookie: cookie },
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      },
    );

    if (!response.ok) {
      return {
        ok: false,
        message:
          response.status === 401
            ? "Your session expired. Please sign in again."
            : response.status === 403
              ? "You cannot request suggestions in this workspace."
              : response.status === 404
                ? "This feedback item is unavailable."
                : response.status === 429
                  ? "Suggestion limit reached. Classify manually or try later."
                  : "Suggestions are unavailable. Choose a product area and tags below to classify manually.",
      };
    }

    const suggestion = (await response.json()) as ClassificationSuggestion;
    return { ok: true, suggestion };
  } catch {
    return {
      ok: false,
      message:
        "Suggestions are unavailable. Choose a product area and tags below to classify manually.",
    };
  }
}

export async function replayFeedbackProcessing(
  feedbackId: string,
  failureId: string,
  requestKey: string,
): Promise<{
  success: boolean;
  message: string;
}> {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

  if (
    ![feedbackId, failureId, requestKey].every(
      (value) => typeof value === "string" && uuid.test(value),
    )
  ) {
    return {
      success: false,
      message: "Invalid processing retry request.",
    };
  }

  const cookie = (await headers()).get("cookie");

  if (!cookie) {
    return {
      success: false,
      message: "Please sign in again.",
    };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";

    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback/${feedbackId}/processing/replay`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          failureId,
          requestKey,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      },
    );

    if (response.ok) {
      return {
        success: true,
        message: "Processing retry requested.",
      };
    }

    if (response.status === 401) {
      return {
        success: false,
        message: "Your session has expired. Please sign in again.",
      };
    }

    if (response.status === 403) {
      return {
        success: false,
        message: "You do not have permission to retry processing.",
      };
    }

    if (response.status === 404) {
      return {
        success: false,
        message: "This processing failure is no longer available.",
      };
    }

    if (response.status === 409) {
      return {
        success: false,
        message: "Processing has already changed. Refresh the status.",
      };
    }

    if (response.status === 429) {
      return {
        success: false,
        message: rateLimitMessage(response),
      };
    }

    return {
      success: false,
      message: "Could not request processing. Please try again.",
    };
  } catch {
    return {
      success: false,
      message:
        "Could not confirm the retry. Please try again or refresh the status.",
    };
  }
}

export type ProcessingStatusResult =
  | { kind: "success"; processing: ProcessingStatus }
  | { kind: "unauthenticated" }
  | { kind: "forbidden" }
  | { kind: "unavailable" };

export async function fetchProcessingStatus(
  feedbackId: string,
): Promise<ProcessingStatusResult> {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

  if (typeof feedbackId !== "string" || !uuid.test(feedbackId)) {
    return { kind: "unavailable" };
  }

  const cookie = (await headers()).get("cookie");

  if (!cookie) {
    return { kind: "unauthenticated" };
  }

  try {
    const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3001";

    const response = await fetch(
      `${apiBaseUrl}/workspaces/${workspaceId}/feedback/${feedbackId}/processing`,
      {
        headers: {
          Cookie: cookie,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      },
    );

    if (response.status === 401) {
      return { kind: "unauthenticated" };
    }

    if (response.status === 403) {
      return { kind: "forbidden" };
    }

    if (!response.ok) {
      return { kind: "unavailable" };
    }

    return {
      kind: "success",
      processing: (await response.json()) as ProcessingStatus,
    };
  } catch {
    return { kind: "unavailable" };
  }
}
