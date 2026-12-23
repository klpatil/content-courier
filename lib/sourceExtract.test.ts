/**
 * Assertion suite for lib/sourceExtract.ts. Run with `npm run test:local`.
 * No network: makeGql gets a fake fetch, extractTrees a fake gql serving a tiny tree.
 */
import {
  buildFields, extractTrees, guid, isMediaItem, isOwnValue, makeGql, planSkippedPush, scopeFromVersioning,
  type GqlFn, type RawField, type SkippedItem,
} from "./sourceExtract";

let fails = 0;
function eq(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) { fails++; console.log(`FAIL ${label}\n  got      ${a}\n  expected ${e}`); }
  else console.log(`ok   ${label}`);
}
async function rejects(label: string, p: Promise<unknown>, re: RegExp) {
  try { await p; fails++; console.log(`FAIL ${label}: did not throw`); }
  catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (re.test(m)) console.log(`ok   ${label}`);
    else { fails++; console.log(`FAIL ${label}: message ${JSON.stringify(m)} !~ ${re}`); }
  }
}

const G = (n: number) => `${String(n).padStart(8, "0")}-0000-0000-0000-000000000000`;
const N = (n: number) => G(n).replace(/-/g, "").toUpperCase();
const REVISION = "8cdc337e-a112-42fb-bbb4-4143751e123f";

function f(id: string, value: string, versioning: string | null, extra: Partial<RawField> = {}): RawField {
  return { fieldId: id, name: `F${id.slice(0, 8)}`, value, templateField: versioning === null ? null : { versioning, blob: false }, ...extra };
}

