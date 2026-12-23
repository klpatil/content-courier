import {
  bearer,
  fetchFailed,
  jsonError,
  LONG_UPSTREAM_TIMEOUT_MS,
  resolveTarget,
  upstreamError,
  type ResolvedTarget,
} from "@/lib/server";
import type { TargetKind } from "@/lib/types";

export const runtime = "nodejs";

/**
 * Marks a chunk set complete on the TARGET environment, which assembles the
 * uploaded chunks into a .raif file.
 * Body: { targetHost, targetKind?, targetToken, transferId, chunkSetId }
 * Returns: { fileName: string }
 */
export async function POST(req: Request) {
  let body: {
    targetHost?: string;
    targetKind?: TargetKind;
    targetToken?: string;
    transferId?: string;
    chunkSetId?: string;
  };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { targetHost, targetToken, transferId, chunkSetId } = body;
  if (!targetHost || !targetToken || !transferId || !chunkSetId) {
    return jsonError("targetHost, targetToken, transferId and chunkSetId are required", 400);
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
      `${target.origin}/sitecore/api/content/transfer/v1/transfers/${encodeURIComponent(
        transferId
      )}/chunksets/${encodeURIComponent(chunkSetId)}/complete`,
      {
        method: "POST",
        headers: bearer(targetToken),
        cache: "no-store",
        signal: AbortSignal.timeout(LONG_UPSTREAM_TIMEOUT_MS),
      }
    );
  } catch (e) {
    return fetchFailed(e, "Complete chunk set");
  }
  if (!res.ok) return upstreamError(res, "Complete chunk set");

  const data = await res.json().catch(() => ({}));
  return Response.json({
    fileName:
      data.ContentTransferFileName || `contentTransfer-${transferId}-${chunkSetId}.raif`,
  });
}
