# Local Transfer — Architecture & Implementation Plan

> **Status:** Phase 0 done. **The local route has been revised.** Read §0 first: it supersedes the
> L1/L2/L3 design below wherever they conflict.

---

## 0. Revised local route (2026-11-11, after the Phase 0 spike)

The spike ([LOCAL-TRANSFER-SPIKE.md](LOCAL-TRANSFER-SPIKE.md)) proved that on a **default** local
container setup, **no Sitecore transfer API can load content**. The Content Transfer API (chunk
upload) and the Item Transfer API (v2 and v3, blob *and* file sources) all require Azure Blob Storage
on the target, and a stock local setup has none (CM log: `ItemsTransferV3Controller.ValidateBlob` →
`AzureTransferFileBlobProvider` → null `BlobContainerClient`).

**Decision (maintainer):** two local delivery methods.

| Method | When | How |
| --- | --- | --- |
| **Serialization push** (default) | Always available on a stock local setup | 1. Read the selected items from the cloud source with the **Authoring GraphQL API** (`lib/sourceExtract.ts`, read-only). 2. Render them as **Sitecore Content Serialization YAML** (`lib/scsYaml.ts`, pure). 3. Run **`dotnet sitecore ser push`** from the developer's own container project, using the CLI and local endpoint that `up.ps1` already set up (`lib/cliPush.ts`). |
| **Direct relay** (L1, already built) | Only when preflight detects working blob storage on the local CM | The existing Content Transfer → Item Transfer pipeline with `targetKind: "local"`. |

Merge strategy → SCS `allowedPushOperations`: `KeepExistingItem` → `CreateOnly`,
`OverrideExistingItem` → `CreateAndUpdate`, `OverrideExistingTree` → `CreateUpdateAndDelete`.
`LatestWin` is still rejected everywhere.

What changes compared with the original plan:
- **New prerequisite:** the path to the local container project (it has `sitecore.json`,
  `.config/dotnet-tools.json` with `sitecore.cli`, and `.sitecore/user.json` with a writeable
  `*.localhost` endpoint). Courier can discover it. The .NET SDK + Sitecore CLI are already on every
  machine that runs local containers.
- **Spawning a process from a route** (`dotnet sitecore ser push`) is gated like everything local:
  `ENABLE_LOCAL_TARGET`, argument arrays only (`shell: false`), validated namespace/endpoint/project
  path, root-confined temp files, always cleaned up, timeout kills the process tree.
- **Known limits of the serialization route (v1):** media blobs aren't supported yet. Explicit
  empty-string overrides of a non-empty standard value can't be detected through GraphQL, so they're
  skipped. Parents and templates must already exist locally (same as before).
- **`tools/raif-writer/`** is kept for possible future use. It writes `.raif` files with Sitecore's
  `Sitecore.XmCloud.Data.ItemsTransfer` package, restored from Sitecore's feed and never
  redistributed. It isn't used by the local route.
- **Bundles (L2) and `.raif` import (L3)** are dropped for local. Both depend on the blob-bound
  Item Transfer API.
> **Scope:** Add a *SitecoreAI cloud → local containerized SitecoreAI* transfer mode to Content
> Courier, without changing the existing cloud → cloud behaviour.
> **Audience:** maintainers and contributors. End-user docs go in `README.md` / `docs/USAGE.md`
> once the feature ships.

---

## 1. Goals and non-goals

### Goals

1. **Additive.** Cloud → cloud keeps working exactly as it does today: same UI path, same routes,
   same request bodies, same invariants. Requests that leave out the new fields behave as they do now.
2. **Cloud → local.** Move items from any SitecoreAI environment into a developer's local
   SitecoreAI Docker setup (`xmcloud-cm` image behind Traefik, e.g. `https://xmcloudcm.localhost`).
3. **Standalone, no AI needed.** Everything a developer needs is in the app itself: a
   preflight checker, error messages that say how to fix the problem, and docs. No Claude skill,
   MCP server or other AI tooling on the path. The existing `converting-transfer-sheets` skill
   stays an optional extra.
