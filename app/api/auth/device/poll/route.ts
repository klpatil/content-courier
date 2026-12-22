import { jsonError } from "@/lib/server";
import { isHostedPlatform, localTargetsEnabled, crossSiteReason } from "@/lib/localHost";

export const runtime = "nodejs";

const AUTH_HOST = process.env.SITECORE_AUTH_HOST || "auth.sitecorecloud.io";
// Must match app/api/auth/device/start — the token request needs the same client id.
const DEFAULT_DEVICE_CLIENT_ID = "Chi8EwfFnEejksk3Sed9hlalGiM9B2v7";

function disabledMessage(): string {
  return isHostedPlatform()
    ? "Local targets are disabled on hosted platforms. Run Content Courier on your own machine to sign in to a local CM."
    : "Local targets are disabled. Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app.";
}

/**
 * Polls the device authorization grant once.
 * Body: { deviceCode: string }
 * Returns one of:
 *   { status: "ok", accessToken, expiresIn }
 *   { status: "pending" }   — user has not finished signing in yet
 *   { status: "slow_down" } — poll less often (add 5s to the interval)
 *   { status: "expired" }   — device code expired; start again
 *   { status: "denied" }    — user declined
 * Any other upstream error → 502 { error }.
 */
export async function POST(req: Request) {
  // CSRF guard: these routes act with the developer's local credentials.
  const crossSite = crossSiteReason(req.headers);
  if (crossSite) return Response.json({ error: crossSite }, { status: 403 });
  if (!localTargetsEnabled()) return jsonError(disabledMessage(), 403);

  let body: { deviceCode?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const deviceCode = typeof body.deviceCode === "string" ? body.deviceCode.trim() : "";
  if (!deviceCode) return jsonError("deviceCode is required", 400);

  const clientId = (process.env.LOCAL_DEVICE_CLIENT_ID || "").trim() || DEFAULT_DEVICE_CLIENT_ID;

  let res: Response;
  try {
    res = await fetch(`https://${AUTH_HOST}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: clientId,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return jsonError(`Device login poll failed: could not reach ${AUTH_HOST} (${(e as Error).message})`, 502);
  }

  let data: Record<string, unknown> = {};
  let raw = "";
  try {
    raw = await res.text();
    data = raw ? JSON.parse(raw) : {};
  } catch {
    /* non-JSON body; handled below */
  }

  if (res.ok && typeof data.access_token === "string") {
    return Response.json({
      status: "ok",
      accessToken: data.access_token,
      expiresIn: typeof data.expires_in === "number" ? data.expires_in : undefined,
    });
  }

  switch (data.error) {
    case "authorization_pending":
      return Response.json({ status: "pending" });
    case "slow_down":
      return Response.json({ status: "slow_down" });
    case "expired_token":
      return Response.json({ status: "expired" });
    case "access_denied":
      return Response.json({ status: "denied" });
  }

  const desc = typeof data.error_description === "string" ? data.error_description : "";
  const code = typeof data.error === "string" ? data.error : "";
  const detail =
    [code, desc].filter(Boolean).join(": ") ||
    (raw.trim().startsWith("<") ? "(HTML error page)" : raw.slice(0, 300));
  return jsonError(`Device login poll failed (${res.status} ${res.statusText}) ${detail}`.trim(), 502);
}
