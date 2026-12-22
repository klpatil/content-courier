---
title_options:
  - "Every Transfer API Needs a Blob: Getting Cloud Content into Local SitecoreAI Containers"
  - "From SitecoreAI Cloud to Your Laptop: What We Learned Building Local Transfer for Content Courier"
  - "We Built the Obvious Thing First. Then We Read the Logs."
subtitle: "How a cloud-to-local content transfer turned into a GraphQL + Sitecore Content Serialization pipeline, and why the transfer APIs couldn't do the job on a stock local setup"
tags: [SitecoreAI, XM Cloud, Content Transfer API, Item Transfer API, Sitecore CLI, Serialization, Docker, Open Source]
estimated_read_time: "11 min"
status: DRAFT
---

# Every Transfer API Needs a Blob

## Package Designer is gone. Now what?

In July 2026, SitecoreAI base image 1.8.24 removed Package Designer. For years it was the
"right-click, package, install" way to move a handful of items between environments. Its
replacements are two APIs that sit side by side on the CM host:

| API | Path prefix | What it does |
| --- | --- | --- |
| Content Transfer API | `/sitecore/api/content/transfer/v1/...` | Initiate a transfer on the source, poll status, download chunks, upload chunks to the target, assemble a `.raif` |
| Item Transfer API | `/sitecore/shell/api/v3/ItemsTransfer/...` | Consume a `.raif` into the content tree, check blob state, diagnostics |

They're powerful, but they're APIs, not tools. So I built **Content Courier**, an open-source
Next.js UI that drives the whole cloud-to-cloud pipeline: authenticate both sides, initiate,
poll, relay chunks server-side (keeping the `isMedia` flag paired with each chunk), assemble,
consume and verify. You enter item paths, a scope and a merge strategy, and it runs the rest.

After that shipped, the request I heard most went like this: *"Great for DEV to QA. But can it
put real content into my **local** Docker containers?"* Every SitecoreAI developer has a local
`xmcloud-cm` container behind Traefik at something like `https://xmcloudcm.localhost`, and
most of those local databases are nearly empty. Real authored content makes a local setup
useful.

This post covers how we added that feature: the version we built first, the investigation
that broke it, and the version that actually ships.

## Version one: same pipeline, local target

The first design looked obviously right. The cloud-to-cloud pipeline already existed:

```
auth → initiate → status → relay → complete → consume → verify
        └──────── source ───────┘  └────────── target ──────────┘
```

Only the target-side steps would change. So the plan was a target abstraction (a
`TargetDriver` seam in the runner) with a "local" implementation pointed at the local CM.
Same retry policy, same `isMedia` round-trip, no fork.

Most of the work went into safety, because putting loopback access into an HTTP proxy is how
you build an SSRF hole by accident. These are the rules we set, and they still hold today:

- **Opt-in.** Local targets are off unless `ENABLE_LOCAL_TARGET=true`. The flag is also forced
  off when a hosting platform is detected (Vercel, Netlify, and others). A hosted instance
  can't reach your laptop anyway, and on a server "loopback" means *that server's* internal
  services.
- **`.localhost` only, and it has to resolve to loopback.** The host needs an allowed suffix
  (default `.localhost`), and **every** address it resolves to must be in `127.0.0.0/8` or
  `::1`. A hosts-file entry pointing `foo.localhost` at a LAN or metadata IP gets rejected.
- **DNS-pinned requests.** After the check, local requests go through a small `pinnedFetch`
  that connects to the address we already checked and never resolves the name again. That
  closes the DNS-rebinding window. SNI and certificate verification still use the hostname.
  It also never follows redirects. On a local CM a `302` can mean "route missing" or "not
  authorised", and following it hides which one you got.