4. **Release-quality for global use.** A stranger can clone the repo on a fresh Windows box,
   follow the README and finish a transfer: predictable configuration, clear diagnostics, a
   compatibility matrix, and safe defaults.
5. **Safe by default.** Turning on local targets must not turn a hosted instance into an
   SSRF / open-relay vector.

### Non-goals (v1)

- **Local → cloud** or **local → local.** Local is only ever a *target*. (Reconsider after v1.)
- **Classic Sitecore XM/XP 10.x containers / on-prem.** They don't ship the Content Transfer API
  or the Item Transfer API. A future "target adapter" could cover them (see §13), but v1 doesn't promise it.
- **Replacing Sitecore CLI serialization.** `dotnet sitecore ser pull/push` is still the right tool
  for developer-owned items (templates, renderings) kept in source control. Content Courier is for
  *content*: ad-hoc pulls of real authored content into a dev box.
- **macOS / Linux local CM.** The SitecoreAI CM container is a Windows image. The *Courier app*
  stays cross-platform, but the local target needs a Windows host (documented, and detected
  by preflight).

---

## 2. Where we start from

The current design (see `CLAUDE.md`) gives us three properties to build on:

| Property | Why it matters for local |
| --- | --- |
| The browser never calls Sitecore directly. Every upstream call goes through stateless `app/api/**` route handlers. | The Next.js server runs on the developer's machine, so it **can reach `*.localhost`**. A hosted (Vercel/Marketplace) instance cannot. That's the natural boundary for the feature. |
| `lib/runner.ts` owns all sequencing, polling and retry policy. | Local mode is the same pipeline with a different *target*. The runner needs a target abstraction, not a fork. |
| Chunk relay is opaque: download bytes plus `IsMedia`, then PUT the same bytes with `?isMedia=`. | If the local CM exposes the same Content Transfer endpoints, the relay works unchanged. |

The pipeline today:

```
auth → initiate → status → relay → complete → consume → verify
        └──────── source ───────┘  └────────── target ──────────┘
```

Every target-side step (`relay` upload, `complete`, `consume`, `verify`, `details`) is where local
mode differs. Source-side steps don't change at all.

---

## 3. Unknowns to resolve first (Phase 0 spike — go / no-go)

The design hinges on facts the public docs don't settle. **Settle these on a real local
container before writing production code.** Each one has a defined fallback.

| # | Question | How to test | If **yes** | If **no** → fallback |
| --- | --- | --- | --- | --- |
| U1 | Does the local `xmcloud-cm` image (base image ≥ 1.8.24) expose the **Content Transfer API** target endpoints (`PUT …/chunks/{i}`, `POST …/complete`)? | `curl -k -H "Authorization: Bearer …" https://xmcloudcm.localhost/sitecore/api/content/transfer/v1/transfers/<guid>/status` — check for 404 (route missing) vs 401/404-JSON (route exists). | Mode **L1 Direct relay** is viable. | Only mode **L3 (.raif import)** is viable, and the only path for cloud content becomes CLI serialization (doc only). |
| U2 | Can the local CM **decrypt** chunks produced by a cloud source? Content chunks (`IsMedia=false`) are encrypted. If the key is tied to the tenant/environment, a local CM may not have it. | Relay one small `SingleItem` transfer end to end (manual curl or a throwaway script) and check that `complete` returns a `.raif` name and `consume` lands the item. | L1 and L2 viable. | Media-only works at best. **Feature is blocked for content.** Raise with Sitecore, ship L3 only. |
| U3 | What **auth** does the local CM accept? | Try each one against a cheap authenticated endpoint: (a) environment automation client token; (b) organization automation client token; (c) user token from the device-code flow, the same one `dotnet sitecore cloud login` uses; (d) token copied from `.sitecore/user.json`. | Choose the default auth method (§6). | If only the device-code flow works, that becomes the only local auth method. |
| U4 | Does the local **Item Transfer API** exist (`/sitecore/shell/api/v3/ItemsTransfer/...`), and where does it store blobs? (Cloud uses Azure Blob Storage. Local may use the file system or an emulator.) | `GET /sitecore/shell/api/v3/ItemsTransfer/sources/blobs` after a `complete`. | `consume` / `verify` work unchanged. | Find out whether a dropped file in `App_Data\sitecore transferred items\master\` + `consume` works instead. |
| U5 | Does the target accept a `transferId` it **never initiated** after a delay (hours or days)? This matters for bundle replay. | Download chunks, wait, then PUT to local. | Mode **L2 Bundle** viable. | L2 must reuse fresh IDs, or is dropped. |
| U6 | Do source chunks **expire**? How long after `Completed` can they still be downloaded? | Poll a completed transfer's chunk downloads over 24 hours. | Document the window. | — |
| U7 | Does Node's `fetch` reach `https://xmcloudcm.localhost` with the mkcert/Traefik cert once `NODE_EXTRA_CA_CERTS` is set? | `node -e "fetch('https://xmcloudcm.localhost').then(r=>console.log(r.status))"` with and without the variable. | TLS strategy confirmed (§7.3). | Use a per-request `https.Agent` with an explicit CA (§7.3). |

