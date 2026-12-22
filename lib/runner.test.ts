/**
 * Assertion suite for relayAll in lib/runner.ts. Run with `npm run test:local`.
 * Relay is concurrent within a chunk set (Sitecore documents parallel chunk get/put as
 * safe) but every chunk of a set must be saved before the next set starts, because the
 * caller completes each set after relayAll returns.
 */
import { createRunner, relayAll, type TargetDriver, type Transport } from "./runner";
import type { ChunkSetMetadata } from "./types";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}

const tick = () => new Promise((r) => setTimeout(r, 1));
const sets = (...counts: number[]) =>
  counts.map((c, i) => ({ ChunkSetId: `cs${i}`, ChunkCount: c }) as ChunkSetMetadata);
const noopCb = { onStep: () => {} } as never;

function fakeDriver(opts: { failAt?: string } = {}) {
  let inFlight = 0;
  let maxInFlight = 0;
  const started: string[] = [];
  const finished: string[] = [];
  const driver = {
    async putChunk({ chunkSetId, chunkIndex }: { chunkSetId: string; chunkIndex: number }) {
      const key = `${chunkSetId}:${chunkIndex}`;
      started.push(key);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick();
      inFlight--;
      if (key === opts.failAt) throw new Error(`boom ${key}`);
      finished.push(key);
      return { bytes: 1024, isMedia: false };
    },
  } as unknown as TargetDriver;
  return { driver, started, finished, get maxInFlight() { return maxInFlight; }, get inFlight() { return inFlight; } };
}

async function main() {
  {
    const f = fakeDriver();
    await relayAll(f.driver, { transferId: "t", chunkSets: sets(7, 2) }, noopCb);
    eq("all chunks relayed", f.finished.length, 9);
    eq("each chunk exactly once", new Set(f.finished).size, 9);
    eq("concurrency capped at default 3", f.maxInFlight, 3);
    const firstSet2 = f.started.findIndex((k) => k.startsWith("cs1:"));
    const lastSet1 = Math.max(...f.finished.map((k, i) => (k.startsWith("cs0:") ? i : -1)));
    eq("set 0 fully saved before set 1 starts", firstSet2 > 0 && f.finished.slice(0, lastSet1 + 1).length === 7, true);
  }
  {
    const f = fakeDriver();
    await relayAll(f.driver, { transferId: "t", chunkSets: sets(4), concurrency: 1 }, noopCb);
    eq("concurrency 1 is sequential", f.maxInFlight, 1);
    eq("concurrency 1 keeps index order", f.started, ["cs0:0", "cs0:1", "cs0:2", "cs0:3"]);
  }
  {
    const f = fakeDriver({ failAt: "cs0:1" });
    let msg = "";
    try {
      await relayAll(f.driver, { transferId: "t", chunkSets: sets(10, 3) }, noopCb);
    } catch (e) {
      msg = (e as Error).message;
    }
    eq("failure propagates", msg, "boom cs0:1");
    eq("no chunk left in flight after throw", f.inFlight, 0);
    eq("stops launching after failure", f.started.length < 10, true);
    eq("next set never starts after failure", f.started.some((k) => k.startsWith("cs1:")), false);
  }
  {
    const f = fakeDriver();
    let calls = 0;
    let msg = "";
    try {
      await relayAll(
        f.driver,
        { transferId: "t", chunkSets: sets(5), beforeTargetPhase: () => { if (++calls === 2) throw new Error("token expired"); } },
        noopCb
      );
    } catch (e) {
      msg = (e as Error).message;
    }
    eq("beforeTargetPhase abort propagates", msg, "token expired");
  }
  {
    const f = fakeDriver();
    await relayAll(f.driver, { transferId: "t", chunkSets: sets(0, 1) }, noopCb);
    eq("empty chunk set is skipped", f.finished, ["cs1:0"]);
  }

  // runLocalSerialize: a JSON rejection before any stream event must still flag a step.
  async function serializeSteps(postStream: Transport["postStream"]) {
    const steps: string[] = [];
    const transport = { post: async () => ({ accessToken: "tok" }), postStream } as unknown as Transport;
    let msg = "";
    try {
      await createRunner(transport).runLocalSerialize(
        { source: { host: "h", clientId: "c", clientSecret: "s" }, dataTrees: [], database: "master", projectDir: "C:/p" } as never,
        { onStep: (id: string, state: string) => steps.push(`${id}:${state}`) } as never
      );
    } catch (e) {
      msg = (e as Error).message;
    }
    return { steps, msg };
  }
  {
    const r = await serializeSteps(async () => { throw new Error("No writeable local endpoint"); });
    eq("early 400 surfaces message", r.msg, "No writeable local endpoint");
    eq("early 400 flags extract as error", r.steps, ["auth:active", "auth:done", "extract:error"]);
  }
  {
    const r = await serializeSteps(async (_p, _b, onEvent) => {
      onEvent({ type: "step", id: "extract", state: "done" });
      onEvent({ type: "step", id: "render", state: "active" });
      throw new Error("stream dropped");
    });
    eq("mid-stream drop flags the active step", r.steps.slice(-1), ["render:error"]);
  }

  console.log(fails ? `\n${fails} FAILED (runner)` : "\nall runner tests passed");
  if (fails) process.exit(1);
}

main();
