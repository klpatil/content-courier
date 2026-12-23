import {
  bearer,
  discardBody,
  fetchFailed,
  jsonError,
  normalizeHost,
  upstreamError,
  UPSTREAM_TIMEOUT_MS,
} from "@/lib/server";

export const runtime = "nodejs";

/**
 * Polls transfer status on the SOURCE environment.
 * Body: { host, token, transferId }
 * Returns the raw status payload: { State, ChunkSetsMetadata? }
 *
 * Note: shortly after initiation the status endpoint may transiently return
 * 404 (known issue CFW-9663). We surface that as { State: "NotFoundYet" } so
 * the client keeps polling instead of failing.
 */
export async function POST(req: Request) {
  let body: { host?: string; token?: string; transferId?: string };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { host, token, transferId } = body;
  if (!host || !token || !transferId) {
    return jsonError("host, token and transferId are required", 400);
  }

  let origin: string;
  try {
    origin = normalizeHost(host);
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }

  let res: Response;
  try {
    res = await fetch(
      `${origin}/sitecore/api/content/transfer/v1/transfers/${encodeURIComponent(transferId)}/status`,
      { headers: bearer(token), cache: "no-store", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) }
    );
  } catch (e) {
    return fetchFailed(e, "Transfer status");
  }

  if (res.status === 404) {
    await discardBody(res); // early polls hit this repeatedly; free the socket for reuse
    return Response.json({ State: "NotFoundYet" });
  }
  if (!res.ok) return upstreamError(res, "Transfer status");
  return Response.json(await res.json());
}