**Spike output:** a short `docs/LOCAL-TRANSFER-SPIKE.md` with the raw findings (status codes,
response shapes, image tag tested). Update this plan's decisions to match. **Do not continue past
Phase 0 if U1 or U2 is "no".**

---

## 4. Transfer modes

There are three local modes, behind one *Target* concept. Each later mode is a superset of the
groundwork the earlier one needs, so they ship one at a time.

### L1 — Direct relay (primary)

```
cloud source ──(server-side relay, chunk by chunk)──► local CM (Content Transfer API)
                                                      └► complete → consume → verify
```

The pipeline is the same as cloud → cloud, but target-side calls go to the local host with local
auth and a local TLS trust policy. **This is the default and the one most users need.**

### L2 — Bundle: export now, import later (two-phase) — *deferred to v1.1*

> **Decision:** v1 ships L1 Direct relay only. L2 is designed here so the v1 refactor leaves room
> for it, but it isn't built until L1 is proven in the field.

```
Phase A (export):  cloud source ──► server writes bundle to disk  (.courier/bundles/<id>/)
Phase B (import):  bundle on disk ──► local CM  (PUT chunks → complete → consume → verify)
```

Why it's worth having:

- **Decouples the slow part.** Source packaging plus download is the long step. Import is
  quick and can be retried without going back to the cloud.
- **Resumable and repeatable.** Reset the local DB (`clean.ps1`), then re-import the same
  bundle, with no cloud access needed.
- **Shareable.** A lead can export once, and every developer on the team imports the same content
  snapshot. That gives the team reproducible local data, which Package Designer used to provide.
- Works around VPN or network restrictions between the dev box and the cloud at import time.

It depends on U2 and U5.

### L3 — `.raif` file import (fallback and utility)

The user supplies an existing `.raif` file. Courier uploads it with the Item Transfer API
*Upload a blob source* endpoint (100 MB limit), or tells the user how to copy it into
`App_Data\sitecore transferred items\master\` for larger files. Then it runs `consume` → `verify`.

This doesn't involve the cloud at all. It's useful for content produced by other tools (e.g.
`ContentHub.BulkTransfer.CLI`), and it's the fallback if U1 fails. Cheap to build once the
target abstraction exists.

---

## 5. Architecture

### 5.1 The target abstraction

Add a **target kind** that drives three things: host validation, auth, and transport/TLS.
The runner and routes branch only at that seam.

```ts
// lib/types.ts (additions)
export type TargetKind = "cloud" | "local";

export type AuthMethod =
  | "clientCredentials"   // existing — automation client id/secret
  | "deviceCode"          // interactive Sitecore Cloud login, token held in memory
  | "bearerToken";        // paste a token (advanced / escape hatch)

