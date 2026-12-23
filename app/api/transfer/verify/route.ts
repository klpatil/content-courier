import {
  bearer,
  fetchFailed,
  jsonError,
  resolveTarget,
  upstreamError,
  UPSTREAM_TIMEOUT_MS,
  type ResolvedTarget,
} from "@/lib/server";
import type { TargetKind } from "@/lib/types";

export const runtime = "nodejs";

/**
 * Verifies the blob transfer status on the TARGET environment.
 * Body: { targetHost, targetKind?, targetToken, blobName }
 * Returns the raw payload: { BlobState, Error, SourceName, Name }
 */
export async function POST(req: Request) {
  let body: {
    targetHost?: string;
    targetKind?: TargetKind;
    targetToken?: string;
    blobName?: string;
  };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { targetHost, targetToken, blobName } = body;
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
      `${target.origin}/sitecore/shell/api/v3/ItemsTransfer/sources/blobs/${encodeURIComponent(blobName)}`,
      { headers: bearer(targetToken), cache: "no-store", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) }
    );
  } catch (e) {
    return fetchFailed(e, "Verify blob"); // runner treats this as a retryable verify error
  }
  if (!res.ok) return upstreamError(res, "Verify blob");
  return Response.json(await res.json());
}
