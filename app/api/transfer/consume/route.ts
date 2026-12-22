import {
  bearer,
  discardBody,
  fetchFailed,
  jsonError,
  LONG_UPSTREAM_TIMEOUT_MS,
  resolveTarget,
  upstreamError,
  type ResolvedTarget,
} from "@/lib/server";
import type { TargetKind } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Consumes the assembled .raif file into the TARGET environment's content
 * tree via the Item Transfer API. This is the moment content actually lands.
 * Body: { targetHost, targetKind?, targetToken, database, blobName }
 */
export async function POST(req: Request) {
  let body: {
    targetHost?: string;
    targetKind?: TargetKind;
    targetToken?: string;
    database?: string;
    blobName?: string;
  };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { targetHost, targetToken, blobName } = body;
  const database = body.database || "master";
  if (!targetHost || !targetToken || !blobName) {
    return jsonError("targetHost, targetToken and blobName are required", 400);
  }

  let target: ResolvedTarget;
  try {
    target = await resolveTarget(body.targetKind, targetHost);
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }

  let res: Response;
  try {
    res = await target.fetch(
      `${target.origin}/sitecore/shell/api/v3/ItemsTransfer/transfers/databases/${encodeURIComponent(
        database
      )}/sources?blobName=${encodeURIComponent(blobName)}`,
      {
        method: "POST",
        headers: bearer(targetToken),
        cache: "no-store",
        signal: AbortSignal.timeout(LONG_UPSTREAM_TIMEOUT_MS),
      }
    );
  } catch (e) {
    // Not retried: the CM may still be consuming. Verify polling reports the real outcome.
    return fetchFailed(e, "Consume .raif file");
  }
  if (!res.ok) return upstreamError(res, "Consume .raif file");

  const location = res.headers.get("location");
  await discardBody(res);
  return Response.json({ ok: true, location });
}