export interface TargetEnv {
  kind: TargetKind;
  host: string;
  auth: AuthMethod;
  clientId?: string;
  clientSecret?: string;
}
```

`EnvCredentials` stays as it is for the source and for cloud targets, so existing call sites don't change.

### 5.2 Runner: extract, don't fork

Refactor `lib/runner.ts` into **source-side** and **target-side** halves around a small driver
interface. Phase 1 makes no behaviour change.

```ts
interface TargetDriver {
  putChunk(args): Promise<{ bytes: number; isMedia: boolean }>;  // L1 relay or L2 replay
  complete(chunkSetId): Promise<string>;                           // returns .raif file name
  consume(fileName): Promise<void>;
  verify(fileName): Promise<BlobResult>;
  details(fileName): Promise<TransferDiagnostics>;
}
```

- `runTransfer(input, cb)` keeps its signature and behaviour (cloud → cloud).
- New `runLocalTransfer(input, cb)` = source half + local driver (L1).
- New `exportBundle` / `importBundle` (L2) and `importRaif` (L3).
- All polling and tolerance logic (CFW-9663 404s, 5 status errors, 8 verify retries,
  `TransferredWithErrors` = warning) moves into shared helpers. Local mode inherits it.
  **One retry policy, not two.**
- The transport (`api()` POST helper) is injected, so the same runner can later drive a
  headless CLI (Phase 5) without React.

### 5.3 Routes

**Existing target-side routes** (`relay-chunk`, `complete`, `consume`, `verify`, `details`) get an
optional `targetKind` field in the body:

- Missing or `"cloud"` → today's code path, byte for byte.
- `"local"` → `resolveTarget()` (below) validates with the local policy and returns the fetch
  options for the local trust store.

Changing the existing routes this way, instead of copying them under `api/local/...`, keeps
**one implementation of the `isMedia` round-trip**. That invariant must not get duplicated.

**New routes:**

| Route | Purpose | `maxDuration` |
| --- | --- | --- |
| `api/local/preflight` | Runs the checks in §8 and returns a structured report. | 60 |
| `api/auth/device/start` | Starts a device-code flow at `SITECORE_AUTH_HOST`. Returns `user_code`, `verification_uri_complete`, `interval`. | — |
| `api/auth/device/poll` | Polls `/oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`. | — |
| `api/bundle/download-chunk` | L2 export: downloads one chunk from the source and writes `<bundle>/chunks/<set>/<i>.bin` plus its manifest entry. | 60 |
| `api/bundle/list` / `api/bundle/manifest` | Lists bundles on disk, reads and validates a manifest. | — |
| `api/bundle/put-chunk` | L2 import: reads a chunk from disk and PUTs it to local with its recorded `isMedia`. | 60 |
| `api/raif/upload` | L3: streams a user-selected `.raif` to the Item Transfer *Upload blob source* endpoint. | 60 |

Every new route that takes a host goes through `normalizeHost()` (cloud) or `normalizeLocalHost()`
(local). There are no other exceptions.

### 5.4 `lib/server.ts` additions

```ts
export function localTargetsEnabled(): boolean        // ENABLE_LOCAL_TARGET + not-hosted check
export function normalizeLocalHost(raw): Promise<string> // §7.1
export async function resolveTarget(kind, host): Promise<{ origin: string; init: RequestInit }>
```

Bundle file I/O goes in a separate `lib/bundle.ts` (server-only), with path handling that can't
escape the bundle root (§7.4).

### 5.5 UI (`app/page.tsx`)

- **Target card:** a segmented control, **SitecoreAI cloud | Local container**. "Local" is
  disabled, with a tooltip that explains how to enable it, when `api/env-defaults` reports
  `localTargetsEnabled: false`.
- **Local selected:**
  - Host prefilled with `NEXT_PUBLIC_LOCAL_CM_HOST` or `https://xmcloudcm.localhost`.
  - Auth method selector (default chosen by spike U3). Device-code shows the user code and opens
    the verification URL in a new tab.
  - **"Run preflight"** replaces "Test connection" and renders the §8 checklist with a ✓/⚠/✗ and
    a fix-it line per check.
  - Mode selector: **Direct** (L1) / **Export bundle** (L2-A) / **Import bundle** (L2-B) /
    **Import .raif** (L3). The content-row editor is hidden for L2-B and L3, since the content is
    already fixed in those modes.
- **Steps:** `INITIAL_STEPS` becomes `stepsFor(kind, mode)`. Step ids still have to match what the
  runner passes to `cb.onStep`. Add an assertion in dev builds that every emitted id exists in the
  active step list.
