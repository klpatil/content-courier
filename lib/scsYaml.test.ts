/**
 * Assertion suite for lib/scsYaml.ts. No test framework — run with `npm run test:local`.
 *
 * Golden cases are real item files written by the Sitecore CLI (see the provenance note in
 * scsYaml.ts), with user names in __Owner/__Created by/__Updated by redacted to
 * `sitecore\author@example.com` (same character classes, so the scalar style is unchanged).
 * Fields and versions are deliberately fed in shuffled order. Expected text is compared with
 * LF line endings: the CLI writes CRLF on Windows but the repository stores LF (git autocrlf);
 * the `eol: "\r\n"` option is tested separately.
 */
import * as Y from "./scsYaml";
import type { ExtractedItem, ExtractRoot } from "./extractTypes";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}
function throws(label: string, fn: () => unknown, re: RegExp) {
  try { fn(); fails++; console.log(`FAIL ${label}\n  did not throw`); }
  catch (e) {
    const m = (e as Error).message;
    if (re.test(m)) console.log(`ok   ${label}`);
    else { fails++; console.log(`FAIL ${label}\n  threw ${JSON.stringify(m)}\n  expected ${re}`); }
  }
}
const doc = (lines: string[]) => "﻿" + lines.join("\n") + "\n";

// ---------------------------------------------------------------------------------------
// Mappings
// ---------------------------------------------------------------------------------------
eq("keep -> CreateOnly", Y.mergeToPushOperations("KeepExistingItem"), "CreateOnly");
eq("override item -> CreateAndUpdate", Y.mergeToPushOperations("OverrideExistingItem"), "CreateAndUpdate");
eq("override tree -> CreateUpdateAndDelete", Y.mergeToPushOperations("OverrideExistingTree"), "CreateUpdateAndDelete");
throws("LatestWin throws", () => Y.mergeToPushOperations("LatestWin" as never), /LatestWin/);
throws("unknown merge throws", () => Y.mergeToPushOperations("Sideways" as never), /Unsupported/);
eq("scope single", Y.scopeToScs("SingleItem"), "SingleItem");
eq("scope tree", Y.scopeToScs("ItemAndDescendants"), "ItemAndDescendants");
throws("scope DescendantsOnly not offered", () => Y.scopeToScs("DescendantsOnly" as never), /Unsupported scope/);

// ---------------------------------------------------------------------------------------
// Scalar styles (rules derived from the corpus; see scsYaml.ts header)
// ---------------------------------------------------------------------------------------
const styles: [string, string, string][] = [
  ["plain word", "Typography", "plain"],
  ["timestamp plain", "20260520T043052Z", "plain"],
  ["number plain", "300", "plain"],
  ["empty plain (nothing after 'Key: ')", "", "plain"],
  ["hash mid-value stays plain", "Earns #2 Position", "plain"],
  ["leading space stays plain", " Job Title", "plain"],
  ["trailing space stays plain", "Social Site Url ", "plain"],
  ["ampersand/parens plain", "Fraud Prevention & Detection (EU)", "plain"],
  ["xml without quotes plain", "<r />", "plain"],
  ["dollar token plain", "$name", "plain"],
  ["star plain", "*", "plain"],
  ["email plain", "someone@example.com", "plain"],
  ["single quote mid plain", "Mr. Luber's work", "plain"],
  ["guid quoted (dash)", "d22612db-8d9e-4e93-a466-f202261dfae9", "quoted"],
  ["region language quoted", "en-US", "quoted"],
  ["colon quoted", "Filter By:", "quoted"],
  ["url quoted", "https://example.com/a", "quoted"],
  ["braced guid quoted", "{72E4178E-14EA-4A0D-927B-A62052E80C2C}", "quoted"],
  ["curly token quoted", "{count} Results", "quoted"],
  ["brackets quoted", "query:./*[@@templatename='X']", "quoted"],
  ["question quoted", "a?b", "quoted"],
  ["bang quoted", "Hi!", "quoted"],
  ["pipe quoted", "a|b", "quoted"],
  ["leading hash quoted (conservative)", "#fff", "quoted"],
  ["leading single quote quoted (conservative)", "'x'", "quoted"],
  ["backslash block", "sitecore\\admin", "block"],
  ["double quote block", "<div class=\"x\">", "block"],
  ["newline block", "a\nb", "block"],
  ["tab block", "a\tb", "block"],
  ["bell char block", "a\u0007b", "block"],
  ["line separator block (conservative)", "a b", "block"],
];
for (const [label, v, s] of styles) eq(`style: ${label}`, Y.scalarStyle(v), s);

