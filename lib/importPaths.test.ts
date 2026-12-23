/**
 * Assertion suite for lib/importPaths.ts. No test framework — run with
 * `npm run test:import`, which compiles this with the tsc that already ships
 * as a devDependency and executes it on node.
 *
 * Add a case here for every parsing bug you fix.
 */
import * as P from "./importPaths";
import type { DataTree } from "./types";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}

// --- normalizeItemPath: the case-fix is the whole point
eq("case-fix prefix", P.normalizeItemPath("/Sitecore/content/Home"), "/sitecore/content/Home");
eq("preserves later casing", P.normalizeItemPath("/SITECORE/Content/MySite"), "/sitecore/Content/MySite");
eq("backslashes", P.normalizeItemPath("\\sitecore\\content\\Home"), "/sitecore/content/Home");
eq("collapse+trailing", P.normalizeItemPath("/sitecore//content///Home/"), "/sitecore/content/Home");
eq("strips quotes", P.normalizeItemPath('"/sitecore/content/Home"'), "/sitecore/content/Home");
eq("dedupe key case-insensitive", P.pathKey("/Sitecore/Content/HOME"), "/sitecore/content/home");

// --- aliases
eq("scope alias tree", P.normalizeScope("tree"), "ItemAndDescendants");
eq("scope alias Item only", P.normalizeScope("Item only"), "SingleItem");
eq("scope blank default", P.normalizeScope(""), "SingleItem");
eq("scope garbage", P.normalizeScope("sideways"), null);
eq("merge replace->narrower", P.normalizeMergeStrategy("replace"), "OverrideExistingItem");
eq("merge overridetree", P.normalizeMergeStrategy("Override Tree"), "OverrideExistingTree");
eq("merge latestwin surfaced", P.normalizeMergeStrategy("Latest Win"), "LatestWin");
eq("include x is true", P.normalizeIncludeFlag("x"), true);
eq("include no", P.normalizeIncludeFlag("No"), false);
eq("include garbage", P.normalizeIncludeFlag("maybe"), null);

// --- delimiter detection: Excel paste is TSV
eq("tsv detected", P.detectDelimiter("a\tb\tc\nd\te\tf").delimiter, "\t");
eq("csv detected", P.detectDelimiter("a,b,c\nd,e,f").delimiter, ",");
eq("bare column -> singleColumn",
  P.detectDelimiter("/sitecore/content/A\n/sitecore/content/B").singleColumn, true);

// --- quoted fields
eq("quoted comma kept",
  P.splitDelimited('a,"b,c",d', ",")[0], ["a", "b,c", "d"]);
eq("escaped quote",
  P.splitDelimited('a,"say ""hi""",b', ",")[0], ["a", 'say "hi"', "b"]);

// --- bare column of paths, no header
{
  const r = P.parseImport("/sitecore/content/A\n/sitecore/content/B\n/Sitecore/content/C");
  eq("bare: 3 ok", r.counts.ok, 3);
  eq("bare: headerDetected false", r.headerDetected, false);
  eq("bare: case-fixed", r.trees[2].ItemPath, "/sitecore/content/C");
  eq("bare: defaults", [r.trees[0].Scope, r.trees[0].MergeStrategy],
    ["SingleItem", "OverrideExistingItem"]);
}

// --- Excel-style TSV paste with header
{
  const text = "ItemPath\tScope\tMergeStrategy\n/sitecore/content/A\ttree\tkeep\n/sitecore/content/B\titem only\toverwrite";
  const r = P.parseImport(text);
  eq("tsv: header detected", r.headerDetected, true);
  eq("tsv: 2 ok", r.counts.ok, 2);
  eq("tsv: aliases resolved",
    [r.trees[0].Scope, r.trees[0].MergeStrategy, r.trees[1].Scope, r.trees[1].MergeStrategy],
    ["ItemAndDescendants", "KeepExistingItem", "SingleItem", "OverrideExistingItem"]);
}

// --- header row NOT treated as header when it contains a path
{
  const r = P.parseImport("/sitecore/content/A,tree,keep");
  eq("no false header", r.headerDetected, false);
  eq("no false header: 1 ok", r.counts.ok, 1);
}

// --- LatestWin blocked
{
  const r = P.parseImport("ItemPath,MergeStrategy\n/sitecore/content/A,LatestWin\n/sitecore/content/B,override");
  eq("latestwin counted", r.counts.blockedLatestWin, 1);
  eq("latestwin is error", r.counts.error, 1);
  eq("latestwin not emitted", r.trees.length, 1);
  eq("latestwin never in trees", r.trees.some(t => t.MergeStrategy === "LatestWin"), false);
}

// --- bad paths, duplicates, excluded, line numbers
{
  const text = [
    "ItemPath,Scope,MergeStrategy,Database,Include,Notes",
    "/sitecore/content/A,tree,override,master,yes,first",
    "content/NoSlash,item,override,master,yes,bad prefix",
    "/sitecore/content/a,item,override,master,yes,dup of row 2",
    "/sitecore/content/D,item,override,master,no,disabled",
    "/sitecore/content/E,sideways,override,master,yes,bad scope",
  ].join("\n");
  const r = P.parseImport(text);
  eq("mixed: ok", r.counts.ok, 1);
  eq("mixed: error", r.counts.error, 2);
  eq("mixed: duplicate", r.counts.duplicate, 1);
  eq("mixed: excluded", r.counts.excluded, 1);
  const bad = r.rows.find(x => x.reasons.includes("bad-path-prefix"));
  eq("mixed: bad prefix on line 3", bad?.line, 3);
  const dup = r.rows.find(x => x.status === "duplicate");
  eq("mixed: dup on line 4", dup?.line, 4);
}

