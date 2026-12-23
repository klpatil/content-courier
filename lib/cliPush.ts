/**
 * Deliver a generated Sitecore Content Serialization (SCS) module into a LOCAL CM by
 * driving the developer's own Sitecore CLI (`dotnet sitecore ser push`).
 *
 * SERVER-ONLY (node:child_process / node:fs). Never import from a "use client" module.
 *
 * Why the module is staged INSIDE the user's project (and not in a temp folder):
 *   `--config <dir>` makes the CLI resolve endpoints from `<dir>/.sitecore/user.json`
 *   only — a temp root fails with "Environment default was not defined". Making that work
 *   would mean copying or linking user.json (access + refresh tokens) out of the project,
 *   and a token refresh written to the copy could rotate the user's real refresh token.
 *   So instead: the module is written to a uniquely named folder under one of the
 *   project's own module globs (e.g. `authoring/items/content-courier-<runId>/`), pushed
 *   with `-i <namespace>` so ONLY that module is touched, and the folder is removed in a
 *   `finally`. Stale folders left by a crashed server are swept on the next push (they
 *   carry a marker file).
 *
 * Security: the CLI is spawned with an argument array and `shell: false`; every
 * user-supplied value (namespace, endpoint, project dir, file paths) is validated first.
 * user.json is read only to list endpoint names / hosts / allowWrite — tokens are never
 * returned, logged or copied. Every log line is passed through `redactSecrets`.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------

export interface PushModuleInput {
  namespace: string;
  moduleFileName: string;
  moduleJson: string;
  /** relPath is relative to the module folder (the folder holding the .module.json). */
  files: { relPath: string; content: string }[];
}

export interface ProjectInfo {
  projectDir: string;
  /** sitecore.cli version pinned in .config/dotnet-tools.json. */
  cliVersion: string | null;
  endpoints: string[];
  hasLocalEndpoint: boolean;
  localEndpointName: string | null;
  localEndpointHost: string | null;
}

export interface PushSummary {
  created?: number;
  updated?: number;
  deleted?: number;
  errors: string[];
  /** Per-item `[Batch N]` notices the CLI prints while applying (e.g. "doesn't have any fields"). */
  warnings?: string[];
  /** CLI confirmed "Changes have been applied to Sitecore endpoint ..." (never true for --what-if). */
  applied?: boolean;
}

export interface PushResult {
  ok: boolean;
  exitCode: number | null;
  summary: PushSummary;
  log: string[];
}

export interface PushOptions {
  projectDir: string;
  endpoint: string;
  whatIf?: boolean;
  timeoutMs?: number;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
}

/** Endpoint as listed from user.json — deliberately has NO token fields. */
export interface EndpointInfo {
  name: string;
  host: string | null;
  allowWrite: boolean;
  ref: string | null;
}

export const DEFAULT_LOCAL_HOST = "https://xmcloudcm.localhost";
export const DEFAULT_PUSH_TIMEOUT_MS = 10 * 60 * 1000;
export const STAGING_PREFIX = "content-courier-";
export const STAGING_MARKER = ".content-courier-staging";
/** Files written concurrently into the staging folder. */
const STAGING_WRITE_CONCURRENCY = 16;
const STALE_STAGING_MS = 60 * 60 * 1000;

export const AUTH_HINT =
  "The Sitecore CLI is not authenticated for this endpoint. Run `dotnet sitecore cloud login` in the project folder, then retry.";

// ---------------------------------------------------------------------------------------
// Pure helpers (exported for lib/cliPush.test.ts)
// ---------------------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.\-]{0,127}$/;

/** SCS module namespace: letters, digits, dots, dashes. No wildcards (it becomes `-i`). */
export function isValidNamespace(ns: unknown): ns is string {
  return typeof ns === "string" && NAME_RE.test(ns) && !ns.includes("..");
}

/** CLI endpoint (environment) name: same alphabet as a namespace. */
export function isValidEndpointName(name: unknown): name is string {
  return typeof name === "string" && NAME_RE.test(name);
}

export function isValidModuleFileName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,150}\.module\.json$/.test(name) &&
    !name.includes("..")
  );
}

/**
 * A relPath may only point INSIDE the module folder: no absolute paths, no drive letters,
 * no UNC, no `..` segments, no empty / `.` segments, no NUL, no characters Windows rejects.
 */