// ---------------------------------------------------------------------------------------
// Tricky values rendered in context
// ---------------------------------------------------------------------------------------
const base: ExtractedItem = {
  id: "4DDC3FDD-D784-4B92-82B2-044390A89514", // upper-case on purpose: must come out lower-case
  parentId: "{11dc9c26-2b4e-4796-839e-7bb82c24c239}", // braces stripped
  templateId: "12f55051-a854-43dd-9946-31847add4c83",
  masterId: null,
  name: "T",
  path: "/sitecore/content/Site/Home/T",
  database: "master",
  fields: [],
  versions: [],
};
{
  const y = Y.renderItemYaml({
    ...base,
    fields: [
      { id: "00000000-0000-0000-0000-0000000000b1", hint: "Multi", value: "line1\n\n  indented\nlast", scope: "shared" },
      { id: "00000000-0000-0000-0000-0000000000b2", hint: "Crlf", value: "a\r\nb", scope: "shared" },
      { id: "00000000-0000-0000-0000-0000000000b3", hint: "TrailingNl", value: "x\\y\n", scope: "shared" },
      { id: "00000000-0000-0000-0000-0000000000a1", hint: "Empty", value: "", scope: "shared" },
      { id: "00000000-0000-0000-0000-0000000000a2", hint: "Text-Color", value: "dash-ed", scope: "shared" },
    ],
  });
  eq("tricky values", y, doc([
    "---",
    'ID: "4ddc3fdd-d784-4b92-82b2-044390a89514"',
    'Parent: "11dc9c26-2b4e-4796-839e-7bb82c24c239"',
    'Template: "12f55051-a854-43dd-9946-31847add4c83"',
    "Path: /sitecore/content/Site/Home/T",
    "SharedFields:",
    '- ID: "00000000-0000-0000-0000-0000000000a1"',
    "  Hint: Empty",
    "  Value: ",
    '- ID: "00000000-0000-0000-0000-0000000000a2"',
    '  Hint: "Text-Color"',
    '  Value: "dash-ed"',
    '- ID: "00000000-0000-0000-0000-0000000000b1"',
    "  Hint: Multi",
    "  Value: |",
    "    line1",
    "    ",
    "      indented",
    "    last",
    '- ID: "00000000-0000-0000-0000-0000000000b2"',
    "  Hint: Crlf",
    "  Value: |",
    "    a",
    "    b",
    '- ID: "00000000-0000-0000-0000-0000000000b3"',
    "  Hint: TrailingNl",
    "  Value: |",
    "    x\\y",
    "    ",
  ]));
}
{
  // Block scalar at the top level (path with a double quote) and in a "- Language:" entry.
  const y = Y.renderItemYaml({ ...base, path: '/sitecore/content/a"b' });
  eq("top-level block indent", y.split("\n").slice(4, 6), ["Path: |", '  /sitecore/content/a"b']);
}
{
  // A lone CR must become a block line break, never stay raw inside an indented line.
  const y = Y.renderItemYaml({
    ...base,
    fields: [{ id: "00000000-0000-0000-0000-0000000000c1", hint: "LoneCr", value: "a\rb\r\nc", scope: "shared" }],
  });
  eq("lone CR: no raw CR in output", y.includes("\r"), false);
  const lines = y.split("\n");
  const at = lines.findIndex((l) => l.endsWith("Value: |"));
  const pad = " ".repeat(lines[at].indexOf("Value") + 2);
  eq("lone CR: split into indented block lines", lines.slice(at + 1, at + 4), [pad + "a", pad + "b", pad + "c"]);
}
{
  // Unversioned fields in a language that has no versions; versions without fields;
  // language and version ordering; versioned field ordering.
  const y = Y.renderItemYaml({
    ...base,
    versions: [{ language: "en", version: 10 }, { language: "en", version: 2 }, { language: "da", version: 1 }],
    fields: [
      { id: "00000000-0000-0000-0000-000000000002", hint: "B", value: "b", scope: "versioned", language: "en", version: 2 },
      { id: "00000000-0000-0000-0000-000000000001", hint: "A", value: "a", scope: "versioned", language: "en", version: 2 },
      { id: "00000000-0000-0000-0000-000000000003", hint: "U", value: "u", scope: "unversioned", language: "ja-JP" },
    ],
  });
  eq("languages/versions", y.split("\n").slice(5), [
    "Languages:",
    "- Language: da",
    "  Versions:",
    "  - Version: 1",
    "- Language: en",
    "  Versions:",
    "  - Version: 2",
    "    Fields:",
    '    - ID: "00000000-0000-0000-0000-000000000001"',
    "      Hint: A",
    "      Value: a",
    '    - ID: "00000000-0000-0000-0000-000000000002"',
    "      Hint: B",
    "      Value: b",
    "  - Version: 10",
    '- Language: "ja-JP"',
    "  Fields:",
    '  - ID: "00000000-0000-0000-0000-000000000003"',
    "    Hint: U",
    "    Value: u",
    "",
  ]);
}
eq("no languages -> no Languages key", Y.renderItemYaml(base).split("\n").length, 6);
eq("null GUID branch omitted", Y.renderItemYaml({ ...base, masterId: "00000000-0000-0000-0000-000000000000" }).includes("BranchID"), false);
eq("branch rendered after Path", Y.renderItemYaml({ ...base, masterId: "30235F43-6242-4107-87ab-5267e34edf0c" }).split("\n")[5],
  'BranchID: "30235f43-6242-4107-87ab-5267e34edf0c"');
