import { randomBytes } from "node:crypto";
import { pushModule, inspectProject } from "@/lib/cliPush";
import type { ExtractRoot } from "@/lib/extractTypes";
import { validateTrees } from "@/lib/importPaths";
import { isHostedPlatform, localTargetsEnabled, crossSiteReason } from "@/lib/localHost";
import { renderScsModule } from "@/lib/scsYaml";
import { jsonError, normalizeHost } from "@/lib/server";
import { extractTrees, makeGql, planSkippedPush, type SkippedItem } from "@/lib/sourceExtract";
import type { DataTree } from "@/lib/types";

export const runtime = "nodejs";
// Local-only route (never runs on a hosted platform), but keep the hint for completeness.
export const maxDuration = 300;

/** Minimum gap between streamed extract-progress lines. */
const PROGRESS_INTERVAL_MS = 150;

/**
 * LOCAL serialization route: cloud source → Authoring GraphQL → SCS YAML → `dotnet sitecore ser push`.
 *
 * Body: { sourceHost, sourceToken, dataTrees, database?, projectDir, localHost?, whatIf? }
 * Response: NDJSON stream, one event per line:
 *   { type: "step", id: "extract"|"render"|"push", state: "active"|"done"|"warn"|"error", detail? }
 *   { type: "log", line }                    (CLI output, already redacted)
 *   { type: "result", summary, warnings }    (last line on success)
 *   { type: "error", message }               (last line on failure)
 *
 * Media items (file items with a blob) are SKIPPED, not fatal: Serialization push can't carry
 * their binary yet. They are listed in one aggregated warning, counted in `summary.skipped`,
 * and the push step ends in "warn". In OverrideExistingTree trees each skipped item gets an
 * `Ignored` rule so the push can't delete the target's copy. If everything was skipped the CLI
 * is not run at all and the result is a 0/0/0 success with the warning.
 *
 * Invariants: the SOURCE is validated as cloud (normalizeHost) — direction lock. Rows go through
 * the single validator (validateTrees) so LatestWin can never reach the push. The CLI is spawned by
 * lib/cliPush.ts with an argument array (shell: false) and its staging folder is always cleaned up.
 */