- **Persistence:** `targetKind`, local host and mode go into the existing `sessionStorage` key.
  **Device-code and pasted tokens stay in memory only.** They are never persisted.
- **Performance invariants still apply:** any new prop on `TreeRowFields` must be a primitive.
  `toDataTree` stays the only way rows reach the API.
- **LatestWin** stays blocked in all three places. Local mode adds no new path around it. Local
  CMs are just as exposed to the HttpModule crash.

---

## 6. Authentication for the local target

The local SitecoreAI CM authenticates against Sitecore Cloud (Auth0 at `auth.sitecorecloud.io`)
for the organisation the project belongs to. That's why `up.ps1` asks for a browser device login.
Which token types it accepts is **spike U3**. The plan supports three methods behind one interface,
so the default can follow the spike result:

| Method | UX | Notes |
| --- | --- | --- |
| **Device code** (expected default) | Click "Sign in". Courier shows a code and opens the Sitecore login page. The token is held in memory. | Same mechanism `dotnet sitecore cloud login` uses, implemented directly with standard OAuth device flow. **No CLI install, no client registration.** **Decision:** defaults to the Sitecore CLI's publicly documented client id `Chi8EwfFnEejksk3Sed9hlalGiM9B2v7`, with the same authority/audience the CLI uses. `LOCAL_DEVICE_CLIENT_ID` overrides it. The README states that the Sitecore login screen may name the "Sitecore CLI" as the requesting app. |
| **Client credentials** | Same fields as today. | Reuses `api/token`. Works only if U3(a/b) succeeds. |
| **Paste bearer token** | One password-type field. | Escape hatch, e.g. token copied from `.sitecore/user.json` → `endpoints.xmCloud.accessToken`. Clearly labelled "advanced, expires quickly". |

Token expiry: device tokens can be short-lived. The runner checks expiry (JWT `exp`) before each
target phase and re-prompts instead of failing halfway through a relay.

---

## 7. Security model

The main risk is turning on loopback access in a proxy. Defence in depth:

### 7.1 Host validation (`normalizeLocalHost`)

1. **Feature flag.** `ENABLE_LOCAL_TARGET=true` is required. It's **also forced off** when a known
   hosting environment is detected (`VERCEL`, `NETLIFY`, `AWS_LAMBDA_FUNCTION_NAME`,
   `WEBSITE_INSTANCE_ID`, …). A hosted instance can't reach a user's laptop anyway, and on a
   hosted box, loopback means *that server's* internal services.
2. **https only**, same as cloud.
3. **Suffix allowlist** `ALLOWED_LOCAL_HOST_SUFFIXES`, default `.localhost` (covers
   `xmcloudcm.localhost` and the documented `*.xmcloudcm.localhost` pattern).
4. **Resolve-and-check:** `dns.lookup` the hostname and require **every** resolved address to be
   loopback (`127.0.0.0/8`, `::1`). This blocks a hosts-file or DNS entry that points
   `foo.localhost` at a LAN or metadata IP. Use the checked address for the connection, or pin it,
   to avoid DNS-rebinding TOCTOU.
5. **Fixed path prefixes.** Routes build upstream paths server-side from the two known prefixes,
   as today. Never accept a user-supplied path.

### 7.2 Direction lock

`targetKind: "local"` is accepted **only for target-side fields**. Source fields are always validated
with the cloud `normalizeHost()`. That prevents local → anywhere exfiltration through the source
download path.

### 7.3 TLS

Local Traefik serves mkcert-style certificates that Node doesn't trust by default.

- **Recommended:** `NODE_EXTRA_CA_CERTS=<path to rootCA.pem>` (`mkcert -CAROOT` shows the folder).
  Zero code, and only affects this process. The docs give exact PowerShell commands.
