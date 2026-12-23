# raif-writer

A small .NET 8 console tool that writes a Sitecore `.raif` (Random Access Item File) from a JSON
list of items. The Item Transfer API (`/sitecore/shell/api/v3/ItemsTransfer/...`) can then consume
the file into a target environment. Content Courier uses it to build test and probe transfers
without going through a source environment's Content Transfer API.

## Licence constraint

The `.raif` format is written by Sitecore's proprietary NuGet package
**`Sitecore.XmCloud.Data.ItemsTransfer` 1.6.1483**, which is the version line pinned (`1.6.*`) by
Sitecore's MIT-licensed `Sitecore/ContentHub.BulkTransfer.CLI`. This tool calls the package the same
way that repo does (`RaifFileBuilder.cs` / `TransferredItemBuilder.cs`).

- The package is **restored at build time** from Sitecore's public feed
  (`https://nuget.sitecore.com/resources/v3/index.json`, set in `nuget.config`; no authentication
  needed). `packageSourceMapping` makes sure `Sitecore.*` packages come only from that feed.
- It is used under **Sitecore's licence**. That licence forbids decompiling, reverse engineering
  and redistributing the DLL. Do not commit it, vendor it, or ship it from this repo. `bin/` and
  `obj/` are git-ignored.

## Usage

```bash
dotnet run --project tools/raif-writer -- --in items.json --out out/file.raif
```

On success it prints one JSON line to stdout and exits 0:

```json
{"ok":true,"out":"C:\\path\\file.raif","items":1,"bytes":384}
```

| Exit | Meaning |
| --- | --- |
| 0 | `.raif` written |
| 1 | usage, JSON, validation or IO error (`ERROR: ...` on stderr, no file written) |
| 2 | `mergeStrategy` is `LatestWin`, which is rejected |

## Input contract

```jsonc
{
  "mergeStrategy": "KeepExistingItem",   // OverrideExistingItem | KeepExistingItem | OverrideExistingTree
  "description": "Content Courier transfer",
  "items": [
    {
      "id": "guid", "parentId": "guid", "templateId": "guid", "masterId": "guid or null",
      "name": "string",
      "fields": [
        { "id": "guid", "value": "string", "scope": "shared|unversioned|versioned", "language": "en", "version": 1 }
      ]
    }
  ]
}
```

Rules:

- **`LatestWin` is rejected with exit code 2.** Sitecore has not implemented it
  (`InvalidOperationException` in Sitecore.Kernel), and it can take the CM down. Content Courier
  blocks it everywhere, so this tool blocks it too.
- GUIDs can be written with or without braces. `masterId` can be `null`, which writes `Guid.Empty`.
- `shared` fields ignore `language`/`version`. `unversioned` fields need `language`. `versioned`
  fields need `language` and `version >= 1`.
- Items are written **parent before child**. Items whose `parentId` is not in the file are written
  first, in input order, and their descendants follow. Duplicate ids and parent cycles are errors.
- For every (language, version) used by the item's versioned fields (or `en`/1 if it has none),
  the tool adds any missing `__Created` `{25BED78C-4957-4165-998A-CA1B52F67497}`, `__Updated`
  `{D9CF14B1-FA16-4BA6-9288-E8A174D4D522}` (both `yyyyMMddTHHmmssZ`, UTC) and `__Revision`
  `{8CDC337E-A112-42FB-BBB4-4143751E123F}` (a new GUID). The publish engine ignores items that
  have no `__Revision`.
- Media blobs are not supported. Every item is written with no blobs.
