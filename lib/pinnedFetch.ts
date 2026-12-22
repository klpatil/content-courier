/**
 * A minimal `fetch` for LOCAL targets that connects to a pre-checked loopback
 * address instead of re-resolving the hostname.
 *
 * Why: normalizeLocalHost/resolveLocalHost verifies that the hostname resolves to
 * loopback. If the route then called global fetch, the hostname would be resolved
 * AGAIN at connect time — a DNS-rebinding window. Pinning the socket to the checked
 * address closes it, while SNI and certificate verification still use the hostname.
 *
 * TLS: standard verification. NODE_EXTRA_CA_CERTS (mkcert root) is honoured because
 * it is process-wide. Never add rejectUnauthorized: false here.
 *
 * Redirects are never followed (equivalent to `redirect: "manual"`): on a local CM a
 * 302 means "route missing" or "not authorised", and following it hides that signal.
 *
 * Server-only. Request bodies are buffered (chunks are a few MB at most).
 */

import https from "node:https";
import type { LookupFunction } from "node:net";
import type { ResolvedLocalHost } from "./localHost";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

async function bodyToBuffer(body: RequestInit["body"]): Promise<Buffer | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  throw new TypeError("pinnedFetch: unsupported request body type");
}

/** Mimics undici's error shape so callers that inspect err.cause.code keep working. */
function fetchFailed(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

export function createPinnedFetch(target: ResolvedLocalHost): FetchLike {
  const pinned = target.addresses[0];
  if (!pinned) throw new Error("pinnedFetch: no checked address to pin to");

  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options && (options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: pinned.address, family: pinned.family },
      ]);
    } else {
      callback(null, pinned.address, pinned.family);
    }
  };

  return async function pinnedFetch(input, init = {}) {
    const url = new URL(input);
    if (url.origin !== target.origin) {
      throw new Error(`pinnedFetch: ${url.origin} is not the validated origin ${target.origin}`);
    }
    const body = await bodyToBuffer(init.body);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    if (body && headers["content-length"] === undefined) {
      headers["content-length"] = String(body.byteLength);
    }
    const signal = init.signal ?? undefined;

    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

      const req = https.request(
        {
          protocol: "https:",
          hostname: target.hostname,
          servername: target.hostname,
          port: url.port ? Number(url.port) : 443,
          path: url.pathname + url.search,
          method: (init.method ?? "GET").toUpperCase(),
          headers,
          lookup,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", (e) => reject(fetchFailed(e)));
          res.on("end", () => {
            const status = res.statusCode ?? 502;
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
              else outHeaders.set(k, v);
            }
            const buf = Buffer.concat(chunks);
            resolve(
              new Response(NULL_BODY_STATUSES.has(status) ? null : buf, {
                status,
                statusText: res.statusMessage ?? "",
                headers: outHeaders,
              })
            );
          });
        }
      );

      const onAbort = () =>
        req.destroy(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", onAbort));
      req.on("error", (e) => {
        if (signal?.aborted) reject(signal.reason ?? e);
        else reject(fetchFailed(e));
      });

      if (body) req.write(body);
      req.end();
    });
  };
}