- **TLS stays on.** Local Traefik serves a certificate from mkcert's development CA, which
  Node doesn't trust out of the box. The fix is `NODE_EXTRA_CA_CERTS`, set in the shell
  before Node starts. It is never `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **Local is target-only.** Source hosts are always validated by the cloud host check. A
  `targetKind` flag can never relax source validation, so the download path can't be used to
  pull data off your machine.

That was version one. Before we trusted it, though, the plan included a "Phase 0 spike": a
list of open questions to settle against a **real** local container, each with a
defined fallback.

## The investigation

This is the part I enjoyed most. Each probe answered one question, and each answer changed
what we did next.

### Probe 1: do the routes even exist locally?

An unauthenticated `GET`/`PUT`/`POST` to `…/content/transfer/v1/transfers/{guid}/…` on the
local CM returned **`403` with an empty body**. An unknown route under the same prefix
returned **`302` to `/sitecore/service/notfound.aspx`**. That difference was the signal we
needed: the route table includes the Content Transfer API, and access is gated by auth.

The Item Transfer API behaved the same way. `GET /sitecore/shell/api/v3/ItemsTransfer/sources/blobs`
returned a `302` carrying JSON (`"Authorization has been denied for this request."`), and an
unknown route returned a `404` HTML page.

Lesson inside the lesson: **probe with `redirect: "manual"`.** If you follow redirects, the
"route missing" and "not authorised" cases look the same.

### Probe 2: will the local CM accept our token?

Next, auth. A client-credentials token from `auth.sitecorecloud.io`, issued to an
**organisation** automation client, returned `200` from the local CM's
`/ItemsTransfer/sources/blobs`, `/sources/files` and `/transfers`. The local CM federates to
Sitecore Cloud, so a token for the right organisation works.

> TODO(author): The spike didn't test an *environment* automation client against the local
> CM. Keep this caveat, or test it before publishing.

### Probe 3: the first real relay

With routes and auth confirmed, we ran a real transfer: one item, `SingleItem`,
`KeepExistingItem`. On the source side, auth, initiate and status all worked, with one chunk
set and one chunk ready in about 2 seconds. Then the chunk upload to the local CM:

```
PUT …/content/transfer/v1/transfers/{id}/chunks/0
→ 500 {"Error":"The Azure Blob Storage container name is invalid."}
```

The target side of the Content Transfer API stores incoming chunks in **Azure Blob Storage**,
and a default local container setup doesn't have any. We decided early not to require users to
add blob storage, so this route was closed. My next thought was that we didn't need the chunk
upload at all: the Item Transfer API has *file* sources.

### Probe 4: the file-source detour

On the local CM, `GET /ItemsTransfer/sources/files` returned `200 {"Sources":[],…}`, so file
sources are supported. Getting a file onto the CM turned out to be easy too. The default
compose file mounts `docker\deploy\platform` to `C:\deploy` in the CM container, and the
development entrypoint syncs it into the web root. When I dropped a dummy
`App_Data\sitecore transferred items\master\content-courier-probe.raif` into the deploy folder,
it showed up in `/sources/files` within **about 5 seconds**, with no Docker access needed.
Deleting it removed it from the list immediately.

That looked promising. But a file source needs a `.raif`, and **no API returns an assembled
`.raif`**. We confirmed that against the published OpenAPI bundles for both APIs. You can
upload chunks and get a `.raif` assembled *on the target*, but you can't download one.

So we generated our own. `tools/raif-writer/` in the repo is a tiny .NET program that uses
Sitecore's own writer package, `Sitecore.XmCloud.Data.ItemsTransfer` (1.6.1483), restored from
Sitecore's feed and never redistributed. It produced a valid 384-byte `.raif` containing one
folder item. The deploy folder delivered it, and the CM listed it.

### Probe 5: read the logs

Consuming it through v3:

```
POST /sitecore/shell/api/v3/ItemsTransfer/transfers/databases/master/sources?fileName=…
→ 400 "Blob validation failed"
```

The response body didn't explain much, so I opened the CM's `ContentTransfer.log`:

```
NullReferenceException
  at Azure.Storage.Blobs.BlobContainerClient.GetBlobClient
  ← AzureTransferFileBlobProvider.BlobExists
  ← ItemsTransferV3Controller.ValidateBlob
```

The v3 controller validates against the blob store **even for file sources**, and with no blob
storage configured the `BlobContainerClient` is null. As a last attempt I tried the v2 API:

```
GET /sitecore/shell/api/v2/ItemsTransfer/ConsumeFile?databaseName=master&fileName=file://…
→ 400 "Cannot initialize blob. Error message: Object reference not set to an instance of an object."
```

(v2's `/Explore` endpoint even listed the file as `SourceType: FileSystem`. It still wouldn't
consume it.)

### What the spike proved

```mermaid
flowchart LR
    A[Content Transfer API<br/>chunk PUT] -->|500 container name invalid| X((Azure Blob<br/>required))
    B[Item Transfer v3<br/>file source] -->|400 Blob validation failed| X
    C[Item Transfer v2<br/>ConsumeFile] -->|400 Cannot initialize blob| X
    D[Download assembled .raif] -->|no such API| Y((dead end))
