import type { ChunkSetMetadata, DataTree, EnvCredentials, TargetKind, TransferStatus } from "./types";

/**
 * Client-side orchestration of the full transfer flow.
 *
 * Structure (see docs/LOCAL-TRANSFER.md §5.2):
 *   - source half:  `initiateOnSource` + `pollSourceStatus`
 *   - target half:  a `TargetDriver` (putChunk / complete / consume / verify / details)
 *   - shared:       `relayAll` + `completeConsumeVerify` hold the one retry/tolerance policy
 *   - transport:    every HTTP call goes through an injectable `Transport`
 *
 * `runTransfer` (cloud → cloud) and `runLocalTransfer` are thin compositions of these.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll delay that starts short and grows to `max` (1s, 1.5s, 2.25s, …). Small transfers
 * often finish in 1-3s, so a fixed 4-5s first wait was pure latency. Error-retry sleeps
 * stay fixed and long on purpose: they give a busy CM room.
 */
export const pollDelay = (attempt: number, max: number) => Math.min(Math.round(1000 * 1.5 ** attempt), max);

/** Client-side ceiling for one call to an app route (routes time out upstream at 30-55s). */
const ROUTE_TIMEOUT_MS = 90_000;

/** Step ids, in pipeline order. Must match the ids passed to `cb.onStep`. */
export const STEP_IDS = ["auth", "initiate", "status", "relay", "complete", "consume", "verify"] as const;
export type StepId = (typeof STEP_IDS)[number];

// ---------------------------------------------------------------- transport

/** POSTs JSON to one of this app's API routes. Injectable so a Node CLI can reuse the runner. */
export interface Transport {
  post<T>(path: string, body: unknown): Promise<T>;
  /**
   * POST that reads an NDJSON response, calling onEvent per line. Optional so test
   * transports stay small; required only by runLocalSerialize.
   */
  postStream?(path: string, body: unknown, onEvent: (ev: Record<string, unknown>) => void): Promise<void>;
}