eq("CRLF option", Y.renderItemYaml(base, { eol: "\r\n" }).endsWith("Path: /sitecore/content/Site/Home/T\r\n"), true);
eq("deterministic", Y.renderItemYaml(base), Y.renderItemYaml({ ...base }));
throws("bad guid", () => Y.renderItemYaml({ ...base, id: "nope" }), /Invalid GUID/);
throws("duplicate field", () => Y.renderItemYaml({ ...base, fields: [
  { id: "00000000-0000-0000-0000-000000000001", hint: "A", value: "", scope: "shared" },
  { id: "00000000-0000-0000-0000-000000000001", hint: "A", value: "", scope: "shared" },
] }), /Duplicate field/);
throws("versioned without version", () => Y.renderItemYaml({ ...base, fields: [
  { id: "00000000-0000-0000-0000-000000000001", hint: "A", value: "", scope: "versioned", language: "en" },
] }), /Invalid version/);
throws("unversioned without language", () => Y.renderItemYaml({ ...base, fields: [
  { id: "00000000-0000-0000-0000-000000000001", hint: "A", value: "", scope: "unversioned" },
] }), /Invalid language/);
throws("relative path", () => Y.renderItemYaml({ ...base, path: "sitecore/x" }), /absolute path/);

// ---------------------------------------------------------------------------------------
// File names
// ---------------------------------------------------------------------------------------
eq("fname plain", Y.fileNameForItem("Data - EMEA"), "Data - EMEA");
eq("fname $ -> #", Y.fileNameForItem("$name"), "#name");
eq("fname * -> #", Y.fileNameForItem("*"), "#");
eq("fname windows-invalid -> #", Y.fileNameForItem('a:b?c"d<e>f|g'), "a#b#c#d#e#f#g");
eq("fname trailing space/dot trimmed", Y.fileNameForItem("MySite . "), "MySite");
eq("fname reserved", Y.fileNameForItem("CON"), "#CON");
eq("fname keeps unicode/&/,/()", Y.fileNameForItem("Étude & Co, (1)"), "Étude & Co, (1)");

// ---------------------------------------------------------------------------------------
// Module rendering
// ---------------------------------------------------------------------------------------
const mk = (path: string, id: string, extra: Partial<ExtractedItem> = {}): ExtractedItem =>
  ({ ...base, id, path, name: path.split("/").pop()!, ...extra });
