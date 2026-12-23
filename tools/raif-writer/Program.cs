// raif-writer: turns a small JSON item list into a Sitecore .raif file using the
// Sitecore.XmCloud.Data.ItemsTransfer package. Mirrors the usage in Sitecore's MIT-licensed
// ContentHub.BulkTransfer.CLI (RaifFileBuilder.cs / TransferredItemBuilder.cs).
// Exit codes: 0 ok, 1 usage/validation/IO error, 2 LatestWin rejected.
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using Sitecore.Data.ItemsTransfer;
using Sitecore.Data.ItemsTransfer.Abstractions;

static class Program
{
    static readonly Guid RevisionId = Guid.Parse("8CDC337E-A112-42FB-BBB4-4143751E123F");
    static readonly Guid UpdatedId = Guid.Parse("D9CF14B1-FA16-4BA6-9288-E8A174D4D522");
    static readonly Guid CreatedId = Guid.Parse("25BED78C-4957-4165-998A-CA1B52F67497");

    sealed record FieldIn(string? Id, string? Value, string? Scope, string? Language, int? Version);
    sealed record ItemIn(string? Id, string? ParentId, string? TemplateId, string? MasterId, string? Name, List<FieldIn>? Fields);
    sealed record Input(string? MergeStrategy, string? Description, List<ItemIn>? Items);

    sealed class InvalidInput(string message) : Exception(message);

