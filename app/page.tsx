"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AuthMethod,
  DataTree,
  EnvCredentials,
  MergeStrategy,
  RunStep,
  Scope,
  TargetKind,
} from "@/lib/types";
import {
  SERIALIZE_STEP_IDS,
  STEP_IDS,
  getToken,
  runLocalSerialize,
  runLocalTransfer,
  runTransfer,
  type SerializeSummary,
} from "@/lib/runner";
import {
  DEFAULT_MERGE_STRATEGY,
  DEFAULT_SCOPE,
  IMPORT_TEMPLATE_CSV,
  TEMPLATE_FILENAME,
  normalizeItemPath,
  normalizeMergeStrategy,
  normalizeScope,
  parseImport,
  pathKey,
  toCsv,
  validateTrees,
  type Delimiter,
} from "@/lib/importPaths";

const DEFAULT_SOURCE_HOST = process.env.NEXT_PUBLIC_SOURCE_CM_HOST || "";
const DEFAULT_TARGET_HOST = process.env.NEXT_PUBLIC_TARGET_CM_HOST || "";
const OVERRIDE_SESSION_STORAGE = process.env.NEXT_PUBLIC_OVERRIDELOCALSTORAGE === "true";

const EMPTY_ENV: EnvCredentials = { host: "", clientId: "", clientSecret: "" };
const EMPTY_TREE: DataTree = {
  ItemPath: "",
  Scope: "SingleItem",
  MergeStrategy: "OverrideExistingItem",
};

const SCOPES: Scope[] = ["SingleItem", "ItemAndDescendants"];
// "LatestWin" is deliberately excluded: as of July 2026 it is NOT implemented
// server-side ("Strategy 'LatestWin' is not yet implemented", Sitecore.Kernel)
// and using it can crash the CM environment. It is also rejected by our
// /api/transfer/initiate route. Re-add here once Sitecore confirms a fix.
const MERGE_STRATEGIES: MergeStrategy[] = [
  "OverrideExistingItem",
  "KeepExistingItem",
  "OverrideExistingTree",
];

const DEFAULT_LOCAL_HOST = process.env.NEXT_PUBLIC_LOCAL_CM_HOST || "https://xmcloudcm.localhost";

/**
 * How a local transfer is delivered (docs/LOCAL-TRANSFER.md §0):
 *  - "serialize": GraphQL read → SCS YAML → `dotnet sitecore ser push` (default; works on a stock setup)
 *  - "relay":     the Content/Item Transfer pipeline; needs blob storage on the local CM
 */
type DeliveryMethod = "serialize" | "relay";
const isDeliveryMethod = (v: unknown): v is DeliveryMethod => v === "serialize" || v === "relay";

const RELAY_NEEDS_BLOB_HELP =
  "Needs Azure Blob Storage on the local CM — not present on a default setup.";

/**
 * Step list for a target kind and delivery method. The ids must match what
 * lib/runner.ts passes to `cb.onStep` — STEP_IDS for the transfer pipeline
 * (cloud, or local relay), SERIALIZE_STEP_IDS for local serialization push.
 * Cloud ignores `method`.
 */
function stepsFor(kind: TargetKind, method: DeliveryMethod = "relay"): RunStep[] {
  const local = kind === "local";
  if (local && method === "serialize") {
    return [
      { id: "auth", label: "Authenticate source", state: "pending" },
      { id: "extract", label: "Read items from source (GraphQL)", state: "pending" },
      { id: "render", label: "Render serialization files", state: "pending" },
      { id: "push", label: "Push to local CM with Sitecore CLI", state: "pending" },
    ];
  }
  return [
    { id: "auth", label: local ? "Authenticate source" : "Authenticate source & target", state: "pending" },
    { id: "initiate", label: "Initiate transfer on source", state: "pending" },
    { id: "status", label: "Wait for source to package content", state: "pending" },
    { id: "relay", label: local ? "Relay chunks source → local CM" : "Relay chunks source → target", state: "pending" },
    { id: "complete", label: local ? "Assemble .raif file on local CM" : "Assemble .raif file on target", state: "pending" },
    { id: "consume", label: local ? "Consume .raif into local CM content tree" : "Consume .raif into content tree", state: "pending" },
    { id: "verify", label: local ? "Verify blob transfer on local CM" : "Verify blob transfer", state: "pending" },
  ];
}

const INITIAL_STEPS: RunStep[] = stepsFor("cloud");

if (process.env.NODE_ENV !== "production") {
  const combos: [TargetKind, DeliveryMethod, readonly string[]][] = [
    ["cloud", "relay", STEP_IDS],
    ["local", "relay", STEP_IDS],
    ["local", "serialize", SERIALIZE_STEP_IDS],
  ];
  for (const [kind, method, expected] of combos) {
    const ids = stepsFor(kind, method).map((s) => s.id);
    console.assert(
      ids.length === expected.length && ids.every((id, i) => id === expected[i]),
      `stepsFor("${kind}", "${method}") ids [${ids.join(", ")}] do not match runner [${expected.join(", ")}]`
    );
  }
}

const AUTH_METHODS: { value: AuthMethod; label: string }[] = [
  { value: "deviceCode", label: "Sign in with Sitecore Cloud (device login)" },
  { value: "clientCredentials", label: "Client ID / secret" },
  { value: "bearerToken", label: "Paste bearer token (advanced)" },
];
const isAuthMethod = (v: unknown): v is AuthMethod =>
  v === "deviceCode" || v === "clientCredentials" || v === "bearerToken";

const LOCAL_DISABLED_HELP =
  "Local targets are off. Add ENABLE_LOCAL_TARGET=true to .env.local and restart the server.";

const STORAGE_KEY = "content-courier";
const THEME_KEY = "content-courier-theme";

/** Above this many rows the list scrolls instead of growing the page. */
const SCROLL_AFTER_ROWS = 25;
/** Cap on how many problem rows are spelled out; the rest are summarised. */
const MAX_LISTED_PROBLEMS = 10;

type Theme = "light" | "dark";
type TestState = "idle" | "testing" | "ok" | "fail";

/**
 * UI-only row type. Deliberately NOT in lib/types.ts: `id` must never reach the
 * Sitecore API, and keeping it out of the wire types stops it being reused there.
 */
interface TreeRow extends DataTree {
  id: string;
}

// A module counter, not crypto.randomUUID(): Home is server-rendered on the
// first pass and the initial useState factory runs on both sides, so ids must
// be deterministic.
let rowSeq = 0;
const newRowId = () => `r${++rowSeq}`;
const emptyRow = (): TreeRow => ({ ...EMPTY_TREE, id: newRowId() });
const toRow = (t: DataTree): TreeRow => ({ ...t, id: newRowId() });
/** Strips `id` explicitly — never spread-and-delete into an API payload. */
const toDataTree = ({ ItemPath, Scope, MergeStrategy }: TreeRow): DataTree => ({
  ItemPath,
  Scope,
  MergeStrategy,
});

/**
 * Coerces whatever is in sessionStorage into representable rows. Stored state
 * is untrusted: it can be stale or hand-edited, and a stray "LatestWin" would
 * land in a <select> that has no such <option>.
 */
function sanitizeStoredTrees(raw: unknown): TreeRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: TreeRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Partial<DataTree>;
    const scope = normalizeScope(String(r.Scope ?? "")) ?? DEFAULT_SCOPE;
    const merge = normalizeMergeStrategy(String(r.MergeStrategy ?? ""));
    rows.push({
      id: newRowId(),
      ItemPath: normalizeItemPath(String(r.ItemPath ?? "")),
      Scope: scope,
      // Repair rather than drop: keeping the path is more useful than losing it.
      MergeStrategy: !merge || merge === "LatestWin" ? DEFAULT_MERGE_STRATEGY : merge,
    });
  }
  return rows;
}