/** Default browser transport: `fetch` against the app's own routes. */
export const fetchTransport: Transport = {
  async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${path} failed (${res.status})`);
    return data as T;
  },
  async postStream(path, body, onEvent) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `${path} failed (${res.status})`);
    }
    await readNdjson(res.body, onEvent);
  },
};

/** Reads an NDJSON stream, calling onEvent for each parsed line (malformed lines are ignored). */
export async function readNdjson(
  stream: ReadableStream<Uint8Array>,
  onEvent: (ev: Record<string, unknown>) => void
): Promise<void> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const flush = (line: string) => {
    const t = line.trim();
    if (!t) return;
    try {
      onEvent(JSON.parse(t));
    } catch {
      /* ignore malformed line */
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      flush(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  flush(buf + dec.decode());
}

async function getTokenWith(t: Transport, env: EnvCredentials): Promise<string> {
  const { accessToken } = await t.post<{ accessToken: string }>("/api/token", {
    clientId: env.clientId,
    clientSecret: env.clientSecret,
  });
  return accessToken;
}

export async function getToken(env: EnvCredentials): Promise<string> {
  return getTokenWith(fetchTransport, env);
}

// ---------------------------------------------------------------- public types

export interface RunCallbacks {
  onStep: (id: string, state: "active" | "done" | "warn" | "error", detail?: string) => void;
  onLog?: (msg: string) => void;
}

export interface RunResult {
  /** Non-fatal issues, e.g. items consumed with errors on the target. */
  warnings: string[];
}

interface TransferSummary {
  TransferState?: string;
  Description?: string;
  TotalItemsCount?: number;
  TransferredItemsCount?: number;
  ValidationErrors?: string[] | null;
}

export interface TransferDiagnostics {
  details?: TransferSummary | null;
  failedItems?: { Id?: string; Name?: string }[] | null;
  listEntry?: TransferSummary | null;
  history?: { Events?: { Name?: string; Date?: string }[] } | null;
  attempts?: { step: string; status: number }[];
}

/** Response of the verify route (Item Transfer API blob state). */
export interface BlobResult {
  BlobState?: string;
  Error?: string | null;
  SourceName?: string;
}

/** Target kind sent to target-side routes. Declared locally until lib/types.ts owns it. */
/** @deprecated use TargetKind from ./types */
export type RunnerTargetKind = TargetKind;

/** Builds human-readable issue strings from the transfer diagnostics. */
function summarizeDiagnostics(diag: TransferDiagnostics): string[] {
  const issues: string[] = [];
  // Prefer the by-id details; fall back to the entry found in the transfers list.
  const d = diag.details ?? diag.listEntry;
  if (d) {
    if (d.TransferState?.trim()) issues.push(`TransferState: ${d.TransferState.trim()}`);
    if (
      typeof d.TransferredItemsCount === "number" &&
      typeof d.TotalItemsCount === "number"
    ) {
      issues.push(`${d.TransferredItemsCount}/${d.TotalItemsCount} item(s) transferred`);
    }
    if (d.Description?.trim()) issues.push(d.Description.trim());
    for (const v of d.ValidationErrors ?? []) {
      if (v?.trim()) issues.push(v.trim());
    }
  }
  if (diag.failedItems?.length) {
    issues.push(
      `Not transferred: ${diag.failedItems.map((i) => i.Name || i.Id).join(", ")}`
    );
  }
  if (diag.history?.Events?.length) {
    issues.push(`History: ${diag.history.Events.map((e) => e.Name).join(" → ")}`);
  }
  // Nothing parseable — expose what the diagnostic calls returned plus raw payloads,
  // so failures are never silent.
  if (!issues.length) {
    if (diag.attempts?.length) {
      issues.push(
        `Diagnostic calls: ${diag.attempts.map((a) => `${a.step}=${a.status}`).join(", ")}`
      );
    }
    const raw = JSON.stringify({ details: diag.details, listEntry: diag.listEntry });
    if (raw && raw !== '{"details":null,"listEntry":null}' && raw !== "{}") {
      issues.push(`Raw: ${raw.slice(0, 400)}`);
    }
  }
  return issues;
}

export interface RunInput {
  source: EnvCredentials;
  target: EnvCredentials;
  database: string;
  dataTrees: DataTree[];
  /**
   * How long to wait for the source to finish packaging. Defaults to 15 minutes.
   * Scale it with the item count: on expiry we abandon a transfer that is still
   * running server-side, and there is no resume path.
   */
  statusTimeoutMs?: number;
}

export interface RunLocalInput {
  source: EnvCredentials;
  /** Local CM host. Credentials are not needed: the token is already obtained by the UI. */
  target: { host: string };
  /** Bearer token for the local target (device-code, pasted, or client-credentials). */
  targetToken: string;
  database: string;
  dataTrees: DataTree[];
  /** See `RunInput.statusTimeoutMs`. */
  statusTimeoutMs?: number;
}

const DEFAULT_STATUS_TIMEOUT_MS = 15 * 60 * 1000;

function elapsed(since: number): string {
  const s = Math.round((Date.now() - since) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

// ---------------------------------------------------------------- target driver

export interface TargetDriver {
  /** Moves one chunk onto the target (cloud: server-side source→target relay). */
  putChunk(a: { transferId: string; chunkSetId: string; chunkIndex: number }): Promise<{
    bytes: number;
    isMedia: boolean;
  }>;
  /** Assembles the chunk set into a `.raif` on the target; returns its file name. */
  complete(a: { transferId: string; chunkSetId: string }): Promise<string>;
  consume(fileName: string, database: string): Promise<void>;
  verify(fileName: string): Promise<BlobResult>;
  details(fileName: string, database: string): Promise<TransferDiagnostics>;
}

export interface CloudTargetDriverOptions {
  sourceHost: string;
  sourceToken: string;
  targetHost: string;
  targetToken: string;
  /** When set, sent as `targetKind` on target-side routes. When undefined, the field is omitted. */
  targetKind?: RunnerTargetKind;
}

/**
 * Driver backed by this app's `/api/transfer/*` routes. Serves cloud targets (targetKind
 * omitted, so requests are byte-identical to the pre-refactor runner) and local L1 targets
 * (targetKind "local").
 */
export function cloudTargetDriver(
  opts: CloudTargetDriverOptions,
  transport: Transport = fetchTransport
): TargetDriver {
  const { sourceHost, sourceToken, targetHost, targetToken, targetKind } = opts;
  // Appended last so key order of the existing fields is unchanged.
  const kind = targetKind === undefined ? {} : { targetKind };

  return {
    async putChunk({ transferId, chunkSetId, chunkIndex }) {
      return transport.post<{ isMedia: boolean; bytes: number }>("/api/transfer/relay-chunk", {
        sourceHost,
        sourceToken,
        targetHost,
        targetToken,
        transferId,
        chunkSetId,
        chunkIndex,
        ...kind,
      });
    },
    async complete({ transferId, chunkSetId }) {
      const { fileName } = await transport.post<{ fileName: string }>("/api/transfer/complete", {
        targetHost,
        targetToken,
        transferId,
        chunkSetId,
        ...kind,
      });
      return fileName;
    },
    async consume(fileName, database) {
      await transport.post("/api/transfer/consume", {
        targetHost,
        targetToken,
        database,
        blobName: fileName,
        ...kind,
      });
    },
    async verify(fileName) {
      return transport.post<BlobResult>("/api/transfer/verify", {
        targetHost,
        targetToken,
        blobName: fileName,
        ...kind,
      });
    },
    async details(fileName, database) {
      return transport.post<TransferDiagnostics>("/api/transfer/details", {
        targetHost,
        targetToken,
        blobName: fileName,
        database,
        ...kind,
      });
    },
  };
}

// ---------------------------------------------------------------- source half

export async function initiateOnSource(
  t: Transport,
  a: { host: string; token: string; transferId: string; database: string; dataTrees: DataTree[] },
  cb: RunCallbacks
): Promise<void> {
  cb.onStep("initiate", "active", `TransferId: ${a.transferId}`);
  await t.post("/api/transfer/initiate", {
    host: a.host,
    token: a.token,
    transferId: a.transferId,
    database: a.database,
    dataTrees: a.dataTrees,
  });
  cb.onStep("initiate", "done", `TransferId: ${a.transferId}`);
}

/**
 * Polls the source until the transfer is packaged. Tolerates transient 404s (CFW-9663,
 * mapped to "NotFoundYet" by the route) and up to 5 consecutive errors.
 */
export async function pollSourceStatus(
  t: Transport,
  a: { host: string; token: string; transferId: string; statusTimeoutMs?: number },
  cb: RunCallbacks
): Promise<ChunkSetMetadata[]> {
  cb.onStep("status", "active");
  let status: TransferStatus | undefined;
  let statusPollErrors = 0;
  const statusStarted = Date.now();
  const statusTimeoutMs = a.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
  const deadline = statusStarted + statusTimeoutMs;
  let polls = 0;
  while (Date.now() < deadline) {
    try {
      status = await t.post<TransferStatus>("/api/transfer/status", {
        host: a.host,
        token: a.token,
        transferId: a.transferId,
      });
      statusPollErrors = 0;
    } catch (e) {
      statusPollErrors++;
      if (statusPollErrors >= 5) throw e;
      cb.onStep("status", "active", `Source busy — retrying (${statusPollErrors}/5)…`);
      await sleep(6000);
      continue;
    }
    if (status.State === "Completed") break;
    if (status.State === "Failed") throw new Error("Source transfer job reported Failed.");
    cb.onStep("status", "active", `State: ${status.State} — ${elapsed(statusStarted)} elapsed`);
    await sleep(pollDelay(polls++, 5000));
  }
  if (status?.State !== "Completed") {
    throw new Error(
      `Timed out after ${elapsed(statusStarted)} waiting for the source to finish packaging. ` +
        "The source job may still be running — check the transfer in Sitecore before retrying, " +
        "or transfer fewer items at once."
    );
  }
  const chunkSets = status.ChunkSetsMetadata ?? [];
  if (!chunkSets.length) throw new Error("Transfer completed but returned no chunk sets.");
  const totalChunks = chunkSets.reduce((n, cs) => n + cs.ChunkCount, 0);
  cb.onStep("status", "done", `${chunkSets.length} chunk set(s), ${totalChunks} chunk(s)`);
  return chunkSets;
}

// ---------------------------------------------------------------- shared target helpers

/** Called before each target-side phase; throw to abort (e.g. expired local token). */
type BeforeTargetPhase = () => void;

/**
 * Chunks relayed concurrently within one chunk set. Sitecore documents both chunk retrieval
 * and chunk saving as parallel-safe; the only ordering rule is that every chunk of a set is
 * saved before that set is completed — which `relayAll` guarantees by finishing each set
 * before the caller completes it. Kept small: each in-flight chunk is buffered server-side.
 */
export const RELAY_CONCURRENCY = 3;

/** Moves every chunk of every chunk set onto the target. */
export async function relayAll(
  driver: TargetDriver,
  a: {
    transferId: string;
    chunkSets: ChunkSetMetadata[];
    beforeTargetPhase?: BeforeTargetPhase;
    concurrency?: number;
  },
  cb: RunCallbacks
): Promise<void> {
  const totalChunks = a.chunkSets.reduce((n, cs) => n + cs.ChunkCount, 0);
  const concurrency = Math.max(1, a.concurrency ?? RELAY_CONCURRENCY);
  cb.onStep("relay", "active");
  let moved = 0;
  for (const cs of a.chunkSets) {
    let next = 0;
    let failure: { error: unknown } | undefined;
    // Worker pool: each worker pulls the next index until the set is drained or one fails.
    // After a failure no new chunks start; in-flight ones are awaited so nothing is left
    // running (or rejecting unhandled) behind the thrown error.
    const worker = async () => {
      while (!failure && next < cs.ChunkCount) {
        const chunkIndex = next++;
        try {
          a.beforeTargetPhase?.();
          const { bytes } = await driver.putChunk({
            transferId: a.transferId,
            chunkSetId: cs.ChunkSetId,
            chunkIndex,
          });
          moved++;
          cb.onStep("relay", "active", `Chunk ${moved}/${totalChunks} (${(bytes / 1024).toFixed(1)} KB)`);
        } catch (error) {
          failure ??= { error };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, cs.ChunkCount) }, worker));
    if (failure) throw failure.error;
  }
  cb.onStep("relay", "done", `${moved} chunk(s) relayed`);
}