async function main() {
  // ── guid ──
  eq("guid N form", guid("4DDC3FDDD7844B9282B2044390A89514"), "4ddc3fdd-d784-4b92-82b2-044390a89514");
  eq("guid B form", guid("{4DDC3FDD-D784-4B92-82B2-044390A89514}"), "4ddc3fdd-d784-4b92-82b2-044390a89514");
  let threw = false; try { guid("nope"); } catch { threw = true; }
  eq("guid rejects junk", threw, true);

  // ── scopeFromVersioning ──
  eq("scope SHARED", scopeFromVersioning("SHARED"), "shared");
  eq("scope UNVERSIONED", scopeFromVersioning("UNVERSIONED"), "unversioned");
  eq("scope VERSIONED", scopeFromVersioning("VERSIONED"), "versioned");
  eq("scope missing", scopeFromVersioning(undefined), null);

  // ── isOwnValue ──
  eq("own: plain value", isOwnValue(f(G(1), "x", "SHARED")), true);
  eq("own: empty skipped", isOwnValue(f(G(1), "", "SHARED")), false);
  eq("own: null skipped", isOwnValue(f(G(1), null as unknown as string, "SHARED")), false);
  eq("own: standard value skipped", isOwnValue(f(G(1), "x", "SHARED", { containsStandardValue: true })), false);
  eq("own: fallback skipped", isOwnValue(f(G(1), "x", "SHARED", { containsFallbackValue: true })), false);
  eq("own: clone-inherited skipped", isOwnValue(f(G(1), "x", "SHARED", { containsInheritedValue: true })), false);
  eq("own: __Revision kept despite standard value", isOwnValue(f(REVISION, "r", "VERSIONED", { containsStandardValue: true })), true);
  eq("own: empty __Revision skipped", isOwnValue(f(REVISION, "", "VERSIONED")), false);

  // ── isMediaItem ──
  eq("media: inherits File", isMediaItem({ templateId: G(9), inheritsMediaFile: true, fields: [] }), true);
  eq("media: is Unversioned/File itself", isMediaItem({ templateId: "{962B53C4-F93B-4DF9-9821-415C867B8903}", inheritsMediaFile: false, fields: [] }), true);
  eq("media: non-empty blob field", isMediaItem({ templateId: G(9), inheritsMediaFile: false, fields: [{ value: "abc", templateField: { blob: true } }] }), true);
  eq("media: empty blob field is not media", isMediaItem({ templateId: G(9), inheritsMediaFile: false, fields: [{ value: "", templateField: { blob: true } }] }), false);
  eq("media: ordinary item", isMediaItem({ templateId: G(9), inheritsMediaFile: false, fields: [{ value: "x", templateField: { blob: false } }] }), false);

  // ── buildFields ──
  const fallbackLookups: string[] = [];
  const fields = await buildFields(
    [
      { language: "en", version: 2, fields: [f(G(1), "s", "SHARED"), f(G(2), "u-en2", "UNVERSIONED"), f(G(3), "v-en2", "VERSIONED"), f(G(4), "nover", null)] },
      { language: "en", version: 1, fields: [f(G(1), "s", "SHARED"), f(G(2), "u-en2", "UNVERSIONED"), f(G(3), "v-en1", "VERSIONED")] },
      { language: "de", version: 1, fields: [f(G(1), "s", "SHARED"), f(G(2), "u-de", "UNVERSIONED"), f(G(3), "", "VERSIONED")] },
    ],
    async (id) => { fallbackLookups.push(id); return "shared"; },
  );
  eq("buildFields output", fields.map((x) => [x.id.slice(0, 8), x.scope, x.language ?? "", x.version ?? 0, x.value]), [
    ["00000001", "shared", "", 0, "s"],
    ["00000002", "unversioned", "de", 0, "u-de"],
    ["00000003", "versioned", "en", 1, "v-en1"],
    ["00000002", "unversioned", "en", 0, "u-en2"],
    ["00000003", "versioned", "en", 2, "v-en2"],
    ["00000004", "shared", "", 0, "nover"],
  ]);
  eq("buildFields hint = field name", fields[0].hint, "F00000001");
  eq("buildFields: definition lookup only when versioning missing", fallbackLookups, [G(4)]);

  // ── makeGql ──
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (status: number, body: unknown) => (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const ok = makeGql("cm.example.sitecorecloud.io/", "tok", fakeFetch(200, { data: { a: 1 } }));
  eq("gql returns data", await ok("query { a }"), { a: 1 });
  eq("gql url normalised", calls[0].url, "https://cm.example.sitecorecloud.io/sitecore/api/authoring/graphql/v1");
  eq("gql bearer header", (calls[0].init.headers as Record<string, string>).Authorization, "Bearer tok");
  await rejects("gql refuses mutation", ok("mutation Del { deleteItem }"), /read-only/i);
  await rejects("gql refuses mutation anywhere", ok("query { a } # mutation"), /read-only/i);
  eq("gql refusal made no request", calls.length, 1);
  await rejects("gql GraphQL errors", makeGql("h.sitecorecloud.io", "t", fakeFetch(200, { errors: [{ message: "bad field" }] }))("query{a}"), /GraphQL error: bad field/);
  await rejects("gql HTTP error", makeGql("h.sitecorecloud.io", "t", fakeFetch(401, "Unauthorized"))("query{a}"), /HTTP 401: Unauthorized/);

  // ── extractTrees with a fake gql ──
  // Tree: 1 (/sitecore/content/A) → 2 (B), 3 (C); 2 → 4 (D). Item 3 has two field pages.
  interface Node { id: number; name: string; parent: number; kids: number[] }
  const tree: Record<number, Node> = {
    1: { id: 1, name: "A", parent: 99, kids: [2, 3] },
    2: { id: 2, name: "B", parent: 1, kids: [4] },
    3: { id: 3, name: "C", parent: 1, kids: [] },
    4: { id: 4, name: "D", parent: 2, kids: [] },
  };
  const pathOf = (n: number): string => (n === 99 ? "/sitecore/content" : `${pathOf(tree[n].parent)}/${tree[n].name}`);
  const byPath = (p: string) => Object.values(tree).find((n) => pathOf(n.id).toLowerCase() === p.toLowerCase());
  const idNum = (id: string) => parseInt(guid(id).slice(0, 8), 10);
  const fieldNode = (id: number, value: string) => ({ fieldId: N(id), name: `F${id}`, value, templateField: { versioning: "SHARED", blob: false } });
  const itemOf = (n: Node) => ({
    itemId: G(n.id), name: n.name, path: pathOf(n.id), parent: { itemId: N(n.parent) },
    template: { templateId: N(500), hasMedia: false }, hasChildren: n.kids.length > 0,
    versions: [{ version: 1, language: { name: "en" }, fields: {
      nodes: [fieldNode(100, `v${n.id}`)],
      pageInfo: n.id === 3 ? { hasNextPage: true, endCursor: "p2" } : { hasNextPage: false, endCursor: null },
    } }],
  });
  const log: string[] = [];
  const fakeGql: GqlFn = async <T,>(q: string, v: Record<string, unknown> = {}): Promise<T> => {
    const op = /query (\w+)/.exec(q)![1];
    log.push(op);
    if (op === "ItemByPath") { const n = byPath(String(v.path)); return { item: n ? itemOf(n) : null } as T; }
    if (op === "ItemById") return { item: itemOf(tree[idNum(String(v.id))]) } as T;
    if (op === "Children") {
      return { item: { children: { nodes: tree[idNum(String(v.id))].kids.map((k) => ({ itemId: G(k), path: pathOf(k) })),
        pageInfo: { hasNextPage: false, endCursor: null } } } } as T;
    }
    if (op === "VersionFields") return { item: { fields: { nodes: [fieldNode(101, "page2")], pageInfo: { hasNextPage: false, endCursor: null } } } } as T;
    throw new Error(`unexpected op ${op}`);
  };

  const progress: number[] = [];
  const all = await extractTrees(fakeGql, [{ path: "/SITECORE/content/a", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" }],
    { onProgress: (p) => progress.push(p.extracted) });
  eq("BFS order, parents first", all.map((i) => i.path), ["/sitecore/content/A", "/sitecore/content/A/B", "/sitecore/content/A/C", "/sitecore/content/A/B/D"]);
  eq("canonical path from case-insensitive lookup", all[0].path, "/sitecore/content/A");
  eq("item shape", { id: all[1].id, parentId: all[1].parentId, templateId: all[1].templateId, masterId: all[1].masterId, database: all[1].database, versions: all[1].versions },
    { id: G(2), parentId: G(1), templateId: G(500), masterId: null, database: "master", versions: [{ language: "en", version: 1 }] });
  eq("second field page fetched", all[2].fields.map((x) => x.value), ["v3", "page2"]);
  eq("progress reaches all items", Math.max(...progress), 4);

  const single = await extractTrees(fakeGql, [{ path: "/sitecore/content/A/B", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }], { database: "web" });
  eq("SingleItem → one item", single.map((i) => i.name), ["B"]);
  eq("database passed through", single[0].database, "web");

  log.length = 0;
  const overlap = await extractTrees(fakeGql, [
    { path: "/sitecore/content/A/B", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A/B", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
  ]);
  eq("overlap dedupes and keeps parents first", overlap.map((i) => i.name), ["A", "B", "C", "D"]);
  eq("overlap: B not fetched twice by id", log.filter((o) => o === "ItemById").length, 2); // C and D only

  // Nested root listed AFTER its ancestor: roots are extracted up front in parallel, so the
  // walk must reuse D rather than count/fetch it again, and keep sequential discovery order.
  log.length = 0;
  const found: number[] = [];
  const nestedAfter = await extractTrees(fakeGql, [
    { path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A/B/D", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
  ], { onProgress: (p) => found.push(p.found) });
  eq("nested-after: order unchanged", nestedAfter.map((i) => i.name), ["A", "B", "C", "D"]);
  eq("nested-after: D not fetched by id", log.filter((o) => o === "ItemById").length, 2); // B and C only
  eq("nested-after: D counted once", Math.max(...found), 4);
  await rejects("nested-after: maxItems counts D once", extractTrees(fakeGql, [
    { path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A/B/D", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
  ], { maxItems: 3 }), /more than 3 items/);
  eq("nested-after: fits exactly at maxItems 4", (await extractTrees(fakeGql, [
    { path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A/B/D", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
  ], { maxItems: 4 })).length, 4);

  // Item with NO versions: shared fields must still be extracted (via the versionless query);
  // versioned/unversioned values have no language/version to attach to and are dropped.
  {
    const ops: string[] = [];
    const versionless: GqlFn = async <T,>(q: string): Promise<T> => {
      const op = /query (\w+)/.exec(q)![1];
      ops.push(op);
      if (op === "ItemByPath") {
        return { item: { itemId: G(7), name: "Folder", path: "/sitecore/content/Folder", parent: { itemId: N(99) },
          template: { templateId: N(500), hasMedia: false }, hasChildren: false, versions: [] } } as T;
      }
      if (op === "ItemSharedFields") {
        return { item: { fields: { nodes: [
          fieldNode(200, "sort-100"),
          { fieldId: N(201), name: "Title", value: "versioned", templateField: { versioning: "VERSIONED", blob: false } },
          { ...fieldNode(202, "from-standard-values"), containsStandardValue: true },
        ], pageInfo: { hasNextPage: false, endCursor: null } } } } as T;
      }
      throw new Error(`unexpected op ${op}`);
    };
    const [item] = await extractTrees(versionless, [{ path: "/sitecore/content/Folder", scope: "SingleItem", mergeStrategy: "OverrideExistingItem" }]);
    eq("versionless: shared field kept", item.fields.map((x) => [x.value, x.scope]), [["sort-100", "shared"]]);
    eq("versionless: no versions emitted", item.versions, []);
    eq("versionless: one extra query", ops, ["ItemByPath", "ItemSharedFields"]);
  }
  log.length = 0;
  await extractTrees(fakeGql, [{ path: "/sitecore/content/A/C", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }]);
  eq("versioned items never run the versionless query", log.includes("ItemSharedFields"), false);

  await rejects("not found names the path", extractTrees(fakeGql, [{ path: "/sitecore/content/Zed", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }]), /Item not found in master: \/sitecore\/content\/Zed/);
  await rejects("maxItems", extractTrees(fakeGql, [{ path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" }], { maxItems: 3 }), /more than 3 items.*Split/);
  const ac = new AbortController(); ac.abort();
  await rejects("abort", extractTrees(fakeGql, [{ path: "/sitecore/content/A", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }], { signal: ac.signal }), /abort/i);

  // Media items are skipped (not emitted, reported via onSkip), the rest still extracts.
  const mediaGqlFor = (mediaIds: number[]): GqlFn => async <T,>(q: string, v: Record<string, unknown> = {}): Promise<T> => {
    const r = await fakeGql<{ item: { itemId?: string; template?: { hasMedia: boolean } } | null }>(q, v);
    if (r.item?.template && r.item.itemId && mediaIds.includes(idNum(r.item.itemId))) r.item.template.hasMedia = true;
    return r as T;
  };
  let skips: SkippedItem[] = [];
  const onSkip = (x: SkippedItem) => skips.push(x);

  const leafRun = await extractTrees(mediaGqlFor([4]), [{ path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" }], { onSkip });
  eq("media leaf skipped, rest kept", leafRun.map((i) => i.name), ["A", "B", "C"]);
  eq("onSkip called with path, id, reason", skips, [{ path: "/sitecore/content/A/B/D", id: G(4), reason: "media" }]);

  skips = [];
  const folderRun = await extractTrees(mediaGqlFor([2]), [{ path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" }], { onSkip });
  eq("descendants of a skipped item are still walked", folderRun.map((i) => i.name), ["A", "C", "D"]);
  eq("only the media item reported", skips.map((x) => x.path), ["/sitecore/content/A/B"]);

  skips = [];
  const rootRun = await extractTrees(mediaGqlFor([1]), [{ path: "/sitecore/content/A", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }], { onSkip });
  eq("media root skipped → nothing emitted, no throw", rootRun.length, 0);
  eq("media root reported", skips.map((x) => x.path), ["/sitecore/content/A"]);

  skips = [];
  const twice = await extractTrees(mediaGqlFor([2]), [
    { path: "/sitecore/content/A/B", scope: "SingleItem", mergeStrategy: "KeepExistingItem" },
    { path: "/sitecore/content/A", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
  ], { onSkip });
  eq("skipped item reported once across overlapping roots", skips.length, 1);
  eq("overlap with skipped item keeps the rest", twice.map((i) => i.name), ["A", "C", "D"]);
  eq("no onSkip given → still no throw", (await extractTrees(mediaGqlFor([1]), [{ path: "/sitecore/content/A", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }])).length, 0);

  // ── planSkippedPush ──
  const it = (path: string) => ({ id: path, parentId: "", templateId: "", masterId: null, name: path.split("/").pop()!, path, database: "master", fields: [], versions: [] });
  const tree1 = ["/sitecore/media library/P", "/sitecore/media library/P/Folder", "/sitecore/media library/P/Folder/Sub"];
  const over = planSkippedPush(
    [{ path: "/sitecore/Media Library/P", scope: "ItemAndDescendants", mergeStrategy: "OverrideExistingTree" }],
    tree1.map(it), [{ path: "/sitecore/media library/P/Folder/Logo" }]);
  eq("plan: OverrideExistingTree gets an Ignored rule (relative path, item casing)", [...over.ignoreRules.entries()], [["/sitecore/Media Library/P", ["/Folder/Logo"]]]);
  eq("plan: folders kept", over.items.map((i) => i.path), tree1);
  const keepPlan = planSkippedPush(
    [{ path: "/sitecore/media library/P", scope: "ItemAndDescendants", mergeStrategy: "OverrideExistingItem" }],
    tree1.map(it), [{ path: "/sitecore/media library/P/Folder/Logo" }]);
  eq("plan: no rule when the tree can't delete", keepPlan.ignoreRules.size, 0);
  const underMedia = planSkippedPush(
    [{ path: "/sitecore/media library/P", scope: "ItemAndDescendants", mergeStrategy: "OverrideExistingTree" }],
    [...tree1, "/sitecore/media library/P/Folder/Sub/odd/child"].map(it), [{ path: "/sitecore/media library/P/Folder/Sub/odd" }]);
  eq("plan: item under an ignored path is not pushed", underMedia.notPushed, ["/sitecore/media library/P/Folder/Sub/odd/child"]);
  const rootSkipped = planSkippedPush(
    [{ path: "/sitecore/media library/P/Logo", scope: "SingleItem", mergeStrategy: "OverrideExistingTree" },
     { path: "/sitecore/content/A", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }],
    [it("/sitecore/content/A")], [{ path: "/sitecore/media library/P/Logo" }]);
  eq("plan: skipped root drops its include", rootSkipped.roots.map((r) => r.path), ["/sitecore/content/A"]);
  eq("plan: skipped root adds no rule", rootSkipped.ignoreRules.size, 0);
  const allSkipped = planSkippedPush([{ path: "/sitecore/media library/P/Logo", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }], [], [{ path: "/sitecore/media library/P/Logo" }]);
  eq("plan: all skipped → nothing to push", [allSkipped.roots.length, allSkipped.items.length], [0, 0]);
  const orphan = planSkippedPush([{ path: "/sitecore/media library/P", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" }],
    [it("/sitecore/media library/P/kid")], [{ path: "/sitecore/media library/P" }]);
  eq("plan: descendants of a skipped root are not pushed", [orphan.roots.length, orphan.notPushed], [0, ["/sitecore/media library/P/kid"]]);
  for (const ms of ["OverrideExistingItem", "KeepExistingItem"] as const) {
    const p = planSkippedPush(
      [{ path: "/sitecore/media library/P", scope: "ItemAndDescendants", mergeStrategy: ms }],
      [...tree1, "/sitecore/media library/P/Folder/File/child"].map(it), [{ path: "/sitecore/media library/P/Folder/File" }]);
    eq(`plan: ${ms}: item under a skipped media item is not pushed`, p.notPushed, ["/sitecore/media library/P/Folder/File/child"]);
    eq(`plan: ${ms}: siblings still pushed, no Ignored rule`, [p.items.map((i) => i.path), p.ignoreRules.size], [tree1, 0]);
  }
  const deeperRoot = planSkippedPush(
    [{ path: "/sitecore/media library/P", scope: "ItemAndDescendants", mergeStrategy: "KeepExistingItem" },
     { path: "/sitecore/media library/P/Folder/File/child", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }],
    [it("/sitecore/media library/P/Folder/File/child")], [{ path: "/sitecore/media library/P/Folder/File" }]);
  eq("plan: an explicit deeper root is still honoured", deeperRoot.items.length, 1);
  eq("plan: nothing skipped → unchanged", planSkippedPush([{ path: "/sitecore/content/A", scope: "SingleItem", mergeStrategy: "KeepExistingItem" }], [it("/sitecore/content/A")], []).items.length, 1);

  if (fails) { console.log(`\n${fails} failure(s)`); process.exit(1); }
  console.log("\nall sourceExtract tests passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
