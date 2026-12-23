import { randomUUID } from "node:crypto";
import { inspectProject } from "@/lib/cliPush";
import { bearer, jsonError } from "@/lib/server";
import { isHostedPlatform, localTargetsEnabled, resolveLocalHost, crossSiteReason } from "@/lib/localHost";
import { createPinnedFetch } from "@/lib/pinnedFetch";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export const runtime = "nodejs";
export const maxDuration = 60;

type CheckStatus = "ok" | "warn" | "fail" | "skip";
type Check = { id: string; label: string; status: CheckStatus; detail: string; fix?: string };

const CONTENT_TRANSFER_PREFIX = "/sitecore/api/content/transfer/v1";
const ITEM_TRANSFER_PREFIX = "/sitecore/shell/api/v3/ItemsTransfer";

const REACH_TIMEOUT_MS = 20000;
// Kept short so the worst case (20s + 3 × 12s) stays under maxDuration.
const PROBE_TIMEOUT_MS = 12000;
const EXPIRY_WARN_SECONDS = 5 * 60;

const CHECKS: { id: string; label: string }[] = [
  { id: "enabled", label: "Local targets enabled on this server" },
  { id: "host", label: "Host is allowed and resolves to loopback" },
  { id: "reach+tls", label: "CM reachable over trusted HTTPS" },
  { id: "contentTransferApi", label: "Content Transfer API present" },
  { id: "itemTransferApi", label: "Item Transfer API present" },
  { id: "token", label: "Token accepted by the local CM" },
  { id: "blobStorage", label: "Blob storage on the local CM (needed only for Direct relay)" },
  { id: "project", label: "Local container project (needed for Serialization push)" },
];

/** The checks each delivery method actually depends on. */
const METHOD_CHECKS: Record<"serialize" | "relay", string[]> = {
  serialize: ["enabled", "host", "reach+tls", "project"],
  relay: ["enabled", "host", "reach+tls", "contentTransferApi", "itemTransferApi", "token", "blobStorage"],
};

const UNTRUSTED_CERT_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
]);

const CA_FIX =
  "Trust the local certificate authority: in PowerShell run " +
  '`$env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\\rootCA.pem"` and then start the app (npm run dev / ' +
  "npm run start) from that same shell. NODE_EXTRA_CA_CERTS is read only when Node starts, so it must " +
  "be set in the shell — putting it in .env / .env.local does NOT work. Never disable TLS verification.";

/** Walks err → err.cause → … collecting the first `code` found (undici wraps socket errors). */
function errorCode(err: unknown): string {
  let e: unknown = err;
  for (let i = 0; i < 5 && e && typeof e === "object"; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return "";
}

function isTimeout(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  const code = errorCode(err);
  return name === "TimeoutError" || name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT";
}

async function probe(f: FetchFn, url: string, timeoutMs: number, headers?: HeadersInit): Promise<Response> {
  // Local probes go through the pinned fetch (connects to the checked loopback address,
  // never follows redirects).
  return f(url, {
    method: "GET",
    redirect: "manual",
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 2000);
  } catch {
    return "";
  }
}

const isRedirect = (s: number) => s >= 300 && s < 400;
const DENIED_RE = /Authorization has been denied/i;

/** Decodes the JWT `exp` claim without verifying the signature. Returns seconds-since-epoch or null. */
function jwtExp(token: string): number | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

function describeNetworkError(err: unknown): Pick<Check, "status" | "detail" | "fix"> {
  const code = errorCode(err);
  if (UNTRUSTED_CERT_CODES.has(code)) {
    const extra = process.env.NODE_EXTRA_CA_CERTS
      ? ` NODE_EXTRA_CA_CERTS is currently set to "${process.env.NODE_EXTRA_CA_CERTS}" — check it points at mkcert's rootCA.pem and that the CM certificate was issued by that CA.`
      : "";
    return {
      status: "fail",
      detail: `Node does not trust the local CM's TLS certificate (${code}).${extra}`,
      fix: CA_FIX,
    };
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return {
      status: "fail",
      detail: "The CM's TLS certificate does not cover this hostname (ERR_TLS_CERT_ALTNAME_INVALID).",
      fix: "Use the hostname the local certificate was issued for (e.g. https://xmcloudcm.localhost), or regenerate the certificates with your project's init script.",
    };
  }
  if (code === "CERT_HAS_EXPIRED") {
    return {
      status: "fail",
      detail: "The CM's TLS certificate has expired (CERT_HAS_EXPIRED).",
      fix: "Regenerate the local certificates (mkcert) with your project's init script and restart the containers.",
    };
  }
  if (code === "ECONNREFUSED") {
    return {
      status: "fail",
      detail: "Connection refused — nothing is listening on that host and port.",
      fix: "Is Docker running? `docker ps` should list the traefik and cm containers. Start them with up.ps1.",
    };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return {
      status: "fail",
      detail: `Hostname could not be resolved (${code}).`,
      fix: "Add the host to C:\\Windows\\System32\\drivers\\etc\\hosts (127.0.0.1 xmcloudcm.localhost), or run up.ps1, which does it.",
    };
  }
  if (isTimeout(err)) {
    return {
      status: "warn",
      detail: "The CM did not answer in time.",
      fix: "The CM may still be starting — first boot after up.ps1 can take several minutes. Wait and retry.",
    };
  }
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") {
    return {
      status: "warn",
      detail: `The connection was reset (${code}). The CM or Traefik may be restarting.`,
      fix: "Wait a minute and retry. If it persists, check `docker ps` and the traefik/cm container logs.",
    };
  }
  return {
    status: "fail",
    detail: `Request failed${code ? ` (${code})` : ""}: ${(err as Error)?.message ?? String(err)}`,
  };
}