export async function POST(req: Request) {
  // CSRF guard: these routes act with the developer's local credentials.
  const crossSite = crossSiteReason(req.headers);
  if (crossSite) return Response.json({ error: crossSite }, { status: 403 });
  if (!localTargetsEnabled()) {
    return jsonError(
      isHostedPlatform()
        ? "Local targets are disabled on hosted platforms. Run Content Courier on your own machine."
        : "Local targets are disabled. Set ENABLE_LOCAL_TARGET=true in .env.local and restart the app.",
      403
    );
  }

  let body: {
    sourceHost?: string;
    sourceToken?: string;
    dataTrees?: DataTree[];
    database?: string;
    projectDir?: string;
    localHost?: string;
    whatIf?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return jsonError("Invalid JSON body", 400);
  }
  const { sourceHost, sourceToken, dataTrees, projectDir } = body;
  if (!sourceHost || !sourceToken || !Array.isArray(dataTrees) || !dataTrees.length || !projectDir) {
    return jsonError("sourceHost, sourceToken, dataTrees and projectDir are required", 400);
  }
  const database = body.database || "master";

  let sourceOrigin: string;
  try {
    sourceOrigin = normalizeHost(sourceHost); // direction lock: source is always cloud
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }

  const check = validateTrees(dataTrees);
  if (check.blockedCount > 0) {
    return jsonError("One or more rows use MergeStrategy 'LatestWin', which is blocked.", 400);
  }
  const badEnum = check.issues.find((i) => i?.reason === "unknown-scope" || i?.reason === "unknown-merge-strategy");
  if (badEnum) return jsonError(`Invalid row: ${badEnum.message}.`, 400);
  if (!check.valid.length) return jsonError("No valid rows to transfer.", 400);
  const roots: ExtractRoot[] = check.valid.map((t) => ({
    path: t.ItemPath,
    scope: t.Scope,
    mergeStrategy: t.MergeStrategy as ExtractRoot["mergeStrategy"],
  }));

  // Fail fast (as JSON, before streaming) if the project isn't usable.
  let endpoint: string;
  let projectRoot: string;
  try {
    const info = await inspectProject(projectDir, { localHost: body.localHost });
    if (!info.hasLocalEndpoint || !info.localEndpointName) {
      return jsonError(
        "No writeable local endpoint found in the project's .sitecore/user.json. Run up.ps1 (or " +
          "`dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n default`).",
        400
      );
    }
    endpoint = info.localEndpointName;
    projectRoot = info.projectDir;
  } catch (e) {
    return jsonError((e as Error).message, 400);
  }

  const abort = new AbortController();
  req.signal.addEventListener("abort", () => abort.abort(), { once: true });
  const enc = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: Record<string, unknown>) => {
        try {
          controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
        } catch {
          /* client went away */
        }
      };
      const step = (id: string, state: string, detail?: string) => send({ type: "step", id, state, detail });
      try {
        // 1. Extract from the cloud source (read-only GraphQL). Media items are skipped.
        step("extract", "active");
        const gql = makeGql(sourceOrigin, sourceToken);
        const skipped: SkippedItem[] = [];
        // Progress fires twice per item; a 5,000-item run would send ~10k NDJSON lines and
        // ~10k client state updates. Emit at most every PROGRESS_INTERVAL_MS — the final
        // "done"/"warn" step below always reports the true totals.
        let lastProgress = 0;
        const extracted = await extractTrees(gql, roots, {
          database,
          signal: abort.signal,
          onSkip: (s) => skipped.push(s),
          onProgress: (p) => {
            const now = Date.now();
            if (now - lastProgress < PROGRESS_INTERVAL_MS) return;
            lastProgress = now;
            step(
              "extract",
              "active",
              `${p.extracted}/${p.found} item(s)${skipped.length ? `, ${skipped.length} media skipped` : ""}${p.currentPath ? ` — ${p.currentPath}` : ""}`
            );
          },
        });
        const plan = planSkippedPush(roots, extracted, skipped);
        const items = plan.items;
        const skippedWarnings = mediaWarnings(skipped, plan.notPushed);
        const skippedCount = skipped.length + plan.notPushed.length;
        step(
          "extract",
          skippedCount ? "warn" : "done",
          `${items.length} item(s)${skipped.length ? `, ${skipped.length} media skipped` : ""}${plan.notPushed.length ? `, ${plan.notPushed.length} under media not pushed` : ""}`
        );

        if (!items.length) {
          // Everything was media: nothing to push, so don't run the CLI. Not an error.
          step("render", "done", "Nothing to render — every selected item was skipped");
          step("push", "warn", "Nothing to push — every selected item was skipped");
          const summary = {
            items: 0, skipped: skippedCount, created: 0, updated: 0, deleted: 0,
            errors: [] as string[], warnings: skippedWarnings, whatIf: !!body.whatIf,
          };
          send({ type: "result", summary, warnings: summary.warnings });
          return;
        }

        // 2. Render serialization files (pure).
        step("render", "active");
        const namespace = `ContentCourier.Run-${randomBytes(4).toString("hex")}`;
        const mod = renderScsModule({ namespace, roots: plan.roots, items, database });
        if (plan.ignoreRules.size) mod.moduleJson = withIgnoreRules(mod.moduleJson, plan.ignoreRules);
        step("render", "done", `${mod.files.length} file(s)`);

        // 3. Push with the project's Sitecore CLI.
        step("push", "active", body.whatIf ? "Preview (what-if)…" : "Running dotnet sitecore ser push…");
        const res = await pushModule(mod, {
          projectDir: projectRoot,
          endpoint,
          whatIf: !!body.whatIf,
          signal: abort.signal,
          onLog: (line) => send({ type: "log", line }),
        });
        const s = res.summary;
        const summary = {
          items: items.length,
          skipped: skippedCount,
          created: s.created ?? 0,
          updated: s.updated ?? 0,
          deleted: s.deleted ?? 0,
          errors: s.errors ?? [],
          warnings: [...skippedWarnings, ...(s.warnings ?? [])],
          whatIf: !!body.whatIf,
        };
        if (!res.ok) {
          step("push", "error", summary.errors[0] ?? "Sitecore CLI push failed.");
          send({ type: "error", message: summary.errors.join(" | ") || "Sitecore CLI push failed.", summary });
        } else {
          const detail =
            `${body.whatIf ? "Preview: " : ""}${summary.created} created, ${summary.updated} updated, ${summary.deleted} deleted` +
            (skippedCount ? `, ${skippedCount} skipped` : "");
          step("push", summary.warnings.length ? "warn" : "done", detail);
          send({ type: "result", summary, warnings: summary.warnings });
        }
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
      } finally {
        controller.close();
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}

const MAX_LISTED = 20;

/** One aggregated warning line per kind, each followed by up to 20 paths then "…and K more". */
function mediaWarnings(skipped: SkippedItem[], notPushed: string[]): string[] {
  const list = (paths: string[]) => [
    ...paths.slice(0, MAX_LISTED).map((p) => `  ${p}`),
    ...(paths.length > MAX_LISTED ? [`  …and ${paths.length - MAX_LISTED} more`] : []),
  ];
  const out: string[] = [];
  if (skipped.length) {
    out.push(`Skipped ${skipped.length} media item(s) — media isn't supported by Serialization push yet:`);
    out.push(...list(skipped.map((s) => s.path)));
  }
  if (notPushed.length) {
    out.push(`Also not pushed: ${notPushed.length} item(s) below a skipped media item:`);
    out.push(...list(notPushed));
  }
  return out;
}

/**
 * Prepend `Ignored` rules to the includes of OverrideExistingTree roots (first match wins, so
 * they must precede any alias rules). Without them `ser push` (CreateUpdateAndDelete) would
 * delete the target's copy of every skipped media item, since it has no YAML file.
 */
function withIgnoreRules(moduleJson: string, rules: Map<string, string[]>): string {
  const key = (p: string) => "/" + p.split("/").filter(Boolean).join("/").toLowerCase();
  const byKey = new Map([...rules].map(([root, paths]) => [key(root), paths]));
  const mod = JSON.parse(moduleJson) as { items: { includes: { path: string; rules?: unknown[] }[] } };
  for (const inc of mod.items.includes) {
    const paths = byKey.get(key(inc.path));
    if (!paths?.length) continue;
    inc.rules = [...paths.map((path) => ({ path, scope: "Ignored" })), ...(inc.rules ?? [])];
  }
  return JSON.stringify(mod, null, 2) + "\n";
}