export function isSafeRelPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 400) return false;
  if (rel.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(rel)) return false; // drive letter (C:foo or C:\foo)
  if (rel.startsWith("/") || rel.startsWith("\\")) return false; // absolute / UNC
  if (/[<>:"|?*\x00-\x1f]/.test(rel)) return false;
  const segs = rel.split(/[\\/]/);
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") return false;
    if (/[. ]$/.test(s)) return false; // Windows silently strips trailing dot/space
  }
  return true;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/** Remove anything that looks like a credential before a line is logged or returned. */
export function redactSecrets(s: string): string {
  return s
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[REDACTED-JWT]")
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(
      /(["']?\b(?:access_?token|refresh_?token|id_?token|client_?secret|password|secret)\b["']?\s*[:=]\s*["']?)[^"'\s,;}]+/gi,
      "$1[REDACTED]",
    );
}

/** Lowercased `scheme://host[:port]`, or null when not a URL. */
export function normalizeHostForCompare(host: string | null | undefined): string | null {
  if (!host) return null;
  try {
    const u = new URL(host.includes("://") ? host : `https://${host}`);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/** Parse user.json text into endpoint names/hosts/allowWrite. Never returns tokens. */
export function parseUserJsonEndpoints(text: string): EndpointInfo[] {
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const eps = (j as { endpoints?: unknown })?.endpoints;
  if (!eps || typeof eps !== "object") return [];
  const out: EndpointInfo[] = [];
  for (const [name, raw] of Object.entries(eps as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    out.push({
      name,
      host: typeof e.host === "string" ? e.host : null,
      allowWrite: e.allowWrite === true,
      ref: typeof e.ref === "string" ? e.ref : null,
    });
  }
  return out;
}

/** First endpoint whose host matches `localHost` and that allows writes. */
export function pickLocalEndpoint(
  endpoints: EndpointInfo[],
  localHost: string = DEFAULT_LOCAL_HOST,
): EndpointInfo | null {
  const want = normalizeHostForCompare(localHost);
  if (!want) return null;
  const matches = endpoints.filter((e) => e.allowWrite && normalizeHostForCompare(e.host) === want);
  // Prefer the conventional "default" name when several match.
  return matches.find((e) => e.name.toLowerCase() === "default") ?? matches[0] ?? null;
}

export function isLocalhostHost(host: string | null): boolean {
  const n = normalizeHostForCompare(host);
  if (!n) return false;
  const h = new URL(n).hostname;
  return h === "localhost" || h.endsWith(".localhost");
}

/**
 * From sitecore.json `modules` globs, the folder prefixes of the recursive ones
 * (`authoring/items/**\/*.module.json` → `authoring/items`). Only prefixes made of plain
 * path segments are returned, so a staged folder below them is guaranteed to match.
 */
export function moduleGlobBases(modules: unknown): string[] {
  if (!Array.isArray(modules)) return [];
  const out: string[] = [];
  for (const g of modules) {
    if (typeof g !== "string") continue;
    const norm = g.replace(/\\/g, "/").replace(/^\.\//, "");
    const m = /^(.*?)\/?\*\*\/\*\.module\.json$/.exec(norm);
    if (!m) continue;
    const base = m[1];
    if (base === "") {
      out.push("");
      continue;
    }
    if (!base.split("/").every((s) => /^[A-Za-z0-9._ -]+$/.test(s) && s !== "." && s !== "..")) continue;
    out.push(base);
  }
  return out;
}

/** Arguments after `dotnet`. Pure so the exact command line is testable. */
export function buildPushArgs(o: { namespace: string; endpoint: string; projectDir: string; whatIf?: boolean }): string[] {
  const args = ["sitecore", "ser", "push", "-i", o.namespace, "-n", o.endpoint, "-c", o.projectDir];
  if (o.whatIf) args.push("--what-if");
  return args;
}

// HTTP status codes only when they read as statuses ("status code 401", "(401)") — a bare
// number could be an item count ("Discovered 500 changes").
const HTTP_AUTH_RE = /\b(?:HTTP|status|code|response)\b[^0-9\n]{0,20}\b40[13]\b|\(40[13]\)/i;
const HTTP_FAIL_RE = /\b(?:HTTP|status|code|response)\b[^0-9\n]{0,20}\b(?:40\d|5\d\d)\b|\((?:40[13]|50[0-4])\)/i;

/**
 * Summarise CLI output. Change lines look like
 *   `[master] [A] /sitecore/content/foo (0c17eaa2-...)`
 * with A=added, U=updated, D=deleted, R=renamed, M=moved (R/M counted as updated).
 */
export function parsePushOutput(lines: string[]): PushSummary & { authProblem: boolean; matchedModules: string[] | null } {
  let created = 0;
  let updated = 0;
  let deleted = 0;
  let sawChange = false;
  const errors: string[] = [];
  const warnings: string[] = [];
  let applied = false;
  let authProblem = false;
  let matchedModules: string[] | null = null;

  for (const raw of lines) {
    const line = stripAnsi(raw).trim();
    if (!line) continue;
    // Our own bookkeeping lines (command echo, staging notice) are never CLI errors.
    if (line.startsWith("> ") || line.startsWith("Staged ") || line.startsWith("Removed stale staging")) continue;

    const mm = /^Matched module configurations:\s*(.*)$/i.exec(line);
    if (mm) {
      matchedModules = mm[1].split(",").map((s) => s.trim()).filter(Boolean);
      continue;
    }

    const ch = /^\[[^\]]+\]\s+\[([A-Z])\]\s+/.exec(line);
    if (ch) {
      sawChange = true;
      const op = ch[1];
      if (op === "A") created++;
      else if (op === "U" || op === "R" || op === "M") updated++;
      else if (op === "D") deleted++;
      continue;
    }

    if (
      HTTP_AUTH_RE.test(line) ||
      /\bunauthori[sz]ed\b|was not defined\. Use the login command|\blogin command\b|token (?:has )?expired|invalid_grant|refresh token/i.test(
        line,
      )
    ) {
      authProblem = true;
    }

    if (/Changes have been applied to Sitecore endpoint/i.test(line)) {
      applied = true;
      continue;
    }

    if (/^no errors\b/i.test(line) || /\b0 errors?\b/i.test(line)) continue;
    // Per-item notices while applying, e.g.
    // `[master] [Batch 1] Item /sitecore/content/x {guid} with language: (en) in version: (1) doesn't have any fields.`
    // The item path is user content: an item named "Error" or "500 Error Page" must not turn
    // a notice into an error, so scan the line with the path (up to its {guid}) blanked out.
    const isBatchNotice = /^\[[^\]]+\]\s+\[Batch \d+\]/i.test(line);
    const scan = isBatchNotice ? line.replace(/\/sitecore\/.*?\{[0-9a-f-]{36}\}/gi, "<item>") : line;
    if (
      /\b(error|errors|exception|failed|failure|fatal)\b/i.test(scan) ||
      /was not defined/i.test(scan) ||
      HTTP_FAIL_RE.test(scan)
    ) {
      errors.push(redactSecrets(line));
      continue;
    }
    if (isBatchNotice) warnings.push(redactSecrets(line));
  }

  const summary: PushSummary & { authProblem: boolean; matchedModules: string[] | null } = {
    errors,
    warnings,
    applied,
    authProblem,
    matchedModules,
  };
  if (sawChange || lines.some((l) => /Discovered \d+ changes/i.test(l))) {
    summary.created = created;
    summary.updated = updated;
    summary.deleted = deleted;
  }
  return summary;
}

/** Folder name for one staged run. */
export function stagingFolderName(runId: string): string {
  return `${STAGING_PREFIX}${runId}`;
}

export function isStagingFolderName(name: string): boolean {
  return new RegExp(`^${STAGING_PREFIX}[a-f0-9]{12}$`).test(name);
}

// ---------------------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------------------

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p: string): Promise<unknown> {
  const text = await fs.readFile(p, "utf8");
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

async function readEndpoints(projectDir: string): Promise<EndpointInfo[]> {
  const p = path.join(projectDir, ".sitecore", "user.json");
  try {
    // Contents stay in this function's scope; only names/hosts/allowWrite leave it.
    return parseUserJsonEndpoints(await fs.readFile(p, "utf8"));
  } catch {
    return [];
  }
}

async function assertProjectDir(projectDir: string): Promise<string> {
  if (typeof projectDir !== "string" || !projectDir || projectDir.includes("\0")) {
    throw new Error("Project folder is required.");
  }
  if (!path.isAbsolute(projectDir)) throw new Error("Project folder must be an absolute path.");
  const dir = path.resolve(projectDir);
  const st = await fs.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error(`Project folder not found: ${dir}`);
  if (!(await exists(path.join(dir, "sitecore.json")))) {
    throw new Error(`No sitecore.json in ${dir} — pick the folder that holds your Sitecore CLI project.`);
  }
  return dir;
}

// ---------------------------------------------------------------------------------------
// inspectProject / findProjectCandidates
// ---------------------------------------------------------------------------------------

export async function inspectProject(projectDir: string, opts?: { localHost?: string }): Promise<ProjectInfo> {
  const dir = await assertProjectDir(projectDir);

  let cliVersion: string | null = null;
  const manifestPath = path.join(dir, ".config", "dotnet-tools.json");
  try {
    const manifest = (await readJson(manifestPath)) as { tools?: Record<string, { version?: unknown }> };
    const tool = manifest?.tools ? Object.entries(manifest.tools).find(([k]) => k.toLowerCase() === "sitecore.cli") : null;
    if (!tool) throw new Error("missing");
    cliVersion = typeof tool[1]?.version === "string" ? tool[1].version : null;
  } catch {
    throw new Error(
      `No sitecore.cli tool in ${manifestPath}. Install it in the project with \`dotnet tool install Sitecore.CLI\`.`,
    );
  }

  const endpoints = await readEndpoints(dir);
  const local = pickLocalEndpoint(endpoints, opts?.localHost ?? DEFAULT_LOCAL_HOST);
  return {
    projectDir: dir,
    cliVersion,
    endpoints: endpoints.map((e) => e.name),
    hasLocalEndpoint: local !== null,
    localEndpointName: local?.name ?? null,
    localEndpointHost: local?.host ?? null,
  };
}

const SKIP_DIRS = new Set(["node_modules", ".git", "bin", "obj", ".next", "dist", "packages", "$recycle.bin"]);
const MAX_SCANNED_DIRS = 20000;

/** Dirs (absolute) holding a sitecore.json whose user.json has a `*.localhost` endpoint. */
export async function findProjectCandidates(searchRoots: string[], maxDepth = 4): Promise<string[]> {
  const found = new Set<string>();
  let scanned = 0;
  const queue: { dir: string; depth: number }[] = [];
  for (const r of searchRoots) {
    if (typeof r === "string" && r && path.isAbsolute(r)) queue.push({ dir: path.resolve(r), depth: 0 });
  }
  const seen = new Set<string>();
  while (queue.length && scanned < MAX_SCANNED_DIRS) {
    const { dir, depth } = queue.shift()!;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    scanned++;

    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isFile() && e.name === "sitecore.json")) {
      const eps = await readEndpoints(dir);
      if (eps.some((e) => isLocalhostHost(e.host))) found.add(dir);
    }
    if (depth >= maxDepth) continue;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name.toLowerCase())) continue;
      queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------------------
// pushModule
// ---------------------------------------------------------------------------------------

const busyProjects = new Set<string>();

/** Namespaces of every *.module.json under the given folders (case-preserved). */
async function existingNamespaces(baseDirs: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const stack = [...baseDirs];
  let n = 0;
  while (stack.length && n < MAX_SCANNED_DIRS) {
    const d = stack.pop()!;
    n++;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith(".")) stack.push(p);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".module.json")) {
        try {
          const j = (await readJson(p)) as { namespace?: unknown };
          if (typeof j?.namespace === "string") out.add(j.namespace.toLowerCase());
        } catch {
          /* unreadable module — the CLI will complain about it, not us */
        }
      }
    }
  }
  return out;
}