function downloadText(filename: string, text: string) {
  // The BOM makes Excel open non-ASCII item names correctly.
  const blob = new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function EnvFields({
  title,
  env,
  onChange,
  disabled,
  header,
}: {
  title: string;
  env: EnvCredentials;
  onChange: (env: EnvCredentials) => void;
  disabled: boolean;
  /** Optional content rendered right under the legend (the target-kind switch). */
  header?: React.ReactNode;
}) {
  const [test, setTest] = useState<TestState>("idle");

  async function testConnection() {
    setTest("testing");
    try {
      await getToken(env);
      setTest("ok");
    } catch {
      setTest("fail");
    }
  }

  return (
    <fieldset>
      <legend>{title}</legend>
      {header}
      <label>CM host</label>
      <input
        className="mono"
        placeholder="https://xmc-yourorg-project-env.sitecorecloud.io"
        value={env.host}
        disabled={disabled}
        onChange={(e) => onChange({ ...env, host: e.target.value })}
      />
      <label>Client ID</label>
      <input
        className="mono"
        value={env.clientId}
        disabled={disabled}
        autoComplete="off"
        onChange={(e) => onChange({ ...env, clientId: e.target.value })}
      />
      <label>Client secret</label>
      <input
        className="mono"
        type="password"
        value={env.clientSecret}
        disabled={disabled}
        autoComplete="off"
        onChange={(e) => onChange({ ...env, clientSecret: e.target.value })}
      />
      <div className="row mt">
        <button
          className="small"
          disabled={disabled || !env.clientId || !env.clientSecret}
          onClick={testConnection}
        >
          {test === "testing" ? "Testing…" : "Test connection"}
        </button>
        {test === "ok" && <span className="badge ok">✓ Authenticated</span>}
        {test === "fail" && <span className="badge err">✕ Auth failed</span>}
      </div>
    </fieldset>
  );
}

/* ------------------------------------------------------------ local target */

/** A local-target bearer token. Held in React state only — never persisted. */
interface LocalToken {
  token: string;
  /** Epoch ms. */
  expiresAt: number;
}

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  interval: number;
  expiresIn: number;
}

type PreflightStatus = "ok" | "warn" | "fail" | "skip";
interface PreflightCheck {
  id: string;
  label: string;
  status: PreflightStatus;
  detail: string;
  fix?: string;
}

const PREFLIGHT_ICON: Record<PreflightStatus, string> = { ok: "✓", warn: "⚠", fail: "✗", skip: "–" };