const roots: ExtractRoot[] = [
  { path: "/sitecore/content/Site/Home/Data-migrate", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
  { path: "/sitecore/content/Site/Data", scope: "ItemAndDescendants", mergeStrategy: "OverrideExistingTree" },
  { path: "/sitecore/content/Site/Data/Sub", scope: "ItemAndDescendants", mergeStrategy: "OverrideExistingItem" },
  { path: "/sitecore/content/Other/Data", scope: "SingleItem", mergeStrategy: "OverrideExistingItem" },
];
{
  const items = [
    mk("/sitecore/content/Site/Data/Sub/Deep/$name", "00000000-0000-0000-0000-000000000005"),
    mk("/sitecore/content/Site/Home/Data-migrate", "00000000-0000-0000-0000-000000000001"),
    mk("/sitecore/content/site/data/Child", "00000000-0000-0000-0000-000000000003"), // case-insensitive prefix
    mk("/sitecore/content/Site/Data", "00000000-0000-0000-0000-000000000002"),
    mk("/sitecore/content/Site/Data/Sub", "00000000-0000-0000-0000-000000000004"),
    mk("/sitecore/content/Other/Data", "00000000-0000-0000-0000-000000000006"),
  ];
  const m = Y.renderScsModule({ namespace: "ContentCourier.Test-1", roots, items });
  eq("module file name", m.moduleFileName, "ContentCourier.Test-1.module.json");
  eq("module json", JSON.parse(m.moduleJson), {
    namespace: "ContentCourier.Test-1",
    items: {
      path: "items",
      includes: [
        { name: "data-migrate", path: "/sitecore/content/Site/Home/Data-migrate", scope: "SingleItem", allowedPushOperations: "CreateOnly", maxRelativePathLength: 100 },
        { name: "data", path: "/sitecore/content/Site/Data", scope: "ItemAndDescendants", allowedPushOperations: "CreateUpdateAndDelete", maxRelativePathLength: 100 },
        { name: "sub", path: "/sitecore/content/Site/Data/Sub", scope: "ItemAndDescendants", allowedPushOperations: "CreateAndUpdate", maxRelativePathLength: 100 },
        { name: "data-2", path: "/sitecore/content/Other/Data", scope: "SingleItem", allowedPushOperations: "CreateAndUpdate", maxRelativePathLength: 100 },
      ],
    },
  });
  eq("module json formatting", m.moduleJson.startsWith('{\n  "namespace": "ContentCourier.Test-1",\n') && m.moduleJson.endsWith("}\n"), true);
  eq("file layout (sorted, longest-prefix include, name mapping)", m.files.map((f) => f.relPath), [
    "items/data-2/Data.yml",
    "items/data-migrate/Data-migrate.yml",
    "items/data/Data.yml",
    "items/data/data/Child.yml", // folder names follow the item's own path casing
    "items/sub/Sub.yml",
    "items/sub/Sub/Deep/#name.yml",
  ]);
  eq("file content is the item yaml", m.files[1].content, Y.renderItemYaml(items[1]));
  eq("no warnings", m.warnings, []);
  eq("deterministic module", JSON.stringify(Y.renderScsModule({ namespace: "ContentCourier.Test-1", roots, items: [...items].reverse() })), JSON.stringify(m));
}
{
  const m = Y.renderScsModule({ namespace: "A", roots: [roots[0]], items: [], database: "web" });
  eq("database only when not master", JSON.parse(m.moduleJson).items.includes[0].database, "web");
  const m2 = Y.renderScsModule({ namespace: "A", roots: [roots[0]], items: [], database: "master" });
  eq("master omitted", "database" in JSON.parse(m2.moduleJson).items.includes[0], false);
}
{
  // Long paths: documented rule aliases (verified black-box with `ser validate`).
  const seg = (i: number) => `A fairly long segment name ${i}`; // 28 chars
  const chain: ExtractedItem[] = [mk("/sitecore/content/Site/Data", "00000000-0000-0000-0000-000000000100")];
  for (let i = 0; i < 6; i++) chain.push(mk(chain[chain.length - 1].path + "/" + seg(i), `00000000-0000-0000-0000-00000000010${i + 1}`));
  chain.push(mk(chain[3].path + "/Sibling", "00000000-0000-0000-0000-000000000200"));
  const m = Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [...chain].reverse() });
  const inc = JSON.parse(m.moduleJson).items.includes[0];
  eq("alias rules (no scope; paths relative to the include)", inc.rules, [
    { path: "/" + [seg(0), seg(1), seg(2)].join("/"), alias: "cc1" },
    { path: "/" + [seg(0), seg(1), seg(2), seg(3), seg(4)].join("/"), alias: "cc2" },
  ]);
  eq("aliased layout", m.files.map((f) => f.relPath), [
    "items/data/Data.yml",
    `items/data/Data/${seg(0)}.yml`,
    `items/data/Data/${seg(0)}/${seg(1)}.yml`,
    `items/data/cc1/${seg(2)}.yml`,
    `items/data/cc1/${seg(2)}/${seg(3)}.yml`,
    `items/data/cc1/${seg(2)}/Sibling.yml`,
    `items/data/cc2/${seg(4)}.yml`,
    `items/data/cc2/${seg(4)}/${seg(5)}.yml`,
  ]);
  eq("alias warning", m.warnings?.length, 1);
  const wide = Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: chain, maxRelativeItemPathLength: 300 });
  const wideInc = JSON.parse(wide.moduleJson).items.includes[0];
  eq("custom limit -> include maxRelativePathLength, no aliases", [wideInc.maxRelativePathLength, "rules" in wideInc], [300, false]);
  eq("custom limit -> plain layout", wide.files.some((f) => f.relPath === `items/data/Data/${[0, 1, 2, 3, 4, 5].map(seg).join("/")}.yml`), true);
  throws("single name longer than the limit", () => Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [mk("/sitecore/content/Site/Data/" + "x".repeat(120), "00000000-0000-0000-0000-000000000300")] }), /too long/);
  throws("silly limit", () => Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [], maxRelativeItemPathLength: 5 }), /maxRelativeItemPathLength/);
  // An alias never collides with the root item's own folder name.
  const r2: ExtractRoot = { path: "/sitecore/content/cc1", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" };
  const c2: ExtractedItem[] = [mk("/sitecore/content/cc1", "00000000-0000-0000-0000-000000000400")];
  for (let i = 0; i < 4; i++) c2.push(mk(c2[c2.length - 1].path + "/" + seg(i), `00000000-0000-0000-0000-00000000040${i + 1}`));
  eq("alias skips root folder name", JSON.parse(Y.renderScsModule({ namespace: "A", roots: [r2], items: c2 }).moduleJson).items.includes[0].rules[0].alias, "cc2");
}
throws("LatestWin root throws", () => Y.renderScsModule({ namespace: "A", roots: [{ ...roots[0], mergeStrategy: "LatestWin" as never }], items: [] }), /LatestWin/);
throws("item outside roots", () => Y.renderScsModule({ namespace: "A", roots, items: [mk("/sitecore/content/Nope", "00000000-0000-0000-0000-000000000001")] }), /outside every root/);
throws("child of SingleItem root is outside", () => Y.renderScsModule({ namespace: "A", roots: [roots[0]], items: [mk("/sitecore/content/Site/Home/Data-migrate/Child", "00000000-0000-0000-0000-000000000001")] }), /outside every root/);
throws("prefix must be segment-aligned", () => Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [mk("/sitecore/content/Site/DataX", "00000000-0000-0000-0000-000000000001")] }), /outside every root/);
throws("namespace with space", () => Y.renderScsModule({ namespace: "Bad Name", roots, items: [] }), /Invalid namespace/);
throws("namespace leading dot", () => Y.renderScsModule({ namespace: ".x", roots, items: [] }), /Invalid namespace/);
throws("namespace underscore", () => Y.renderScsModule({ namespace: "a_b", roots, items: [] }), /Invalid namespace/);
throws("no roots", () => Y.renderScsModule({ namespace: "A", roots: [], items: [] }), /root/);
throws("duplicate root", () => Y.renderScsModule({ namespace: "A", roots: [roots[1], { ...roots[1], path: "/sitecore/content/site/data/" }], items: [] }), /Duplicate root/);
throws("duplicate item id", () => Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [
  mk("/sitecore/content/Site/Data", "00000000-0000-0000-0000-000000000001"),
  mk("/sitecore/content/Site/Data/X", "00000000-0000-0000-0000-000000000001"),
] }), /Duplicate item ID/);
throws("sibling name clash", () => Y.renderScsModule({ namespace: "A", roots: [roots[1]], items: [
  mk("/sitecore/content/Site/Data/$a", "00000000-0000-0000-0000-000000000001"),
  mk("/sitecore/content/Site/Data/*a", "00000000-0000-0000-0000-000000000002"),
] }), /same file/);