- **Alternative (if U7 shows it's needed):** `LOCAL_CA_CERT_PATH`, loaded once into an
  `https.Agent({ ca })` used **only** for local-target requests.
- **Never** set `NODE_TLS_REJECT_UNAUTHORIZED=0` or recommend it. Preflight recognises
  `SELF_SIGNED_CERT_IN_CHAIN` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `DEPTH_ZERO_SELF_SIGNED_CERT`
  and prints the fix.

### 7.4 Bundles on disk

- Root is `BUNDLE_DIR` (default `./.courier/bundles`, gitignored). Bundle ids are server-generated
  GUIDs. Resolve every path with `path.resolve` and reject anything outside the root.
- Bundles hold **real content**. Media chunks are only compressed, not encrypted. The README says
  to treat them as sensitive and never commit them.
- `manifest.json` stores the source host but **never tokens or secrets**.

### 7.5 Credentials

No change to the current model: credentials arrive per request and nothing is written server-side
except bundle content (L2, local-only, explicit user action).

---

## 8. Preflight (makes the tool self-service)

`api/local/preflight` returns an ordered list of `{ id, status: ok|warn|fail, detail, fix }`.
The UI renders it, and **Copy report** produces a redacted JSON blob for GitHub issues. This
replaces "ask an AI what went wrong".

| # | Check | Typical fix text |
| --- | --- | --- |
| 1 | Local targets enabled on this server | "Set `ENABLE_LOCAL_TARGET=true` in `.env.local` and restart." |
| 2 | Host passes allowlist + resolves to loopback | "Add `127.0.0.1 xmcloudcm.localhost` to hosts, or run `up.ps1`, which does it." |
| 3 | TCP 443 reachable | "Is Docker running? `docker ps` should list `traefik` and `cm`." |
| 4 | TLS trusted | "Set `NODE_EXTRA_CA_CERTS` to mkcert's rootCA.pem — see README §Local." |
| 5 | CM responds (handles cold start: retries up to ~3 min with progress) | "CM is still starting; first boot after `up.ps1` can take several minutes." |
| 6 | Token accepted (cheap authenticated GET) | 401 → "Token rejected — sign in again / use device login." |
| 7 | Content Transfer API present on target | 404-HTML → "This CM image doesn't expose the Content Transfer API; update base image ≥ X (see compatibility table)." |
| 8 | Item Transfer API present on target | Same pattern. |
| 9 | Source reachable + token valid (L1/L2-A only) | Existing behaviour. |
| 10 | Bundle dir writable (L2 only) | Path and permission hint. |

---

## 9. Bundle format (L2) — versioned spec

```
.courier/bundles/<bundleId>/
  manifest.json
  chunks/<chunkSetId>/<index>.bin
```

```jsonc
{
  "format": "content-courier-bundle",
  "formatVersion": 1,
  "createdAt": "2026-11-10T12:00:00Z",
  "tool": { "name": "content-courier", "version": "x.y.z" },
  "source": { "host": "https://xmc-…sitecorecloud.io" },
  "database": "master",
  "dataTrees": [ { "ItemPath": "/sitecore/content/…", "Scope": "ItemAndDescendants", "MergeStrategy": "OverrideExistingItem" } ],
  "transferId": "guid",
  "chunkSets": [
    { "chunkSetId": "…", "chunkCount": 3, "totalItemCount": 120,
      "chunks": [ { "index": 0, "isMedia": false, "bytes": 1048576, "sha256": "…" } ] }
  ],
  "complete": true
}
```

Rules:

- `isMedia` is **recorded per chunk at download time** and replayed unchanged. The same
  invariant as the relay, made durable. Parsing goes through one shared function, used by both
  `relay-chunk` and `bundle/download-chunk`.
- `sha256` is checked before every PUT. A mismatch aborts the import.
- `complete: false` marks a partial export. Export can **resume** by skipping chunks already on disk
  with a matching hash.
- `dataTrees` go through `lib/importPaths.ts` validation on import too (LatestWin is rejected even if
  someone hand-edits a manifest).
- An unknown `formatVersion` is refused with a clear message, so the format can change later.
- Manifest parsing/validation lives in pure `lib/bundleManifest.ts` (no fs) so it can be unit-tested.

---

## 10. Configuration (`.env.example` additions)

All optional, same tone as today's file:

```dotenv
# ------------------------------------------------------------ Local target
# Allows SitecoreAI local containers as a TARGET. Off by default; ignored on hosted platforms.
ENABLE_LOCAL_TARGET=false
# Prefill for the local CM host field (build-time inlined).
NEXT_PUBLIC_LOCAL_CM_HOST=https://xmcloudcm.localhost
# Host suffixes allowed for local targets. Resolved IPs must also be loopback.
ALLOWED_LOCAL_HOST_SUFFIXES=.localhost
# OAuth client id for the device-code login used against local CMs.
# Leave blank to use the Sitecore CLI's public client id (default, no setup needed).
LOCAL_DEVICE_CLIENT_ID=
# Optional explicit CA for the local Traefik cert (prefer NODE_EXTRA_CA_CERTS).
LOCAL_CA_CERT_PATH=
# Where bundles are written (L2). Must be outside any served folder.
BUNDLE_DIR=./.courier/bundles
```

`api/env-defaults` additionally returns `{ localTargetsEnabled: boolean }`. It's not secret.

---

## 11. Phased delivery

Each phase leaves `main` releasable. Verification for every phase: `npm run typecheck`,
`npm run test:import` (plus the new suites), `npm run build`, and a manual cloud → cloud
regression run.

| Phase | Deliverable | Exit criteria |
| --- | --- | --- |
| **0. Spike** | `LOCAL-TRANSFER-SPIKE.md` answering U1–U7. | Go/no-go recorded. Plan decisions updated. |
| **1. Refactor (no behaviour change)** | `TargetDriver` seam in runner. Shared polling helpers. `isMedia` parsing extracted to one function. `stepsFor()`. | Cloud → cloud identical: same requests (compare network logs before and after), same step ids, same warnings. |
| **2. L1 Direct relay** | `targetKind` in target routes, `normalizeLocalHost`, `resolveTarget`, TLS strategy, auth methods per U3, preflight route and UI, target toggle. | Single item, `ItemAndDescendants` subtree, media item and `TransferredWithErrors` scenario all land on a local CM. Hosted-env detection verified to force local off. |
| **3. Release v1** | README "Local transfer" section, USAGE chapter, troubleshooting table (= preflight fixes), compatibility matrix with the minimum image version from Phase 0, CHANGELOG, `CLAUDE.md` invariants (§14), issue template that asks for the preflight report. | A fresh-machine walkthrough by someone who didn't build it. |
| *Later* — L3 `.raif` import | `api/raif/upload` + UI, plus the drop-folder guidance for files over 100 MB. Pulled forward into v1 **only** if Phase 0 shows that Direct relay is blocked. | Known-good `.raif` consumed and verified. |
| *v1.1* — L2 Bundles | `lib/bundle.ts`, `lib/bundleManifest.ts`, export/import routes + UI, resume. | Export → `clean.ps1` → import reproduces the content. Corrupted chunk is rejected. Resume works after killing the server mid-export. |
| *Later, on demand* — Headless CLI | `npm run courier -- --source … --target local --paths file.csv` using the same runner with a Node transport. The Phase 1 refactor (injected transport) keeps this cheap. | CI-friendly run that needs no browser (device-code prints the code to the terminal). |

---

## 12. Testing strategy (no new test framework)

Keep to the repo's convention: plain assertion scripts compiled with the bundled `tsc`.

- **Unit (pure):**
  - `lib/localHost.test.ts`: suffix matching, https enforcement, loopback classification
    (`127.0.0.1`, `127.255.255.254`, `::1` pass; `10.x`, `169.254.169.254`, `::ffff:10.0.0.1` fail).
  - `lib/bundleManifest.test.ts`: version gating, missing fields, LatestWin rejection,
    duplicate chunk indexes, hash format.
  - `isMedia` header parsing: casing, spacing, absent header.
  - New npm script `test:local`, and fold it into the documented verification sequence.
- **Contract (mock CM):** `scripts/mock-cm.mjs`, a dependency-free `node:http`/`node:https` server
  that emulates the Content Transfer / Item Transfer target endpoints (including transient 404/503
  and `TransferredWithErrors`). It runs the full L1/L2/L3 runner paths in CI without Sitecore.
- **Manual E2E matrix** (record results in the compatibility table):
  Windows 11 + Docker Desktop × {current base image, previous base image} × {content, media,
  mixed} × {SingleItem, ItemAndDescendants} × {each merge strategy except LatestWin} × {>100 MB
  transfer}.
- **Regression:** a cloud → cloud run before merging every phase.

---

## 13. Extensibility (keeping the door open)

- **Target adapters.** `TargetDriver` is the extension point. A future XM/XP 10.x adapter (for
  example, via Sitecore Item Service / a package-install endpoint) slots in without touching the
  source half or the UI step engine.
- **Bundles as a team artefact.** The format is versioned and tool-agnostic, so a later
  "import bundle into *cloud*" mode (restore a snapshot to a fresh environment) reuses everything.
- **Headless runner.** The injected transport means GitHub Actions / Azure DevOps pipelines can
  seed environments with the same code that drives the UI.

---

## 14. Invariants to add to `CLAUDE.md` when this ships

- **Local is target-only.** Source hosts always go through cloud `normalizeHost()`. Never let a
  `targetKind` flag relax source validation.
- **`normalizeLocalHost` is the only door to loopback.** Feature flag + hosted-env kill switch +
  suffix allowlist + resolved-IP-must-be-loopback. All four, every time.
- **Never disable TLS verification.** Trust the local CA explicitly, scoped to local requests.
- **One `isMedia` parser.** The relay and the bundle exporter share it, and bundles persist the flag
  per chunk.
- **Tokens for local auth are memory-only.** Never in `sessionStorage`, never in bundles.
- **Bundle paths are server-generated and root-confined.**
- **LatestWin stays blocked in every mode**, including manifest import.

---

## 15. Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Local CM can't decrypt cloud chunks (U2) | Medium | **Blocks feature** | Phase 0 go/no-go. L3 fallback. Raise with Sitecore. |
| Local CM image lacks Content Transfer API (U1) | Low–Medium | High | Compatibility matrix, preflight check 7, L3 fallback. |
| Auth model changes between base-image releases | Medium | Medium | Pluggable auth methods. Preflight check 6 gives a specific message. |
| Sitecore restricts or changes the CLI's public client id (chosen as the default) | Low–Medium | Medium | Overridable via `LOCAL_DEVICE_CLIENT_ID`, so a fix is one config line, no release needed. Preflight check 6 recognises a client-id rejection from the device-code start call and says so explicitly. The client-credentials and paste-token methods stay available as fallbacks. |
| SSRF via local mode on a hosted instance | Low (with controls) | High | §7.1 four-layer control. Unit tests on IP classification. |
| Bundles leaked via git / sharing | Medium | Medium | Gitignored default dir, README warning, no secrets in manifests. |
| Item paths / parent chain missing locally (`SingleItem` gotcha) | High on fresh boxes | Low–Medium | Surface the existing gotcha in local mode UI. Recommend `ItemAndDescendants` from a common ancestor, plus templates via CLI serialization first. |
| Solr indexes stale after import | High | Low | Post-run hint: "Rebuild indexes in the local CM if search/listing components look empty." |

---

## 16. Decisions (recorded 2026-11-10)

| # | Decision | Outcome | Rationale |
| --- | --- | --- | --- |
| 1 | Default for `ENABLE_LOCAL_TARGET` | **Off.** Users opt in with one line in `.env.local`. | Closed by default for a public repo. Hosted-env detection stays as a second layer, not the only one. |
| 2 | Device-code client id | **Reuse the Sitecore CLI's public client id by default.** Overridable via `LOCAL_DEVICE_CLIENT_ID`. | Minimal user setup, and it uses what exists today instead of waiting on Sitecore. The risk is accepted and mitigated (§15). |
| 3 | First release scope | **L1 Direct relay only.** L2 bundles in v1.1. L3 only if Phase 0 blocks L1. | Usable sooner. The bundle design benefits from field experience with L1. |
| 4 | Headless CLI | **Not in v1.** The Phase 1 refactor keeps the door open. | Build it only if users ask for it. |
| 5 | Minimum local base-image version | **Set from Phase 0 results**, enforced by preflight check 7. | Can't be chosen without testing real images. |
