import { jsonError } from "@/lib/server";
import { isHostedPlatform, localTargetsEnabled, crossSiteReason } from "@/lib/localHost";

export const runtime = "nodejs";

const AUTH_HOST = process.env.SITECORE_AUTH_HOST || "auth.sitecorecloud.io";
// Sitecore CLI's publicly documented device-login client id (recorded decision,
// docs/LOCAL-TRANSFER.md §16 #2). LOCAL_DEVICE_CLIENT_ID overrides it.
const DEFAULT_DEVICE_CLIENT_ID = "Chi8EwfFnEejksk3Sed9hlalGiM9B2v7";
const AUDIENCE = "https://api.sitecorecloud.io";
const SCOPE = "openid profile email offline_access";

function disabledMessage(): string {
  return isHostedPlatform()
    ? "Local targets are disabled on hosted platforms. Run Content Courier on your own machine to sign in to a local CM."
    : "Local targets are disabled. Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app.";
}

/**
 * Starts an OAuth 2.0 device authorization grant against Sitecore Cloud auth,
 * for signing in to a LOCAL target CM.
 * Body: {} (ignored)
 * Returns: { deviceCode, userCode, verificationUri, verificationUriComplete, interval, expiresIn }
 *
 * deviceCode goes back to the browser (held in memory there, single-use and
 * short-lived). It is never logged.
 */
export async function POST(req: Request) {
  // CSRF guard: these routes act with the developer's local credentials.
  const crossSite = crossSiteReason(req.headers);
  if (crossSite) return Response.json({ error: crossSite }, { status: 403 });
  if (!localTargetsEnabled()) return jsonError(disabledMessage(), 403);

  const clientId = (process.env.LOCAL_DEVICE_CLIENT_ID || "").trim() || DEFAULT_DEVICE_CLIENT_ID;

  let res: Response;
  try {
    res = await fetch(`https://${AUTH_HOST}/oauth/device/code`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, audience: AUDIENCE, scope: SCOPE }),
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return jsonError(`Device login start failed: could not reach ${AUTH_HOST} (${(e as Error).message})`, 502);
  }

  let data: Record<string, unknown> = {};
  let raw = "";
  try {
    raw = await res.text();
    data = raw ? JSON.parse(raw) : {};
  } catch {
    /* non-JSON body; handled below */
  }

  if (!res.ok) {
    const code = typeof data.error === "string" ? data.error : "";
    const desc = typeof data.error_description === "string" ? data.error_description : "";
    const clientRejected =
      code === "unauthorized_client" ||
      code === "invalid_client" ||
      (/client/i.test(desc) && /(unknown|invalid|not authorized|unauthorized|grant type)/i.test(desc));
    if (clientRejected) {
      return jsonError(
        `The device-login client id (${clientId}) was rejected by ${AUTH_HOST}: ${code || res.status}` +
          `${desc ? ` — ${desc}` : ""}. Set LOCAL_DEVICE_CLIENT_ID to a client id that allows the ` +
          "device-code grant, or use the paste-token option.",
        502
      );
    }
    const detail = desc || code || (raw.trim().startsWith("<") ? "(HTML error page)" : raw.slice(0, 300));
    return jsonError(`Device login start failed (${res.status} ${res.statusText}) ${detail}`.trim(), 502);
  }

  if (typeof data.device_code !== "string" || typeof data.user_code !== "string") {
    return jsonError("Device login start failed: unexpected response from the auth server.", 502);
  }

  return Response.json({
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete: data.verification_uri_complete ?? data.verification_uri,
    interval: typeof data.interval === "number" ? data.interval : 5,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 900,
  });
}