/**
 * Self-service diagnostics for a LOCAL target CM.
 * Body: { host: string, token?: string }
 * Returns 200 { checks: Array<{ id, label, status: "ok"|"warn"|"fail"|"skip", detail, fix? }> }.
 * Checks run in order; after a blocking failure the dependent checks are "skip".
 * The token is never echoed back.
 */
export async function POST(req: Request) {
  // CSRF guard: these routes act with the developer's local credentials.
  const crossSite = crossSiteReason(req.headers);
  if (crossSite) return Response.json({ error: crossSite }, { status: 403 });
  let body: { host?: unknown; token?: unknown; projectDir?: unknown; method?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const host = typeof body.host === "string" ? body.host : "";
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const projectDir = typeof body.projectDir === "string" ? body.projectDir.trim() : "";
  // Which delivery method is being checked. Each method only needs (and only shows) its own checks;
  // omitted → every check (backward compatible).
  const method = body.method === "serialize" || body.method === "relay" ? body.method : null;
  const relevant = new Set(method ? METHOD_CHECKS[method] : CHECKS.map((c) => c.id));

  const results = new Map<string, Omit<Check, "id" | "label">>();
  const set = (id: string, r: Omit<Check, "id" | "label">) => results.set(id, r);
  const respond = (skipReason = "Skipped — an earlier check must pass first.") =>
    Response.json({
      method,
      checks: CHECKS.filter(({ id }) => relevant.has(id)).map(({ id, label }) => ({
        id,
        label,
        ...(results.get(id) ?? { status: "skip" as const, detail: skipReason }),
      })),
    });

  // 1 — feature flag
  if (!localTargetsEnabled()) {
    set(
      "enabled",
      isHostedPlatform()
        ? {
            status: "fail",
            detail: "This server runs on a hosted platform, where local targets are always disabled.",
            fix: "Run Content Courier on your own machine (npm run dev / npm run start) to transfer into local containers.",
          }
        : {
            status: "fail",
            detail: "Local targets are disabled on this server.",
            fix: "Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app (no rebuild needed).",
          }
    );
    return respond();
  }
  set("enabled", { status: "ok", detail: "ENABLE_LOCAL_TARGET=true." });

  // Project check is independent of the CM checks, so run it up front (displayed last).
  if (projectDir) {
    try {
      const info = await inspectProject(projectDir, { localHost: host || undefined });
      if (!info.cliVersion) {
        set("project", {
          status: "fail",
          detail: `${info.projectDir}: Sitecore CLI not found in .config/dotnet-tools.json.`,
          fix: "Run `dotnet tool restore` in the project folder.",
        });
      } else if (!info.hasLocalEndpoint) {
        set("project", {
          status: "fail",
          detail: `${info.projectDir}: no writeable endpoint for the local CM in .sitecore/user.json (found: ${info.endpoints.join(", ") || "none"}).`,
          fix: "Run up.ps1, or `dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n default` in the project folder.",
        });
      } else {
        set("project", {
          status: "ok",
          detail: `Sitecore CLI ${info.cliVersion}; pushes via endpoint "${info.localEndpointName}" (${info.localEndpointHost}).`,
        });
      }
    } catch (e) {
      set("project", {
        status: "fail",
        detail: `Not a usable local container project: ${projectDir}`,
        fix: (e as Error).message,
      });
    }
  } else {
    set(
      "project",
      method === "serialize"
        ? {
            status: "fail",
            detail: "No local container project folder entered.",
            fix: "Enter the folder that contains sitecore.json and .sitecore/user.json (the one you run up.ps1 from).",
          }
        : { status: "skip", detail: "Enter the local container project folder to check it." }
    );
  }

  // 2 — host allowlist + loopback resolution
  let origin: string;
  let localFetch: FetchFn;
  try {
    const resolved = await resolveLocalHost(host);
    origin = resolved.origin;
    localFetch = createPinnedFetch(resolved);
  } catch (e) {
    set("host", { status: "fail", detail: `Host rejected: ${host || "(empty)"}`, fix: (e as Error).message });
    return respond();
  }
  set("host", { status: "ok", detail: `${origin} resolves only to loopback.` });

  // 3 — TCP + TLS reachability
  try {
    const res = await probe(localFetch, `${origin}/`, REACH_TIMEOUT_MS);
    await safeText(res);
    if (res.status >= 500) {
      set("reach+tls", {
        status: "warn",
        detail: `HTTPS works, but the server answered ${res.status} ${res.statusText}.`,
        fix: "Traefik is up but the CM is not ready yet — first boot can take several minutes. Retry shortly.",
      });
    } else {
      set("reach+tls", { status: "ok", detail: `HTTPS connection trusted (HTTP ${res.status}).` });
    }
  } catch (e) {
    const r = describeNetworkError(e);
    set("reach+tls", r);
    // A timeout means every later probe would also time out; stop here.
    return respond(r.status === "warn" ? "Skipped — retry once the CM responds." : undefined);
  }

  // Serialization push only needs a reachable CM plus the project (checked above): the CLI
  // talks to the CM itself with its own login. Transfer APIs, token and blob storage don't apply.
  if (method === "serialize") return respond();

  // 4 — Content Transfer API (unauthenticated; 401/403 means the route exists)
  try {
    const res = await probe(localFetch, `${origin}${CONTENT_TRANSFER_PREFIX}/transfers/${randomUUID()}/status`, PROBE_TIMEOUT_MS);
    await safeText(res);
    const location = res.headers.get("location") || "";
    if (res.status === 401 || res.status === 403) {
      set("contentTransferApi", { status: "ok", detail: `Route present (HTTP ${res.status} without a token, as expected).` });
    } else if ((isRedirect(res.status) && /notfound/i.test(location)) || res.status === 404) {
      set("contentTransferApi", {
        status: "fail",
        detail: `This CM image doesn't expose the Content Transfer API (HTTP ${res.status}${location ? ` → ${location}` : ""}).`,
        fix: "Update the local CM base image to a version that includes the Content Transfer API.",
      });
    } else if (res.status >= 500) {
      set("contentTransferApi", {
        status: "warn",
        detail: `CM answered ${res.status} ${res.statusText}.`,
        fix: "The CM may still be starting. Retry in a minute.",
      });
    } else {
      set("contentTransferApi", {
        status: "warn",
        detail: `Unexpected response HTTP ${res.status}${location ? ` → ${location}` : ""}.`,
      });
    }
  } catch (e) {
    set("contentTransferApi", describeNetworkError(e));
  }

  // 5 — Item Transfer API (unauthenticated; denied means the route exists)
  let itemApiPresent = false;
  try {
    const res = await probe(localFetch, `${origin}${ITEM_TRANSFER_PREFIX}/sources/blobs`, PROBE_TIMEOUT_MS);
    const text = await safeText(res);
    const location = res.headers.get("location") || "";
    if (res.status === 401 || res.status === 403 || (isRedirect(res.status) && DENIED_RE.test(text))) {
      itemApiPresent = true;
      set("itemTransferApi", { status: "ok", detail: `Route present (HTTP ${res.status}, authorization denied without a token).` });
    } else if (res.status === 404 || (isRedirect(res.status) && /notfound/i.test(location))) {
      set("itemTransferApi", {
        status: "fail",
        detail: `This CM image doesn't expose the Item Transfer API (HTTP ${res.status}).`,
        fix: "Update the local CM base image to a version that includes the Item Transfer API (ItemsTransfer v3).",
      });
    } else if (res.status === 200) {
      itemApiPresent = true;
      set("itemTransferApi", { status: "ok", detail: "Route present (HTTP 200)." });
    } else if (res.status >= 500) {
      set("itemTransferApi", {
        status: "warn",
        detail: `CM answered ${res.status} ${res.statusText}.`,
        fix: "The CM may still be starting. Retry in a minute.",
      });
    } else {
      set("itemTransferApi", {
        status: "warn",
        detail: `Unexpected response HTTP ${res.status}${location ? ` → ${location}` : ""}.`,
      });
    }
  } catch (e) {
    set("itemTransferApi", describeNetworkError(e));
  }

  // 6 — token accepted (cheap authenticated GET)
  if (!token) {
    set("token", { status: "skip", detail: "Sign in to check." });
    set("blobStorage", {
      status: "skip",
      detail: "Sign in to check. Not needed for Serialization push.",
    });
    return respond();
  }
  if (!itemApiPresent) {
    // Every other check is set; "token" falls through to skip.
    return respond("Skipped — the Item Transfer API check must pass first.");
  }

  const exp = jwtExp(token);
  const now = Math.floor(Date.now() / 1000);
  if (exp !== null && exp <= now) {
    set("token", {
      status: "fail",
      detail: "Token has expired.",
      fix: "Sign in again.",
    });
    return respond();
  }

  try {
    const res = await probe(localFetch, `${origin}${ITEM_TRANSFER_PREFIX}/sources/blobs`, PROBE_TIMEOUT_MS, bearer(token));
    const text = await safeText(res);
    const denied = DENIED_RE.test(text);
    if (res.status === 200) {
      if (exp !== null && exp - now < EXPIRY_WARN_SECONDS) {
        const mins = Math.max(0, Math.floor((exp - now) / 60));
        set("token", {
          status: "warn",
          detail: `Token accepted, but it expires in about ${mins} minute${mins === 1 ? "" : "s"}.`,
          fix: "Sign in again before starting a transfer so it does not expire mid-relay.",
        });
      } else {
        set("token", {
          status: "ok",
          detail: exp !== null ? `Token accepted (expires ${new Date(exp * 1000).toISOString()}).` : "Token accepted.",
        });
      }
    } else if (res.status === 401 || res.status === 403 || isRedirect(res.status)) {
      // A 302 here is the CM's "Authorization has been denied" redirect.
      set("token", {
        status: "fail",
        detail: `Token rejected by the local CM (HTTP ${res.status}${denied ? ", authorization denied" : ""}).`,
        fix: "Sign in again. The token must be issued for the Sitecore Cloud organization this local project belongs to.",
      });
    } else {
      set("token", {
        status: "warn",
        detail: `Unexpected response HTTP ${res.status} ${res.statusText} for an authenticated request.`,
        fix: res.status >= 500 ? "The CM may still be starting. Retry in a minute." : undefined,
      });
    }
  } catch (e) {
    set("token", describeNetworkError(e));
  }

  // 7 — blob storage (decides whether Direct relay can work). Only meaningful with an accepted token.
  const tokenOk = results.get("token")?.status === "ok" || results.get("token")?.status === "warn";
  if (tokenOk) set("blobStorage", await checkBlobStorage(localFetch, origin, token));

  return respond();
}

const BLOB_MISSING_RE = /Cannot read blob data|Blob validation failed|Cannot initialize blob|container name is invalid/i;

/**
 * Read-only blob-storage probe: ask for the state of a blob that does not exist
 * (GET /sources/blobs/{name}). Without blob storage the CM's blob provider fails
 * ("500 Cannot read blob data." — see docs/LOCAL-TRANSFER-SPIKE.md); with storage
 * configured a missing blob is a plain 404. Nothing is created either way.
 * (A consume-of-missing-file probe does NOT work: the CM checks file existence before blob.)
 */
async function checkBlobStorage(
  f: FetchFn,
  origin: string,
  token: string
): Promise<Omit<Check, "id" | "label">> {
  const probeName = `content-courier-blob-probe-${randomUUID()}.raif`;
  try {
    const res = await f(`${origin}${ITEM_TRANSFER_PREFIX}/sources/blobs/${encodeURIComponent(probeName)}`, {
      method: "GET",
      headers: bearer(token),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await safeText(res);
    if (BLOB_MISSING_RE.test(text)) {
      return {
        status: "warn",
        detail: "No blob storage on this CM (default local setup). Use Serialization push.",
        fix: "Nothing to fix for Serialization push. Direct relay would need Azure Blob Storage configured on the local CM.",
      };
    }
    if (res.status === 401 || res.status === 403 || isRedirect(res.status)) {
      return { status: "skip", detail: `Could not check (HTTP ${res.status}).` };
    }
    if (res.status === 404) {
      return {
        status: "ok",
        detail: "Blob storage is configured (a missing blob returned 404). Direct relay is available.",
      };
    }
    // Anything else is inconclusive — never unlock Direct relay on a guess.
    return {
      status: "skip",
      detail: `Could not determine blob storage (HTTP ${res.status}${res.status >= 500 ? "; the CM may still be starting" : ""}). Use Serialization push.`,
    };
  } catch (e) {
    return describeNetworkError(e);
  }
}
