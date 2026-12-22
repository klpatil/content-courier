# Content Courier 📦 `BETA`

**You pick it. We move it.**

> 🍴 **This is a fork.** `content-courier-devtools` is a fork of
> [klpatil/content-courier](https://github.com/klpatil/content-courier), extended with
> developer tooling: a cloud → local container target (serialization push), bulk path import,
> faster and more resilient transfers, and supporting docs and tests. All credit for the original
> project goes to its author — see [What this fork adds](#what-this-fork-adds).

> ⚠ **Beta:** not yet tested for all scenarios. Try it on a lower environment with a few
> small items before moving anything significant.

An open-source UI for moving content between **SitecoreAI** environments using the new
[Content Transfer API](https://api-docs.sitecore.com/sai/content-transfer) and
[Item Transfer API](https://api-docs.sitecore.com/sai/item-transfer) — an interim replacement
for the retired **Package Designer** (removed July 7, 2026) until Sitecore ships its official
content migration app on the Marketplace.

![A transfer in progress](https://raw.githubusercontent.com/klpatil/content-courier/refs/heads/main/docs/Example-Run.png)

Run it locally, deploy it to Vercel/Netlify, or register it as a Sitecore Marketplace
standalone app.

## What this fork adds

| Area | What you get |
| --- | --- |
| **Bulk import** | Paste a range from Excel or load a `.csv`/`.tsv`; a preview validates every row (duplicates, bad paths, unknown values, blocked `LatestWin`) before anything is added. [Details](#bulk-import-hundreds-of-items) |
| **Local container target** | Pull content from any SitecoreAI cloud environment into your local container setup with **Serialization push** — no Azure Blob Storage needed. [Details](#local-transfer-cloud--local-containers) |
| **Faster transfers** | Chunks are relayed three at a time within a chunk set (a set is still fully saved before it is completed), and status/verify polling starts at one second and backs off, so small transfers no longer wait on fixed 4–5 s sleeps. |
| **More resilient** | Every upstream call has a timeout, so a hung CM counts as one failed poll instead of stalling a run; response bodies are released so connections are reused. |
| **Hardening** | Local routes reject cross-site requests; local hosts must be `*.localhost` and resolve only to loopback, via a pinned connection; `LatestWin` is blocked in three independent places. See [Security notes](#security-notes). |
| **Tests & docs** | Dependency-free assertion suites for the parser, host guard, extraction, YAML renderer, CLI wrapper and relay, plus a usage guide and design notes under [`docs/`](docs/). |

### Staying in sync with upstream

```bash
git remote add upstream https://github.com/klpatil/content-courier.git   # once
git fetch upstream
git merge upstream/main
```

Or use **Sync fork** on the GitHub repository page.

## What it does

Content Courier drives the full DEV → QA (or any env → env) transfer pipeline behind a simple
guided UI:

1. **Authenticate** both environments (OAuth client credentials → `auth.sitecorecloud.io`)
2. **Initiate** a transfer on the source with your item paths, scope, and merge strategy
3. **Poll** until the source finishes packaging (tolerates the transient 404 — CFW-9663)
4. **Relay chunks** from source to target server-side, keeping the `isMedia` flag paired
   correctly (compressed media vs. encrypted content)
5. **Assemble** the `.raif` file on the target (`/complete`)
6. **Consume** the `.raif` into the target content tree (Item Transfer API)
7. **Verify** the blob landed (`BlobState: Transferred`)

## Quick start (local)

Requires **Node 18.18+** (Next.js 15).

```bash
npm install
npm run dev
```

Other scripts: `npm run typecheck`, `npm run build` / `npm run start`, and the test suites
`npm run test:import` and `npm run test:local` — see [Development](#development).

Open http://localhost:3000, fill in your source/target CM hosts and client credentials, add
item paths, and hit **Start transfer**.

![Content Courier: environments, content to move and the transfer steps](docs/images/overview.png)

📖 **[docs/USAGE.md](docs/USAGE.md) is the full step-by-step guide** — credentials, bulk
import, reading the results, and troubleshooting.

To avoid retyping credentials every session, `cp .env.example .env` and fill it in; all six
fields then arrive prefilled.

### Getting credentials

For each environment, create an **environment automation client** (client ID + secret) in the
Sitecore Cloud Portal / Deploy app. The token is requested with
`audience=https://api.sitecorecloud.io` and `grant_type=client_credentials`.

## Local transfer (cloud → local containers)

Pull real content from any SitecoreAI cloud environment into your **local SitecoreAI container
setup** (the `xmcloud-cm` image on Windows, e.g. `https://xmcloudcm.localhost`, created from the
standard starter with `init.ps1` / `up.ps1`). Cloud → local only; a local CM is never a source.

Sitecore's transfer APIs can't load content into a default local setup — every one of them
needs Azure Blob Storage on the target. So by default Courier uses **Serialization push**: it
reads the selected items from the cloud source through the Authoring GraphQL API (read-only,
with the source automation client's token), writes them as Sitecore Content Serialization YAML
into a temporary module inside your project, and runs `dotnet sitecore ser push` against your
local CM. The temporary module is deleted straight after. One item takes about 6 seconds end to
end.

![Local container target with Serialization push selected](docs/images/local-target.png)

**Prerequisites:** Node 18.18+, the local containers running, and the project's Sitecore CLI
restored (`dotnet tool restore`) and connected to the local CM with write access — `up.ps1`
does both.

1. Create `.env.local` in the Courier folder:
   ```env
   ENABLE_LOCAL_TARGET=true
   LOCAL_PROJECT_PATH=C:\path\to\your\project
   ```
2. Trust the local certificate **in the shell** that will run Courier (it does not work from
   `.env`):
   ```powershell
   $env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\rootCA.pem"
   ```
3. From that same shell: `npm run build && npm run start` (or `npm run dev`).
4. In the app, switch *Target (to)* to **Local container**, keep **Serialization push
   (recommended)**, click **Check project**, then **Run preflight**.
5. Add item paths (tick **Preview (what-if)** for a dry run first) and click **Start transfer**.
   **Media items (images, files) are skipped** by Serialization push and listed as warnings.
   Anything *below* a skipped media item is held back too, because its parent never reaches the
   local CM; everything else transfers. Bring media over separately (e.g. Sitecore CLI
   serialization).

### Serialization push, step by step

**1. Check project.** Enter the folder that contains `sitecore.json` (the one you run `up.ps1`
from) and click **Check project**. It reads `sitecore.json` (existence only), the Sitecore CLI
version from `.config/dotnet-tools.json`, and the endpoint names, hosts and `allowWrite` flags from
`.sitecore/user.json`. It never reads or returns tokens. It then shows which endpoint the push will use.

![Check project: Sitecore CLI version and the endpoint used for the push](docs/images/local-check-project.png)

**2. Run preflight.** Before you transfer anything, preflight checks the pieces Serialization push
depends on and tells you how to fix whatever fails. **Copy report** puts the result on your
clipboard, which is handy for bug reports.

| Check | Passes when |
| --- | --- |
| Local targets enabled on this server | `ENABLE_LOCAL_TARGET=true` (and the app is not on a hosted platform) |
| Host is allowed and resolves to loopback | the host ends in `.localhost` and resolves only to loopback addresses |
| CM reachable over trusted HTTPS | the CM answers and Node trusts its certificate |
| Local container project | the CLI is installed in the project and a writeable endpoint exists |

![Preflight with all four Serialization push checks passing](docs/images/local-preflight.png)

When a check fails, the row carries the fix. For example, an untrusted certificate tells you to
start the app from a shell where `NODE_EXTRA_CA_CERTS` points at the mkcert root CA (`.env` does
not work for it), and a refused connection tells you to start the containers with `up.ps1`.

**3. Preview with what-if.** Tick **Preview (what-if)** and the button becomes **Start preview**.
The items are still read from the source and rendered, and the temporary module is still staged
and removed, but the CLI runs with `--what-if`. You get a count of what *would* be created,
updated and deleted, and nothing is written. Run it once before a real push, especially with
`OverrideExistingTree`.

![Content to move and Run transfer with Preview (what-if) ticked](docs/images/local-ready.png)

**4. Run it.** The four steps are: *Authenticate source*, *Read items from source (GraphQL)*,
*Render serialization files* and *Push to local CM with Sitecore CLI*. The result lists created,
updated and deleted counts, plus any warnings (skipped media, anything held back below it, and
CLI notices).

#### How merge strategies map

| MergeStrategy | `ser push` operations | Effect on the local CM |
| --- | --- | --- |
| `KeepExistingItem` | `CreateOnly` | creates missing items, never touches existing ones |
| `OverrideExistingItem` | `CreateAndUpdate` | creates and overwrites, deletes nothing |
| `OverrideExistingTree` | `CreateUpdateAndDelete` | also **deletes** local items under the root that are not in the selection |

For `OverrideExistingTree`, a skipped media item gets an `Ignored` rule so the push cannot delete
its local copy. `LatestWin` is rejected before anything runs.

#### What it does to your project

- The module is staged **inside your project**, under the first recursive module folder in
  `sitecore.json` (for example `authoring/items/`), in a folder named
  `content-courier-<id>` with a marker file and a self-ignoring `.gitignore`, so it can never be
  committed by accident. The namespace is `ContentCourier.Run-<id>`, and the push uses `-i` with
  that namespace so nothing else in your project is touched.
- The folder is removed when the run ends, whether it succeeds, fails or is cancelled.
  Leftovers from a crashed run older than an hour are swept before the next push.
- One push runs per project at a time. It refuses to run if the namespace already exists, if the
  endpoint is not writeable, or if the CLI matches modules other than the temporary one.
- Limits: 5,000 items per run and a 10-minute push timeout. Split larger selections.

Local mode only works when you run Courier on your own machine — it is always off on hosted
platforms (Vercel, Netlify, …). 📖 Full walkthrough, preflight checks, limits and
troubleshooting: **[docs/USAGE.md §9](docs/USAGE.md#9-transferring-into-a-local-container)**.

## Deploy

**Vercel:** `vercel` (or import the repo at vercel.com). Zero config needed.

**Netlify:** import the repo — the Next.js runtime is detected automatically.

### Environment variables (all optional)

See **[.env.example](.env.example)** for the annotated list. Summary:

| Variable | Default | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SOURCE_CM_HOST` | — | Prefills the source CM host. Not secret. |
| `NEXT_PUBLIC_TARGET_CM_HOST` | — | Prefills the target CM host. Not secret. |
| `SOURCE_CLIENT_ID` / `SOURCE_CLIENT_SECRET` | — | Prefills the source credentials. **Secret** — see below. |
| `TARGET_CLIENT_ID` / `TARGET_CLIENT_SECRET` | — | Prefills the target credentials. **Secret** — see below. |
| `NEXT_PUBLIC_OVERRIDELOCALSTORAGE` | `false` | `true` = env values always win on load, ignoring what the tab remembered. |
| `ALLOWED_HOST_SUFFIXES` | `.sitecorecloud.io,.sitecore.io` | Comma-separated host suffixes the server proxy will forward to. Prevents the proxy routes from being used as an open relay. |
| `SITECORE_AUTH_HOST` | `auth.sitecorecloud.io` | OAuth token host. |
| `ENABLE_LOCAL_TARGET` | `false` | `true` = allow **Local container** as a target. Server-side, restart only. Ignored (always off) on hosted platforms. |
| `LOCAL_PROJECT_PATH` | — | Prefills the local container project folder (Serialization push). Server-side, restart only. |
| `NEXT_PUBLIC_LOCAL_CM_HOST` | `https://xmcloudcm.localhost` | Prefills the local CM host. Not secret. |
| `ALLOWED_LOCAL_HOST_SUFFIXES` | `.localhost` | Host suffixes allowed for local targets. The host must also resolve only to loopback. |
| `LOCAL_DEVICE_CLIENT_ID` | Sitecore CLI's public client id | Client id for the device login. Direct relay only. |

`NODE_EXTRA_CA_CERTS` (trusting the local mkcert certificate) is **not** read from `.env` — set it
in the shell before starting the app. Never set `NODE_TLS_REJECT_UNAUTHORIZED=0`.

`NEXT_PUBLIC_*` values are inlined into the browser bundle at **build** time, so changing
them needs a rebuild. The client ID/secret values are served at **runtime** by
`/api/env-defaults`, so a server restart is enough.

⚠ The client-secret variables **round-trip to the browser on every page load** and are
readable in the Network tab. Set them only for local or trusted single-user deployments;
leave them blank on anything shared. `.env` is gitignored.

## Security notes

- **Credentials never leave your browser tab** except to be exchanged for a token — they are
  kept in `sessionStorage` and sent only to this app's own API routes, which forward them to
  Sitecore's auth server. Nothing is persisted server-side.
- The API routes are a thin CORS proxy restricted to allowlisted Sitecore hosts. If you host a
  public instance, be aware anyone who can reach it can proxy to *their own* Sitecore
  environments through it (with their own credentials) — deploy behind auth if that matters
  to you.
- Chunk binaries are relayed server-side and never stored.
- **Local targets are off by default** and always off on hosted platforms. When enabled, the
  host must end in `.localhost` (configurable) and resolve only to loopback, and requests are
  pinned to the checked loopback address. The Sitecore CLI is run with fixed arguments (no
  shell), from the project folder you give it. Tokens for a local sign-in (Direct relay) live
  only in memory, and `.sitecore/user.json` is read only for endpoint names.
- **The local routes reject cross-site requests.** They act with your stored Sitecore CLI login, so
  they require `Content-Type: application/json` and a same-origin request. A web page you happen
  to visit cannot start a push on your machine.
- **Source extraction is read-only.** The GraphQL client refuses any query containing
  `mutation`; the only write path is the Sitecore CLI push into your own local CM.
- **Every upstream call has a timeout** (30 s, or 55 s for long operations; 90 s per call from
  the browser), so a hung environment surfaces as an error rather than a frozen run.

## Bulk import (hundreds of items)

Adding rows by hand does not scale past a handful. Click **Import from spreadsheet**
in *Content to move* and either paste a range copied straight out of Excel (the
clipboard carries tab-separated text, which is detected automatically) or pick a
`.csv`/`.tsv` file. **Download template** gives you the canonical file.

![Bulk import preview showing ready, problem, duplicate and blocked rows](docs/images/bulk-import.png)

The preview above is what you see *before* anything is added: three rows are ready, one is a
duplicate, one uses the blocked `LatestWin` strategy, and one has a path that does not start with
`/sitecore/` — each reported with its line number.

| Column | Required | Default if blank |
| --- | --- | --- |
| `ItemPath` | **yes** | — |
| `Scope` | no | `SingleItem` |
| `MergeStrategy` | no | `OverrideExistingItem` |
| `Database` | no | whatever the Database selector is set to |
| `Include` | no | `yes` — set `no` to keep a row in the file without importing it |
| `Notes` | no | ignored; for your own bookkeeping |

The simplest valid input is one bare path per line, no header at all.

**Header names are matched loosely** — `Item Path`, `item_path`, and `ITEM-PATH` all
resolve to `ItemPath`; `Merge`, `Strategy`, and `Merge Strategy` all resolve to
`MergeStrategy`. Values are matched the same way, so `tree`, `subtree`, `recursive`,
and `descendants` all mean `ItemAndDescendants`, while `override`, `overwrite`, and
`replace` all mean `OverrideExistingItem`. See `lib/importPaths.ts` for the full
tables — it is the single source of truth, shared by the import preview and the live row list
(and checked again by the server, so a hand-crafted request cannot bypass it).

Things worth knowing:

- **Ambiguous aliases resolve to the *less* destructive option.** A bare `replace`
  becomes `OverrideExistingItem`, not `OverrideExistingTree`, because a tree override
  destroys the whole subtree on the target. Spell out `overridetree` if that is what
  you want.
- **An unrecognised value is a row error, not a silent default.** At 300 rows a silent
  default would be 300 wrong transfers, so the row is reported with its line number.
- **One database per file.** A transfer targets exactly one database, so a file mixing
  `master` and `web` is rejected — split it.
- **Duplicate paths are reported, not merged.** First occurrence wins; the rest are
  listed with their line numbers. Comparison ignores case, as Sitecore does.
- **Paths are normalised on import** — backslashes, doubled slashes, a trailing slash,
  and a mis-cased `/Sitecore/` prefix are all fixed. Casing *after* the prefix is left
  alone.
- **Rows that cannot be transferred block the Start button** until you explicitly click
  *Skip N invalid rows*, and editing anything afterwards re-arms that gate. Nothing is
  dropped silently.

Once imported you get bulk controls: set Scope or MergeStrategy across every row,
remove problem rows or duplicates, **Export CSV** to save the current list back out,
and Clear all.

### Converting someone else's spreadsheet

Real-world sheets have their own column names, several tabs, and a title block above
the header. The importer already matches common header and value spellings (see above), so
often you can paste the range as-is. When a sheet is messier than that, reshape it into the
canonical columns first: keep the header row directly above the data, one sheet at a time, and
export it as `.csv`. Save from Excel as **CSV UTF-8** so non-ASCII item names survive. Never
convert a `LatestWin` value — the importer will reject it anyway — and fix malformed paths at
the source rather than guessing.

## Scope & merge strategy reference

| Scope | Meaning | Import aliases |
| --- | --- | --- |
| `SingleItem` | Only the specified item | `single`, `item`, `itemonly`, `self` |
| `ItemAndDescendants` | The item plus its entire subtree | `descendants`, `tree`, `subtree`, `recursive`, `children` |

| MergeStrategy | Meaning | Import aliases |
| --- | --- | --- |
| `OverrideExistingItem` | Incoming item replaces an existing one | `override`, `overwrite`, `replace` |
| `KeepExistingItem` | Existing item wins; incoming skipped | `keep`, `skip`, `ignore` |
| `OverrideExistingTree` | Replace the whole subtree (pair with `ItemAndDescendants`) | `overridetree`, `replacetree` |
| ~~`LatestWin`~~ | **DO NOT USE — blocked by this app.** See Known issues below. | recognised only so it can be rejected |

## Known issues

- **`LatestWin` can crash your environment** (community finding, July 2026 — pending Sitecore
  confirmation). The API docs list it as a valid merge strategy, but the server throws
  `System.InvalidOperationException: Strategy 'LatestWin' is not yet implemented`
  (Sitecore.Kernel) during HttpModule initialization — which can take the whole CM down.
  Content Courier removes it from the UI and rejects it server-side. A support ticket has
  been raised with Sitecore.
- **Transient 404 on transfer status** right after initiation (Sitecore ref CFW-9663) — the
  app polls through it automatically.
- **Transient 502/503 during consumption** — the CM can briefly return gateway errors while
  it consumes the `.raif`; the app retries automatically.
- **Parent chain must exist on the target** with the same item IDs when using `SingleItem`
  scope, otherwise the transfer completes with errors and the item does not land. Transfer
  parents first or use `ItemAndDescendants` from a common ancestor.
- **Local container: TLS / certificate errors in preflight** — Node doesn't trust mkcert's CA.
  Set `NODE_EXTRA_CA_CERTS` in the shell before starting the app (see
  [Local transfer](#local-transfer-cloud--local-containers)); `.env` does not work for it.
- **Local container: media items, and missing parents or templates** — Serialization push
  doesn't carry media yet: media items (images, files) are **skipped with a warning**, items
  below a skipped media item are not pushed either, and the rest of the selection still transfers
  (media folders are kept; the skipped and held-back paths are listed in the result). Transfer
  media separately, e.g. with Sitecore CLI serialization. Parents and
  templates must already exist locally with the same IDs. See [docs/USAGE.md §9](docs/USAGE.md#9-transferring-into-a-local-container).

## How it's built

A Next.js 15 (App Router) / React 19 app with three layers, each with one job:

1. **`app/page.tsx`** — the whole UI: form state, the step list, theme, and `sessionStorage`
   persistence.
2. **`lib/runner.ts`** — client-side orchestration of the pipeline: sequencing, polling loops,
   timeouts and retry policy. It talks only to this app's own API routes and reports progress
   through an `onStep` callback.
3. **`app/api/**/route.ts`** — thin, stateless server-side proxies. Browsers cannot call Sitecore
   CM hosts directly (CORS), so every upstream call is relayed here. Tokens and credentials
   arrive in each request body; nothing is persisted.

The two Sitecore APIs have **different path prefixes — never mix them**:

| API | Path prefix | Used for |
| --- | --- | --- |
| Content Transfer API | `/sitecore/api/content/transfer/v1/...` | initiate, status, chunk download/upload, complete |
| Item Transfer API | `/sitecore/shell/api/v3/ItemsTransfer/...` | consume `.raif`, verify blob, diagnostics |

```text
app/
  page.tsx                     the single-page UI
  api/transfer/*               initiate, status, relay-chunk, complete, consume, verify, details
  api/token, api/env-defaults  auth exchange and optional .env prefills
  api/auth/device/*            device login for a local CM (Direct relay)
  api/local/*                  preflight, project check, serialize-push (NDJSON progress)
lib/
  runner.ts                    pipeline orchestration (cloud and local drivers)
  importPaths.ts               bulk-import parser + row validator (pure)
  server.ts                    host allowlist, upstream timeouts and error helpers
  localHost.ts, pinnedFetch.ts the only door to loopback; checked, pinned connections
  sourceExtract.ts             read-only Authoring GraphQL extraction from the cloud source
  scsYaml.ts                   Sitecore Content Serialization YAML renderer (pure)
  cliPush.ts                   stages a temporary module and runs `dotnet sitecore ser push`
  isMedia.ts                   the one IsMedia parser
tools/raif-writer/             optional .NET tool that writes a .raif for test transfers
docs/                          usage guide, local-transfer design notes, test plan
```

### Invariants worth knowing before you change anything

- **`isMedia` must round-trip.** `relay-chunk` reads `IsMedia` from the source chunk's
  `Content-Disposition` header and echoes it as `?isMedia=` on the upload. Getting it wrong makes
  the target corrupt the chunk. Chunk bytes are relayed server-side and never reach the browser.
- **`LatestWin` stays blocked in three independent places:** the UI's merge-strategy list, the
  `initiate` route, and the import parser/validator. The server throws on it and it can take a CM
  down.
- **Every route that accepts a host calls `normalizeHost()`** (https plus a domain-suffix
  allowlist). That is what stops the proxy being an open relay. Local targets are target-only and
  reach loopback only through `lib/localHost.ts`.
- **Transient upstream failures are tolerated, not surfaced:** a 404 on status right after
  initiation, 502/503 on verify while the CM consumes the `.raif`, and up to five consecutive
  status errors. `BlobState: TransferredWithErrors` is terminal-but-successful and produces a
  warning.
- **Item paths are case-sensitive downstream**, so a mis-cased `/Sitecore/` prefix is normalised
  on the way in.
- **Never hand a fresh object to the memoised row component.** Row validation state is passed as
  a primitive string so editing one of 300 rows does not re-render all of them.

## Development

```bash
npm run typecheck     # tsc --noEmit
npm run test:import   # bulk-import parser/validator
npm run test:local    # host guard, isMedia, extraction, YAML renderer, CLI wrapper, relay
npm run build         # production build
```

There is no test framework and no linter: each suite is a plain assertion script compiled with the
bundled `tsc` into `.test-build/` and run on node, so there are no extra dependencies. Add a
case for every bug you fix. Run all four commands before opening a PR.

Measure UI performance against a **production build**, not `npm run dev` — dev-mode React is
dramatically slower and will mislead you.

The YAML renderer in `lib/scsYaml.ts` was derived only from files written by the Sitecore CLI,
public documentation and black-box runs of the CLI. Do not decompile Sitecore binaries or
packages (their licence forbids it); `tools/raif-writer` only *references* Sitecore's NuGet
package and must not redistribute it.

## Registering as a Marketplace app (optional)

The app sends `frame-ancestors` headers allowing it to be embedded in the Sitecore Cloud
Portal. Register it in **Developer Studio** as a **Standalone** extension point pointing at
your deployed URL.

## Credits

- API walkthrough: [The New Way to Migrate Sitecore Content](https://sitecorefoundation.wordpress.com/2026/07/08/the-new-way-to-migrate-sitecore-content-content-transfer-api-and-item-transfer-api-explained/)
  by Chirag Khanna (and his [Postman collection](https://github.com/ckhanna2808/contenttransferitemapi))
- Sitecore changelog: SitecoreAI base image release 1.8.24 (July 7, 2026)

## License

MIT — use it, fork it, improve it. This tool is not affiliated with or endorsed by Sitecore.