```

On a default local container setup, **neither** the Content Transfer API **nor** the Item
Transfer API (v2 or v3, blob or file source) can load content, because every path needs Azure
Blob Storage on the target. Version one was built on an assumption that a real container
disproved. (We removed the probe files afterwards. Nothing was consumed.)

## Version two: GraphQL in, serialization out

If the transfer APIs can't write to a local CM, what can? Something every SitecoreAI developer
already runs against their containers: **Sitecore Content Serialization** and the Sitecore CLI.
`up.ps1` restores the CLI and connects it to the local CM with write access. The tool is
already installed, logged in and pointed at the right place on every local setup.

So the default local route became a three-stage pipeline:

```
 cloud source CM                    Content Courier (your machine)            your project + local CM
┌──────────────────┐   read-only   ┌───────────────────────────┐   files   ┌────────────────────────────┐
│ Authoring GraphQL│ ────────────► │ sourceExtract.ts          │           │ authoring/items/           │
│ /sitecore/api/   │   1 query     │   → ExtractedItem[]       │           │   content-courier-<id>/    │
│ authoring/       │   per item    │ scsYaml.ts (pure)         │ ────────► │   (temp module, gitignored)│
│ graphql/v1       │               │   → module.json + *.yml   │           │            │               │
└──────────────────┘               │ cliPush.ts                │  spawn    │  dotnet sitecore ser push  │
                                   │                           │ ────────► │   -i <ns> -n <endpoint>    │
                                   └───────────────────────────┘           │            ▼               │
                                                                           │   local CM (xmcloudcm)     │
                                                                           └────────────────────────────┘
```

**1. Read** (`lib/sourceExtract.ts`). We read each selected item from the cloud source with the
Authoring GraphQL API, using the source automation client's token. The client is read-only by
construction: it refuses any query that contains `mutation`. One query per item fetches the
item and **all of its languages and versions** (`versions(allLanguages: true)`). Fields flagged
`containsStandardValue`, `containsFallbackValue` or `containsInheritedValue` are skipped,
because those values aren't stored on the item itself. Extra queries are only needed for large
field lists or children paging.

**2. Render** (`lib/scsYaml.ts`). A pure function turns the extracted items into an SCS module
file plus one YAML file per item, in the layout and scalar format the CLI itself writes. It
touches no file system, network or processes, so it's easy to test.

**3. Push** (`lib/cliPush.ts`). The module is written to a uniquely named folder inside the
developer's own project (for example `authoring/items/content-courier-<id>/`). The folder
contains a self-ignoring `.gitignore`, so it never shows up in `git status`. Courier then runs:

```powershell
dotnet sitecore ser push -i <temporary namespace> -n <local endpoint>
```

Because of `-i`, only that module is pushed. The folder is deleted in a `finally` block whether
the push succeeded or not, and a marker file lets a later run sweep up anything left behind by
a crashed server. The CLI is spawned with an **argument array and `shell: false`**, and every
user-supplied value (namespace, endpoint, project path) is validated first. A timeout kills the
whole process tree. The endpoint comes from the project's `.sitecore/user.json`, which we read
only for endpoint names, hosts and `allowWrite`. Token values are never returned, logged or
copied. That's also why the module is staged inside the project instead of a temp folder: the
alternative would mean copying `user.json`, refresh token included, out of the project.

Merge strategies map onto SCS `allowedPushOperations`:

| Merge strategy | Push operation | Local effect |
| --- | --- | --- |
| `KeepExistingItem` | `CreateOnly` | New items created, existing ones untouched |
| `OverrideExistingItem` | `CreateAndUpdate` | New items created, existing ones overwritten |
| `OverrideExistingTree` | `CreateUpdateAndDelete` | As above, **plus local-only items under the path are deleted** |
| `LatestWin` | — | Still blocked, as everywhere in Courier |

### Preflight that knows which method you picked

The two delivery methods depend on different things, so preflight is method-aware: it runs and
shows only the checks the selected method needs.

| Method | Checks shown |
| --- | --- |
| Serialization push | Local targets enabled, host allowed and loopback-only, CM reachable over trusted HTTPS, usable project (`sitecore.json`, the CLI in `.config/dotnet-tools.json`, a writeable `*.localhost` endpoint) |
| Direct relay | The same first three, plus Content Transfer API present, Item Transfer API present, local token accepted, and blob storage |

Serialization push doesn't need a local token at all, since the CLI uses its own login. So you
aren't asked to sign in, and you don't get a scary blob-storage warning for a check that doesn't
apply to you.

Detecting blob storage without writing anything took some care. The probe asks for the state of
a blob that doesn't exist: `GET /ItemsTransfer/sources/blobs/{random-missing-name}`. A CM with
no blob storage fails inside its blob provider with `500 Cannot read blob data.`. A CM with
storage configured returns a plain `404`. Nothing is created either way. Any other response is
treated as inconclusive, and Direct relay stays locked. (A "consume a missing file" probe
doesn't work for this, because the CM checks that the file exists before it touches blob
storage.) Direct relay is still in the product, but it's only offered when that probe returns
`404`.

### The real run

Through a production build against a real local container:

1. **Preflight:** all CM checks ok. Sitecore CLI 6.0.23, endpoint `default` →
   `https://xmcloudcm.localhost`. (This run came before preflight was method-aware, so it also
   ran the blob probe, which reported "No blob storage", exactly as the spike predicted.)