/** Remove staging folders from crashed runs (marker present, older than an hour). */
async function sweepStale(baseDir: string, log: (l: string) => void): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !isStagingFolderName(e.name)) continue;
    const marker = path.join(baseDir, e.name, STAGING_MARKER);
    const st = await fs.stat(marker).catch(() => null);
    if (!st || Date.now() - st.mtimeMs < STALE_STAGING_MS) continue;
    await fs.rm(path.join(baseDir, e.name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    log(`Removed stale staging folder ${e.name}`);
  }
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    } catch {
      /* ignore */
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL"); // process group (spawned detached)
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

export async function pushModule(input: PushModuleInput, opts: PushOptions): Promise<PushResult> {
  const log: string[] = [];
  const emit = (raw: string) => {
    const line = redactSecrets(stripAnsi(raw)).replace(/\s+$/, "");
    log.push(line);
    try {
      opts.onLog?.(line);
    } catch {
      /* a broken listener must not break the push */
    }
  };
  const fail = (msg: string): PushResult => {
    emit(msg);
    return { ok: false, exitCode: null, summary: { errors: [msg] }, log };
  };

  // ---- validate everything before touching the disk --------------------------------
  if (!input || typeof input !== "object") return fail("Missing module input.");
  if (!isValidNamespace(input.namespace)) return fail("Invalid module namespace (letters, digits, dots, dashes only).");
  if (!isValidModuleFileName(input.moduleFileName)) return fail("Invalid module file name (must end in .module.json).");
  if (!isValidEndpointName(opts.endpoint)) return fail("Invalid CLI endpoint name.");
  if (!Array.isArray(input.files) || input.files.length === 0) return fail("Module has no item files.");
  const seenRel = new Set<string>();
  for (const f of input.files) {
    if (!f || !isSafeRelPath(f.relPath) || typeof f.content !== "string") {
      return fail(`Unsafe or invalid file path in module: ${String(f?.relPath).slice(0, 200)}`);
    }
    const k = f.relPath.replace(/\\/g, "/").toLowerCase();
    if (seenRel.has(k)) return fail(`Duplicate file path in module: ${f.relPath}`);
    if (k === input.moduleFileName.toLowerCase() || k === STAGING_MARKER || k === ".gitignore") {
      return fail(`Reserved file path: ${f.relPath}`);
    }
    seenRel.add(k);
  }
  let moduleNs: unknown;
  try {
    moduleNs = (JSON.parse(input.moduleJson) as { namespace?: unknown })?.namespace;
  } catch {
    return fail("moduleJson is not valid JSON.");
  }
  if (moduleNs !== input.namespace) return fail("moduleJson namespace does not match the namespace being pushed.");

  let projectDir: string;
  try {
    projectDir = await assertProjectDir(opts.projectDir);
  } catch (e) {
    return fail((e as Error).message);
  }
  const endpoints = await readEndpoints(projectDir);
  const ep = endpoints.find((e) => e.name === opts.endpoint);
  if (!ep) return fail(`Endpoint "${opts.endpoint}" is not defined in .sitecore/user.json. ${AUTH_HINT}`);
  if (!ep.allowWrite) return fail(`Endpoint "${opts.endpoint}" has allowWrite=false in .sitecore/user.json.`);

  let sitecoreJson: { modules?: unknown };
  try {
    sitecoreJson = (await readJson(path.join(projectDir, "sitecore.json"))) as { modules?: unknown };
  } catch {
    return fail("sitecore.json could not be parsed.");
  }
  const bases = moduleGlobBases(sitecoreJson?.modules);
  if (bases.length === 0) {
    return fail('sitecore.json has no recursive module glob (like "authoring/items/**/*.module.json") to stage into.');
  }
  const baseDir = path.resolve(projectDir, bases[0]);
  if (baseDir !== projectDir && !baseDir.startsWith(projectDir + path.sep)) return fail("Module glob escapes the project.");

  const lockKey = projectDir.toLowerCase();
  if (busyProjects.has(lockKey)) return fail("Another push into this project is already running.");
  busyProjects.add(lockKey);

  const runId = randomBytes(6).toString("hex");
  const stagingDir = path.join(baseDir, stagingFolderName(runId));
  let createdRoot: string | null = null; // topmost folder this run created — removed in finally
  let exitCode: number | null = null;
  const killed: { reason: string | null } = { reason: null };

  try {
    if (opts.signal?.aborted) return fail("Push cancelled.");

    const taken = await existingNamespaces(bases.map((b) => path.resolve(projectDir, b)));
    if (taken.has(input.namespace.toLowerCase())) {
      return fail(`Namespace "${input.namespace}" already exists in this project — refusing to push over it.`);
    }
    await sweepStale(baseDir, emit);

    // Create base dirs if missing, remembering the topmost one we made.
    if (!(await exists(baseDir))) {
      let probe = baseDir;
      while (!(await exists(path.dirname(probe)))) probe = path.dirname(probe);
      createdRoot = probe;
      await fs.mkdir(baseDir, { recursive: true });
    }
    await fs.mkdir(stagingDir); // non-recursive: fails if it somehow exists
    if (!createdRoot) createdRoot = stagingDir;

    await fs.writeFile(path.join(stagingDir, STAGING_MARKER), `content-courier staging ${new Date().toISOString()}\n`);
    // If the server dies before cleanup, the staging folder must never be committable.
    // A self-ignoring .gitignore keeps it out of `git status` / `git add -A`.
    await fs.writeFile(path.join(stagingDir, ".gitignore"), "# Content Courier temporary staging folder\n*\n");
    await fs.writeFile(path.join(stagingDir, input.moduleFileName), input.moduleJson, "utf8");
    // Confinement is checked for EVERY file before anything is written, then directories are
    // created once each and files written with bounded parallelism (thousands of serial
    // mkdir+write round trips were slow, especially under Windows real-time AV scanning).
    const targets: { target: string; content: string }[] = [];
    for (const f of input.files) {
      const target = path.resolve(stagingDir, f.relPath);
      if (!target.startsWith(stagingDir + path.sep)) return fail(`File path escapes the module folder: ${f.relPath}`);
      targets.push({ target, content: f.content });
    }
    for (const dir of new Set(targets.map((t) => path.dirname(t.target)))) {
      await fs.mkdir(dir, { recursive: true });
    }
    let nextWrite = 0;
    const writer = async () => {
      while (nextWrite < targets.length) {
        const { target, content } = targets[nextWrite++];
        await fs.writeFile(target, content, "utf8");
      }
    };
    await Promise.all(Array.from({ length: Math.min(STAGING_WRITE_CONCURRENCY, targets.length) }, writer));
    emit(`Staged ${input.files.length} file(s) in ${path.relative(projectDir, stagingDir)}`);

    const args = buildPushArgs({ namespace: input.namespace, endpoint: opts.endpoint, projectDir, whatIf: opts.whatIf });
    emit(`> dotnet ${args.join(" ")}`);

    exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("dotnet", args, {
        cwd: projectDir,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1", DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
      });

      const buffers = { out: "", err: "" };
      const onData = (which: "out" | "err") => (chunk: Buffer) => {
        buffers[which] += chunk.toString("utf8");
        const parts = buffers[which].split(/\r?\n/);
        buffers[which] = parts.pop() ?? "";
        for (const p of parts) emit(p);
      };
      child.stdout?.on("data", onData("out"));
      child.stderr?.on("data", onData("err"));

      const stop = (reason: string) => {
        if (killed.reason) return;
        killed.reason = reason;
        killTree(child.pid);
      };
      const timer = setTimeout(
        () => stop(`Timed out after ${Math.round((opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS) / 1000)}s`),
        opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS,
      );
      const onAbort = () => stop("Push cancelled");
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? new Error("`dotnet` was not found on PATH. Install the .NET SDK and run `dotnet tool restore` in the project.")
            : err,
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (buffers.out) emit(buffers.out);
        if (buffers.err) emit(buffers.err);
        resolve(code);
      });
    });
  } catch (e) {
    emit(`Error: ${(e as Error).message}`);
  } finally {
    if (createdRoot) {
      await fs.rm(createdRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((err) => {
        emit(`Warning: could not remove staging folder ${createdRoot}: ${(err as Error).message}`);
      });
    }
    busyProjects.delete(lockKey);
  }

  const parsed = parsePushOutput(log);
  const summary: PushSummary = {
    errors: [...parsed.errors],
    warnings: [...(parsed.warnings ?? [])],
    applied: parsed.applied ?? false,
  };
  if (parsed.created !== undefined) {
    summary.created = parsed.created;
    summary.updated = parsed.updated;
    summary.deleted = parsed.deleted;
  }
  const changeCount = (parsed.created ?? 0) + (parsed.updated ?? 0) + (parsed.deleted ?? 0);
  if (!opts.whatIf && exitCode === 0 && changeCount > 0 && !parsed.applied) {
    summary.warnings!.push("The CLI listed changes but never confirmed they were applied — check the log.");
  }
  if (killed.reason) summary.errors.push(killed.reason);
  if (parsed.authProblem) summary.errors.push(AUTH_HINT);
  if (parsed.matchedModules && !(parsed.matchedModules.length === 1 && parsed.matchedModules[0] === input.namespace)) {
    summary.errors.push(`CLI matched unexpected modules: ${parsed.matchedModules.join(", ")}`);
  }
  const ranCleanly = exitCode === 0 && !killed.reason;
  if (!ranCleanly && summary.errors.length === 0) {
    summary.errors.push(exitCode === null ? "The Sitecore CLI did not run." : `Sitecore CLI exited with code ${exitCode}.`);
  }
  // Any reported error is a failure: callers must never see ok:true alongside errors.
  return { ok: ranCleanly && !parsed.authProblem && summary.errors.length === 0, exitCode, summary, log };
}