async function postJson(url: string, body: unknown): Promise<{ res: Response; data: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function TargetKindSwitch({
  kind,
  onChange,
  localEnabled,
  disabled,
}: {
  kind: TargetKind;
  onChange: (kind: TargetKind) => void;
  localEnabled: boolean | null;
  disabled: boolean;
}) {
  const localOff = localEnabled === false;
  return (
    <div className="kind-switch-wrap">
      <div className="segmented" role="group" aria-label="Target kind">
        <button
          type="button"
          className={kind === "cloud" ? "on" : ""}
          aria-pressed={kind === "cloud"}
          disabled={disabled}
          onClick={() => onChange("cloud")}
        >
          SitecoreAI cloud
        </button>
        <button
          type="button"
          className={kind === "local" ? "on" : ""}
          aria-pressed={kind === "local"}
          disabled={disabled || localOff}
          title={localOff ? LOCAL_DISABLED_HELP : undefined}
          onClick={() => onChange("local")}
        >
          Local container
        </button>
      </div>
      {localOff && <div className="field-help">{LOCAL_DISABLED_HELP}</div>}
    </div>
  );
}

function DeviceLogin({
  token,
  onToken,
  disabled,
}: {
  token: LocalToken | null;
  onToken: (t: LocalToken | null) => void;
  disabled: boolean;
}) {
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting">("idle");
  const [info, setInfo] = useState<DeviceStart | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Bumped on every cancel/restart so a stale poll loop stops on its next tick.
  const gen = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stop = useCallback(() => {
    gen.current++;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => stop, [stop]);

  // Keeps "expires in N min" current.
  useEffect(() => {
    if (!token) return;
    setNow(Date.now());
    const i = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(i);
  }, [token]);

  function finish(msg: string | null) {
    stop();
    setPhase("idle");
    setInfo(null);
    setMessage(msg);
  }

  async function signIn() {
    stop();
    const my = gen.current;
    setMessage(null);
    setInfo(null);
    setPhase("starting");
    try {
      const { res, data } = await postJson("/api/auth/device/start", {});
      if (my !== gen.current) return;
      if (!res.ok || !data?.deviceCode) {
        throw new Error(data?.error || `Sign-in could not start (HTTP ${res.status}).`);
      }
      const start = data as DeviceStart;
      setInfo(start);
      setPhase("waiting");
      const deadline = Date.now() + (Number(start.expiresIn) || 900) * 1000;
      let interval = Math.max(1, Number(start.interval) || 5);
      const tick = async () => {
        if (my !== gen.current) return;
        if (Date.now() > deadline) {
          finish("The code expired — click Sign in to get a new one.");
          return;
        }
        try {
          const { res: r, data: p } = await postJson("/api/auth/device/poll", {
            deviceCode: start.deviceCode,
          });
          if (my !== gen.current) return;
          if (p?.status === "ok" && p.accessToken) {
            finish(null);
            onToken({
              token: String(p.accessToken),
              expiresAt: Date.now() + (Number(p.expiresIn) || 3600) * 1000,
            });
            return;
          }
          if (p?.status === "slow_down") interval += 5;
          else if (p?.status === "expired") {
            finish("The code expired — click Sign in to get a new one.");
            return;
          } else if (p?.status === "denied") {
            finish("Sign-in was declined.");
            return;
          } else if (p?.status !== "pending") {
            finish(p?.error || `Sign-in failed (HTTP ${r.status}).`);
            return;
          }
        } catch {
          /* transient network error — keep polling until the code expires */
        }
        if (my === gen.current) timer.current = setTimeout(tick, interval * 1000);
      };
      timer.current = setTimeout(tick, interval * 1000);
    } catch (e) {
      if (my === gen.current) finish((e as Error).message);
    }
  }

  const expired = token ? token.expiresAt <= now : false;
  const minutes = token ? Math.max(0, Math.round((token.expiresAt - now) / 60_000)) : 0;
  const loginUrl = info ? info.verificationUriComplete || info.verificationUri : "";

  return (
    <div className="device-login">
      {phase === "waiting" && info ? (
        <div className="device-box">
          <div className="hint">Enter this code on the Sitecore login page:</div>
          <div className="device-code mono" aria-label="Device code">
            {info.userCode}
          </div>
          <div className="row">
            <button
              type="button"
              className="primary small"
              onClick={() => window.open(loginUrl, "_blank", "noopener,noreferrer")}
            >
              Open Sitecore login ↗
            </button>
            <button type="button" className="ghost small" onClick={() => finish(null)}>
              Cancel
            </button>
          </div>
          <div className="step-detail">Waiting for you to finish signing in…</div>
        </div>
      ) : (
        <div className="row">
          <button
            type="button"
            className="small"
            disabled={disabled || phase === "starting"}
            onClick={signIn}
          >
            {phase === "starting" ? "Starting…" : token ? "Sign in again" : "Sign in"}
          </button>
          {token && !expired && (
            <span className="badge ok">
              ✓ Signed in — expires in {minutes} min
            </span>
          )}
          {token && expired && <span className="badge err">✕ Sign-in expired</span>}
          {token && (
            <button
              type="button"
              className="ghost small"
              disabled={disabled}
              onClick={() => onToken(null)}
            >
              Sign out
            </button>
          )}
        </div>
      )}
      {message && <div className="alert">{message}</div>}
      <div className="note">
        The Sitecore login page may name the Sitecore CLI as the requesting app — that&apos;s
        expected.
      </div>
    </div>
  );
}

function Preflight({
  host,
  method,
  projectDir,
  resolveToken,
  onResult,
  disabled,
}: {
  host: string;
  /** The delivery method being checked — the server runs and shows only the checks it needs. */
  method: DeliveryMethod;
  /** Sent only when non-empty; adds the server's "project" check. */
  projectDir: string;
  resolveToken: () => Promise<string | undefined>;
  /** Reports the blobStorage status (null = no check / failed run) for the host that was checked. */
  onResult: (host: string, blobStorage: PreflightStatus | null) => void;
  disabled: boolean;
}) {
  const [running, setRunning] = useState(false);
  const [checks, setChecks] = useState<PreflightCheck[] | null>(null);
  const [checkedHost, setCheckedHost] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function run() {
    setRunning(true);
    setError(null);
    setCopied(false);
    try {
      // Serialization push doesn't use a local CM token (the CLI has its own login), so don't
      // fetch or send one for it.
      const token = method === "relay" ? await resolveToken() : undefined;
      const body: { host: string; method: DeliveryMethod; token?: string; projectDir?: string } = {
        host,
        method,
        token,
      };
      if (projectDir) body.projectDir = projectDir;
      const { res, data } = await postJson("/api/local/preflight", body);
      if (!Array.isArray(data?.checks)) {
        throw new Error(data?.error || `Preflight failed (HTTP ${res.status}).`);
      }
      const list = data.checks as PreflightCheck[];
      setChecks(list);
      setCheckedHost(host);
      // Only a relay preflight checks blob storage; a serialize run must not reset that result.
      if (method === "relay") onResult(host, list.find((c) => c.id === "blobStorage")?.status ?? null);
    } catch (e) {
      setChecks(null);
      setError((e as Error).message);
      if (method === "relay") onResult(host, null);
    } finally {
      setRunning(false);
    }
  }

  async function copyReport() {
    if (!checks) return;
    // No tokens or secrets: only what the server reported plus the host.
    const report = JSON.stringify(
      { checks, host: checkedHost, userAgent: navigator.userAgent, at: new Date().toISOString() },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
    } catch {
      setError("Clipboard unavailable — copy blocked by the browser.");
    }
  }

  return (
    <>
      <div className="row mt">
        <button
          type="button"
          className="small"
          disabled={disabled || running || !host.trim()}
          onClick={run}
        >
          {running ? "Running preflight…" : "Run preflight"}
        </button>
        {checks && (
          <button type="button" className="ghost small" onClick={copyReport}>
            {copied ? "✓ Copied" : "Copy report"}
          </button>
        )}
      </div>
      {error && <div className="alert">{error}</div>}
      {checks && (
        <ul className="preflight">
          {checks.map((c) => (
            <li key={c.id} className={`pf-${c.status}`}>
              <span className="pf-icon" aria-label={c.status}>
                {PREFLIGHT_ICON[c.status] ?? "?"}
              </span>
              <div className="pf-body">
                <div className="pf-label">{c.label}</div>
                {c.detail && <div className="pf-detail">{c.detail}</div>}
                {c.fix && <pre className="pf-fix">{c.fix}</pre>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

interface ProjectInfo {
  projectDir: string;
  cliVersion: string | null;
  endpoints: string[];
  hasLocalEndpoint: boolean;
  localEndpointName: string | null;
  localEndpointHost: string | null;
}

/** The local container project folder plus a "Check project" probe (POST /api/local/project). */
function ProjectFolder({
  projectDir,
  onProjectDir,
  localHost,
  disabled,
}: {
  projectDir: string;
  onProjectDir: (dir: string) => void;
  /** The local CM host the user entered; the endpoint is matched against it, as push does. */
  localHost: string;
  disabled: boolean;
}) {
  const [checking, setChecking] = useState(false);
  const [info, setInfo] = useState<ProjectInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A result is only meaningful for the folder and host it was checked against.
  useEffect(() => {
    setInfo(null);
    setError(null);
  }, [projectDir, localHost]);

  async function checkProject() {
    setChecking(true);
    setError(null);
    setInfo(null);
    try {
      const { res, data } = await postJson("/api/local/project", {
        projectDir: projectDir.trim(),
        // Same endpoint selection as preflight and serialize-push; omitted when blank so the
        // server falls back to its default host.
        ...(localHost.trim() ? { localHost: localHost.trim() } : {}),
      });
      if (!res.ok) throw new Error(data?.error || `Project check failed (HTTP ${res.status}).`);
      setInfo(data as ProjectInfo);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <label>Local container project folder</label>
      <input
        className="mono"
        placeholder={"C:\\projects\\my-xmcloud-project"}
        value={projectDir}
        disabled={disabled}
        autoComplete="off"
        onChange={(e) => onProjectDir(e.target.value)}
      />
      <div className="row mt">
        <button
          type="button"
          className="small"
          disabled={disabled || checking || !projectDir.trim()}
          onClick={checkProject}
        >
          {checking ? "Checking…" : "Check project"}
        </button>
        {info && <span className="badge ok">✓ Project found</span>}
        {error && <span className="badge err">✕ Check failed</span>}
      </div>
      {error && <div className="alert">{error}</div>}
      {info && (
        <ul className="preflight project-info">
          <li className={info.cliVersion ? "pf-ok" : "pf-warn"}>
            <span className="pf-icon">{info.cliVersion ? "✓" : "⚠"}</span>
            <div className="pf-body">
              <div className="pf-label">Sitecore CLI</div>
              <div className="pf-detail">
                {info.cliVersion ? `version ${info.cliVersion}` : "Version not detected"}
              </div>
            </div>
          </li>
          <li className={info.hasLocalEndpoint ? "pf-ok" : "pf-fail"}>
            <span className="pf-icon">{info.hasLocalEndpoint ? "✓" : "✗"}</span>
            <div className="pf-body">
              <div className="pf-label">Endpoint used for the push</div>
              <div className="pf-detail">
                {info.hasLocalEndpoint
                  ? `${info.localEndpointName ?? "(unnamed)"}${
                      info.localEndpointHost ? ` → ${info.localEndpointHost}` : ""
                    }`
                  : `No local (*.localhost) endpoint found${
                      info.endpoints.length ? ` — endpoints: ${info.endpoints.join(", ")}` : ""
                    }`}
              </div>
            </div>
          </li>
        </ul>
      )}
    </>
  );
}

function LocalTargetFields({
  title,
  header,
  env,
  onEnvChange,
  authMethod,
  onAuthMethod,
  deviceToken,
  onDeviceToken,
  bearerToken,
  onBearerToken,
  method,
  onMethod,
  relayAllowed,
  projectDir,
  onProjectDir,
  onPreflight,
  disabled,
}: {
  title: string;
  header: React.ReactNode;
  env: EnvCredentials;
  onEnvChange: (env: EnvCredentials) => void;
  authMethod: AuthMethod;
  onAuthMethod: (m: AuthMethod) => void;
  deviceToken: LocalToken | null;
  onDeviceToken: (t: LocalToken | null) => void;
  bearerToken: string;
  onBearerToken: (t: string) => void;
  /** Selected delivery method. Relay is selectable always; starting it is gated on relayAllowed. */
  method: DeliveryMethod;
  onMethod: (m: DeliveryMethod) => void;
  /** True only when the last preflight for this host reported blobStorage "ok". */
  relayAllowed: boolean;
  projectDir: string;
  onProjectDir: (dir: string) => void;
  onPreflight: (host: string, blobStorage: PreflightStatus | null) => void;
  disabled: boolean;
}) {
  const serialize = method === "serialize";
  // Best effort: preflight still runs without a token; its token check is then skipped.
  const resolveToken = async (): Promise<string | undefined> => {
    if (authMethod === "deviceCode") return deviceToken?.token;
    if (authMethod === "bearerToken") return bearerToken.trim() || undefined;
    if (!env.clientId || !env.clientSecret) return undefined;
    try {
      return await getToken(env);
    } catch {
      return undefined;
    }
  };

  return (
    <fieldset>
      <legend>{title}</legend>
      {header}
      <label>CM host</label>
      <input
        className="mono"
        placeholder="https://xmcloudcm.localhost"
        value={env.host}
        disabled={disabled}
        onChange={(e) => onEnvChange({ ...env, host: e.target.value })}
      />

      <label>Delivery method</label>
      <div className="segmented" role="group" aria-label="Delivery method">
        <button
          type="button"
          className={serialize ? "on" : ""}
          aria-pressed={serialize}
          disabled={disabled}
          onClick={() => onMethod("serialize")}
        >
          Serialization push (recommended)
        </button>
        <button
          type="button"
          className={!serialize ? "on" : ""}
          aria-pressed={!serialize}
          disabled={disabled}
          onClick={() => onMethod("relay")}
        >
          Direct relay
        </button>
      </div>
      <div className={!serialize && !relayAllowed ? "field-help relay-hint" : "field-help"}>
        {relayAllowed
          ? "Preflight found blob storage on the local CM, so Direct relay is available."
          : serialize
            ? `Direct relay: ${RELAY_NEEDS_BLOB_HELP}`
            : `Sign in and run preflight to check blob storage. ${RELAY_NEEDS_BLOB_HELP}`}
      </div>

      {serialize && (
        <>
          <ProjectFolder
            projectDir={projectDir}
            onProjectDir={onProjectDir}
            localHost={env.host}
            disabled={disabled}
          />
          <div className="note">
            Uses your project&apos;s Sitecore CLI (<code>dotnet sitecore ser push</code>) and its
            existing login. If the push reports an auth error, run{" "}
            <code>dotnet sitecore cloud login</code> in the project folder.
          </div>
        </>
      )}

      {!serialize && (
        <>
          <label>Authentication</label>
          <select
            value={authMethod}
            disabled={disabled}
            onChange={(e) => onAuthMethod(e.target.value as AuthMethod)}
          >
            {AUTH_METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </>
      )}

      {!serialize && authMethod === "deviceCode" && (
        <div className="mt">
          <DeviceLogin token={deviceToken} onToken={onDeviceToken} disabled={disabled} />
        </div>
      )}
      {!serialize && authMethod === "clientCredentials" && (
        <>
          <label>Client ID</label>
          <input
            className="mono"
            value={env.clientId}
            disabled={disabled}
            autoComplete="off"
            onChange={(e) => onEnvChange({ ...env, clientId: e.target.value })}
          />
          <label>Client secret</label>
          <input
            className="mono"
            type="password"
            value={env.clientSecret}
            disabled={disabled}
            autoComplete="off"
            onChange={(e) => onEnvChange({ ...env, clientSecret: e.target.value })}
          />
        </>
      )}
      {!serialize && authMethod === "bearerToken" && (
        <>
          <label>Bearer token (advanced — expires quickly, kept in memory only)</label>
          <input
            className="mono"
            type="password"
            value={bearerToken}
            disabled={disabled}
            autoComplete="off"
            placeholder="eyJ…"
            onChange={(e) => onBearerToken(e.target.value)}
          />
        </>
      )}

      <Preflight
        // Remount on method change so results from the other method never linger.
        key={serialize ? "serialize" : "relay"}
        host={env.host.trim()}
        method={serialize ? "serialize" : "relay"}
        projectDir={serialize ? projectDir.trim() : ""}
        resolveToken={resolveToken}
        onResult={onPreflight}
        disabled={disabled}
      />

      <div className="info-note">
        ℹ SingleItem needs the parent chain to already exist locally with matching IDs — prefer
        ItemAndDescendants from a common ancestor, and push templates with Sitecore CLI
        serialization first.
      </div>
    </fieldset>
  );
}

/**
 * Pull the media-skip block out of the push warnings. The route puts it first: a header line
 * "Skipped N media item(s) — …:" followed by indented paths (and optionally an "Also not
 * pushed: …" header with its own paths). The runner drops unknown summary fields, so the
 * count is read from that header rather than from `summary.skipped`.
 */
function splitMediaWarnings(warnings: string[]): { media: string[]; mediaSkipped: number; rest: string[] } {
  const start = warnings.findIndex((w) => /^Skipped \d+ media item\(s\)/.test(w));
  if (start < 0) return { media: [], mediaSkipped: 0, rest: warnings };
  let end = start + 1;
  while (end < warnings.length && (warnings[end].startsWith("  ") || warnings[end].startsWith("Also not pushed:"))) end++;
  const media = warnings.slice(start, end);
  const mediaSkipped = Number(/^Skipped (\d+)/.exec(media[0])![1]);
  return { media, mediaSkipped, rest: [...warnings.slice(0, start), ...warnings.slice(end)] };
}

/** Result panel for a finished serialization push (or what-if preview). */
function SerializeResult({
  summary,
  warnings,
  whatIf,
}: {
  summary: SerializeSummary;
  /** Runner-level warnings; merged with summary.warnings, duplicates dropped. */
  warnings: string[];
  whatIf: boolean;
}) {
  // Not a Set over everything: path lists of two warning blocks may legitimately repeat a line.
  const own = summary.warnings ?? [];
  const merged = [...own, ...Array.from(new Set(warnings)).filter((w) => !own.includes(w))];
  const { media, mediaSkipped, rest: allWarnings } = splitMediaWarnings(merged);
  const errors = summary.errors ?? [];
  const verb = whatIf ? "would be " : "";
  return (
    <>
      {whatIf ? (
        <div className="info-note preview-note">
          ℹ Preview only — nothing was written. Untick &quot;Preview (what-if)&quot; and run again to
          push for real.
        </div>
      ) : errors.length === 0 && summary.items === 0 && mediaSkipped > 0 ? (
        <div className="warning">
          ⚠ Nothing was pushed — every selected item is a media item, and media is skipped by
          Serialization push. The Sitecore CLI was not run.
        </div>
      ) : errors.length === 0 ? (
        <div className="success">
          ✓ Push complete — content is now in the local CM. Review it in the Content Editor.
          {mediaSkipped > 0 && ` ${mediaSkipped} media item(s) were skipped — see below.`}
        </div>
      ) : null}
      <div className="serialize-summary" aria-label="Push summary">
        <div className="sum-cell">
          <div className="sum-num">{summary.items}</div>
          <div className="sum-label">item(s) read</div>
        </div>
        <div className="sum-cell">
          <div className="sum-num">{summary.created}</div>
          <div className="sum-label">{verb}created</div>
        </div>
        <div className="sum-cell">
          <div className="sum-num">{summary.updated}</div>
          <div className="sum-label">{verb}updated</div>
        </div>
        <div className="sum-cell">
          <div className="sum-num">{summary.deleted}</div>
          <div className="sum-label">{verb}deleted</div>
        </div>
        {mediaSkipped > 0 && (
          <div className="sum-cell sum-warn">
            <div className="sum-num">{mediaSkipped}</div>
            <div className="sum-label">media skipped</div>
          </div>
        )}
      </div>
      {media.length > 0 && (
        <div className="warning media-warning" role="status">
          ⚠ <strong>{media[0]}</strong>
          {media.slice(1).map((w, i) => (
            <div className="step-detail" key={i}>
              {w.trim()}
            </div>
          ))}
          <div className="step-detail" style={{ marginTop: 6 }}>
            Everything else was {whatIf ? "previewed" : "pushed"}. Transfer media separately (e.g. via
            Sitecore CLI serialization) if you need it.
          </div>
        </div>
      )}
      {errors.length > 0 && (
        <div className="alert">
          ✕ {errors.length} error(s){whatIf ? " in the preview" : " — some items did not land"}:
          {errors.map((e, i) => (
            <div className="step-detail err-detail" key={i}>
              {e}
            </div>
          ))}
        </div>
      )}
      {allWarnings.length > 0 && (
        <div className="warning">
          ⚠ {allWarnings.length} warning(s):
          {allWarnings.map((w, i) => (
            <div className="step-detail" key={i} style={{ marginTop: 6 }}>
              {w}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * One editable row. Memoised so that editing one of several hundred rows
 * re-renders that row alone.
 *
 * `issueTag` is a primitive ("error|message" or "") on purpose: passing the
 * RowIssue object here would hand memo a fresh identity on every validation
 * pass, so every row re-renders on every keystroke and the memo does nothing.
 * Measured at 300 rows, typing into one of them:
 *   object prop -> 118ms/keystroke (dev)
 *   this        ->  62ms/keystroke (dev), 1.4ms (production build)
 * Keep this a primitive.
 */
const TreeRowFields = memo(function TreeRowFields({
  row,
  disabled,
  canRemove,
  issueTag,
  onPatch,
  onRemove,
}: {
  row: TreeRow;
  disabled: boolean;
  canRemove: boolean;
  issueTag: string;
  onPatch: (id: string, patch: Partial<DataTree>) => void;
  onRemove: (id: string) => void;
}) {
  const sep = issueTag.indexOf("|");
  const issue = sep < 0 ? null : { level: issueTag.slice(0, sep), message: issueTag.slice(sep + 1) };
  const cls = issue ? (issue.level === "error" ? "tree-row bad" : "tree-row warnrow") : "tree-row";
  return (
    <div className={cls}>
      <input
        className="mono"
        placeholder="/sitecore/content/…"
        aria-label="Item path"
        value={row.ItemPath}
        disabled={disabled}
        onChange={(e) => onPatch(row.id, { ItemPath: e.target.value })}
      />
      <select
        aria-label="Scope"
        value={row.Scope}
        disabled={disabled}
        onChange={(e) => onPatch(row.id, { Scope: e.target.value as Scope })}
      >
        {SCOPES.map((s) => (
          <option key={s} value={s}>
            {s === "SingleItem" ? "Item only" : "Item + descendants"}
          </option>
        ))}
      </select>
      <select
        aria-label="Merge strategy"
        value={row.MergeStrategy}
        disabled={disabled}
        onChange={(e) => onPatch(row.id, { MergeStrategy: e.target.value as MergeStrategy })}
      >
        {MERGE_STRATEGIES.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
      <button
        className="ghost small"
        title="Remove row"
        disabled={disabled || !canRemove}
        onClick={() => onRemove(row.id)}
      >
        ✕
      </button>
      {issue && (
        <div className={issue.level === "warn" ? "row-msg warn" : "row-msg"}>{issue.message}</div>
      )}
    </div>
  );
});

export default function Home() {
  const [source, setSource] = useState<EnvCredentials>({ ...EMPTY_ENV, host: DEFAULT_SOURCE_HOST });
  const [target, setTarget] = useState<EnvCredentials>({ ...EMPTY_ENV, host: DEFAULT_TARGET_HOST });
  const [database, setDatabase] = useState("master");
  const [trees, setTrees] = useState<TreeRow[]>(() => [emptyRow()]);
  const [steps, setSteps] = useState<RunStep[]>(INITIAL_STEPS);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [theme, setTheme] = useState<Theme>("light");

  // Local target. Tokens (device or pasted) live in state only — they are
  // deliberately absent from the sessionStorage blob below.
  const [targetKind, setTargetKind] = useState<TargetKind>("cloud");
  /** null until /api/env-defaults answers. */
  const [localEnabled, setLocalEnabled] = useState<boolean | null>(null);
  const [localEnv, setLocalEnv] = useState<EnvCredentials>({ ...EMPTY_ENV, host: DEFAULT_LOCAL_HOST });
  const [authMethod, setAuthMethod] = useState<AuthMethod>("deviceCode");
  const [deviceToken, setDeviceToken] = useState<LocalToken | null>(null);
  const [bearerToken, setBearerToken] = useState("");
  /** Kind of the last run, so result messages stay correct if the switch moves. */
  const [ranKind, setRanKind] = useState<TargetKind>("cloud");
  // A restored "local" falls back to cloud when the server has local targets off.
  const kind: TargetKind = targetKind === "local" && localEnabled !== false ? "local" : "cloud";

  // Local delivery method (the user's persisted choice). Relay can always be
  // *selected* — that reveals the auth controls so the user can sign in and run
  // preflight — but Start stays gated on `relayAllowed` (blobStorage "ok" for
  // the current host).
  const [deliveryMethod, setDeliveryMethod] = useState<DeliveryMethod>("serialize");
  const [projectDir, setProjectDir] = useState("");
  const [whatIf, setWhatIf] = useState(false);
  const [blobCheck, setBlobCheck] = useState<{ host: string; status: PreflightStatus | null }>({
    host: "",
    status: null,
  });
  const relayAllowed = blobCheck.status === "ok" && blobCheck.host === localEnv.host.trim();
  const method: DeliveryMethod = deliveryMethod;
  const onPreflight = useCallback(
    (host: string, status: PreflightStatus | null) => setBlobCheck({ host, status }),
    []
  );
  /** Method / what-if / summary of the last run, for the result panel. */
  const [ranMethod, setRanMethod] = useState<DeliveryMethod>("relay");
  const [ranWhatIf, setRanWhatIf] = useState(false);
  const [serializeSummary, setSerializeSummary] = useState<SerializeSummary | null>(null);

  // Import panel
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [delimiterOverride, setDelimiterOverride] = useState<Delimiter | "auto">("auto");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  /** Set only by an explicit "skip N invalid rows" click. */
  const [ackDrop, setAckDrop] = useState(false);

  // Theme: default light, remembered across visits.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === "dark" || saved === "light") setTheme(saved);
    } catch {
      /* storage unavailable */
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);

  // Prefill Client ID/Secret from server-side env vars (SOURCE_/TARGET_CLIENT_ID/SECRET),
  // without clobbering anything the user already typed or restored from the session.
  useEffect(() => {
    fetch("/api/env-defaults")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data) {
          setLocalEnabled(false);
          return;
        }
        setLocalEnabled(data.localTargetsEnabled === true);
        const envProjectDir = typeof data.localProjectDir === "string" ? data.localProjectDir : "";
        if (envProjectDir) {
          setProjectDir((prev) => (OVERRIDE_SESSION_STORAGE ? envProjectDir : prev || envProjectDir));
        }
        setSource((prev) => ({
          ...prev,
          clientId: prev.clientId || data.source?.clientId || "",
          clientSecret: prev.clientSecret || data.source?.clientSecret || "",
        }));
        setTarget((prev) => ({
          ...prev,
          clientId: prev.clientId || data.target?.clientId || "",
          clientSecret: prev.clientSecret || data.target?.clientSecret || "",
        }));
      })
      .catch(() => {
        /* env defaults unavailable */
        setLocalEnabled(false);
      });
  }, []);

  // Restore session-scoped settings (never persisted beyond the browser tab session).
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (!OVERRIDE_SESSION_STORAGE) {
          if (saved.source) {
            setSource((prev) => ({ ...saved.source, host: saved.source.host || prev.host }));
          }
          if (saved.target) {
            setTarget((prev) => ({ ...saved.target, host: saved.target.host || prev.host }));
          }
          // Older blobs have no `local`; every field is checked individually.
          const local = saved.local;
          if (local && typeof local === "object") {
            const str = (v: unknown) => (typeof v === "string" ? v : "");
            setLocalEnv((prev) => ({
              host: str(local.host) || prev.host,
              clientId: str(local.clientId),
              clientSecret: str(local.clientSecret),
            }));
            // Absent in older blobs; never clobber an env prefill with "".
            const dir = str(local.projectDir);
            if (dir) setProjectDir(dir);
          }
        }
        if (isDeliveryMethod(saved.localDeliveryMethod)) setDeliveryMethod(saved.localDeliveryMethod);
        if (saved.targetKind === "local" || saved.targetKind === "cloud") {
          setTargetKind(saved.targetKind);
        }
        if (isAuthMethod(saved.localAuthMethod)) setAuthMethod(saved.localAuthMethod);
        if (saved.database) setDatabase(saved.database);
        // Untrusted: coerce through the same normalizers the importer uses.
        const restored = sanitizeStoredTrees(saved.trees);
        if (restored.length) setTrees(restored);
      }
    } catch {
      /* ignore corrupt storage */
    }
  }, []);

  // Debounced: at several hundred rows this would otherwise re-serialise the
  // whole payload on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        sessionStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            source,
            target,
            database,
            trees: trees.map(toDataTree),
            targetKind,
            localAuthMethod: authMethod,
            localDeliveryMethod: deliveryMethod,
            // Explicit fields: device/pasted tokens must never land here.
            local: {
              host: localEnv.host,
              clientId: localEnv.clientId,
              clientSecret: localEnv.clientSecret,
              projectDir,
            },
          })
        );
      } catch {
        /* storage may be unavailable in some embeds */
      }
    }, 300);
    return () => clearTimeout(t);
  }, [source, target, database, trees, targetKind, authMethod, localEnv, deliveryMethod, projectDir]);

  // Single source of truth for row validity, shared with the importer so that
  // "the preview said 280 valid" can never disagree with the Start gate.
  const check = useMemo(() => validateTrees(trees.map(toDataTree)), [trees]);
  const problemCount = useMemo(
    () => check.issues.filter((x) => x?.level === "error").length,
    [check]
  );
  // Reuse the keys validateTrees already computed rather than a second pass.
  const existingPathKeys = check.pathKeys;

  // Editing anything re-arms the gate: you cannot acknowledge 20 problems and
  // then paste 200 more bad rows.
  useEffect(() => {
    setAckDrop(false);
    setConfirmReplace(false);
    setConfirmClear(false);
  }, [trees]);

  const sourceReady = Boolean(source.host && source.clientId && source.clientSecret);
  const localAuthReady =
    authMethod === "deviceCode"
      ? Boolean(deviceToken && deviceToken.expiresAt > Date.now())
      : authMethod === "bearerToken"
        ? Boolean(bearerToken.trim())
        : Boolean(localEnv.clientId && localEnv.clientSecret);
  // Serialization push needs no local CM token (the CLI uses its own login);
  // relay is only reachable when `method` is "relay", i.e. blob storage was detected.
  const hasCredentials =
    kind === "local"
      ? method === "serialize"
        ? sourceReady && localEnabled === true && Boolean(projectDir.trim())
        : sourceReady &&
          localEnabled === true &&
          Boolean(localEnv.host.trim()) &&
          localAuthReady &&
          relayAllowed
      : Boolean(sourceReady && target.host && target.clientId && target.clientSecret);
  const serializeMode = kind === "local" && method === "serialize";

  // Step labels follow the selected kind and method; never relabel mid-run.
  useEffect(() => {
    if (running) return;
    setSteps(stepsFor(kind, method));
    setDone(false);
    setError(null);
    setWarnings([]);
    setSerializeSummary(null);
    // Deliberately keyed on kind/method alone: a finished run's result stays visible.
  }, [kind, method]);
  const ready =
    !running &&
    hasCredentials &&
    check.valid.length > 0 &&
    check.blockedCount === 0 &&
    (problemCount === 0 || ackDrop);

  // All orchestration is client-side, so closing the tab kills a running
  // transfer part-way through.
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const patchRow = useCallback((id: string, patch: Partial<DataTree>) => {
    setTrees((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const removeRow = useCallback((id: string) => {
    setTrees((prev) => (prev.length === 1 ? prev : prev.filter((t) => t.id !== id)));
  }, []);

  /* ------------------------------------------------------------ importing */

  const preview = useMemo(() => {
    if (!importText.trim()) return null;
    return parseImport(importText, {
      delimiter: delimiterOverride === "auto" ? undefined : delimiterOverride,
      existingPathKeys,
    });
  }, [importText, delimiterOverride, existingPathKeys]);

  const previewProblems = useMemo(
    () => (preview ? preview.rows.filter((r) => r.status === "error") : []),
    [preview]
  );

  async function onImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      setImportText(await file.text());
    } catch {
      setImportText("");
    }
    // Allow re-picking the same file.
    e.target.value = "";
  }

  function commitImport(mode: "append" | "replace") {
    if (!preview || preview.databaseConflict || preview.counts.ok === 0) return;
    const rows = preview.trees.map(toRow);
    setTrees((prev) => {
      if (mode === "replace") return rows;
      // Drop the untouched starter row so appending into a fresh page leaves
      // no stray empty row behind.
      const kept = prev.filter((t) => t.ItemPath.trim());
      return [...kept, ...rows];
    });
    if (preview.databases.length === 1) setDatabase(preview.databases[0]);
    setShowImport(false);
    setImportText("");
    setDelimiterOverride("auto");
  }

  function closeImport() {
    setShowImport(false);
    setImportText("");
    setDelimiterOverride("auto");
  }

  /* --------------------------------------------------------- bulk actions */

  const setAllScope = (Scope: Scope) => setTrees((prev) => prev.map((t) => ({ ...t, Scope })));
  const setAllMerge = (MergeStrategy: MergeStrategy) =>
    setTrees((prev) => prev.map((t) => ({ ...t, MergeStrategy })));

  function removeProblemRows() {
    setTrees((prev) => {
      const kept = prev.filter((_, i) => check.issues[i]?.level !== "error");
      return kept.length ? kept : [emptyRow()];
    });
  }

  function removeDuplicateRows() {
    setTrees((prev) => {
      const seen = new Set<string>();
      const kept = prev.filter((t) => {
        const k = pathKey(t.ItemPath);
        if (!k) return true;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      return kept.length ? kept : [emptyRow()];
    });
  }

  function setStep(id: string, state: RunStep["state"], detail?: string) {
    setSteps((prev) =>
      prev.map((s) => (s.id === id ? { ...s, state, detail: detail ?? s.detail } : s))
    );
  }

  async function start() {
    setRunning(true);
    setError(null);
    setDone(false);
    setWarnings([]);
    setSerializeSummary(null);
    const runKind = kind;
    const runMethod = method;
    const runWhatIf = runKind === "local" && runMethod === "serialize" && whatIf;
    setRanKind(runKind);
    setRanMethod(runMethod);
    setRanWhatIf(runWhatIf);
    setSteps(stepsFor(runKind, runMethod));
    try {
      // Packaging time grows with the item count; the default 15 minutes is
      // not enough for a few hundred items.
      const statusTimeoutMs =
        Math.min(60, Math.max(15, Math.ceil(check.valid.length / 4))) * 60_000;
      // check.valid is already plain DataTree — normalized paths, no row id.
      let result;
      if (runKind === "local" && runMethod === "serialize") {
        // No local token: `dotnet sitecore ser push` uses the project's own CLI login.
        const out = await runLocalSerialize(
          {
            source,
            projectDir: projectDir.trim(),
            localHost: localEnv.host.trim() || undefined,
            database,
            dataTrees: check.valid,
            whatIf: runWhatIf,
          },
          { onStep: setStep }
        );
        setSerializeSummary(out.summary);
        result = { warnings: out.warnings };
      } else if (runKind === "local") {
        // Mark auth active first so a token failure is pinned to that step.
        setStep("auth", "active");
        let targetToken: string | undefined;
        if (authMethod === "deviceCode") {
          if (!deviceToken || deviceToken.expiresAt <= Date.now()) {
            throw new Error("Local sign-in expired — sign in again and re-run.");
          }
          targetToken = deviceToken.token;
        } else if (authMethod === "bearerToken") {
          targetToken = bearerToken.trim();
        } else {
          targetToken = await getToken({
            host: localEnv.host.trim(),
            clientId: localEnv.clientId,
            clientSecret: localEnv.clientSecret,
          });
        }
        if (!targetToken) throw new Error("No token for the local CM — sign in first.");
        result = await runLocalTransfer(
          {
            source,
            target: { host: localEnv.host.trim() },
            targetToken,
            database,
            dataTrees: check.valid,
            statusTimeoutMs,
          },
          { onStep: setStep }
        );
      } else {
        result = await runTransfer(
          { source, target, database, dataTrees: check.valid, statusTimeoutMs },
          { onStep: setStep }
        );
      }
      setWarnings(result.warnings);
      setDone(true);
    } catch (e) {
      const msg = (e as Error).message;
      setError(msg);
      setSteps((prev) => {
        const active = prev.find((s) => s.state === "active");
        return active ? prev.map((s) => (s.id === active.id ? { ...s, state: "error" } : s)) : prev;
      });
    } finally {
      setRunning(false);
    }
  }

  const targetSwitch = (
    <TargetKindSwitch
      kind={kind}
      onChange={setTargetKind}
      localEnabled={localEnabled}
      disabled={running}
    />
  );
  const where = ranKind === "local" ? "local CM" : "target";

  return (
    <div className="container">
      <header className="app">
        <div className="logo">CC</div>
        <h1>Content Courier</h1>
        <span className="beta">BETA</span>
        <div className="theme-toggle" role="group" aria-label="Theme">
          <button className={theme === "light" ? "on" : ""} onClick={() => setTheme("light")}>
            ☀ Light
          </button>
          <button className={theme === "dark" ? "on" : ""} onClick={() => setTheme("dark")}>
            ☾ Dark
          </button>
        </div>
      </header>
      <p className="tagline">
        You pick it. We move it. — Transfer content between SitecoreAI environments with the
        Content Transfer &amp; Item Transfer APIs.
      </p>
      <div className="beta-note">
        ⚠ Beta: this tool hasn&apos;t been tested for all scenarios yet. Try it on a lower
        environment with a few small items before moving anything significant.
      </div>

      <div className="card">
        <h2>
          <span className="stepnum">1</span> Environments
        </h2>
        <p className="hint">
          OAuth client credentials for each environment (created in the Sitecore Cloud Portal /
          Deploy app). Stored in this browser tab only — never on any server.
        </p>
        <div className="grid2">
          <EnvFields title="Source (from)" env={source} onChange={setSource} disabled={running} />
          {kind === "local" ? (
            <LocalTargetFields
              title="Target (to)"
              header={targetSwitch}
              env={localEnv}
              onEnvChange={setLocalEnv}
              authMethod={authMethod}
              onAuthMethod={setAuthMethod}
              deviceToken={deviceToken}
              onDeviceToken={setDeviceToken}
              bearerToken={bearerToken}
              onBearerToken={setBearerToken}
              method={method}
              onMethod={setDeliveryMethod}
              relayAllowed={relayAllowed}
              projectDir={projectDir}
              onProjectDir={setProjectDir}
              onPreflight={onPreflight}
              disabled={running}
            />
          ) : (
            <EnvFields
              title="Target (to)"
              header={targetSwitch}
              env={target}
              onChange={setTarget}
              disabled={running}
            />
          )}
        </div>
      </div>

      <div className="card">
        <h2>
          <span className="stepnum">2</span> Content to move
        </h2>
        <p className="hint">
          One row per content tree. Paths exactly as shown in the Content Editor, e.g.{" "}
          <code>/sitecore/content/MySite/Home</code>.
        </p>
        {showImport && (
          <div className="import-panel">
            <p className="hint">
              Paste a range copied from Excel (tab-separated), or choose a{" "}
              <code>.csv</code>/<code>.tsv</code> file. Only <code>ItemPath</code> is required.
            </p>
            <div className="row" style={{ marginBottom: 10 }}>
              <input
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
                disabled={running}
                onChange={onImportFile}
              />
              <button
                className="small ghost"
                onClick={() => downloadText(TEMPLATE_FILENAME, IMPORT_TEMPLATE_CSV)}
              >
                Download template
              </button>
            </div>
            <textarea
              className="mono"
              rows={8}
              placeholder={"/sitecore/content/MySite/Home\t Item + descendants \t OverrideExistingItem"}
              value={importText}
              disabled={running}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="row mt">
              <label style={{ margin: 0 }}>Separator</label>
              <select
                value={delimiterOverride}
                disabled={running}
                style={{ width: 140 }}
                onChange={(e) => setDelimiterOverride(e.target.value as Delimiter | "auto")}
              >
                <option value="auto">Auto-detect</option>
                <option value={"\t"}>Tab</option>
                <option value=",">Comma</option>
                <option value=";">Semicolon</option>
                <option value="|">Pipe</option>
              </select>
            </div>

            {preview && (
              <>
                <div className="import-summary">
                  <span className="badge ok">{preview.counts.ok} ready</span>
                  {preview.counts.error > 0 && (
                    <span className="badge err">{preview.counts.error} problem</span>
                  )}
                  {preview.counts.duplicate > 0 && (
                    <span className="badge">{preview.counts.duplicate} duplicate</span>
                  )}
                  {preview.counts.blockedLatestWin > 0 && (
                    <span className="badge err">
                      {preview.counts.blockedLatestWin} LatestWin blocked
                    </span>
                  )}
                  {preview.counts.excluded > 0 && (
                    <span className="badge">{preview.counts.excluded} excluded</span>
                  )}
                </div>
                <div className="step-detail">
                  {preview.singleColumn
                    ? "One path per line"
                    : `Separator: ${
                        { "\t": "tab", ",": "comma", ";": "semicolon", "|": "pipe" }[
                          preview.delimiter
                        ]
                      }`}
                  {!preview.singleColumn &&
                    (preview.headerDetected
                      ? " · header row detected"
                      : " · no header row — reading columns as ItemPath, Scope, MergeStrategy")}
                  {preview.unmappedHeaders.length > 0 &&
                    ` · ignored column(s): ${preview.unmappedHeaders.join(", ")}`}
                </div>
                {preview.fatal && <div className="alert">{preview.fatal}</div>}
                {preview.databaseConflict && (
                  <div className="alert">
                    This file mixes databases ({preview.databases.join(", ")}). One transfer can
                    only target one database — split the file.
                  </div>
                )}
                {!preview.databaseConflict &&
                  preview.databases.length === 1 &&
                  preview.databases[0] !== database && (
                    <div className="warning">
                      This file targets the <strong>{preview.databases[0]}</strong> database.
                      Importing will switch Database to {preview.databases[0]}.
                    </div>
                  )}
                {previewProblems.length > 0 && (
                  <div className="import-problems">
                    {previewProblems.slice(0, MAX_LISTED_PROBLEMS).map((r) => (
                      <div className="step-detail" key={r.line}>
                        line {r.line}: {r.cells[0]?.trim() || "(blank)"} — {r.message}
                      </div>
                    ))}
                    {previewProblems.length > MAX_LISTED_PROBLEMS && (
                      <div className="step-detail">
                        …and {previewProblems.length - MAX_LISTED_PROBLEMS} more
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="row mt">
              <button
                className="primary small"
                disabled={running || !preview || preview.counts.ok === 0 || preview.databaseConflict}
                onClick={() => commitImport("append")}
              >
                Append {preview?.counts.ok ?? 0} row(s)
              </button>
              <button
                className="ghost small"
                disabled={running || !preview || preview.counts.ok === 0 || preview.databaseConflict}
                onClick={() => {
                  const needsConfirm = trees.filter((t) => t.ItemPath.trim()).length > 1;
                  if (needsConfirm && !confirmReplace) {
                    setConfirmReplace(true);
                    return;
                  }
                  commitImport("replace");
                }}
              >
                {confirmReplace
                  ? `Click again to replace ${trees.filter((t) => t.ItemPath.trim()).length} row(s)`
                  : `Replace all with ${preview?.counts.ok ?? 0} row(s)`}
              </button>
              <button className="ghost small" onClick={closeImport}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {trees.length > 1 && (
          <div className="row spread bulk-bar" style={{ marginBottom: 10 }}>
            <span>
              {trees.length} row(s) · {check.valid.length} valid
              {problemCount > 0 && ` · ${problemCount} problem`}
            </span>
            <div className="row">
              <select
                value=""
                disabled={running}
                aria-label="Set scope for all rows"
                onChange={(e) => e.target.value && setAllScope(e.target.value as Scope)}
              >
                <option value="">Set Scope for all…</option>
                {SCOPES.map((s) => (
                  <option key={s} value={s}>
                    {s === "SingleItem" ? "Item only" : "Item + descendants"}
                  </option>
                ))}
              </select>
              <select
                value=""
                disabled={running}
                aria-label="Set merge strategy for all rows"
                onChange={(e) => e.target.value && setAllMerge(e.target.value as MergeStrategy)}
              >
                <option value="">Set Merge for all…</option>
                {MERGE_STRATEGIES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        <div className={trees.length > SCROLL_AFTER_ROWS ? "tree-list" : undefined}>
          {trees.map((tree, i) => (
            <TreeRowFields
              key={tree.id}
              row={tree}
              disabled={running}
              canRemove={trees.length > 1}
              issueTag={check.issueTags[i] ?? ""}
              onPatch={patchRow}
              onRemove={removeRow}
            />
          ))}
        </div>

        <div className="row spread mt">
          <div className="row">
            <button className="small" disabled={running} onClick={() => setTrees((p) => [...p, emptyRow()])}>
              + Add item path
            </button>
            <button className="small" disabled={running} onClick={() => setShowImport((s) => !s)}>
              {showImport ? "Hide import" : "Import from spreadsheet"}
            </button>
          </div>
          <div className="row">
            <label style={{ margin: 0 }}>Database</label>
            <select value={database} disabled={running} onChange={(e) => setDatabase(e.target.value)} style={{ width: 130 }}>
              <option value="master">master</option>
              <option value="web">web</option>
              <option value="core">core</option>
            </select>
          </div>
        </div>

        {trees.length > 1 && (
          <div className="row mt bulk-bar">
            {problemCount > 0 && (
              <button className="ghost small" disabled={running} onClick={removeProblemRows}>
                Remove {problemCount} problem row(s)
              </button>
            )}
            {check.duplicateCount > 0 && (
              <button className="ghost small" disabled={running} onClick={removeDuplicateRows}>
                Remove {check.duplicateCount} duplicate(s)
              </button>
            )}
            <button
              className="ghost small"
              disabled={running || !check.valid.length}
              onClick={() => downloadText("content-courier-items.csv", toCsv(check.valid, database))}
            >
              Export CSV
            </button>
            <button
              className="ghost small"
              disabled={running}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmClear(true);
                  return;
                }
                setTrees([emptyRow()]);
              }}
            >
              {confirmClear ? `Click again to clear ${trees.length} row(s)` : "Clear all"}
            </button>
          </div>
        )}
      </div>

      <div className="card">
        <h2>
          <span className="stepnum">3</span> Run transfer
        </h2>
        <p className="hint">
          {serializeMode
            ? "Runs step by step: read the items from the source → render serialization YAML → push it into your local CM with the Sitecore CLI."
            : "The full pipeline runs step by step: initiate → package → relay chunks → assemble .raif → consume → verify."}
        </p>
        <ol className="steps">
          {steps.map((s) => (
            <li key={s.id}>
              <span className={`dot ${s.state}`}>
                {s.state === "done" ? "✓" : s.state === "warn" || s.state === "error" ? "!" : ""}
              </span>
              <span>
                {s.label}
                {s.detail && <div className="step-detail">{s.detail}</div>}
              </span>
            </li>
          ))}
        </ol>
        {/* LatestWin is non-negotiable: no acknowledgement path, ever. */}
        {check.blockedCount > 0 && (
          <div className="alert">
            ⚠ {check.blockedCount} row(s) use MergeStrategy <code>LatestWin</code>, which is
            blocked — it is not implemented in SitecoreAI and can crash the environment. Fix or
            remove those rows to continue.
          </div>
        )}
        {check.blockedCount === 0 && problemCount > 0 && (
          <div className="warning">
            ⚠ {problemCount} row(s) will not be transferred:
            {check.issues.map((issue, i) =>
              issue?.level === "error" && i < MAX_LISTED_PROBLEMS ? (
                <div className="step-detail" key={trees[i].id}>
                  row {i + 1}: {trees[i].ItemPath.trim() || "(blank)"} — {issue.message}
                </div>
              ) : null
            )}
            {problemCount > MAX_LISTED_PROBLEMS && (
              <div className="step-detail">…and {problemCount - MAX_LISTED_PROBLEMS} more</div>
            )}
            {!ackDrop && (
              <div className="row mt">
                <button className="small" disabled={running} onClick={() => setAckDrop(true)}>
                  Skip {problemCount} invalid row(s) and continue
                </button>
              </div>
            )}
          </div>
        )}
        {check.valid.length > 50 && (
          <div className="note">
            Large transfers take a while to package on the source. Keep this tab open — the
            pipeline is driven from your browser.
          </div>
        )}
        {serializeMode && (
          <div className="warning media-limit" role="note">
            ⚠ <strong>Media items (images, files) are skipped by Serialization push</strong> — they
            won&apos;t be transferred and will be listed as warnings. Transfer media separately (e.g.
            via Sitecore CLI serialization) if you need it. Media folders are kept.
          </div>
        )}
        {serializeMode && (
          <label className="check-label">
            <input
              type="checkbox"
              checked={whatIf}
              disabled={running}
              onChange={(e) => setWhatIf(e.target.checked)}
            />
            Preview (what-if) — report what the push would change without writing anything
          </label>
        )}
        <div className="row mt">
          <button className="primary" disabled={!ready} onClick={start}>
            {running
              ? serializeMode && whatIf
                ? "Previewing…"
                : "Transferring…"
              : serializeMode && whatIf
                ? "Start preview"
                : "Start transfer"}
          </button>
          {check.valid.length > 0 && (
            <span className="badge ok">
              Ready: {check.valid.length} item(s) → {database}
            </span>
          )}
          {check.valid.length === 0 && trees.some((t) => t.ItemPath.trim()) && (
            <span className="badge err">No valid item paths</span>
          )}
          {check.valid.length > 0 && !hasCredentials && (
            <span className="badge err">
              {kind !== "local"
                ? "Fill in both environments above"
                : method === "serialize"
                  ? "Fill in the source and the local project folder above"
                  : sourceReady && localAuthReady && !relayAllowed
                    ? "Run preflight — Direct relay needs blob storage on the local CM"
                    : "Fill in the source and sign in to the local CM above"}
            </span>
          )}
        </div>
        {error && <div className="alert">⚠ {error}</div>}
        {done && ranKind === "local" && ranMethod === "serialize" && serializeSummary && (
          <SerializeResult
            summary={serializeSummary}
            warnings={warnings}
            whatIf={ranWhatIf}
          />
        )}
        {done && !(ranKind === "local" && ranMethod === "serialize") && warnings.length === 0 && (
          <div className="success">
            {ranKind === "local"
              ? "✓ Transfer complete — content is now in the local CM. Review it in the Content Editor."
              : "✓ Transfer complete — content is now in the target environment. Review it in the Content Editor and publish when ready."}
          </div>
        )}
        {done && ranKind === "local" && !ranWhatIf && (
          <div className="info-note">
            ℹ If search or listing components look empty, rebuild indexes in the local CM.
          </div>
        )}
        {done && !(ranKind === "local" && ranMethod === "serialize") && warnings.length > 0 && (
          <div className="warning">
            ⚠ Transfer finished with errors — the .raif was consumed and content should be in the{" "}
            {where}, but some items reported issues. Verify them in the {where} Content Editor
            (common causes: templates or referenced items missing on the {where} — include them in
            the transfer, or use &quot;Item + descendants&quot;).
            {warnings.map((w, i) => (
              <div className="step-detail" key={i} style={{ marginTop: 6 }}>
                {w}
              </div>
            ))}
          </div>
        )}
        {!serializeMode && (
          <p className="note">
            Heads up: right after initiation, Sitecore&apos;s status endpoint can transiently report
            &quot;not found&quot; (known issue CFW-9663). Content Courier keeps polling
            automatically.
          </p>
        )}
      </div>

      <footer>
        Content Courier is an open-source interim tool while Sitecore builds its official content
        migration app. Not affiliated with Sitecore.
      </footer>
    </div>
  );
}