2. **What-if:** `[master] [A] /sitecore/content/MySite/Home/Some-Page`, one change.
3. **Push** (`SingleItem`, `KeepExistingItem` → `CreateOnly`): one created, *"Changes have been
   applied to Sitecore endpoint default … DB: master"*, in **about 6 seconds**.
4. **What-if again:** 0 changes after evaluating 1 item. The item was there.
5. **`git status`** in the container project: empty before and after.

## Trade-offs, honestly

Serialization push isn't strictly better than the relay. It's the method that works on a
stock local setup. Here's how the two compare:

| | Direct relay | Serialization push |
| --- | --- | --- |
| Needs on the local side | Azure Blob Storage on the local CM, plus a local sign-in | The project folder and its Sitecore CLI (already on every local setup), with a writeable local endpoint |
| Works on a stock local setup | No | Yes |
| Read cost on the source | The source packages the content itself | About one GraphQL query per item. Large trees are slow (selection capped at 5,000 items per run) |
| Media | Yes (compressed media chunks) | **Not yet.** Media items are skipped with a warning; the rest of the run continues |
| Transport | Sitecore-to-Sitecore chunks (content chunks encrypted) | Plain YAML on the developer's disk for the length of the push |
| Fidelity gaps | Whatever the transfer APIs carry | Explicit empty overrides of a non-empty standard value can't be detected; branch IDs aren't exposed by the API |
| Format dependency | Sitecore's APIs | The CLI's YAML format (clean-room renderer) |

Some of these deserve more detail:

- **Media is skipped, not transferred.** The UI states this limitation before you run. During
  the read, any media item is left out and the rest of the selection carries on. The result
  then lists every skipped media path as a warning, so you know exactly what to bring over
  another way. Watch for knock-on gaps: content items that reference a skipped media item will
  arrive locally with a reference to something that isn't there.
  > TODO(author): Confirm what happens to *descendants* of a skipped media item (e.g. a media
  > folder subtree), and whether the "knock-on gaps" sentence matches what you've observed.
- **Parents and templates must already exist locally with the same IDs.** This is the same rule
  as the cloud `SingleItem` gotcha. Push templates with your normal serialization first, then
  transfer content from a common ancestor with `ItemAndDescendants`.
- **Empty overrides.** If an author deliberately cleared a field that has a non-empty standard
  value, GraphQL can't distinguish "cleared" from "not set". Locally you'll see the standard
  value.
- **Token lifetime.** A long read on a big tree runs on one source token.
  > TODO(author): Confirm whether a source token can expire mid-read on very large trees and
  > what the user sees. The sources only say "split very large trees into several runs".
- **Plain YAML on disk.** The cloud relay never exposes chunk bytes to the browser, and content
  chunks are encrypted. Here, real content sits as readable YAML in your project folder for the
  length of the push, then gets deleted. That's fine on a developer laptop, but you should know
  about it.
- **Format dependency.** We render YAML ourselves instead of calling a Sitecore library. If the
  CLI's file format changes, the renderer has to follow. We reduced that risk by validating
  against roughly 3,900 real CLI-written item files and by black-box runs of `ser validate` and
  `ser push --what-if`.
- **Indexes and publishing.** Indexes aren't rebuilt and nothing is published, same as cloud
  transfers. Rebuild indexes locally if listing components look empty.

## Lessons learned

**Test assumptions against a real container early.** The whole first design depended on the
local CM behaving like a cloud CM on the target side. It doesn't, and a few probes showed that.
The written spike, with a go/no-go question list and a fallback for each answer, paid for
itself many times over.

**Read the logs.** `400 "Blob validation failed"` on a *file* source made no sense until the CM
log showed `ItemsTransferV3Controller.ValidateBlob` calling into a null `BlobContainerClient`.
The response told me what failed. The stack trace told me why, and showed that no
configuration on our side would fix it.

**"File source" didn't mean "no blob".** I assumed that a file sitting on the CM's disk would
bypass blob storage. It didn't. Names describe where the input comes from, not what the
pipeline depends on internally.

