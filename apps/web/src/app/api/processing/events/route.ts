export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const workspaceId = "11111111-1111-4111-8111-111111111111";

export async function GET(request: Request): Promise<Response> {
  if (process.env.PROCESSING_SSE_ENABLED !== "true") {
    return new Response(null, { status: 404 });
  }

  const cookie = request.headers.get("cookie");

  if (!cookie) {
    return new Response(null, { status: 401 });
  }

  const apiBaseUrl = (
    process.env.API_BASE_URL ?? "http://localhost:3001"
  ).replace(/\/$/, "");

  const url = `${apiBaseUrl}/workspaces/${workspaceId}/processing/events`;

  try {
    const upstream = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        Cookie: cookie,
      },
      cache: "no-store",
      redirect: "manual",
      signal: request.signal,
    });

    if (upstream.status !== 200 || !upstream.body) {
      await upstream.body?.cancel();

      const status = [400, 401, 403, 429, 503].includes(upstream.status)
        ? upstream.status
        : 502;

      const headers = new Headers({
        "Cache-Control": "no-store",
      });

      const retryAfter = upstream.headers.get("retry-after");

      if (status === 429 && retryAfter) {
        headers.set("Retry-After", retryAfter);
      }

      return new Response(null, { status, headers });
    }

    const contentType = upstream.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();

    if (contentType !== "text/event-stream") {
      await upstream.body.cancel();

      return new Response(null, { status: 502 });
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}