/**
 * Polls the target until the blob is consumed. Tolerates up to 8 consecutive errors
 * (transient 502/503 while the CM consumes the `.raif`). `TransferredWithErrors` is
 * terminal-but-successful: it pushes a warning built from best-effort diagnostics.
 */
async function verifyBlob(
  driver: TargetDriver,
  fileName: string,
  database: string,
  warnings: string[],
  cb: RunCallbacks
): Promise<void> {
  cb.onStep("verify", "active");
  const verifyDeadline = Date.now() + 10 * 60 * 1000;
  let verified = false;
  let verifyPollErrors = 0;
  let polls = 0;
  while (Date.now() < verifyDeadline) {
    let blob: BlobResult;
    try {
      blob = await driver.verify(fileName);
      verifyPollErrors = 0;
    } catch (e) {
      // The CM often returns transient 502/503 while it is busy consuming
      // the .raif — keep polling instead of failing the whole run.
      verifyPollErrors++;
      if (verifyPollErrors >= 8) throw e;
      cb.onStep("verify", "active", `Target busy — retrying (${verifyPollErrors}/8)…`);
      await sleep(8000);
      continue;
    }

    if (blob.BlobState === "Transferred") {
      verified = true;
      cb.onStep("verify", "done", "BlobState: Transferred");
      break;
    }

    // Terminal, but partial: the .raif was consumed and content landed,
    // though some items had errors (missing templates, broken links, …).
    if (blob.BlobState === "TransferredWithErrors") {
      verified = true;
      let issues: string[] = blob.Error ? [blob.Error] : [];
      try {
        const diag = await driver.details(fileName, database);
        issues = issues.concat(summarizeDiagnostics(diag));
      } catch {
        /* diagnostics are best-effort */
      }
      const summary = issues.length
        ? issues.join(" | ")
        : "No per-item detail returned by the API — check the item(s) in the target Content Editor.";
      warnings.push(`Consumed with errors (${fileName}): ${summary}`);
      cb.onStep("verify", "warn", `BlobState: TransferredWithErrors — ${summary}`);
      break;
    }

    // Terminal failure states.
    if (blob.Error || /^(failed|error|faulted)$/i.test(blob.BlobState ?? "")) {
      throw new Error(
        `Blob transfer failed (BlobState: ${blob.BlobState ?? "unknown"})${
          blob.Error ? `: ${blob.Error}` : ""
        }`
      );
    }

    cb.onStep("verify", "active", `BlobState: ${blob.BlobState ?? "…"}`);
    await sleep(pollDelay(polls++, 4000));
  }
  if (!verified) throw new Error("Timed out verifying the blob transfer on the target.");
}

