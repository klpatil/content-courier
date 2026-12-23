/**
 * Host validation for LOCAL (SitecoreAI container) targets.
 *
 * This module is the only door to loopback. A local host is accepted only when
 * ALL of the following hold, every time:
 *   1. ENABLE_LOCAL_TARGET=true, and no known hosting platform is detected;
 *   2. the URL is https;
 *   3. the hostname matches ALLOWED_LOCAL_HOST_SUFFIXES on a label boundary;
 *   4. every address the hostname resolves to is loopback.
 *
 * Pure: no `@/` imports, so it compiles standalone for `npm run test:local`.
 * Environment and DNS lookup are injectable for tests.
 */

type Env = Record<string, string | undefined>;

/**
 * CSRF guard for the local-target routes (they drive `dotnet sitecore ser push` with the
 * developer's stored CLI login, and device login). Returns a reason to reject, or null.
 *
 * A malicious page can send a cross-origin `no-cors` POST with a text/plain body, which
 * skips the CORS preflight. So we require all of:
 *   - Content-Type application/json — a cross-origin request with it must be preflighted,
 *     and these routes never answer a preflight with CORS headers;
 *   - Sec-Fetch-Site, when the browser sends it, is "same-origin";
 *   - Origin, when present, has the same host as the request's Host header.
 * Requests with neither header (curl, scripts) are not browser-driven, so not CSRF.
 */
export function crossSiteReason(headers: { get(name: string): string | null }): string | null {
  const contentType = (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return "Content-Type must be application/json";
  const site = headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return "Cross-site requests are not allowed";
  const origin = headers.get("origin");
  if (origin !== null) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return "Cross-site requests are not allowed";
    }
    const host = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
    if (!host || originHost !== host) return "Cross-site requests are not allowed";
  }
  return null;
}

