# Local Container Target — Test Plan

Manual and scripted checks for the **Local container** target (cloud → local), to run before
the public release. Companion to [LOCAL-TRANSFER.md](LOCAL-TRANSFER.md) §0 (design),
[LOCAL-TRANSFER-SPIKE.md](LOCAL-TRANSFER-SPIKE.md) (raw findings) and [USAGE.md](USAGE.md) §9 (user docs).

**Release gate:** every **P0** passes. Every **P1** either passes or has a filed issue with a
documented workaround. **P2** is best effort. Record results in the *Status* column (`PASS`, `FAIL #issue`,
`BLOCKED`, `N/A`) and fill in the run header below.

| Run header | |
| --- | --- |
| Tester / date | |
| Courier commit | |
| Node / OS | |
| Docker Desktop / CM base image tag | |
| Sitecore CLI version (from *Check project*) | |
| Source environment (cloud host) | |
| Local project (starter + version) | |

---

## 1. Test environment

### 1.1 Prerequisites

- Windows 11 host, Docker Desktop in Windows-container mode, a SitecoreAI local container project
  created with the standard starter (`init.ps1` / `up.ps1`). `docker ps` lists `traefik` and `cm`.
- The project's CLI restored and connected: `dotnet tool restore`, then a writeable endpoint for
  `https://xmcloudcm.localhost` in `.sitecore/user.json` (`up.ps1` does both).
- The project is a **git repo with a clean working tree** (`git status` empty). Several checks
  depend on that.
- Templates from the source are already on the local CM (pushed with the project's own
  serialization). The exception is the deliberately missing template in the fixture (§1.3).
- A cloud **source** environment you may write fixture content into, plus:
  - an **environment automation client** (the normal source credential),
  - an **organisation automation client** (for credential tests),
  - for cloud → cloud regression, a second cloud environment as **target**.
- mkcert root CA available: `mkcert -CAROOT`.
- Courier run from a **production build**, started from a shell that has the CA set:

  ```powershell
  $env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\rootCA.pem"
  npm ci; npm run typecheck; npm run test:import; npm run test:local; npm run build; npm run start
  ```

  `.env.local` must contain `ENABLE_LOCAL_TARGET=true`, and can also set `LOCAL_PROJECT_PATH=` and
  `NEXT_PUBLIC_LOCAL_CM_HOST=`.
- Tools to keep open: browser DevTools (Network and Application tabs), Task Manager (Details tab,
  to watch `dotnet.exe` / `Sitecore.Cli`), a terminal in the project folder, and the local Content
  Editor.

### 1.2 Safe-testing protocol (follow for every run)

1. **Work only under a throwaway subtree:** `/sitecore/content/<Site>/Home/courier-tests/…` in the
   source, and the same path locally. Before you start, make sure **none of the project's own
   serialization modules include that path** (check the `*.module.json` includes under the
   module globs in `sitecore.json`). Otherwise a developer's later `ser pull` or `ser push`
   could pick up or delete test content.
2. **Preview first.** Run every new row set with **Preview (what-if)** ticked. Read the
   *created / updated / would be deleted* counts. Then untick it and run for real.
3. **Default to `KeepExistingItem`.** Use `OverrideExistingItem` / `OverrideExistingTree` only in
   the cases that test them. With `OverrideExistingTree`, never push for real while the preview
   shows a non-zero *would be deleted* count you didn't expect.
4. **After every run:** in the project folder, `git status` must be empty, and
   `authoring/items/` (or your module glob base) must contain no `content-courier-*` folder.
   This post-condition is called **PC-CLEAN** in the matrix.
5. **Snapshot before destructive cases** (merge-strategy cases, LT-05x). Pick one option:
   - **Subtree snapshot (preferred):** in a scratch git branch of the project, add a temporary
     module that includes `/sitecore/content/<Site>/Home/courier-tests`. Run
     `dotnet sitecore ser pull -i <that module>` to snapshot and
     `dotnet sitecore ser push -i <that module>` to restore. Delete the module and the branch afterwards.
   - **Whole database:** stop the containers (`docker compose down`) and copy the SQL data folder
     that the compose file mounts (e.g. `docker\data\sql`). Copy it back to restore.
     **`docker\clean.ps1` is a reset, not a backup.** It deletes the mounted data folders (SQL,
     Solr, deploy), so the next `up.ps1` starts from an empty database and you lose all
     local-only content. Never run it to "undo" a test.
   - **No snapshot at all:** stick to `KeepExistingItem` (`CreateOnly`). It never updates or
     deletes.