**Respect licences, especially in public.** `lib/scsYaml.ts` is clean-room code, and its header
documents exactly where the format knowledge came from: observing CLI-written YAML and module
files in a real project, Sitecore's public serialization docs, and black-box runs of the CLI
against our output. No Sitecore binaries were decompiled or inspected. The same applies to
`tools/raif-writer/`: it references Sitecore's package from Sitecore's feed and doesn't
redistribute it. In an open-source repo that anyone can fork, provenance matters. It protects
contributors and users, and it keeps the project something Sitecore and partners can
comfortably point people to. If you contribute, the repo's rules say the same thing: never
decompile Sitecore binaries.

## What's next

- **Media transfer support.** Today media items are detected and skipped with a warning. Media
  detection is deliberately kept separate in the extractor, so real blob support can replace
  the skip later.
- **More test coverage**: environment automation clients against local CMs, and
  `OverrideExistingTree` (the strategy that deletes) in more real scenarios.
- **Your feedback.** Local setups vary. Preflight has a **Copy report** button that produces a
  report with no tokens or secrets, and that's the most useful thing to attach to an issue.

> TODO(author): Confirm the roadmap order and whether any of these have issues or milestones
> you want to link.

### Try it

You need Node 18+, your local containers running (`up.ps1`), and the project's Sitecore CLI
restored and connected with write access (`up.ps1` does both).

1. In the Courier folder, create `.env.local`:
   ```env
   ENABLE_LOCAL_TARGET=true
   LOCAL_PROJECT_PATH=C:\path\to\your\project
   ```
2. Trust mkcert's CA **in the shell** (it doesn't work from `.env`, which Node reads too late):
   ```powershell
   $env:NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)\rootCA.pem"
   ```
3. From that same shell: `npm run build` then `npm run start`.
4. Set the source to `https://xmc-<org>-<project>-<env>.sitecorecloud.io` with your
   automation client, then switch *Target* to **Local container**. Keep **Serialization push**,
   click **Check project**, then **Run preflight**. You'll see only the four checks this
   method needs.
5. Add a path such as `/sitecore/content/MySite/Home/Some-Page`, tick **Preview (what-if)**
   for the first run, and start. Any media items are skipped and listed as warnings in the
   result.

Repo: [REPO_URL]. Full walkthrough, preflight reference and troubleshooting: [DOCS_URL].

Content Courier isn't affiliated with or endorsed by Sitecore. It's MIT-licensed, so use it,
fork it, and tell us what breaks.

---

## Reviewer checklist

- [ ] Package Designer removal date and version: README says **July 7, 2026, base image
      1.8.24**. Confirm against the official Sitecore changelog.
- [ ] Probe 1 status codes (`403` empty body vs `302` → `notfound.aspx`; Item Transfer `302` +
      JSON vs `404` HTML) match `docs/LOCAL-TRANSFER-SPIKE.md` U1/U4.
- [ ] Probe 2 tested an **organisation** automation client only. Environment clients are untested
      (TODO above).
- [ ] Exact error strings: `The Azure Blob Storage container name is invalid.`,
      `Blob validation failed`, `Cannot initialize blob…`, `Cannot read blob data.`
- [ ] `Sitecore.XmCloud.Data.ItemsTransfer` version **1.6.1483**, and the 384-byte `.raif`.
- [ ] "No API returns an assembled `.raif`" is still true in the current OpenAPI bundles.
- [ ] Real-run numbers: ~2 s source packaging, ~5 s deploy-folder sync, ~6 s push, CLI 6.0.23.
- [ ] The test item path is anonymised (`/sitecore/content/MySite/Home/Some-Page`), no GUIDs or
      real hosts remain, and the local host `xmcloudcm.localhost` (the starter default) is OK to
      show.
- [ ] 5,000-item cap per run (`extractTrees` default `maxItems`) is still the shipped default.
- [ ] "~3,900 real CLI-written files" figure from the `lib/scsYaml.ts` Provenance header.
- [ ] Token-lifetime trade-off (TODO above) and roadmap order (TODO above).
- [ ] Media behaviour matches the shipped code: skipped with a warning, the run continues, the
      limitation is stated in the UI before running, and skipped paths are listed in the result.
      `docs/USAGE.md` §9.7/§9.8, the README "Known issues" section and the `lib/sourceExtract.ts`
      code I read while drafting still describe the old **abort** behaviour; update them before
      publishing so the post and the docs agree. Also resolve the media-descendants TODO.
- [ ] Method-aware preflight: Serialization push shows only enabled / host / reach+tls / project.
      USAGE §9.4 step 6 still says a blob-storage warning is "normal" for Serialization push.
- [ ] The Mermaid diagram renders on the target blog platform. If it doesn't, convert it to ASCII.