// --- database uniformity
{
  const one = P.parseImport("ItemPath,Database\n/sitecore/content/A,web\n/sitecore/content/B,web");
  eq("db single", [one.databases, one.databaseConflict], [["web"], false]);
  const two = P.parseImport("ItemPath,Database\n/sitecore/content/A,master\n/sitecore/content/B,web");
  eq("db conflict", [two.databases, two.databaseConflict], [["master", "web"], true]);
  const bad = P.parseImport("ItemPath,Database\n/sitecore/content/A,nosuchdb");
  eq("db unknown is error", bad.counts.error, 1);
}

// --- quoted field containing a newline keeps line numbers honest
{
  const r = P.parseImport('ItemPath,Notes\n/sitecore/content/A,"line one\nline two"\n/sitecore/content/B,after');
  eq("multiline quoted: 2 ok", r.counts.ok, 2);
  eq("multiline quoted: second row line 4", r.rows[1].line, 4);
}

// --- comments and blank lines skipped
{
  const r = P.parseImport("# a comment\n\n/sitecore/content/A\n\n# another\n/sitecore/content/B");
  eq("comments skipped", r.counts.ok, 2);
}

// --- append dedupes against existing
{
  const r = P.parseImport("/sitecore/content/A\n/sitecore/content/B", {
    existingPathKeys: new Set([P.pathKey("/sitecore/content/A")]),
  });
  eq("append dedupe", [r.counts.ok, r.counts.duplicate], [1, 1]);
}

// --- validateTrees: shared with the live UI
{
  const input: DataTree[] = [
    { ItemPath: "/sitecore/content/A", Scope: "SingleItem", MergeStrategy: "OverrideExistingItem" },
    { ItemPath: "", Scope: "SingleItem", MergeStrategy: "OverrideExistingItem" },
    { ItemPath: "nope", Scope: "SingleItem", MergeStrategy: "OverrideExistingItem" },
    { ItemPath: "/sitecore/content/a", Scope: "SingleItem", MergeStrategy: "OverrideExistingItem" },
    { ItemPath: "/sitecore/content/C", Scope: "SingleItem", MergeStrategy: "LatestWin" },
  ];
  const v = P.validateTrees(input);
  eq("validate: valid count", v.valid.length, 1);
  eq("validate: blank row no issue", v.issues[1], null);
  eq("validate: bad prefix flagged", v.issues[2]?.reason, "bad-path-prefix");
  eq("validate: dup flagged", v.issues[3]?.reason, "duplicate");
  eq("validate: latestwin blocked", [v.blockedCount, v.issues[4]?.reason],
    [1, "blocked-merge-strategy"]);
  eq("validate: issues index-aligned", v.issues.length, 5);
  const single: DataTree[] = [
    { ItemPath: "/Sitecore/content/X", Scope: "SingleItem", MergeStrategy: "KeepExistingItem" },
  ];
  eq("validate: normalizes on the way out",
    P.validateTrees(single).valid[0].ItemPath, "/sitecore/content/X");
}

// --- CSV round-trip
{
  const trees: DataTree[] = [
    { ItemPath: "/sitecore/content/A", Scope: "ItemAndDescendants", MergeStrategy: "KeepExistingItem" },
    { ItemPath: "/sitecore/content/B", Scope: "SingleItem", MergeStrategy: "OverrideExistingTree" },
  ];
  const back = P.parseImport(P.toCsv(trees, "web"));
  eq("round-trip count", back.counts.ok, 2);
  eq("round-trip identical", back.trees, trees);
  eq("round-trip carries db", back.databases, ["web"]);
}

// --- the shipped template parses cleanly
{
  const r = P.parseImport(P.IMPORT_TEMPLATE_CSV);
  eq("template: 2 ok + 1 excluded", [r.counts.ok, r.counts.excluded, r.counts.error], [2, 1, 0]);
  eq("template: quoted comma survived", r.rows[0].notes, "Homepage, plus all descendants");
}

// --- validateTrees rejects unknown enums from hand-crafted API bodies
{
  const v = P.validateTrees([
    { ItemPath: "/sitecore/content/A", Scope: "ItemAndChildren" as never, MergeStrategy: "KeepExistingItem" },
    { ItemPath: "/sitecore/content/B", Scope: "SingleItem", MergeStrategy: "Replace" as never },
    { ItemPath: "/sitecore/content/C", Scope: "ItemAndDescendants", MergeStrategy: "OverrideExistingTree" },
    { ItemPath: "/sitecore/content/D", Scope: "SingleItem", MergeStrategy: "LatestWin" },
  ]);
  eq("bad scope rejected", v.issues[0]?.reason, "unknown-scope");
  eq("bad merge strategy rejected", v.issues[1]?.reason, "unknown-merge-strategy");
  eq("valid row kept", v.valid.map((t) => t.ItemPath), ["/sitecore/content/C"]);
  eq("LatestWin keeps its own reason and count", [v.issues[3]?.reason, v.blockedCount], ["blocked-merge-strategy", 1]);
}

// --- 300 rows
{
  const many = Array.from({ length: 300 }, (_, i) => `/sitecore/content/Item${i}`).join("\n");
  const r = P.parseImport(many);
  eq("300 rows", r.counts.ok, 300);
}

console.log(fails ? `\n${fails} FAILURE(S)` : "\nall passed");
process.exit(fails ? 1 : 0);
