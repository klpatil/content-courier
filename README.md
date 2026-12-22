# Content Courier 📦 `BETA`

**You pick it. We move it.**

> 🍴 **This is a fork.** `content-courier-devtools` is a fork of
> [klpatil/content-courier](https://github.com/klpatil/content-courier), extended with
> developer tooling: a cloud → local container target (serialization push), bulk path import,
> and supporting docs and tests. All credit for the original project goes to its author.

> ⚠ **Beta:** not yet tested for all scenarios. Try it on a lower environment with a few
> small items before moving anything significant.

An open-source UI for moving content between **SitecoreAI** environments using the new
[Content Transfer API](https://api-docs.sitecore.com/sai/content-transfer) and
[Item Transfer API](https://api-docs.sitecore.com/sai/item-transfer) — an interim replacement
for the retired **Package Designer** (removed July 7, 2026) until Sitecore ships its official
content migration app on the Marketplace.

![Alt text](https://raw.githubusercontent.com/klpatil/content-courier/refs/heads/main/docs/Example-Run.png)



Run it locally, deploy it to Vercel/Netlify, or register it as a Sitecore Marketplace
standalone app.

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

```bash
npm install
npm run dev
```

Other scripts: `npm run typecheck`, `npm run build`, and `npm run test:import`
(assertion suite for the bulk-import parser — no test framework needed, it compiles
with the bundled `tsc` and runs on node).

Open http://localhost:3000, fill in your source/target CM hosts and client credentials, add
item paths, and hit **Start transfer**.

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

**Prerequisites:** Node 18+, the local containers running, and the project's Sitecore CLI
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
   **Media items (images, files) are skipped** by Serialization push and listed as warnings;
   everything else transfers. Bring media over separately (e.g. Sitecore CLI serialization).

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

## Bulk import (hundreds of items)

Adding rows by hand does not scale past a handful. Click **Import from spreadsheet**
in *Content to move* and either paste a range copied straight out of Excel (the
clipboard carries tab-separated text, which is detected automatically) or pick a
`.csv`/`.tsv` file. **Download template** gives you the canonical file.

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
tables — it is the single source of truth, shared by the UI and the conversion skill.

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
the header. The bundled Claude Code skill
`.claude/skills/converting-transfer-sheets/` turns one into the canonical CSV. Its
`scripts/xlsx_dump.py` reads `.xlsx` with openpyxl — handling merged cells, sparse
rows, dates stored as serial numbers, and a header row that isn't row 1 — and rejects
legacy `.xls` with instructions rather than a confusing zip error. It never emits
`LatestWin` and never guesses at a malformed path.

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
  doesn't carry media yet: media items (images, files) are **skipped with a warning** and the
  rest of the selection still transfers (media folders are kept; the skipped paths are listed in
  the result). Transfer media separately, e.g. with Sitecore CLI serialization. Parents and
  templates must already exist locally with the same IDs. See [docs/USAGE.md §9](docs/USAGE.md#9-transferring-into-a-local-container).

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