6. **Cleanup when finished:** in the local Content Editor, delete `courier-tests` (this deletes
   its descendants) and empty the Recycle Bin. Delete any test templates you created. Remove
   the cloud fixture once the release is signed off. Check that the project's `git status` is
   still clean.
7. Don't paste tokens into bug reports. **Copy report** is safe to paste. Raw CLI logs are
   redacted by Courier, but re-check them for `eyJ` (JWT prefix) before you share them.

### 1.3 Fixture (create once in the cloud source)

Create these under `/sitecore/content/<Site>/Home/courier-tests/`. For `big` and `deep`, use the
Content Editor or a small Authoring GraphQL mutation script. Courier's own GraphQL client refuses
mutations by design.

| Node | Contents | Used by |
| --- | --- | --- |
| `single` | One page item with a few fields | LT-040s |
| `small-tree` | Root + 5 children, 2 levels | LT-041, LT-05x |
| `deep` | A chain of 6–8 levels with names of 20–30 chars, so the path after the root is longer than 100 chars | LT-042 |
| `big` | 220+ items (e.g. 11 folders × 20 items) | LT-043 |
| `names` | Items named `dollar$sign`, `with space`, `with-dash`, `café`, `日本語`, `*leading-star` (if item-name validation allows it), plus two siblings that only differ in case (`Case` / `case`) and two same-name siblings | LT-06x |
| `fields` | One item whose fields hold: double/single quotes, backslashes (`C:\path\`), multi-line text with blank lines, leading/trailing spaces, values `yes` / `null` / `~` / `---` / `- x` / `{a: b}` / `#x`, Rich Text with HTML and entities, raw XML, General Link XML, a Multilist (pipe-separated GUIDs), and `__Renderings` + `__Final Renderings` with at least one rendering and datasource | LT-07x |
| `langs` | `en` v1–v3, `de-DE` v1, plus one version in a language that is **not registered locally** (e.g. `ja-JP`), with shared, unversioned and versioned fields set | LT-08x |
| `missing-tpl` | An item based on a template that exists **only in the cloud** (e.g. `/sitecore/templates/Project/courier-tests/CloudOnly`) | LT-091 |
| `std-empty` | An item whose field is explicitly cleared over a non-empty standard value | LT-093 |
| media | `/sitecore/media library/courier-tests/` holding an image, a second image, and a non-media subfolder with a non-media item (if your templates allow it) | LT-094–097 |

---

## 2. Test matrix

**Standard preconditions**
- **PC-S**: §1.1 set up. Target set to *Local container*, method *Serialization push*. Source
  connection tested. Project checked (`✓ Project found`). Serialize preflight all `✓`.
- **PC-R**: as PC-S, but method *Direct relay*, the local CM has Azure Blob Storage configured,
  and you are signed in.
- **PC-CLEAN** (post-condition): see §1.2 step 4.

Unless stated otherwise, every serialize case ends with PC-CLEAN.

### 2.1 Preflight

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-001 | P0 | `ENABLE_LOCAL_TARGET` unset / `false` | Restart the app and open the UI | *Local container* button disabled with "Local targets are off…". `POST /api/local/preflight`, `/api/local/project` and `/api/local/serialize-push` all return 403 with the flag hint. Cloud UI unchanged | |
| LT-002 | P0 | `ENABLE_LOCAL_TARGET=true`, shell has `$env:VERCEL="1"` (repeat with `NETLIFY`, `AWS_LAMBDA_FUNCTION_NAME`, `WEBSITE_INSTANCE_ID`, `K_SERVICE`, `RENDER`, `FLY_APP_NAME`, `RAILWAY_ENVIRONMENT`) | Restart from that shell, run preflight, call the 3 local routes directly | `enabled` = ✗ "hosted platform…". Every other check is `–`. Routes return 403 with the *hosted* message (not the flag message). `env-defaults` returns an empty `localProjectDir` | |
| LT-003 | P1 | Flag on, `$env:VERCEL=""` (empty) | Restart, run preflight | Empty string is ignored, so `enabled` = ✓ | |
| LT-004 | P0 | PC-S | Host = `https://example.com`, `http://xmcloudcm.localhost`, `xmcloudcm.localhost.evil.com`, `https://127.0.0.1`, `https://localhost` | `host` = ✗ with the rejection reason. `reach+tls` and later checks are `–`. No outbound request is made (watch the server log or a proxy) | |
| LT-005 | P0 | Hosts file: `10.0.0.5 evil.localhost` (then `169.254.169.254 meta.localhost`) | Host = `https://evil.localhost`, run preflight | `host` = ✗ "resolves to … not loopback". Revert the hosts file afterwards | |
| LT-006 | P1 | Hosts file has no entry for `nothere.localhost` | Preflight with that host | `host` = ✗ with the hosts-file hint (or `reach+tls` = ✗ `ENOTFOUND`, depending on the resolver) | |
| LT-007 | P0 | App started from a shell **without** `NODE_EXTRA_CA_CERTS` | Run preflight | `reach+tls` = ✗ `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `SELF_SIGNED_CERT_IN_CHAIN`, and the fix text says to set it in the shell, not in `.env`. Nothing suggests `NODE_TLS_REJECT_UNAUTHORIZED` | |
| LT-008 | P1 | `NODE_EXTRA_CA_CERTS` only in `.env.local` | Restart, run preflight | Still ✗. This confirms the documented "does not work from .env" | |
| LT-009 | P0 | Containers stopped (`docker compose stop`) | Run preflight | `reach+tls` = ✗ "Connection refused" (`ECONNREFUSED`) with the `docker ps` / `up.ps1` hint | |
| LT-010 | P1 | Run `up.ps1` and preflight immediately, while the CM is still booting | Run preflight | `reach+tls` = ⚠ (timeout / 5xx / reset) with "still starting" wording, not ✗ | |
| LT-011 | P0 | PC-S, project field empty | Preflight (serialize) | `project` = ✗ "No local container project folder entered." Only `enabled`, `host`, `reach+tls` and `project` are shown | |
| LT-012 | P0 | PC-S | Project = relative path (`.\proj`); non-existent path; a folder with no `sitecore.json` | `project` = ✗ "Not a usable local container project…" (detail: absolute / not found / no sitecore.json). *Check project* shows the same reason | |
| LT-013 | P1 | Copy of the project with `sitecore.cli` removed from `.config/dotnet-tools.json` | Preflight | `project` = ✗ "Sitecore CLI not found…", fix `dotnet tool restore` | |
| LT-014 | P0 | Copy of the project whose `user.json` endpoint has `allowWrite: false` (then one with only a cloud endpoint) | Preflight | `project` = ✗ "no writeable endpoint for the local CM (found: …)" with the `connect --allow-write` fix | |
| LT-015 | P1 | Copy of the project whose `sitecore.json` `modules` has no recursive `**/*.module.json` glob | Preflight, then a what-if run | **Known gap to confirm:** preflight shows ✓ but the push fails with "sitecore.json has no recursive module glob…". File an issue if preflight should catch it | |
| LT-016 | P0 | PC-S, preflight results visible | Switch the method to *Direct relay*, then back. Check the request body in the Network tab | The body includes `method` (`serialize` / `relay`). No `token` is sent for serialize. The results list is cleared on each switch (the panel remounts). A relay preflight shows exactly `enabled`, `host`, `reach+tls`, `contentTransferApi`, `itemTransferApi`, `token`, `blobStorage`. A serialize preflight shows `enabled`, `host`, `reach+tls`, `project` | |
| LT-017 | P1 | Relay, not signed in | Run preflight | `token` = `–` "Sign in to check." `blobStorage` reported (⚠ "No blob storage" on a default setup) | |
| LT-018 | P1 | Relay, signed in with an expired token (or one that expires in under 5 min) | Run preflight | `token` = ✗ "Token has expired" / ⚠ "expires in about N minutes" | |
| LT-019 | P0 | Default local setup (no blob), relay | Preflight, then try *Start* | The blob probe is a read-only `GET /ItemsTransfer/sources/blobs/{missing}`: `500 "Cannot read blob data."` → `blobStorage` = ⚠ "No blob storage". Start stays **disabled** for relay. Serialize is unaffected. (404 → ✓; any other status → `–` skip "Could not determine…") | |
| LT-022 | P1 | Relay preflight done (blob result recorded for the host) | Switch to Serialize, run a serialize preflight, switch back to Relay | The serialize run does **not** reset the relay blob result. Relay's Start gating is the same as before the serialize preflight (the results list itself is cleared on the switch, see LT-016) | |
| LT-023 | P1 | Relay preflight on a default setup | Run preflight, then read the Traefik access log / CM log (server-side calls don't show in DevTools) | The only blob request is `GET …/sources/blobs/<random>`. No POST/PUT/consume is issued by preflight | |
| LT-020 | P1 | Relay preflight ✓ on blob for host A | Change the host field to B | Relay is disabled again (the blob result is tied to the checked host) | |
| LT-021 | P1 | Any preflight run | Click **Copy report**, paste into an editor | JSON with check ids/status/details and the host. No `token`, `secret`, `eyJ` or project tokens | |

### 2.2 Serialization push — scope, roots, scale

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-040 | P0 | PC-S. `courier-tests` parent exists locally, `single` doesn't | Row `…/courier-tests/single`, SingleItem, KeepExistingItem. Preview, then real run | Preview: 1 *would be created*, item absent in the Content Editor. Real: 1 created, "✓ Push complete". Same item ID as the source. 4 steps all ✓. ~6 s | |
| LT-041 | P0 | PC-S | `small-tree`, ItemAndDescendants, Keep. Preview, then real | Created = number of tree items. Parent/child order correct. Item count in the result = source count | |
| LT-042 | P0 | PC-S | `deep` (path > 100 chars), ItemAndDescendants. Preview, then real | Warning "N path alias(es) added under … to keep paths within 100 characters". Push succeeds and every level lands. No `ser validate`-style path errors in the log | |
| LT-043 | P1 | PC-S | `big` (220+ items), Keep. Time it | The extract counter climbs to the total. All items created. Record the duration (about one GraphQL query per item) | |
| LT-044 | P2 | Source tree with more than 5000 items (or a root above `big`) | Run a preview | Extract fails with "more than 5000 items… split the transfer". Nothing staged | |
| LT-045 | P1 | PC-S | Two disjoint rows (`single` and `small-tree`) in one run | One module with two includes. Both land. Counts add up | |
| LT-046 | P0 | PC-S | Overlapping rows: `small-tree` ItemAndDescendants **and** `small-tree/child1` SingleItem | Each item is extracted and pushed once (no duplicate-ID error). `child1` is governed by the deeper row's merge strategy | |
| LT-047 | P0 | PC-S, snapshot taken, a local-only item under `small-tree/child1` | Nested rows with different strategies: `small-tree` OverrideExistingTree + `small-tree/child1` ItemAndDescendants KeepExistingItem. **Preview only** first | Record the actual CLI behaviour. Expected by design: the local-only item under `child1` is **not** deleted (deepest include wins). If the preview shows it as *would be deleted*, mark FAIL (P0 data-loss risk) and don't run for real | |
| LT-048 | P1 | PC-S | Same path twice (exact duplicate row) | The row validator flags it as duplicate. Start is gated like other invalid rows. No server error | |
| LT-049 | P1 | PC-S | Path typed as `/Sitecore/content/...` (wrong case) | Normalised to `/sitecore/`. The item lands at the canonical path | |

### 2.3 Serialization push — merge strategies (snapshot first)

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-050 | P0 | `single` exists locally (after LT-040) | Re-run Keep with preview, then real | 0 created / 0 updated / 0 deleted. The local item is untouched (check `__Updated`) | |
| LT-051 | P0 | `single` exists locally. Edit a field **locally** | Keep, real run | Local edit preserved (CreateOnly) | |
| LT-052 | P0 | Same as LT-051 | OverrideExistingItem, preview, then real | Preview: 1 *would be updated*. Real: 1 updated, and the local edit is replaced by the source value. A new **source** child (if any) is created | |
| LT-053 | P0 | `small-tree` exists locally. Create a **local-only** child under it | OverrideExistingTree, **preview first** | Preview: *would be deleted* = 1 (the local-only child) and the UI shows the ⚠ deletion caution. Real run: child deleted, and nothing outside `small-tree` touched (check siblings of `small-tree`) | |
| LT-054 | P0 | `small-tree` locally. Local-only child of a **SingleItem** row | OverrideExistingTree on SingleItem `small-tree` | Only the item itself is in scope. The local-only child must **not** be deleted. Record the behaviour | |
| LT-055 | P1 | After LT-052 | Immediately re-run OverrideExistingItem with preview | 0 changes (idempotent round-trip; see §2.9). Any `[U]` means a field doesn't round-trip, so record which field | |

### 2.4 Serialization push — names and field values

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-060 | P0 | PC-S | `names` without the clash siblings, ItemAndDescendants | All items created with **exact** item names (`dollar$sign`, `café`, `日本語`, spaces, dashes) and source IDs. On-disk file names (in the log) use `#` for `$`/`*` | |
| LT-061 | P1 | PC-S | Include the case-only siblings `Case` / `case` | Fails at *Render* with "Two items map to the same file…" before any push (Windows file system is case-insensitive). Clear message. PC-CLEAN | |
| LT-062 | P1 | PC-S | Include two same-name siblings | Same render error as LT-061 (no silent overwrite of one sibling) | |
| LT-063 | P2 | PC-S | Item name longer than 100 chars | Render error "Item name too long to serialize within 100 characters". Nothing pushed | |
| LT-070 | P0 | PC-S | `fields` item. Preview, real, then compare in the Content Editor with *Raw values* on | Every value is byte-identical to the source: quotes, backslashes, blank lines, leading/trailing spaces, `yes`/`null`/`~`/`---`, HTML and entities, XML, link XML, multilist | |
| LT-071 | P0 | Same as LT-070 | Open the item in Pages / Presentation Details | `__Renderings` and `__Final Renderings` match the source (renderings, placeholders, datasources). The page renders locally if the renderings exist | |
| LT-072 | P1 | Same as LT-070 | OverrideExistingItem preview again | 0 changes (YAML round-trip is stable for tricky values) | |

### 2.5 Serialization push — languages, versions, known limits

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-080 | P0 | PC-S | `langs`, but first remove the unregistered-language version from the fixture (or test that separately) | Local item has `en` v1–v3 and `de-DE` v1. Shared fields once, unversioned per language, versioned per version. Values match | |
| LT-081 | P1 | PC-S | `langs` including the `ja-JP` version (language not registered locally) | Record the behaviour: CLI error naming the language, or the version is skipped with a warning. Must not report success while silently dropping it | |
| LT-082 | P2 | Local item has an extra version (v4) that the source doesn't have | OverrideExistingItem | Record whether v4 is removed. Document the result in USAGE §9.6 | |
| LT-090 | P0 | `courier-tests/orphan-parent` doesn't exist locally | SingleItem on a child of a locally missing parent | Push reports an error (missing parent). The item doesn't appear. The UI shows the error, not "✓ Push complete" | |
| LT-091 | P0 | `missing-tpl` | Preview, then real | The CLI reports the missing template as an error, **or** record exactly what happens (an item with a broken template is a FAIL). The run is not reported as a clean success | |
| LT-092 | P1 | — | Item cloned from another item | Own values carried, clone-inherited values not. `__Source` / `__Source Item` present | |
| LT-093 | P2 | `std-empty` | Real run | Local field shows the **standard value** (documented limit, USAGE §9.7) | |
| LT-094 | P0 | `courier-tests` media folder holds 1+ images **and** a non-media subfolder/item | Add the row ItemAndDescendants on the folder, then check the UI before *Start*. Preview, then real | Before Start: a media notice is shown. Run: the non-media items are pushed. Result = ⚠ warning listing the **skipped media paths**, not an error. Media items absent locally. PC-CLEAN | |
| LT-096 | P0 | Media image | SingleItem on the image only (media-only selection). Repeat with a mix of rows where **every** selected item is media | No CLI call: no `> dotnet sitecore ser push` line, no staging folder. Result = ⚠ warning ("nothing to push" / skipped media paths), **not** an error and not "✓ Push complete". PC-CLEAN | |
| LT-097 | P1 | Rows: `single` (content) + the image (media) | Real run | `single` lands. Warning names the image path. Counts cover only the non-media items | |
| LT-095 | P2 | A media library **folder** with no media items | SingleItem | Lands normally (folders aren't media) | |

### 2.6 Serialization push — guards, failure and cancel

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-100 | P0 | PC-S | Try to choose LatestWin in the row dropdown | Not offered | |
| LT-101 | P0 | PC-S | Bulk-import a CSV row with `MergeStrategy=LatestWin` | Non-dismissible alert with no acknowledge path. Start disabled | |
| LT-102 | P0 | PC-S | In DevTools, edit sessionStorage `content-courier` so a row has `"MergeStrategy":"LatestWin"`, then reload | Same blocked alert. Start disabled | |
| LT-103 | P0 | App running | `POST /api/local/serialize-push` directly (curl/fetch) with a LatestWin row and valid other fields | 400 "…LatestWin…blocked". No GraphQL call, no staging folder | |
| LT-104 | P0 | App running | `POST /api/transfer/initiate` with LatestWin (cloud and `targetKind: "local"`) | 400 | |
| LT-105 | P0 | PC-S | Run a preview of any row set, then check the Content Editor | Nothing written (no new items, `__Updated` unchanged). Counts match the following real run for the same rows | |
| LT-106 | P0 | PC-S, `big` not yet local | Start a real run. During *Read items* close the tab (confirm the leave prompt). Repeat, closing during *Push* | A leave-page prompt appears while running. After closing: within a few seconds no `dotnet`/`Sitecore.Cli` process remains (Task Manager), no `content-courier-*` folder, PC-CLEAN. Record whether any items landed before the kill | |
| LT-107 | P0 | PC-S | Start a real `big` run and kill the server (`Ctrl+C` / end `node.exe`) during *Push* | The staging folder **may remain**. It contains `.gitignore` (`*`) and `.content-courier-staging`, and `git status` is **clean**. Check for an orphaned `dotnet` process and whether the push completed anyway, and record it. Restart: a run within 1 h leaves the folder in place; a run after 1 h (or after backdating the marker's mtime) logs "Removed stale staging folder…" | |
| LT-108 | P0 | Back up `.sitecore/user.json`. Then expire the CLI login (wait for expiry, or log out with the CLI) | Real run | Push = ✗ with the hint "Run `dotnet sitecore cloud login` in the project folder". No false success. Restore `user.json` / log in again | |
| LT-109 | P1 | PC-S, two tabs filled identically | Start `big` in tab 1. While it is pushing, start a run in tab 2 | Tab 2 fails with "Another push into this project is already running." Tab 1 is unaffected. PC-CLEAN | |
| LT-110 | P2 | Two Courier servers (dev on :3000, start on :3001) on the same project | Run both concurrently | The lock is per process, so it is **not** protected. Record the outcome (separate namespaces, so it is probably harmless) | |
| LT-111 | P1 | `dotnet` not on PATH for the server process | Real run | Push = ✗ "`dotnet` was not found on PATH…" | |
| LT-112 | P1 | Source token expired / revoked mid-session | Run | Auth or extract step ✗ with the GraphQL/HTTP error. Nothing staged | |
| LT-113 | P0 | Before and after **every** run in this section | `git status` in the project | Empty every time (PC-CLEAN) | |
| LT-114 | P1 | PC-S | Read the CLI log lines shown in the UI after a run | Contains `> dotnet sitecore ser push -i ContentCourier.Run-… -n <endpoint>` (plus `--what-if` for previews). Only that namespace is matched. No JWT/secret | |

### 2.7 Direct relay (optional — only if a local CM has Azure Blob Storage configured)

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-120 | P2 | PC-R, device login | `single`, SingleItem, Keep | 7 steps ✓. Item lands. `isMedia` round-trips (content chunk) | |
| LT-121 | P2 | PC-R, client ID/secret (org automation client) | Same as LT-120 | Lands (spike U3: org client accepted) | |
| LT-122 | P2 | PC-R, client ID/secret (**environment** automation client) | Same as LT-120 | Record the result (untested in the spike) | |
| LT-123 | P2 | PC-R, pasted bearer token from `.sitecore/user.json` | Same as LT-120 | Lands. The token stays in memory only (LT-161) | |
| LT-124 | P2 | PC-R, token near expiry | Start a run that outlasts the token | Run stops before a target phase with a token-expired message, not halfway through a chunk | |
| LT-125 | P2 | PC-R | Media item via relay | Lands (relay supports media, `isMedia=true`) | |

### 2.8 Regression, credentials, security

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-140 | P0 | Two cloud envs, flag **on** | Cloud → cloud `single`, SingleItem, Keep | Exactly the 7 cloud steps. Item lands. Request bodies to `/api/transfer/*` contain **no** `targetKind` (Network tab) | |
| LT-141 | P0 | Flag **off** | Repeat LT-140 | Identical behaviour | |
| LT-142 | P0 | Cloud target | `TransferredWithErrors` scenario (SingleItem with a missing parent on the target) | Warning with diagnostics, not a throw (unchanged) | |
| LT-143 | P0 | Either target | Paste 300 rows from Excel into bulk import, commit, edit rows | Preview counts = Start gate counts. Invalid rows are gated. LatestWin rows are blocked | |
| LT-144 | P0 | **Production build**, 300 rows, target = Local | React Profiler: typing in one row's path field | About 1–2 ms per keystroke commit, and only the edited row re-renders (no regression from the local UI) | |
| LT-145 | P1 | Switch target Cloud ↔ Local with rows present | Toggle | Rows kept. Step list relabels (4 serialize steps vs 7). A finished result stays visible until the next run | |
| LT-150 | P0 | Source = **environment** automation client | LT-040 | Extract works | |
| LT-151 | P1 | Source = **organisation** automation client | LT-040 | Record whether Authoring GraphQL accepts it | |
| LT-160 | P0 | — | `npm run test:local` | All pass (includes relPath traversal: `..`, absolute, UNC, drive-relative, ADS `:`, NUL) | |
| LT-161 | P0 | Relay: after device login and after pasting a bearer token | DevTools → Application → sessionStorage `content-courier` | No token and no `eyJ`. (Client IDs/secrets are stored, as in the cloud flow — by design) | |
| LT-162 | P0 | PC-S | *Check project* → inspect the `/api/local/project` response | Only `projectDir`, `cliVersion`, endpoint names/hosts and the local endpoint fields. No `accessToken`, `refreshToken`, `clientSecret` or `eyJ` | |
| LT-163 | P0 | App running | `POST /api/local/serialize-push` with `sourceHost: "https://xmcloudcm.localhost"` | 400 (source must pass cloud `normalizeHost` — direction lock) | |
| LT-164 | P1 | App running | `POST /api/local/serialize-push` with `projectDir: "C:\\Windows"` and with `"..\\.."` | 400 (no `sitecore.json` / not absolute). Nothing written | |
| LT-165 | P1 | App running | Preflight body with `host: "https://xmcloudcm.localhost@evil.com"` and with `https://xmcloudcm.localhost:443/../x` | Rejected or normalised to the origin. No request leaves for a non-loopback address | |

### 2.9 Cross-check (local vs cloud)

| ID | Pri | Preconditions | Steps | Expected | Status |
| --- | --- | --- | --- | --- | --- |
| LT-170 | P0 | After LT-041 / LT-070 / LT-080 | Content Editor with *Raw values* and *Standard fields* on, cloud and local side by side | Same item ID, template ID, parent, sort order, names, languages, versions and field values | |
| LT-171 | P0 | After any real run | Re-run the same rows with **OverrideExistingItem + Preview** | `0 created, 0 updated, 0 deleted` — the cheapest full-fidelity diff. Any `[U]` line in the log names the item to investigate | |
| LT-172 | P2 | — | Query both CMs' Authoring GraphQL (`/sitecore/api/authoring/graphql/v1`) for the same item IDs and diff the JSON | No differences except `__Updated` / `__Updated by` | |

---

## 3. Automatable next

### 3.1 Scripted checks (Node harness, no new dependencies)

Suggested: `scripts/local-harness.mjs`, run against `npm run start`. It uses `createRunner()` from
`lib/runner.ts` with a Node `fetch` transport pointed at `http://localhost:3000`, with fixture rows
in a JSON file.

| Covers | How |
| --- | --- |
| LT-001/002/003 | Spawn `next start` with env variants (`ENABLE_LOCAL_TARGET`, each hosted var) and assert 403 + message on the three local routes |
| LT-004/005/011–016 | `POST /api/local/preflight` per method and assert the exact set of check ids, plus the status/skip pattern for bad host, empty/relative/missing project and temp-dir project copies (no CLI, `allowWrite:false`, no module glob) |
| LT-040–046, 050, 105 | `runLocalSerialize` with `whatIf:true` over the fixture rows, asserting counts. Then real run → what-if again expecting 0 changes |
| LT-094/096/097 | Rows with media: assert a warning result listing the skipped paths, non-media counts only, and for a media-only selection no `> dotnet` log line |
| LT-171 | Idempotency loop: after every real run, an OverrideExistingItem what-if must report 0/0/0 |
| LT-103/104/163/164 | Negative API calls (LatestWin, direction lock, bad `projectDir`) asserting 400 and no staging folder |
| LT-109 | Two concurrent `serialize-push` calls on one project, asserting exactly one "already running" error |
| LT-113/PC-CLEAN | After each case: `git status --porcelain` empty and no `content-courier-*` folder under the module base |
| LT-162/161 | Assert `/api/local/project` JSON has no token-like keys or `eyJ` values |
| LT-106/107 (no Sitecore) | A **fake CLI**. Node can't spawn a `.cmd` with `shell:false`, so add a test seam in `pushModule` (e.g. an optional `command`/`spawnImpl` in `PushOptions`) that runs `node fake-cli.js`. It prints captured CLI output, sleeps and exits with a chosen code. That allows cancel → process tree killed, timeout, server-kill → staging left with `.gitignore`, and `sweepStale` after a backdated marker |
| Extract without a cloud | A `node:http` mock Authoring GraphQL server (pagination, media, missing items, errors) feeding `/api/local/serialize-push` with a fake CLI |

### 3.2 Missing unit tests (add to `test:local`)

- **`lib/cliPush.ts`**
  - `inspectProject` on temp dirs: relative path, missing dir, no `sitecore.json`, BOM in
    `user.json`, CLI missing, `allowWrite:false`, endpoint for another host.
  - `pushModule` validation paths: duplicate relPath differing only in case; reserved names
    (`.gitignore`, `.content-courier-staging`, the module file); moduleJson namespace mismatch;
    module glob resolving outside the project; namespace already present in the project.
  - `sweepStale`: < 1 h kept, > 1 h removed, folder without marker never removed.
  - `createdRoot` cleanup when the module base dir didn't exist (the base dir is removed too).
  - Busy lock is released after failure.
  - `parsePushOutput` with captured **real** (non-what-if) output containing deletes, a
    missing-parent error, a missing-template error and an unknown language.
  - `findProjectCandidates` depth limit and skip dirs.
- **`lib/scsYaml.ts`**
  - Case-only sibling clash (`Case` / `case`).
  - NFC vs NFD unicode names mapping to the same file.
  - Aliasing with multiple roots, and with nested roots of different merge strategies (each include
    keeps its own `allowedPushOperations`; items go to the deepest include).
  - Values with tabs, CR-only line endings, a lone surrogate, `---`/`...`, very long single lines.
  - Path-length measured in characters vs UTF-16 units for non-BMP names.
  - Non-master database include.
- **`lib/sourceExtract.ts`**
  - Children pagination (> 100 children).
  - Version gaps (v1, v3).
  - A language with zero versions.
  - An unversioned field when a language's latest version lacks it.
  - Abort while `mapPool` is in flight (no further requests).
  - GraphQL error mid-tree (no partial result returned).
  - Overlapping roots given deepest-first with different merge strategies.
  - Hidden children included.
  - `resolveScope` called once per field ID (cache).
  - Media skipping: a media item inside an ItemAndDescendants tree is skipped (and so are its
    descendants), the skipped paths are returned for the warning, and the non-media items are kept
    in parent-first order. A media-only selection returns zero items plus warnings, not a throw.
- **`app/api/local/serialize-push/route.ts`**: when extraction yields zero non-media items, the
  route emits a warning result and never calls `pushModule` (assert with the fake CLI seam from
  §3.1).
- **`lib/localHost.ts`**
  - Each `HOSTED_PLATFORM_VARS` entry individually.
  - `127.255.255.254`, `::ffff:127.0.0.1` (decide on and pin the behaviour).
  - Trailing-dot host (`xmcloudcm.localhost.`).
  - Userinfo in URL (`https://a@xmcloudcm.localhost`).
- **`lib/runner.ts`** (fake transport)
  - `runLocalSerialize`: an `error` event marks the last active step as error and throws.
  - A stream ending with no result throws.
  - `toSummary` coerces junk.
  - `whatIf` passed through.
  - `runLocalTransfer` calls `beforeTargetPhase` before relay and before each complete/consume.
  - An expired token stops the run there.
- **`app/api/local/preflight/route.ts`**: move `describeNetworkError`, the blob-status
  classification and `METHOD_CHECKS` into a pure `lib/` module so they can be unit-tested (error
  code → status/fix, 404 vs 500 vs other for blob, exact ids per method, skip propagation).
- **Docs/process:** add `npm run test:local` to the verification sequence in `CLAUDE.md` (today it
  lists only `typecheck`, `test:import`, `build`).

---

## 4. Bug report template

```markdown
### Summary
<one line: what went wrong>

### Test case
LT-___   Priority: P_   Method: Serialization push / Direct relay   Preview (what-if): yes/no

### Environment
- Courier commit: `git rev-parse --short HEAD` →
- Started with: npm run start / npm run dev; NODE_EXTRA_CA_CERTS set in shell: yes/no
- Node: `node -v` →            OS: Windows __ (build ____)
- Docker Desktop: __    CM base image tag: `docker inspect <cm container> --format '{{.Config.Image}}'` →
- Sitecore CLI version (from Check project / `dotnet sitecore --version`): __
- Relevant env (no secrets): ENABLE_LOCAL_TARGET=__, ALLOWED_LOCAL_HOST_SUFFIXES=__, hosted vars set: __

### Rows
<paste rows as CSV: ItemPath, Scope, MergeStrategy — paths may be anonymised>

### Preflight
<paste "Copy report" JSON>

### Result panel
<step states + details; created/updated/deleted counts; errors and warnings>

### CLI log
<the log lines shown in the run, from "Staged N file(s)" and "> dotnet sitecore ser push …" to the end.
Search for "eyJ" before pasting.>

### Project state after the run
- `git status --porcelain` output:
- Leftover `content-courier-*` folder under the module base? yes/no (contents if yes)
- Orphaned dotnet / Sitecore.Cli process? yes/no

### Expected vs actual
Expected:
Actual:

### Content check (if data is involved)
<item path/ID, field name, cloud raw value vs local raw value; screenshot of both if useful>
```