/** For each chunk set: complete (assemble `.raif`), consume, verify. Returns warnings. */
export async function completeConsumeVerify(
  driver: TargetDriver,
  a: {
    transferId: string;
    database: string;
    chunkSets: ChunkSetMetadata[];
    beforeTargetPhase?: BeforeTargetPhase;
  },
  cb: RunCallbacks
): Promise<string[]> {
  const warnings: string[] = [];
  for (const cs of a.chunkSets) {
    a.beforeTargetPhase?.();
    cb.onStep("complete", "active", cs.ChunkSetId);
    const fileName = await driver.complete({ transferId: a.transferId, chunkSetId: cs.ChunkSetId });
    cb.onStep("complete", "done", fileName);

    a.beforeTargetPhase?.();
    cb.onStep("consume", "active", fileName);
    await driver.consume(fileName, a.database);
    cb.onStep("consume", "done", fileName);

    a.beforeTargetPhase?.();
    await verifyBlob(driver, fileName, a.database, warnings, cb);
  }
  return warnings;
}

// ---------------------------------------------------------------- local token expiry

/** Seconds-since-epoch `exp` of a JWT, or undefined if the token is not a decodable JWT. */
function jwtExp(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const json =
      typeof atob === "function"
        ? atob(b64)
        : (globalThis as { Buffer?: { from(s: string, e: string): { toString(e: string): string } } })
            .Buffer?.from(b64, "base64")
            .toString("binary");
    if (!json) return undefined;
    const payload = JSON.parse(json) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_TOKEN_SKEW_MS = 60 * 1000;

function assertLocalTokenFresh(token: string): void {
  const exp = jwtExp(token);
  if (exp === undefined) return;
  if (exp * 1000 - Date.now() <= LOCAL_TOKEN_SKEW_MS) {
    throw new Error("Local sign-in expired — sign in again and re-run.");
  }
}

// ---------------------------------------------------------------- pipelines

/** Runners bound to a transport. The top-level exports use the default fetch transport. */
export function createRunner(transport: Transport = fetchTransport) {
  async function runTransfer(input: RunInput, cb: RunCallbacks): Promise<RunResult> {
    const { source, target, database, dataTrees } = input;

    // 1. Authenticate both environments
    cb.onStep("auth", "active");
    const [sourceToken, targetToken] = await Promise.all([
      getTokenWith(transport, source),
      getTokenWith(transport, target),
    ]);
    cb.onStep("auth", "done");

    // 2. Initiate transfer on source
    const transferId = crypto.randomUUID();
    await initiateOnSource(
      transport,
      { host: source.host, token: sourceToken, transferId, database, dataTrees },
      cb
    );

    // 3. Poll status until Completed (tolerating transient 404s — CFW-9663)
    const chunkSets = await pollSourceStatus(
      transport,
      { host: source.host, token: sourceToken, transferId, statusTimeoutMs: input.statusTimeoutMs },
      cb
    );

    const driver = cloudTargetDriver(
      { sourceHost: source.host, sourceToken, targetHost: target.host, targetToken },
      transport
    );

    // 4. Relay every chunk (download from source, upload to target — server side)
    await relayAll(driver, { transferId, chunkSets }, cb);

    // 5. Complete each chunk set (assembles the .raif) then consume + verify it
    const warnings = await completeConsumeVerify(driver, { transferId, database, chunkSets }, cb);

    return { warnings };
  }

  async function runLocalTransfer(input: RunLocalInput, cb: RunCallbacks): Promise<RunResult> {
    const { source, target, targetToken, database, dataTrees } = input;
    const beforeTargetPhase = () => assertLocalTokenFresh(targetToken);

    // 1. Authenticate the source only — the local target token comes from the UI.
    cb.onStep("auth", "active");
    const sourceToken = await getTokenWith(transport, source);
    cb.onStep("auth", "done");

    // 2. Initiate transfer on source
    const transferId = crypto.randomUUID();
    await initiateOnSource(
      transport,
      { host: source.host, token: sourceToken, transferId, database, dataTrees },
      cb
    );

    // 3. Poll source status
    const chunkSets = await pollSourceStatus(
      transport,
      { host: source.host, token: sourceToken, transferId, statusTimeoutMs: input.statusTimeoutMs },
      cb
    );

    const driver = cloudTargetDriver(
      {
        sourceHost: source.host,
        sourceToken,
        targetHost: target.host,
        targetToken,
        targetKind: "local",
      },
      transport
    );

    // 4. Relay, 5. complete/consume/verify — same helpers, same retry policy.
    await relayAll(driver, { transferId, chunkSets, beforeTargetPhase }, cb);
    const warnings = await completeConsumeVerify(
      driver,
      { transferId, database, chunkSets, beforeTargetPhase },
      cb
    );

    return { warnings };
  }

  /**
   * LOCAL serialization route (default for local containers — no blob storage needed):
   * source GraphQL → SCS YAML → `dotnet sitecore ser push`, all server-side in
   * /api/local/serialize-push, which streams progress back as NDJSON.
   */
  async function runLocalSerialize(
    input: RunLocalSerializeInput,
    cb: RunCallbacks
  ): Promise<{ warnings: string[]; summary: SerializeSummary }> {
    if (!transport.postStream) throw new Error("This transport cannot read streamed responses.");

    cb.onStep("auth", "active");
    const sourceToken = await getTokenWith(transport, input.source);
    cb.onStep("auth", "done");

    let summary: SerializeSummary | null = null;
    let failure: string | null = null;
    let lastActive: string | null = null;
    let sawStep = false;
    try {
      await postSerialize();
    } catch (e) {
      // A JSON 400 before streaming (bad project folder, no local endpoint, invalid row) or a
      // dropped stream: flag a step so the list doesn't show auth ✓ and everything else idle.
      cb.onStep(lastActive ?? (sawStep ? "push" : "extract"), "error", (e as Error).message);
      throw e;
    }
    if (failure) {
      if (lastActive) cb.onStep(lastActive, "error", failure);
      throw new Error(failure);
    }
    if (!summary) throw new Error("The serialization push ended without a result.");
    const s = summary as SerializeSummary;
    return { warnings: s.warnings, summary: s };

    function postSerialize() {
      return transport.postStream!(
        "/api/local/serialize-push",
        {
          sourceHost: input.source.host,
          sourceToken,
          dataTrees: input.dataTrees,
          database: input.database,
          projectDir: input.projectDir,
          localHost: input.localHost,
          whatIf: !!input.whatIf,
        },
        (ev) => {
          if (ev.type === "step" && typeof ev.id === "string") {
            const state = ev.state as "active" | "done" | "warn" | "error";
            sawStep = true;
            lastActive = state === "active" ? ev.id : lastActive;
            cb.onStep(ev.id, state, typeof ev.detail === "string" ? ev.detail : undefined);
          } else if (ev.type === "log" && typeof ev.line === "string") {
            cb.onLog?.(ev.line);
          } else if (ev.type === "result") {
            summary = toSummary(ev.summary);
          } else if (ev.type === "error") {
            failure = typeof ev.message === "string" ? ev.message : "Serialization push failed.";
            if (ev.summary) summary = toSummary(ev.summary);
          }
        }
      );
    }
  }

  return { runTransfer, runLocalTransfer, runLocalSerialize };
}

export const SERIALIZE_STEP_IDS = ["auth", "extract", "render", "push"] as const;

export interface RunLocalSerializeInput {
  source: EnvCredentials;
  /** Absolute path of the local container project (has sitecore.json + .sitecore/user.json). */
  projectDir: string;
  /** Local CM host used to pick the CLI endpoint (default https://xmcloudcm.localhost). */
  localHost?: string;
  /** Reserved: the server picks the writeable endpoint matching localHost. */
  endpoint?: string;
  database: string;
  dataTrees: DataTree[];
  whatIf?: boolean;
}

export interface SerializeSummary {
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  warnings: string[];
  items: number;
  whatIf?: boolean;
}

function toSummary(raw: unknown): SerializeSummary {
  const r = (raw ?? {}) as Partial<SerializeSummary>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    created: num(r.created),
    updated: num(r.updated),
    deleted: num(r.deleted),
    items: num(r.items),
    errors: strs(r.errors),
    warnings: strs(r.warnings),
    whatIf: !!r.whatIf,
  };
}

const defaultRunner = createRunner();

export async function runTransfer(input: RunInput, cb: RunCallbacks): Promise<RunResult> {
  return defaultRunner.runTransfer(input, cb);
}

export async function runLocalTransfer(input: RunLocalInput, cb: RunCallbacks): Promise<RunResult> {
  return defaultRunner.runLocalTransfer(input, cb);
}

export async function runLocalSerialize(
  input: RunLocalSerializeInput,
  cb: RunCallbacks
): Promise<{ warnings: string[]; summary: SerializeSummary }> {
  return defaultRunner.runLocalSerialize(input, cb);
}