    static int Main(string[] args)
    {
        string? inPath = null, outPath = null;
        for (int i = 0; i + 1 < args.Length; i += 2)
        {
            if (args[i] == "--in") inPath = args[i + 1];
            else if (args[i] == "--out") outPath = args[i + 1];
        }
        if (inPath is null || outPath is null)
            return Fail("usage: raif-writer --in <items.json> --out <file.raif>");

        try
        {
            var input = JsonSerializer.Deserialize<Input>(File.ReadAllText(inPath),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true, ReadCommentHandling = JsonCommentHandling.Skip })
                ?? throw new InvalidInput("input is empty");

            if (string.Equals(input.MergeStrategy, "LatestWin", StringComparison.OrdinalIgnoreCase))
            {
                Console.Error.WriteLine("ERROR: mergeStrategy 'LatestWin' is blocked: it is not implemented by Sitecore " +
                    "(InvalidOperationException in Sitecore.Kernel) and can take the CM down. " +
                    "Use OverrideExistingItem, KeepExistingItem or OverrideExistingTree.");
                return 2;
            }
            var strategy = input.MergeStrategy switch
            {
                "OverrideExistingItem" => MergeStrategy.OverrideExistingItem,
                "KeepExistingItem" => MergeStrategy.KeepExistingItem,
                "OverrideExistingTree" => MergeStrategy.OverrideExistingTree,
                _ => throw new InvalidInput($"mergeStrategy '{input.MergeStrategy}' must be OverrideExistingItem, KeepExistingItem or OverrideExistingTree"),
            };
            if (input.Items is not { Count: > 0 }) throw new InvalidInput("items must be a non-empty array");

            var items = TopoSort(input.Items.Select(Build).ToList());

            outPath = Path.GetFullPath(outPath);
            Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
            var factory = new TransferFactory(NullLogger.Instance);
            using (var stream = File.Create(outPath))
            {
                var options = new TransferOptions(strategy, TransferType.Transferable, DateTime.UtcNow.Ticks,
                    input.Description ?? "Content Courier transfer");
                using (var header = factory.CreateHeader(options)) header.Write(stream);
                foreach (var item in items)
                    using (var writer = factory.CreateWriter(item)) writer.Write(stream);
            }

            Console.WriteLine(JsonSerializer.Serialize(new { ok = true, @out = outPath, items = items.Count, bytes = new FileInfo(outPath).Length }));
            return 0;
        }
        catch (InvalidInput e) { return Fail(e.Message); }
        catch (JsonException e) { return Fail($"invalid JSON: {e.Message}"); }
        catch (IOException e) { return Fail(e.Message); }
    }

    static int Fail(string message)
    {
        Console.Error.WriteLine($"ERROR: {message}");
        return 1;
    }

    static Guid ParseGuid(string? value, string what) =>
        Guid.TryParse(value, out var g) ? g : throw new InvalidInput($"{what}: '{value}' is not a valid GUID");

    static TransferredItem Build(ItemIn src, int index)
    {
        string at = $"items[{index}]";
        var item = new TransferredItem
        {
            Id = ParseGuid(src.Id, $"{at}.id"),
            ParentId = ParseGuid(src.ParentId, $"{at}.parentId"),
            TemplateId = ParseGuid(src.TemplateId, $"{at}.templateId"),
            MasterId = string.IsNullOrEmpty(src.MasterId) ? Guid.Empty : ParseGuid(src.MasterId, $"{at}.masterId"),
            Name = string.IsNullOrWhiteSpace(src.Name) ? throw new InvalidInput($"{at}.name is required") : src.Name,
            TimeStamp = DateTime.UtcNow.Ticks,
        };

        var versions = new List<(string Lang, int Ver)>();
        var present = new HashSet<(Guid, string, int)>();
        for (int f = 0; f < (src.Fields?.Count ?? 0); f++)
        {
            var fld = src.Fields![f];
            string fat = $"{at}.fields[{f}]";
            var id = ParseGuid(fld.Id, $"{fat}.id");
            string value = fld.Value ?? string.Empty;
            switch (fld.Scope?.ToLowerInvariant())
            {
                case "shared":
                    item.Fields.Add(new SharedTransferredField(id, value));
                    break;
                case "unversioned":
                    item.Fields.Add(new UnversionedTransferredField(id, value, RequireLanguage(fld, fat)));
                    break;
                case "versioned":
                    string lang = RequireLanguage(fld, fat);
                    int ver = fld.Version is >= 1 ? fld.Version.Value : throw new InvalidInput($"{fat}.version must be an integer >= 1 for versioned fields");
                    item.Fields.Add(new VersionedTransferredField(id, value, lang, ver));
                    if (!versions.Contains((lang, ver))) versions.Add((lang, ver));
                    present.Add((id, lang, ver));
                    break;
                default:
                    throw new InvalidInput($"{fat}.scope '{fld.Scope}' must be shared, unversioned or versioned");
            }
        }

        // Like TransferredItemBuilder: every version gets __Created/__Updated/__Revision
        // (items without __Revision are ignored by the publish engine). No versioned fields -> en v1.
        if (versions.Count == 0) versions.Add(("en", 1));
        string now = DateTime.UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'");
        foreach (var (lang, ver) in versions)
        {
            if (!present.Contains((CreatedId, lang, ver))) item.Fields.Add(new VersionedTransferredField(CreatedId, now, lang, ver));
            if (!present.Contains((UpdatedId, lang, ver))) item.Fields.Add(new VersionedTransferredField(UpdatedId, now, lang, ver));
            if (!present.Contains((RevisionId, lang, ver)))
                item.Fields.Add(new VersionedTransferredField(RevisionId, Guid.NewGuid().ToString("D"), lang, ver));
        }
        return item;
    }

    static string RequireLanguage(FieldIn fld, string at) =>
        string.IsNullOrWhiteSpace(fld.Language) ? throw new InvalidInput($"{at}.language is required for {fld.Scope} fields") : fld.Language;

    // Parent-before-child (Kahn): items whose parent is outside the file first, in input order.
    static List<TransferredItem> TopoSort(List<TransferredItem> items)
    {
        var ids = new HashSet<Guid>();
        foreach (var i in items)
            if (!ids.Add(i.Id)) throw new InvalidInput($"duplicate item id {i.Id:B}");

        var queue = new Queue<TransferredItem>(items.Where(i => !ids.Contains(i.ParentId)));
        var sorted = new List<TransferredItem>(items.Count);
        while (queue.Count > 0)
        {
            var parent = queue.Dequeue();
            sorted.Add(parent);
            foreach (var child in items.Where(i => i.ParentId == parent.Id)) queue.Enqueue(child);
        }
        if (sorted.Count != items.Count) throw new InvalidInput("items contain a parentId cycle");
        return sorted;
    }
}
