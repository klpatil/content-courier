import { inspectProject } from "@/lib/cliPush";
import { isHostedPlatform, localTargetsEnabled, crossSiteReason } from "@/lib/localHost";
import { jsonError } from "@/lib/server";

export const runtime = "nodejs";

/**
 * Checks a local container project folder for the serialization route.
 * Body: { projectDir, localHost? }
 * Returns ProjectInfo: { projectDir, cliVersion, endpoints, hasLocalEndpoint, localEndpointName, localEndpointHost }.
 * Never returns tokens: .sitecore/user.json is read only for endpoint names/hosts/allowWrite.
 */
export async function POST(req: Request) {
  // CSRF guard: these routes act with the developer's local credentials.
  const crossSite = crossSiteReason(req.headers);
  if (crossSite) return Response.json({ error: crossSite }, { status: 403 });
  if (!localTargetsEnabled()) {
    return jsonError(
      isHostedPlatform()
        ? "Local targets are disabled on hosted platforms."
        : "Local targets are disabled. Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app.",
      403
    );
  }
  let body: { projectDir?: string; localHost?: string };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  if (!body.projectDir) return jsonError("projectDir is required", 400);
  try {
    return Response.json(await inspectProject(body.projectDir, { localHost: body.localHost }));
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }
}