// ---------------------------------------------------------------------------------------
// Golden files (real CLI output, redacted; see header)
// ---------------------------------------------------------------------------------------
interface Golden { label: string; item: ExtractedItem; expected: string[] }
const goldens: Golden[] = [
  {
    label: "quoted path, version without fields (Headings - EMEA.yml)",
    item: {
      id: "419d4a99-a5b4-4721-9054-ca1bd4d333f4", parentId: "eb41b63d-e445-4990-b3b1-c1ebcea9273e", templateId: "47e95bdb-20fd-4bf0-acc1-fc18f6f78205",
      masterId: null, name: "Headings - EMEA", database: "master",
      path: "/sitecore/content/MyTenant/MySite/Data/Data - EMEA/Headings - EMEA",
      versions: [{"language":"en","version":1}],
      fields: [

      ],
    },
    expected: [
      "---",
      "ID: \"419d4a99-a5b4-4721-9054-ca1bd4d333f4\"",
      "Parent: \"eb41b63d-e445-4990-b3b1-c1ebcea9273e\"",
      "Template: \"47e95bdb-20fd-4bf0-acc1-fc18f6f78205\"",
      "Path: \"/sitecore/content/MyTenant/MySite/Data/Data - EMEA/Headings - EMEA\"",
      "Languages:",
      "- Language: en",
      "  Versions:",
      "  - Version: 1",
    ],
  },
  {
    label: "two languages incl. region code, backslash blocks (Business Units.yml)",
    item: {
      id: "d06e787c-045c-4500-bd36-c591edfcc39b", parentId: "83f606e2-c6a1-47db-8081-26f6301cc1cf", templateId: "b6c832ba-411b-415a-8d8c-7dc896d0d76a",
      masterId: null, name: "Business Units", database: "master",
      path: "/sitecore/content/MyTenant/MySite/Settings/Global Options/Business Units",
      versions: [{"language":"en","version":1},{"language":"en-US","version":1}],
      fields: [
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"bc67f50e-1ae7-4a8b-8e48-f80befd0589e","scope":"versioned","language":"en","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20260520T043052Z","scope":"versioned","language":"en","version":1},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260521T052024Z","scope":"versioned","language":"en-US","version":1},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260520T044412Z","scope":"versioned","language":"en","version":1},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"a8aa094b-fdee-490f-b268-6b008de3ccf9","scope":"versioned","language":"en-US","version":1},
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20260521T052024Z","scope":"versioned","language":"en-US","version":1},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\ai","scope":"versioned","language":"en","version":1},
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
      ],
    },
    expected: [
      "---",
      "ID: \"d06e787c-045c-4500-bd36-c591edfcc39b\"",
      "Parent: \"83f606e2-c6a1-47db-8081-26f6301cc1cf\"",
      "Template: \"b6c832ba-411b-415a-8d8c-7dc896d0d76a\"",
      "Path: /sitecore/content/MyTenant/MySite/Settings/Global Options/Business Units",
      "Languages:",
      "- Language: en",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20260520T043052Z",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"bc67f50e-1ae7-4a8b-8e48-f80befd0589e\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\ai",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260520T044412Z",
      "- Language: \"en-US\"",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20260521T052024Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"a8aa094b-fdee-490f-b268-6b008de3ccf9\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260521T052024Z",
    ],
  },
  {
    label: "unversioned fields (HeroBanner Folder.yml)",
    item: {
      id: "23a28d1f-0bcd-4681-a7e0-68d9a01eb880", parentId: "be74c295-2a6a-430a-a92a-9557593251d5", templateId: "1e57e9a2-4920-4c02-9d5e-847e64ce5619",
      masterId: null, name: "HeroBanner Folder", database: "master",
      path: "/sitecore/content/MyTenant/MySite/Data/HeroBanner Folder",
      versions: [{"language":"en","version":1}],
      fields: [
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260303T125653Z","scope":"versioned","language":"en","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20260303T125638Z","scope":"versioned","language":"en","version":1},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"d4f5a28c-85d5-4996-bf08-07715d9ecdd8","scope":"versioned","language":"en","version":1},
        {"id":"30e85e5d-e00a-4864-b358-7624d511deb4","hint":"__Unversioned revision","value":"e52b7fab-16df-46cd-a9dd-7f788042e297","scope":"unversioned","language":"en"},
        {"id":"b5e02ad9-d56f-4c41-a065-a133db87bdeb","hint":"__Display name","value":"HeroBanner Folder","scope":"unversioned","language":"en"},
      ],
    },
    expected: [
      "---",
      "ID: \"23a28d1f-0bcd-4681-a7e0-68d9a01eb880\"",
      "Parent: \"be74c295-2a6a-430a-a92a-9557593251d5\"",
      "Template: \"1e57e9a2-4920-4c02-9d5e-847e64ce5619\"",
      "Path: /sitecore/content/MyTenant/MySite/Data/HeroBanner Folder",
      "Languages:",
      "- Language: en",
      "  Fields:",
      "  - ID: \"30e85e5d-e00a-4864-b358-7624d511deb4\"",
      "    Hint: __Unversioned revision",
      "    Value: \"e52b7fab-16df-46cd-a9dd-7f788042e297\"",
      "  - ID: \"b5e02ad9-d56f-4c41-a065-a133db87bdeb\"",
      "    Hint: __Display name",
      "    Value: HeroBanner Folder",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20260303T125638Z",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"d4f5a28c-85d5-4996-bf08-07715d9ecdd8\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260303T125653Z",
    ],
  },
  {
    label: "BranchID + shared {GUID} value (Custom.yml)",
    item: {
      id: "060f0477-fac8-4e9f-8fe2-376c0ff913ba", parentId: "76e6d8c7-1f93-4712-872b-da3c96b808f2", templateId: "a87a00b1-e6db-45ab-8b54-636fec3b5523",
      masterId: "30235f43-6242-4107-87ab-5267e34edf0c", name: "Custom", database: "master",
      path: "/sitecore/system/Field types/Custom",
      versions: [{"language":"en","version":1}],
      fields: [
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20240823T093327Z","scope":"versioned","language":"en","version":1},
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"c5e50462-6615-4c0a-8fed-4a82b55edae9","scope":"versioned","language":"en","version":1},
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20240823T093327Z","scope":"versioned","language":"en","version":1},
        {"id":"f6d8a61c-2f84-4401-bd24-52d2068172bc","hint":"__Originator","value":"{72E4178E-14EA-4A0D-927B-A62052E80C2C}","scope":"shared"},
      ],
    },
    expected: [
      "---",
      "ID: \"060f0477-fac8-4e9f-8fe2-376c0ff913ba\"",
      "Parent: \"76e6d8c7-1f93-4712-872b-da3c96b808f2\"",
      "Template: \"a87a00b1-e6db-45ab-8b54-636fec3b5523\"",
      "Path: /sitecore/system/Field types/Custom",
      "BranchID: \"30235f43-6242-4107-87ab-5267e34edf0c\"",
      "SharedFields:",
      "- ID: \"f6d8a61c-2f84-4401-bd24-52d2068172bc\"",
      "  Hint: __Originator",
      "  Value: \"{72E4178E-14EA-4A0D-927B-A62052E80C2C}\"",
      "Languages:",
      "- Language: en",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20240823T093327Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"c5e50462-6615-4c0a-8fed-4a82b55edae9\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20240823T093327Z",
    ],
  },
  {
    label: "multi-line __Renderings XML + empty values (__Standard Values.yml)",
    item: {
      id: "998a723a-13f7-4645-8922-377368514537", parentId: "4cc0f985-c654-4dcb-8333-a47e39be6416", templateId: "4cc0f985-c654-4dcb-8333-a47e39be6416",
      masterId: null, name: "__Standard Values", database: "master",
      path: "/sitecore/templates/Project/MyTenant/Expert Page/__Standard Values",
      versions: [{"language":"en","version":1}],
      fields: [
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"","scope":"versioned","language":"en","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"d5215b39-da4d-4c72-afa4-648846574de2","scope":"versioned","language":"en","version":1},
        {"id":"f1a1fe9e-a60c-4ddb-a3a0-bb5b29fe732e","hint":"__Renderings","value":"<r xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\">\n  <d\n    id=\"{FE5D7FDF-89C0-4D99-9AA3-B5FBD009C9F3}\"\n    l=\"{96E5F4BA-A2CF-4A4C-A4E7-64DA88226362}\" />\n</r>","scope":"shared"},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260825T120120Z","scope":"versioned","language":"en","version":1},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\Admin","scope":"versioned","language":"en","version":1},
        {"id":"deea5394-ecb4-4fb6-ab36-7276e41e66e7","hint":"HideBreadcrumb","value":"","scope":"shared"},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20260420T100402Z","scope":"versioned","language":"en","version":1},
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"","scope":"versioned","language":"en","version":1},
        {"id":"dbbbeca1-21c7-4906-9dd2-493c1efa59a2","hint":"__Shared revision","value":"ca397e82-6760-430d-9a29-83b7c730fa8c","scope":"shared"},
      ],
    },
    expected: [
      "---",
      "ID: \"998a723a-13f7-4645-8922-377368514537\"",
      "Parent: \"4cc0f985-c654-4dcb-8333-a47e39be6416\"",
      "Template: \"4cc0f985-c654-4dcb-8333-a47e39be6416\"",
      "Path: /sitecore/templates/Project/MyTenant/Expert Page/__Standard Values",
      "SharedFields:",
      "- ID: \"dbbbeca1-21c7-4906-9dd2-493c1efa59a2\"",
      "  Hint: __Shared revision",
      "  Value: \"ca397e82-6760-430d-9a29-83b7c730fa8c\"",
      "- ID: \"deea5394-ecb4-4fb6-ab36-7276e41e66e7\"",
      "  Hint: HideBreadcrumb",
      "  Value: ",
      "- ID: \"f1a1fe9e-a60c-4ddb-a3a0-bb5b29fe732e\"",
      "  Hint: __Renderings",
      "  Value: |",
      "    <r xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\">",
      "      <d",
      "        id=\"{FE5D7FDF-89C0-4D99-9AA3-B5FBD009C9F3}\"",
      "        l=\"{96E5F4BA-A2CF-4A4C-A4E7-64DA88226362}\" />",
      "    </r>",
      "Languages:",
      "- Language: en",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20260420T100402Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: ",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: ",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"d5215b39-da4d-4c72-afa4-648846574de2\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\Admin",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260825T120120Z",
    ],
  },
  {
    label: "multiple versions (Page Metadata.yml)",
    item: {
      id: "a9e95539-1b83-4f1a-a6ae-e703615f9232", parentId: "26bd001b-e13a-4031-8420-9914be48c0c9", templateId: "e269fbb5-3750-427a-9149-7aa950b49301",
      masterId: null, name: "Page Metadata", database: "master",
      path: "/sitecore/templates/Feature/MyTenant/Page Content/Base/_Page Metadata/Page Metadata",
      versions: [{"language":"en","version":1},{"language":"en","version":2}],
      fields: [
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"dbbbeca1-21c7-4906-9dd2-493c1efa59a2","hint":"__Shared revision","value":"02743059-c470-40cd-9205-40a04fe4b2bd","scope":"shared"},
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":2},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20250516T153208Z","scope":"versioned","language":"en","version":1},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260610T165345Z","scope":"versioned","language":"en","version":2},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"1aad0e55-f3ed-474b-9400-39444e33f50b","scope":"versioned","language":"en","version":1},
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20250516T154930Z","scope":"versioned","language":"en","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"ce67370d-b04f-474b-b78c-d7ee7abc7e4f","scope":"versioned","language":"en","version":2},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":2},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20250516T153208Z","scope":"versioned","language":"en","version":2},
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"sitecore\\author@example.com","scope":"versioned","language":"en","version":2},
        {"id":"ba3f86a2-4a1c-4d78-b63d-91c2779c1b5e","hint":"__Sortorder","value":"56","scope":"shared"},
      ],
    },
    expected: [
      "---",
      "ID: \"a9e95539-1b83-4f1a-a6ae-e703615f9232\"",
      "Parent: \"26bd001b-e13a-4031-8420-9914be48c0c9\"",
      "Template: \"e269fbb5-3750-427a-9149-7aa950b49301\"",
      "Path: /sitecore/templates/Feature/MyTenant/Page Content/Base/_Page Metadata/Page Metadata",
      "SharedFields:",
      "- ID: \"ba3f86a2-4a1c-4d78-b63d-91c2779c1b5e\"",
      "  Hint: __Sortorder",
      "  Value: 56",
      "- ID: \"dbbbeca1-21c7-4906-9dd2-493c1efa59a2\"",
      "  Hint: __Shared revision",
      "  Value: \"02743059-c470-40cd-9205-40a04fe4b2bd\"",
      "Languages:",
      "- Language: en",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20250516T153208Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"1aad0e55-f3ed-474b-9400-39444e33f50b\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20250516T154930Z",
      "  - Version: 2",
      "    Fields:",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20250516T153208Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"ce67370d-b04f-474b-b78c-d7ee7abc7e4f\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260610T165345Z",
    ],
  },
  {
    label: "rich text with double quotes (Text 1.yml)",
    item: {
      id: "4918ef2f-f373-4f71-aabe-389bd3150737", parentId: "09aed88b-5335-48e8-8da5-a97f9d8e1069", templateId: "12f55051-a854-43dd-9946-31847add4c83",
      masterId: null, name: "Text 1", database: "master",
      path: "/sitecore/content/MyTenant/MySite/Home/DEV/Components/Horizontal Tabs/Data/Text 1",
      versions: [{"language":"en-US","version":1}],
      fields: [
        {"id":"d9cf14b1-fa16-4ba6-9288-e8a174d4d522","hint":"__Updated","value":"20260315T205218Z","scope":"versioned","language":"en-US","version":1},
        {"id":"001dd393-96c5-490b-924a-b0f25cd9efd8","hint":"__Lock","value":"<r />","scope":"versioned","language":"en-US","version":1},
        {"id":"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a","hint":"__Updated by","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
        {"id":"8cdc337e-a112-42fb-bbb4-4143751e123f","hint":"__Revision","value":"7e6c2352-790e-406d-bf76-a5e643600590","scope":"versioned","language":"en-US","version":1},
        {"id":"25bed78c-4957-4165-998a-ca1b52f67497","hint":"__Created","value":"20260315T205202Z","scope":"versioned","language":"en-US","version":1},
        {"id":"5dd74568-4d4b-44c1-b513-0af5f4cda34f","hint":"__Created by","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
        {"id":"d29bb67e-46f7-40cf-ad05-aa9f58cf006f","hint":"Text","value":"<div class=\"ck-content\"><p>Rich Text Block</p></div>","scope":"versioned","language":"en-US","version":1},
        {"id":"52807595-0f8f-4b20-8d2a-cb71d28c6103","hint":"__Owner","value":"sitecore\\author@example.com","scope":"versioned","language":"en-US","version":1},
      ],
    },
    expected: [
      "---",
      "ID: \"4918ef2f-f373-4f71-aabe-389bd3150737\"",
      "Parent: \"09aed88b-5335-48e8-8da5-a97f9d8e1069\"",
      "Template: \"12f55051-a854-43dd-9946-31847add4c83\"",
      "Path: /sitecore/content/MyTenant/MySite/Home/DEV/Components/Horizontal Tabs/Data/Text 1",
      "Languages:",
      "- Language: \"en-US\"",
      "  Versions:",
      "  - Version: 1",
      "    Fields:",
      "    - ID: \"001dd393-96c5-490b-924a-b0f25cd9efd8\"",
      "      Hint: __Lock",
      "      Value: <r />",
      "    - ID: \"25bed78c-4957-4165-998a-ca1b52f67497\"",
      "      Hint: __Created",
      "      Value: 20260315T205202Z",
      "    - ID: \"52807595-0f8f-4b20-8d2a-cb71d28c6103\"",
      "      Hint: __Owner",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"5dd74568-4d4b-44c1-b513-0af5f4cda34f\"",
      "      Hint: __Created by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"8cdc337e-a112-42fb-bbb4-4143751e123f\"",
      "      Hint: __Revision",
      "      Value: \"7e6c2352-790e-406d-bf76-a5e643600590\"",
      "    - ID: \"badd9cf9-53e0-4d0c-bcc0-2d784c282f6a\"",
      "      Hint: __Updated by",
      "      Value: |",
      "        sitecore\\author@example.com",
      "    - ID: \"d29bb67e-46f7-40cf-ad05-aa9f58cf006f\"",
      "      Hint: Text",
      "      Value: |",
      "        <div class=\"ck-content\"><p>Rich Text Block</p></div>",
      "    - ID: \"d9cf14b1-fa16-4ba6-9288-e8a174d4d522\"",
      "      Hint: __Updated",
      "      Value: 20260315T205218Z",
    ],
  },
];
for (const g of goldens) {
  const got = Y.renderItemYaml(g.item);
  const exp = doc(g.expected);
  if (got === exp) eq(`golden: ${g.label}`, true, true);
  else {
    const a = got.split("\n"), b = exp.split("\n");
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    eq(`golden: ${g.label} (first diff at line ${i + 1})`, a[i], b[i]);
  }
}
eq("golden count", goldens.length, 7);

console.log(fails ? `\n${fails} FAILURE(S)` : "\nall passed");
process.exit(fails ? 1 : 0);
