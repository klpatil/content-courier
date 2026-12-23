# Using Content Courier

A step-by-step guide to moving content between two SitecoreAI environments, including
bulk-importing hundreds of item paths from a spreadsheet.

> ⚠ **Beta.** Try a few small items on a lower environment before moving anything that
> matters. Content Courier writes into your target's content tree — there is no undo.

**Contents**

1. [Before you start](#1-before-you-start)
2. [Prefilling the credentials (optional)](#2-prefilling-the-credentials-optional)
3. [Step 1 — Environments](#3-step-1--environments)
4. [Step 2 — Content to move](#4-step-2--content-to-move)
5. [Bulk import from a spreadsheet](#5-bulk-import-from-a-spreadsheet)
6. [Converting someone else's spreadsheet](#6-converting-someone-elses-spreadsheet)
7. [Step 3 — Run transfer](#7-step-3--run-transfer)
8. [Reading the result](#8-reading-the-result)
9. [Transferring into a local container](#9-transferring-into-a-local-container)
10. [Troubleshooting](#10-troubleshooting)
11. [Rules that will save you](#11-rules-that-will-save-you)

---

## 1. Before you start

Run it locally:

```bash
npm install
npm run dev          # http://localhost:3000
```

You need, **for each environment**, an *environment automation client* — a client ID
and client secret. Create them in the **Sitecore Cloud Portal → Deploy app**, one per
environment. You also need each environment's **CM host**, which looks like
`https://xmc-yourorg-yourproject-dev.sitecorecloud.io`.

Nothing is stored on a server. Credentials live in the browser tab's `sessionStorage`
and are sent only to this app's own API routes, which exchange them for a token at
`auth.sitecorecloud.io`.

---

## 2. Prefilling the credentials (optional)

Retyping six fields every session gets old. Copy the example file and fill it in:

```bash
cp .env.example .env
```

```env
NEXT_PUBLIC_SOURCE_CM_HOST=https://xmc-yourorg-yourproject-dev.sitecorecloud.io
NEXT_PUBLIC_TARGET_CM_HOST=https://xmc-yourorg-yourproject-qa.sitecorecloud.io
SOURCE_CLIENT_ID=...
SOURCE_CLIENT_SECRET=...
TARGET_CLIENT_ID=...
TARGET_CLIENT_SECRET=...
NEXT_PUBLIC_OVERRIDELOCALSTORAGE=true
```

All six fields then arrive filled in on load, and **Test connection** works immediately.

**Two behaviours to know, or you will lose time:**

| | Where it lives | To apply a change |
| --- | --- | --- |
| `NEXT_PUBLIC_*` (hosts, override flag) | Inlined into the browser bundle at **build** time | Rebuild (`npm run build`) or restart `npm run dev`. Restarting `npm run start` alone does **not** pick it up. |
| `*_CLIENT_ID` / `*_CLIENT_SECRET` | Served at **runtime** by `/api/env-defaults` | Restart the server. No rebuild needed. |

`NEXT_PUBLIC_OVERRIDELOCALSTORAGE=true` makes the env file the source of truth: its
values win on load, discarding what the tab remembered. Set it to `false` and anything
you typed earlier in the session wins instead, with env values only filling blanks.

> ⚠ **The client secrets are sent to the browser on every page load** and are readable
> in the Network tab by anyone who can open the app. That is fine for local or trusted
> single-user use. On a shared or public deployment, leave those four values blank and
> let each person paste their own. `.env` is gitignored — never commit it.

---

## 3. Step 1 — Environments

Fill in the CM host, client ID, and client secret for **Source (from)** and
**Target (to)**.

Click **Test connection** on each. A green `✓ Authenticated` means the credentials
exchanged for a token successfully. Do this before anything else — it is the fastest
way to catch a typo'd secret, and it costs nothing.

`✕ Auth failed` means the ID/secret pair was rejected, or the client belongs to a
different environment than the host you entered.

---

## 4. Step 2 — Content to move

Each row is one content tree to move:

| Field | What it means |
| --- | --- |
| **Item path** | Exactly as shown in the Content Editor, e.g. `/sitecore/content/MySite/Home` |
| **Scope** | `Item only` — just that item. `Item + descendants` — the item and its whole subtree. |
| **Merge strategy** | What happens when the item already exists on the target (see below) |
| **Database** | One selector for the entire run — `master`, `web`, or `core`. A transfer cannot span databases. |

| Merge strategy | Effect on the target |
| --- | --- |
| `OverrideExistingItem` | Incoming item replaces the existing one |
| `KeepExistingItem` | Existing item wins; the incoming one is skipped |
| `OverrideExistingTree` | Replaces the whole subtree — pair with `Item + descendants` |

`+ Add item path` adds a row. Fine for a handful. For more, use the importer.

---

## 5. Bulk import from a spreadsheet

Click **Import from spreadsheet**.

### The fastest route: paste from Excel

Select the cells in Excel and copy. The clipboard carries tab-separated text, which is
detected automatically — paste straight into the box. No file, no saving, no export.

### Or load a file

**Download template** gives you the canonical CSV. Pick a `.csv` or `.tsv` with the
file chooser.

### The columns

```
ItemPath,Scope,MergeStrategy,Database,Include,Notes
```

| Column | Required | If blank |
| --- | --- | --- |
| `ItemPath` | **yes** | — |
| `Scope` | no | `SingleItem` |
| `MergeStrategy` | no | `OverrideExistingItem` |
| `Database` | no | whatever the Database selector shows |
| `Include` | no | `yes`. Set `no` to keep a row in the file without importing it. |
| `Notes` | no | Ignored — for your own bookkeeping |

**The simplest valid input is one bare path per line, with no header row at all:**

```
/sitecore/content/MySite/Home
/sitecore/content/MySite/About
/sitecore/content/MySite/Contact
```

### Names and values are matched loosely

You do not have to rename your columns. `Item Path`, `item_path`, and `ITEM-PATH` all
resolve to `ItemPath`; `Merge`, `Strategy`, and `Merge Strategy` all resolve to
`MergeStrategy`. Values work the same way:

| You write | You get |
| --- | --- |
| `tree`, `subtree`, `recursive`, `descendants`, `children` | `ItemAndDescendants` |
| `single`, `item`, `item only`, `self` | `SingleItem` |
| `override`, `overwrite`, `replace` | `OverrideExistingItem` |
| `keep`, `skip`, `ignore` | `KeepExistingItem` |
| `overridetree`, `replacetree` | `OverrideExistingTree` |

`lib/importPaths.ts` holds the full tables and is the single source of truth.

**A bare `replace` gives you `OverrideExistingItem`, not `OverrideExistingTree`** — when
an alias is ambiguous the safer, narrower option wins, because a tree override destroys
the whole subtree on the target. Spell out `overridetree` if that is what you mean.

### Read the preview before committing

Nothing is imported until you click a commit button. The preview shows:

- **Counts** — `280 ready`, `20 problem`, `6 duplicate`, `2 LatestWin blocked`, `4 excluded`
- **How the file was read** — which separator, whether a header row was found, and any
  columns it ignored. If it says *"no header row — reading columns as ItemPath, Scope,
  MergeStrategy"* and you did supply a header, your header names did not match anything.
- **The first 10 problem rows, by line number**, e.g.
  `line 47: content/Home — must start with /sitecore/`

Then either:

- **Append N rows** — adds to the existing list, skipping paths already present
- **Replace all with N rows** — discards the current list. Asks for a second click first.

If auto-detection picks the wrong separator (a `Notes` column full of commas can do it),
override it with the **Separator** dropdown.

### What the importer refuses

- **Unrecognised `Scope` / `MergeStrategy` / `Include` values** are reported as errors
  with their line number — never silently defaulted. At 300 rows, one silent default is
  300 wrong transfers.
- **Duplicate paths** are reported, not merged. First occurrence wins; the rest are
  listed with line numbers. Comparison ignores case, as Sitecore does.
- **A file mixing databases** (`master` and `web`) is rejected outright — split it.
- **`LatestWin`** is dropped and reported. See [§11](#11-rules-that-will-save-you).

Paths are tidied on the way in: backslashes, doubled slashes, a trailing slash, and a
mis-cased `/Sitecore/` prefix are all fixed. Casing *after* the prefix is left alone,
because that is what you see in the Content Editor.

### After importing

With more than one row you get a toolbar:

- **Set Scope for all** / **Set Merge for all** — apply one value across every row
- **Remove N problem rows** / **Remove N duplicates**
- **Export CSV** — save the current list back out; it re-imports identically, so this
  is your round-trip and your backup
- **Clear all** — two clicks

Above 25 rows the list becomes scrollable so the page stays navigable.

---

## 6. Converting someone else's spreadsheet

Real handover sheets have their own column names, several tabs, and a title block above
the header. A bundled Claude Code skill handles that:

```
.claude/skills/converting-transfer-sheets/
```

Ask Claude Code: *"convert migration-list.xlsx using the converting-transfer-sheets
skill"*. It will inspect the workbook, ask which sheet if there is more than one, find
the real header row, map the columns onto the canonical names, and write the CSV.

It copes with merged cells, sparse rows (a blank cell will not shift the columns left),
and dates stored as serial numbers. Legacy `.xls` is rejected with instructions to
re-save as `.xlsx` rather than a confusing zip error.

It reports what it did:

```
Read      42 rows from 'Migration List' (header on row 4)
Emitted   38 rows -> items-to-migrate.csv
Dropped    2  LatestWin (rows 11, 27)
           1  path missing /sitecore/ prefix (row 19)
           1  duplicate of row 6 (row 31)
Mapped    Sitecore Path->ItemPath, Depth->Scope, On Conflict->MergeStrategy
Ignored   Owner, Due
```

**Check those counts against the app's preview badges.** They should match exactly. If
they disagree, that is a bug worth reporting, not a discrepancy to shrug at.

Needs Python with `openpyxl` (`pip install openpyxl`). The skill documents offline and
no-Python fallbacks.

---

## 7. Step 3 — Run transfer

Before the button enables, you need all six credential fields, at least one valid path,
no `LatestWin` rows, and no unacknowledged problem rows.

A green `Ready: N item(s) → master` badge tells you exactly what is about to move.

**If some rows are invalid**, a warning lists them and the button stays disabled until
you click **Skip N invalid rows and continue**. Editing anything afterwards re-arms that
gate. This is deliberate: 280 valid rows and 20 broken ones will never quietly transfer
280 and let you assume it did all 300.

Click **Start transfer** and the seven steps run in order:

| Step | What is happening |
| --- | --- |
| Authenticate source & target | Both credential pairs exchanged for tokens |
| Initiate transfer on source | The source starts packaging; you get a TransferId |
| Wait for source to package content | Polling until it reports Completed. Shows elapsed time. |
| Relay chunks source → target | Each chunk downloaded from source, uploaded to target, server-side |
| Assemble .raif file on target | Chunks reassembled into a single transfer file |
| Consume .raif into content tree | **This is where content actually lands** |
| Verify blob transfer | Polling until `BlobState: Transferred` |

**Keep the tab open.** The whole pipeline is driven from your browser — closing the tab
mid-run abandons the transfer. Above 50 items the app reminds you, and warns before you
navigate away. The packaging timeout scales with your item count (15 minutes minimum,
up to an hour) because a few hundred items genuinely take longer to package.

---

## 8. Reading the result

**Green — `✓ Transfer complete`.** Content is in the target. Review it in the Content
Editor and publish when ready. Nothing is published automatically.

**Amber — `Transfer finished with errors`.** The `.raif` was consumed and content
*should* be there, but some items reported problems. This is a real outcome, not a
failure — check the named items in the target. Usual causes: a template or referenced
item missing on the target, or a broken link. Include those dependencies in the transfer
and run it again.

**Red — an error.** The step that failed is marked, and the message says what happened.
See below.

---

## 9. Transferring into a local container

Content Courier can pull content from a SitecoreAI **cloud** environment into your **local
SitecoreAI container setup** — handy for getting real authored content onto a dev box. It is
**cloud → local only**: the local CM is always the target, never the source.

The target must be a SitecoreAI local container setup: the `xmcloud-cm` image on a Windows host,
reachable at something like `https://xmcloudcm.localhost`, created from the standard starter
(`init.ps1` / `up.ps1`).

### 9.1 How it works

Sitecore's own transfer APIs can't be used against a default local setup. Every one of them
(Content Transfer, Item Transfer v2 and v3, blob or file sources) needs **Azure Blob Storage** on
the target, and a stock local setup doesn't have it. So Courier offers two delivery methods:

| Delivery method | When to use it | What it does |
| --- | --- | --- |
| **Serialization push (recommended)** | Always — works on a stock local setup | Reads the selected items from the cloud source through the **Authoring GraphQL API** (read-only, using the source automation client's token), renders them as **Sitecore Content Serialization** YAML into a temporary module inside your project, and runs `dotnet sitecore ser push` against your local CM. |
| **Direct relay** | Only when preflight finds blob storage on the local CM | The same Content Transfer → Item Transfer pipeline used for cloud → cloud, aimed at the local CM. Needs a local sign-in. |

Serialization push in detail:

1. The temporary module is written to `authoring/items/content-courier-<id>/` inside your project.
   It contains its own self-ignoring `.gitignore`, so it never shows up in `git status`, and it is
   **deleted straight after the push**, whether the push succeeded or not.
2. Courier runs, from your project folder:
   ```
   dotnet sitecore ser push -i <temporary namespace> -n <local endpoint>
   ```
   using the CLI version and the local endpoint your project already has. Nothing else in your
   project is pushed.
3. No local CM token is needed — the CLI uses its own login.

### 9.2 Prerequisites

- **Node 18+** (already needed for Courier itself).
- **The local containers running** (`up.ps1`). `docker ps` should list the `traefik` and `cm`
  containers.
- **The project's Sitecore CLI restored and connected** to the local CM with write access.
  `up.ps1` does this. To do it by hand, in the project folder:
  ```powershell
  dotnet tool restore
  dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n default
  ```
- **The CLI logged in.** If the push reports an authentication error, run
  `dotnet sitecore cloud login` in the project folder.
- **Source credentials** for the cloud environment you are pulling from (an environment
  automation client, as in [§1](#1-before-you-start)).
- **Templates already on the local CM** — push them with your normal serialization first (see
  [§9.7](#97-limits)).

### 9.3 Setup

**1. Turn local targets on.** Create `.env.local` in the Courier folder (it is gitignored):

```env
ENABLE_LOCAL_TARGET=true
# Optional prefills:
LOCAL_PROJECT_PATH=C:\path\to\your\project
NEXT_PUBLIC_LOCAL_CM_HOST=https://xmcloudcm.localhost
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENABLE_LOCAL_TARGET` | `false` | Allows **Local container** as a target. Server-side: restart only, no rebuild. |
| `LOCAL_PROJECT_PATH` | — | Prefills *Local container project folder*. Server-side: restart only. |
| `NEXT_PUBLIC_LOCAL_CM_HOST` | `https://xmcloudcm.localhost` | Prefills the local *CM host*. Build-time, like every `NEXT_PUBLIC_*` value. |
| `ALLOWED_LOCAL_HOST_SUFFIXES` | `.localhost` | Host suffixes accepted for local targets. The host must also resolve only to loopback. |
| `LOCAL_DEVICE_CLIENT_ID` | Sitecore CLI's public client id | Client id for the device login. Direct relay only. |

`ENABLE_LOCAL_TARGET` is **ignored on hosted platforms** (Vercel, Netlify, …): local mode only
works when you run Courier on your own machine, next to the containers.

**2. Trust the local certificate.** The local CM uses a certificate issued by mkcert's local CA,
which Node doesn't trust by default. Set `NODE_EXTRA_CA_CERTS` **in the shell** that will start
Courier:

```powershell
$env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\rootCA.pem"
```

Node reads this variable only at startup, before `.env` is loaded, so putting it in `.env` or
`.env.local` **does not work**. Never set `NODE_TLS_REJECT_UNAUTHORIZED=0` instead — it turns off
certificate checking for every connection the app makes, cloud ones included.

**3. Start Courier from that same shell:**

```powershell
npm run build
npm run start        # or: npm run dev
```

### 9.4 Walkthrough

1. **Source (from):** fill in the cloud CM host, client ID and client secret as usual and click
   **Test connection**.
2. **Target (to):** click **Local container** in the switch at the top of the panel. If the
   button is disabled, local targets are off on this server — see step 1 of the setup.
3. **CM host:** check it — usually `https://xmcloudcm.localhost`.
4. **Delivery method:** keep **Serialization push (recommended)**.
5. **Local container project folder:** enter the absolute path of your project — the folder that
   holds `sitecore.json`, e.g. `C:\projects\my-xmcloud-project`. Click **Check project**. You
   should see `✓ Project found`, the Sitecore CLI version, and the *Endpoint used for the push*
   (e.g. `default → https://xmcloudcm.localhost`).
6. Click **Run preflight** and read the checklist (see [§9.5](#95-preflight-checks)). With
   Serialization push you'll see only the four checks this method needs (server enabled, host,
   reachable over trusted HTTPS, project). **Copy report** puts the results on the clipboard if
   you need to share them — it contains no tokens or secrets.
7. **Content to move:** add rows or bulk-import as in [§4](#4-step-2--content-to-move) and
   [§5](#5-bulk-import-from-a-spreadsheet). Scope and merge strategy work as usual; see
   [§9.6](#96-merge-strategies-with-serialization-push) for what each merge strategy does locally.
   **Media items (images, files) are skipped** by Serialization push — the Run card says so above
   the Start button. They won't be transferred; everything else will (see
   [§9.7](#97-limits)).
8. *(Recommended for the first run.)* Tick **Preview (what-if) — report what the push would change
   without writing anything**. The button becomes **Start preview**.
9. Click **Start transfer** (or **Start preview**). Four steps run:

   | Step | What is happening |
   | --- | --- |
   | Authenticate source | The source credentials are exchanged for a token |
   | Read items from source (GraphQL) | Each item, with all its languages and versions, is read from the cloud source — read-only. Media items are skipped here (`N item(s), M media skipped`) |
   | Render serialization files | The items are written as YAML into the temporary module in your project |
   | Push to local CM with Sitecore CLI | `dotnet sitecore ser push` runs; the temporary module is then deleted |

10. **The result** shows how many items were read and how many were **created**, **updated** and
    **deleted** on the local CM (or *would be* in a preview), followed by any errors and warnings.
    `✓ Push complete — content is now in the local CM` means it landed — review it in the Content
    Editor. A preview says `Preview only — nothing was written`; untick the box and run again to
    push for real. If media items were skipped, a **media skipped** count and a yellow warning
    `Skipped M media item(s) — media isn't supported by Serialization push yet:` list them (up to
    20 paths, then `…and K more`); the run still counts as successful. If *every* selected item
    was media, nothing is pushed and the Sitecore CLI isn't run.

For scale: a single item took about 6 seconds end to end on a real machine.

### 9.5 Preflight checks

**Run preflight** checks the local CM and your project and tells you how to fix each problem.
It is method-aware: it runs and shows only the checks the selected delivery method needs —
**four for Serialization push**, seven for Direct relay. Each check shows `✓` (ok), `⚠`
(warning), `✗` (failed) or `–` (skipped — usually because an earlier check must pass first).

| Check | Method | What it means | If it fails |
| --- | --- | --- | --- |
| **Local targets enabled on this server** | Both | `ENABLE_LOCAL_TARGET=true` is set and the app isn't on a hosted platform. | Set `ENABLE_LOCAL_TARGET=true` in `.env.local` and restart the app (no rebuild needed). On a hosted platform this can't be enabled — run Courier on your own machine (`npm run dev` / `npm run start`). |
| **Host is allowed and resolves to loopback** | Both | The host ends in an allowed suffix (default `.localhost`) and every address it resolves to is loopback (`127.0.0.0/8`, `::1`). | Use the local CM host (e.g. `https://xmcloudcm.localhost`). The detail says why the host was rejected. |
| **CM reachable over trusted HTTPS** | Both | Courier can connect to the CM and trusts its certificate. | *Certificate not trusted* (`SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, …): set `NODE_EXTRA_CA_CERTS` in the shell and restart from that shell (§9.3 step 2). *Hostname not covered* (`ERR_TLS_CERT_ALTNAME_INVALID`): use the hostname the certificate was issued for, or regenerate certificates with your init script. *Expired* (`CERT_HAS_EXPIRED`): regenerate the certificates and restart the containers. *Connection refused* (`ECONNREFUSED`): Docker or the containers aren't running — check `docker ps`, start them with `up.ps1`. *Not resolved* (`ENOTFOUND`): add `127.0.0.1 xmcloudcm.localhost` to `C:\Windows\System32\drivers\etc\hosts`, or run `up.ps1`. *Timeout* / HTTP 5xx / *connection reset*: the CM is still starting (first boot can take several minutes) or Traefik is restarting — wait and retry. |
| **Content Transfer API present** | Direct relay | The CM image exposes the Content Transfer API. | Update the local CM base image to a version that includes it. |
| **Item Transfer API present** | Direct relay | The CM image exposes the Item Transfer API (ItemsTransfer v3). | Update the local CM base image. |
| **Token accepted by the local CM** | Direct relay | The local sign-in token works. Not shown for Serialization push, which needs no local token. | Sign in again. The token must be issued for the Sitecore Cloud organization this local project belongs to. |
| **Blob storage on the local CM** | Direct relay | Whether the CM has blob storage. Not shown for Serialization push, which doesn't need it. | A default local setup has none — Direct relay needs Azure Blob Storage configured on the local CM. Use Serialization push instead. |
| **Local container project** | Serialization push | The project folder has `sitecore.json`, the Sitecore CLI in `.config/dotnet-tools.json`, and a writeable endpoint for the local CM in `.sitecore/user.json`. | *CLI not found:* run `dotnet tool restore` in the project folder. *No writeable endpoint:* run `up.ps1`, or `dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n default` in the project folder. *Not a usable project:* the path must be absolute and point at the folder holding `sitecore.json`. An empty project folder field fails this check. |

For Serialization push, preflight doesn't gate **Start transfer** — but a failed check is a
transfer that will fail, so fix it first. **Direct relay** stays disabled until preflight reports
`✓` on *Blob storage* for the host you entered; to run that check, choose an *Authentication*
option first (**Sign in with Sitecore Cloud (device login)**, client ID/secret, or **Paste bearer
token (advanced)**) and sign in. Local sign-in tokens are kept in memory only.

### 9.6 Merge strategies with Serialization push

Each merge strategy maps to a Sitecore CLI push operation for the temporary module:

| Merge strategy | Push operation | Effect on the local CM |
| --- | --- | --- |
| `KeepExistingItem` | `CreateOnly` | New items are created; existing local items are left untouched |
| `OverrideExistingItem` | `CreateAndUpdate` | New items are created; existing ones are overwritten with the source version |
| `OverrideExistingTree` | `CreateUpdateAndDelete` | As above, **plus local items under that path that aren't in the source are deleted** |
| ~~`LatestWin`~~ | — | Blocked, as everywhere in Courier |

> ⚠ `OverrideExistingTree` **deletes** local-only items under the path — including anything you
> created locally and haven't serialized. Run it with **Preview (what-if)** first and read the
> *would be deleted* count.

### 9.7 Limits

These apply to Serialization push (v1):

- **Media items are skipped.** Serialization push can't carry media binaries yet. A media item
  (an image or file — any item whose template is or inherits the media *File* template, or that
  holds a blob) is **not transferred**; everything else in the selection still is. The Run card
  says so before you start, the *Read items from source* step shows `N item(s), M media
  skipped`, the push step ends with a `!` (warning), and the result lists the skipped paths as
  warnings. **Media folders are kept** — only the media file items are skipped. If a selected
  root is itself a media item it is skipped too; if every selected item is media, nothing is
  pushed and the CLI isn't run. Under `OverrideExistingTree`, skipped items are excluded from
  the push (an `Ignored` rule), so a copy that already exists locally is **not** deleted.
  Transfer media separately (e.g. with your normal Sitecore CLI serialization) if you need it.
- **Parents and templates must already exist locally, with the same IDs.** Push templates (and
  other developer-owned items) with your normal Sitecore CLI serialization first. For content,
  transfer from a common ancestor with `ItemAndDescendants`, or transfer the parents first.
- **Explicitly empty fields over a non-empty standard value aren't carried.** The API can't tell
  "deliberately cleared" from "not set", so the local item shows the standard value.
- **Branch IDs aren't available** from the API, so items don't record which branch created them.
- **Big trees take time.** Reading costs roughly one GraphQL query per item, so thousands of items
  take a while — split very large trees into several runs.
- **Indexes aren't rebuilt.** If search-driven or listing components look empty after a transfer,
  rebuild the relevant indexes in the local CM (Control Panel → Indexing manager).
- **Nothing is published** — same as cloud transfers.

### 9.8 Local troubleshooting

| What you see | What it means / what to do |
| --- | --- |
| **Local container** button is disabled: "Local targets are off…" | Add `ENABLE_LOCAL_TARGET=true` to `.env.local` and restart the server. On Vercel/Netlify it can never be enabled. |
| Push fails with an authentication / login error | The project's CLI login has expired. Run `dotnet sitecore cloud login` in the project folder, then retry. |
| "No writeable local endpoint found in the project's .sitecore/user.json" | The CLI isn't connected to the local CM with write access. Run `up.ps1`, or in the project folder: `dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n default`. |
| "Sitecore CLI not found in .config/dotnet-tools.json" | Run `dotnet tool restore` in the project folder. |
| "No sitecore.json in …" | The project folder points at the wrong directory — pick the one that holds `sitecore.json`. |
| "Node does not trust the local CM's TLS certificate" (`SELF_SIGNED_CERT_IN_CHAIN` etc.) | Set `$env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\rootCA.pem"` in the shell and start Courier **from that shell**. It does not work from `.env`. If it is already set, check it points at mkcert's `rootCA.pem`. |
| "Connection refused" (`ECONNREFUSED`) | The containers aren't running. Check `docker ps`; start them with `up.ps1`. |
| Preflight times out, or the CM answers 5xx | The CM is still starting — first boot after `up.ps1` can take several minutes. Wait and retry. |
| `⚠` / `✗` on *Blob storage on the local CM* (Direct relay only) | Normal for a default local setup — switch to Serialization push, which doesn't need it and doesn't show this check. |
| "Skipped M media item(s) — media isn't supported by Serialization push yet" | Expected — the listed media items weren't transferred; everything else was. Media folders were kept. Bring the media over another way (e.g. Sitecore CLI serialization) if you need it. |
| "Nothing was pushed — every selected item is a media item" | Every item in the selection was media, so the CLI wasn't run. Not an error; transfer media another way. |
| Push reports an error about a missing parent or template, or the item doesn't appear | The parent chain or the template doesn't exist locally with the same ID. Push templates via serialization first, then transfer from a common ancestor with `ItemAndDescendants`. |
| Content is there but search/listing components look empty | Rebuild the indexes in the local CM. |
| A very large tree is slow | About one GraphQL query per item. Split it into several runs. |

---

## 10. Troubleshooting

| What you see | What it means |
| --- | --- |
| `✕ Auth failed` on Test connection | Wrong ID/secret, or the client belongs to a different environment than the host you entered. |
| "Paths must start with /sitecore/" | The path is relative or misspelled. Copy it from the Content Editor. |
| Import shows "no header row" but you have one | Your header names matched nothing. Rename to a recognised alias, or drop the header and use positional order: ItemPath, Scope, MergeStrategy. |
| Import shows a wrong separator | Auto-detection was fooled — usually a `Notes` column containing commas. Pick the right one in **Separator**. |
| "This file mixes databases" | One transfer targets one database. Split the file and run it twice. |
| Import rejected everything | Check the separator, then confirm paths start with `/sitecore/`. Bare `content/...` is invalid. |
| `Timed out ... waiting for the source to finish packaging` | The source job may still be running server-side. **Check in Sitecore before retrying** — do not blindly re-run, or you may transfer twice. Then try fewer items. |
| "Source busy — retrying" | Normal. Right after initiation Sitecore's status endpoint can transiently 404 (ref CFW-9663). It polls through it. |
| "Target busy — retrying" | Normal. The CM returns brief gateway errors while consuming the `.raif`. |
| Transfer succeeds but the item is not in the target | Almost always the missing-parent-chain rule — see [§11](#11-rules-that-will-save-you). |
| Anything about a **Local container** target | See [§9.8](#98-local-troubleshooting). |
| Editing rows feels slow | If you are on `npm run dev`, that is dev-mode React. Check `npm run build && npm run start` before treating it as a bug. |

---

## 11. Rules that will save you

**Never use `LatestWin`.** It is absent from the dropdown and blocked in three separate
places, including the importer. Sitecore's API documents it as valid, but the server
throws `Strategy 'LatestWin' is not yet implemented` during HttpModule initialisation,
which can **take the whole CM down**. Unlike ordinary invalid rows, there is no
"skip and continue" — this one cannot be acknowledged past, by design.

**With `Item only`, the parent chain must already exist on the target, with the same
item IDs.** Otherwise the transfer reports success-with-errors and the item never
appears. Transfer the parents first, or use `Item + descendants` from a common ancestor.
This is the single most common cause of "it said it worked but nothing is there".

**One database per run.** Enforced by the API's shape, not just by this app.

**Nothing is published.** Content lands in the target's tree; publishing is still yours
to do.

**Test on a lower environment first.** Especially with `OverrideExistingTree`, which
replaces an entire subtree.