function defaultEnv(): Env {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

const HOSTED_PLATFORM_VARS = [
  "VERCEL",
  "NETLIFY",
  "AWS_LAMBDA_FUNCTION_NAME",
  "WEBSITE_INSTANCE_ID",
  "K_SERVICE",
  "RENDER",
  "FLY_APP_NAME",
  "RAILWAY_ENVIRONMENT",
];

/** True when running on a known hosting platform (where loopback means the server's own internals). */
export function isHostedPlatform(env: Env = defaultEnv()): boolean {
  return HOSTED_PLATFORM_VARS.some((name) => {
    const v = env[name];
    return v !== undefined && v !== "";
  });
}

/** Local targets require ENABLE_LOCAL_TARGET=true and are forced off on hosted platforms. */
export function localTargetsEnabled(env: Env = defaultEnv()): boolean {
  const flag = (env.ENABLE_LOCAL_TARGET ?? "").trim().toLowerCase();
  return flag === "true" && !isHostedPlatform(env);
}

const DEFAULT_LOCAL_SUFFIXES = [".localhost"];

export function allowedLocalSuffixes(env: Env = defaultEnv()): string[] {
  const raw = env.ALLOWED_LOCAL_HOST_SUFFIXES;
  if (raw && raw.trim()) {
    const list = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (list.length) return list;
  }
  return DEFAULT_LOCAL_SUFFIXES;
}

/**
 * Label-boundary suffix match. ".localhost" matches "xmcloudcm.localhost" and
 * "a.xmcloudcm.localhost" but never "evil-localhost.com" or "xlocalhost".
 * A suffix given without a leading dot also matches the bare name itself.
 */
function matchesSuffix(hostname: string, suffix: string): boolean {
  const s = suffix.toLowerCase();
  if (s.startsWith(".")) {
    return hostname.length > s.length && hostname.endsWith(s);
  }
  return hostname === s || hostname.endsWith(`.${s}`);
}

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Expands an IPv6 address into 8 16-bit groups (embedded IPv4 tail supported). */
function parseIPv6(ip: string): number[] | null {
  let s = ip;
  // An embedded dotted IPv4 tail becomes two hex groups.
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    s =
      s.slice(0, lastColon + 1) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ":" +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (h: string): number[] | null => {
    if (h === "") return [];
    const gs = h.split(":");
    const out: number[] = [];
    for (const g of gs) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = toGroups(halves[1]);
  if (!rest) return null;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

/**
 * True only for 127.0.0.0/8, ::1, and IPv4-mapped ::ffff:127.x.x.x.
 * Everything else (private ranges, link-local/metadata, 0.0.0.0, ::) is false.
 */
export function isLoopbackAddress(ip: string): boolean {
  if (typeof ip !== "string") return false;
  let s = ip.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  if (!s) return false;

  if (!s.includes(":")) {
    const v4 = parseIPv4(s);
    return !!v4 && v4[0] === 127;
  }

  const g = parseIPv6(s);
  if (!g) return false;
  // ::1
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
  // ::ffff:127.x.x.x (IPv4-mapped)
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return g[6] >> 8 === 127;
  }
  return false;
}

export type LookupFn = (host: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: LookupFn = async (host) => {
  // Lazy import keeps this module free of node built-ins at load time.
  const dns = await import("node:dns/promises");
  return dns.lookup(host, { all: true });
};

/**
 * Validates a user-supplied LOCAL host and returns its origin
 * (e.g. "https://xmcloudcm.localhost"). Any path or query is discarded.
 * Throws an Error with a user-actionable message on any failure.
 */
export async function normalizeLocalHost(
  raw: string,
  opts: { env?: Env; lookup?: LookupFn } = {}
): Promise<string> {
  return (await resolveLocalHost(raw, opts)).origin;
}

export interface ResolvedLocalHost {
  /** e.g. "https://xmcloudcm.localhost" */
  origin: string;
  /** Lower-cased hostname, used for SNI and certificate verification. */
  hostname: string;
  /** The loopback addresses that were checked. Connect to one of THESE, never re-resolve. */
  addresses: { address: string; family: number }[];
}

/**
 * Same validation as normalizeLocalHost, but also returns the checked addresses so
 * the caller can pin the connection to them (closes the DNS-rebinding gap between
 * "check" and "connect").
 */
export async function resolveLocalHost(
  raw: string,
  opts: { env?: Env; lookup?: LookupFn } = {}
): Promise<ResolvedLocalHost> {
  const env = opts.env ?? defaultEnv();
  const lookup = opts.lookup ?? defaultLookup;

  if (isHostedPlatform(env)) {
    throw new Error(
      "Local targets are disabled on hosted platforms. Run Content Courier on your own machine " +
        "(npm run dev / npm run start) to transfer into local containers."
    );
  }
  if (!localTargetsEnabled(env)) {
    throw new Error(
      "Local targets are disabled. Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app."
    );
  }

  const input = String(raw ?? "").trim();
  let url: URL;
  try {
    url = new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    throw new Error(`Invalid host: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new Error("Only https hosts are allowed.");
  }
  if (url.username || url.password) {
    throw new Error("Host must not contain credentials.");
  }

  const hostname = url.hostname.toLowerCase();
  const suffixes = allowedLocalSuffixes(env);
  if (!suffixes.some((s) => matchesSuffix(hostname, s))) {
    throw new Error(
      `Local host ${hostname} is not in the local allowlist (${suffixes.join(", ")}). ` +
        "Set ALLOWED_LOCAL_HOST_SUFFIXES to override."
    );
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new Error(
      `Could not resolve ${hostname}. Add "127.0.0.1 ${hostname}" to your hosts file ` +
        "(C:\\Windows\\System32\\drivers\\etc\\hosts) and make sure the local containers are running."
    );
  }
  if (!addresses || addresses.length === 0) {
    throw new Error(
      `Could not resolve ${hostname}. Add "127.0.0.1 ${hostname}" to your hosts file ` +
        "(C:\\Windows\\System32\\drivers\\etc\\hosts) and make sure the local containers are running."
    );
  }
  const bad = addresses.filter((a) => !isLoopbackAddress(a.address));
  if (bad.length) {
    throw new Error(
      `Local host ${hostname} resolves to a non-loopback address (${bad
        .map((a) => a.address)
        .join(", ")}). Local targets must resolve only to 127.0.0.1 / ::1.`
    );
  }

  return { origin: url.origin, hostname, addresses };
}
