import { parseIsMedia } from "@/lib/isMedia";
import {
  bearer,
  discardBody,
  fetchFailed,
  jsonError,
  LONG_UPSTREAM_TIMEOUT_MS,
  normalizeHost,
  resolveTarget,
  upstreamError,
  type ResolvedTarget,
} from "@/lib/server";
import type { TargetKind } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Relays one chunk: downloads it from the SOURCE environment and uploads it
 * to the TARGET environment, keeping the isMedia flag paired correctly.
 * The binary never touches the browser.
 *
 * Body: { sourceHost, sourceToken, targetHost, targetKind?, targetToken, transferId, chunkSetId, chunkIndex }
 * Returns: { isMedia: boolean, bytes: number }
 */
export async function POST(req: Request) {
  let body: {
    sourceHost?: string;
    sourceToken?: string;
    targetHost?: string;
    targetKind?: TargetKind;
    targetToken?: string;
    transferId?: string;
    chunkSetId?: string;
    chunkIndex?: number;
  };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { sourceHost, sourceToken, targetHost, targetToken, transferId, chunkSetId } = body;
  const chunkIndex = body.chunkIndex ?? 0;
  if (!sourceHost || !sourceToken || !targetHost || !targetToken || !transferId || !chunkSetId) {
    return jsonError(
      "sourceHost, sourceToken, targetHost, targetToken, transferId and chunkSetId are required",
      400
    );
  }

  let sourceOrigin: string, target: ResolvedTarget;
  try {
    sourceOrigin = normalizeHost(sourceHost);
    // Direction lock: the SOURCE is always validated as cloud; only the target may be local.
    target = await resolveTarget(body.targetKind, targetHost);
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }

  const chunkPath = `/sitecore/api/content/transfer/v1/transfers/${encodeURIComponent(
    transferId
  )}/chunksets/${encodeURIComponent(chunkSetId)}/chunks/${chunkIndex}`;

  // One deadline for the whole relay (download + body + upload) keeps it under maxDuration.
  const signal = AbortSignal.timeout(LONG_UPSTREAM_TIMEOUT_MS);

  // 1. Download the chunk from the source (binary).
  let download: Response;
  try {
    download = await fetch(`${sourceOrigin}${chunkPath}`, {
      headers: bearer(sourceToken),
      cache: "no-store",
      signal,
    });
  } catch (e) {
    return fetchFailed(e, `Download chunk ${chunkIndex}`);
  }
  if (!download.ok) return upstreamError(download, `Download chunk ${chunkIndex}`);

  // The Content-Disposition header carries an IsMedia flag:
  //   true  -> compressed media data
  //   false -> encrypted content data
  // It must be echoed back as the isMedia query param on upload, or the
  // receiving environment will corrupt the chunk trying to decode it.
  // Parsed by the single shared parser in lib/isMedia.ts.
  const isMedia = parseIsMedia(download.headers.get("content-disposition"));

  let bytes: ArrayBuffer;
  try {
    bytes = await download.arrayBuffer();
  } catch (e) {
    return fetchFailed(e, `Download chunk ${chunkIndex}`);
  }

  // 2. Upload the exact same bytes to the target.
  let upload: Response;
  try {
    upload = await target.fetch(`${target.origin}${chunkPath}?isMedia=${isMedia}`, {
      method: "PUT",
      headers: { ...bearer(targetToken), "Content-Type": "application/octet-stream" },
      body: bytes,
      cache: "no-store",
      signal,
    });
  } catch (e) {
    return fetchFailed(e, `Upload chunk ${chunkIndex}`);
  }
  if (!upload.ok) return upstreamError(upload, `Upload chunk ${chunkIndex}`);
  await discardBody(upload);

  return Response.json({ isMedia, bytes: bytes.byteLength });
}
