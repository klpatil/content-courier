/**
 * Server-side helpers for the API proxy routes.
 *
 * The browser cannot call Sitecore CM hosts directly (CORS), so every call is
 * relayed through these Next.js route handlers. To avoid acting as an open
 * proxy, hosts are validated against an allowlist of domain suffixes.
 */

import { normalizeLocalHost, resolveLocalHost } from "./localHost";
import { createPinnedFetch } from "./pinnedFetch";
import type { TargetKind } from "./types";

const DEFAULT_ALLOWED_SUFFIXES = [".sitecorecloud.io", ".sitecore.io"];

export function allowedSuffixes(): string[] {
  const env = process.env.ALLOWED_HOST_SUFFIXES;
  if (env && env.trim()) {
    return env.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_ALLOWED_SUFFIXES;
}

/**
 * Validates a user-supplied host and returns a normalized origin
 * (e.g. "https://xmc-org-proj-env.sitecorecloud.io"). Throws on anything
 * that is not an https host matching the allowlist.
 */
export function normalizeHost(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    throw new Error(`Invalid host: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new Error("Only https hosts are allowed.");
  }
  const ok = allowedSuffixes().some((suffix) => url.hostname.endsWith(suffix));
  if (!ok) {
    throw new Error(
      `Host ${url.hostname} is not in the allowlist (${allowedSuffixes().join(", ")}). ` +
        "Set ALLOWED_HOST_SUFFIXES to override."
    );
  }
  return url.origin;
}

export function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

export function jsonError(message: string, status = 500): Response {
  return Response.json({ error: message }, { status });
}

/** Reads the response body as text and produces a useful error message. */
/**
 * Upstream timeouts. Without one, undici waits up to 300s for headers/body, so one hung CM
 * request stalls a poll loop past its own deadline. Long-work routes stay under maxDuration.
 */
export const UPSTREAM_TIMEOUT_MS = 30_000;
export const LONG_UPSTREAM_TIMEOUT_MS = 55_000;

/** Maps a thrown upstream fetch (timeout, connection reset, DNS) to a readable JSON error. */
export function fetchFailed(e: unknown, context: string): Response {
  const err = e as Error;
  return err?.name === "TimeoutError"
    ? jsonError(`${context} failed: Sitecore did not respond in time`, 504)
    : jsonError(`${context} failed: ${err?.message ?? String(e)}`, 502);
}

/** Releases an unread response body so undici can return the socket to the keep-alive pool. */
export async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* already consumed or closed */
  }
}

export async function upstreamError(res: Response, context: string): Promise<Response> {
  let detail = "";
  try {
    const text = (await res.text()).trim();
    // Gateway/CM error pages are HTML — useless noise in an error message.
    detail = text.startsWith("<") ? "(HTML error page returned by the server)" : text.slice(0, 300);
  } catch {
    /* ignore */
  }
  return jsonError(`${context} failed (${res.status} ${res.statusText}) ${detail}`.trim(), 502);
}

/**
 * Validates a TARGET host according to its kind and returns the origin.
 * Missing / "cloud" -> normalizeHost (today's path, unchanged).
 * "local"           -> normalizeLocalHost (flag + hosted kill switch + suffix + loopback DNS).
 * Never use this for SOURCE hosts: sources always go through normalizeHost (direction lock).
 */
export async function resolveTargetOrigin(
  kind: TargetKind | undefined,
  host: string
): Promise<string> {
  if (kind === undefined || kind === "cloud") return normalizeHost(host);
  if (kind === "local") return normalizeLocalHost(host);
  throw new Error(`Invalid targetKind: ${String(kind)}`);
}

export interface ResolvedTarget {
  origin: string;
  /**
   * The fetch to use for EVERY request to this target.
   * Cloud: global fetch (unchanged behaviour).
   * Local: pinned to the checked loopback address, never follows redirects.
   */
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

/** Validates a TARGET host and returns its origin plus the fetch to reach it. Never use for sources. */
export async function resolveTarget(
  kind: TargetKind | undefined,
  host: string
): Promise<ResolvedTarget> {
  if (kind === undefined || kind === "cloud") {
    return { origin: normalizeHost(host), fetch: (input, init) => fetch(input, init) };
  }
  if (kind === "local") {
    const resolved = await resolveLocalHost(host);
    return { origin: resolved.origin, fetch: createPinnedFetch(resolved) };
  }
  throw new Error(`Invalid targetKind: ${String(kind)}`);
}
