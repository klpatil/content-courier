/**
 * Pure renderer: ExtractedItem[] -> Sitecore Content Serialization (SCS) module + item YAML.
 *
 * PROVENANCE (clean room). The output format implemented here was derived ONLY from:
 *   1. observing YAML / module files written by the Sitecore CLI in a real project
 *      (~3,900 `*.yml` item files and their `*.module.json` / `sitecore.json`), read-only;
 *   2. public Sitecore documentation (doc.sitecore.com — Sitecore Content Serialization:
 *      module file properties, scopes, allowedPushOperations, serialization paths);
 *   3. black-box runs of the Sitecore CLI (`ser validate`, `ser push --what-if`) against the
 *      rendered output.
 * No Sitecore binaries were decompiled, disassembled or inspected, and no third-party copy of
 * Sitecore source was consulted. Rules that the observed files could not settle are marked
 * "CONSERVATIVE" below.
 *
 * No fs, no network, no child processes — callers (lib/cliPush.ts) do the writing.
 *
 * ---------------------------------------------------------------------------------------
 * Item file format (as observed)
 * ---------------------------------------------------------------------------------------
 *   <BOM>---
 *   ID: "<guid>"
 *   Parent: "<guid>"
 *   Template: "<guid>"
 *   Path: <scalar>
 *   BranchID: "<guid>"            only when the item has a branch
 *   SharedFields:                 only when there are shared fields
 *   - ID: "<field guid>"
 *     Hint: <field name>
 *     Value: <scalar>
 *   Languages:                    only when there is any language data
 *   - Language: <scalar>
 *     Fields:                     unversioned fields of that language, if any
 *     - ID: ...                   (same 3-key shape, indented 2 more)
 *     Versions:                   versions of that language, if any
 *     - Version: <n>
 *       Fields:                   omitted when the version has no own values
 *       - ID: ...
 *
 * - Fields are sorted by field ID (lowercase, ordinal); languages ordinal; versions ascending.
 * - GUIDs are lowercase, dashed, no braces, always double-quoted (they contain "-").
 * - Scalars (any of the values above) are written in one of four forms:
 *     * literal block `|` when the value contains `"`, `\` or a control character
 *       (newline, tab, ...). Every line — including blank ones — is written indented by
 *       (key column + 2). The block header is always bare `|` (never `|-`/`|+`/`|2`).
 *     * the empty string is written as nothing after `Key: ` (note the trailing space);
 *     * double-quoted, with NO escaping (impossible to need: `"` and `\` go to blocks) when the
 *       value contains any of  - : ? ! [ ] { } |
 *     * otherwise plain, verbatim — even with leading/trailing spaces, `#`, `&`, `*`, `<`.
 *       The CLI's own files keep plain values like "Earns #2 Position" and " Job Title", so
 *       its reader is line-based, not a general YAML parser; we mirror the writer exactly.
 *   CONSERVATIVE additions (never observed in CLI output, chosen to be safe for any reader):
 *   values starting with `#` or `'`, and values containing U+0085/U+2028/U+2029 or a lone
 *   CR, are quoted / blocked respectively.
 * - Files start with a UTF-8 BOM and `---`, and end with exactly one newline.
 * - Line endings: "\n". The CLI writes CRLF on Windows, but the repository stores LF (git
 *   autocrlf) and the CLI reads either; pass `{ eol: "\r\n" }` to get the on-disk Windows form.
 *
 * Not reproduced (no data in ExtractedItem): `BlobID:` on media Blob fields (written between
 * Hint and Value by the CLI).
 *
 * ---------------------------------------------------------------------------------------
 * Layout (as observed + docs "Relative serialization path hashing and aliasing")
 * ---------------------------------------------------------------------------------------
 *   <module folder>/items/<include name>/<root item name>.yml
 *   <module folder>/items/<include name>/<root item name>/<child>.yml ... one folder per segment
 * - File/folder names are the item names, except `$ * : ? " < > | \ /` become `#` (observed
 *   for `$` and `*`; the rest CONSERVATIVE) and trailing dots/spaces are trimmed (observed).
 * - When the item path relative to the include root exceeds the project's maximum relative
 *   item path length (observed: hashed once the part after the root item is >= 100 chars with
 *   `defaultMaxRelativeItemPathLength: 100`), the CLI replaces the parent folders with a hash
 *   folder. That hash is undocumented and is NOT emulated. `ser validate` rejects un-hashed
 *   long paths ("INCORRECT FILE PATH"), so instead we use the documented rule `alias`
 *   mechanism (see planAliases) and pin the limit per include with `maxRelativePathLength`.
 *   Both verified black-box with `ser validate`, including nested aliases.
 * - Module file: `{ namespace, items: { path: "items", includes: [...] } }`, one include per
 *   root (name, path, scope, allowedPushOperations, database only when not master,
 *   maxRelativePathLength, rules only when aliases are needed); 2-space JSON + newline.
 */

import type { ExtractedField, ExtractedItem, ExtractRoot } from "./extractTypes";

export interface ScsFile {
  /** Forward slashes, relative to the module folder. */
  relPath: string;
  content: string;
}

export interface ScsModule {
  namespace: string;
  moduleFileName: string;
  moduleJson: string;
  files: ScsFile[];
  /** Non-fatal notes (e.g. path aliases added for long paths). */
  warnings?: string[];
}

export interface RenderOptions {
  /** Line ending for item files. Default "\n". */
  eol?: "\n" | "\r\n";
}

/** Folder (relative to the module file) that holds the include folders. */
export const ITEMS_FOLDER = "items";
/** Default include `maxRelativePathLength` (the observed project's sitecore.json value). */
export const DEFAULT_MAX_RELATIVE_ITEM_PATH = 100;

// ---------------------------------------------------------------------------------------
// Mappings
// ---------------------------------------------------------------------------------------

export function scopeToScs(scope: ExtractRoot["scope"]): "SingleItem" | "ItemAndDescendants" {
  if (scope === "SingleItem" || scope === "ItemAndDescendants") return scope;
  throw new Error(`Unsupported scope: ${String(scope)}`);
}

export function mergeToPushOperations(
  m: ExtractRoot["mergeStrategy"]
): "CreateOnly" | "CreateAndUpdate" | "CreateUpdateAndDelete" {
  switch (m as string) {
    case "KeepExistingItem":
      return "CreateOnly";
    case "OverrideExistingItem":
      return "CreateAndUpdate";
    case "OverrideExistingTree":
      return "CreateUpdateAndDelete";
    case "LatestWin":
      // Project invariant: LatestWin is blocked everywhere (see CLAUDE.md).
      throw new Error("MergeStrategy 'LatestWin' is blocked and cannot be serialized.");
    default:
      throw new Error(`Unsupported merge strategy: ${String(m)}`);
  }
}

// ---------------------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------------------

const QUOTE_RE = /[-:?!\[\]{}|]/;

type ScalarStyle = "block" | "quoted" | "plain";

/** Double quote, backslash, C0 controls (incl. newline/tab), DEL, NEL, LS, PS. */
function needsBlock(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x22 || c === 0x5c || c < 0x20 || c === 0x7f || c === 0x85 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

export function scalarStyle(value: string): ScalarStyle {
  if (needsBlock(value)) return "block";
  if (QUOTE_RE.test(value) || value[0] === "#" || value[0] === "'") return "quoted";
  return "plain";
}

/** Append `key: value` at `indent` spaces to `out` (array of lines, no EOL). */
function pushScalar(out: string[], indent: string, prefix: string, key: string, value: string): void {
  const head = `${indent}${prefix}${key}:`;
  const style = scalarStyle(value);
  if (style === "plain") out.push(`${head} ${value}`);
  else if (style === "quoted") out.push(`${head} "${value}"`);
  else {
    out.push(`${head} |`);
    // Content sits 2 columns right of the key (the key column includes a "- " prefix).
    const pad = " ".repeat(indent.length + prefix.length + 2);
    // A lone CR is a line break to every YAML reader; left inside a line it would end the
    // block early or unindent the remainder. Split on it like CRLF/LF (a reader yields LF).
    for (const line of value.split(/\r\n|\r|\n/)) out.push(pad + line);
  }
}

// ---------------------------------------------------------------------------------------
// Item YAML
// ---------------------------------------------------------------------------------------

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NULL_GUID = "00000000-0000-0000-0000-000000000000";

function guid(v: string, what: string): string {
  const g = String(v ?? "").trim().replace(/^\{|\}$/g, "").toLowerCase();
  if (!GUID_RE.test(g)) throw new Error(`Invalid GUID for ${what}: ${String(v)}`);
  return g;
}

/** UTF-8 byte order mark: CLI-written item files start with one. */
const BOM = String.fromCharCode(0xfeff);

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function pushFields(out: string[], indent: string, fields: ExtractedField[], ctx: string): void {
  const seen = new Set<string>();
  const sorted = fields
    .map((f) => ({ id: guid(f.id, `field of ${ctx}`), hint: String(f.hint ?? ""), value: String(f.value ?? "") }))
    .sort((a, b) => ordinal(a.id, b.id));
  for (const f of sorted) {
    if (seen.has(f.id)) throw new Error(`Duplicate field ${f.id} in ${ctx}`);
    seen.add(f.id);
    pushScalar(out, indent, "- ", "ID", f.id);
    pushScalar(out, indent + "  ", "", "Hint", f.hint);
    pushScalar(out, indent + "  ", "", "Value", f.value);
  }
}

function checkVersion(v: unknown, ctx: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`Invalid version ${String(v)} in ${ctx}`);
  return v;
}

function checkLanguage(l: unknown, ctx: string): string {
  if (typeof l !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(l)) {
    throw new Error(`Invalid language ${JSON.stringify(l)} in ${ctx}`);
  }
  return l;
}

export function renderItemYaml(item: ExtractedItem, opts: RenderOptions = {}): string {
  const ctx = String(item?.path ?? item?.id);
  if (!item || typeof item.path !== "string" || !item.path.startsWith("/")) {
    throw new Error(`Item has no absolute path: ${ctx}`);
  }
  const out: string[] = ["---"];
  pushScalar(out, "", "", "ID", guid(item.id, `ID of ${ctx}`));
  pushScalar(out, "", "", "Parent", guid(item.parentId, `Parent of ${ctx}`));
  pushScalar(out, "", "", "Template", guid(item.templateId, `Template of ${ctx}`));
  pushScalar(out, "", "", "Path", item.path);
  if (item.masterId) {
    const b = guid(item.masterId, `BranchID of ${ctx}`);
    if (b !== NULL_GUID) pushScalar(out, "", "", "BranchID", b);
  }

  const shared: ExtractedField[] = [];
  const unversioned = new Map<string, ExtractedField[]>();
  const versioned = new Map<string, Map<number, ExtractedField[]>>();
  const ensureVersion = (lang: string, ver: number) => {
    let m = versioned.get(lang);
    if (!m) versioned.set(lang, (m = new Map()));
    let list = m.get(ver);
    if (!list) m.set(ver, (list = []));
    return list;
  };

  for (const v of item.versions ?? []) {
    ensureVersion(checkLanguage(v.language, ctx), checkVersion(v.version, ctx));
  }
  for (const f of item.fields ?? []) {
    if (f.scope === "shared") shared.push(f);
    else if (f.scope === "unversioned") {
      const lang = checkLanguage(f.language, `${ctx} field ${f.hint}`);
      const list = unversioned.get(lang) ?? [];
      list.push(f);
      unversioned.set(lang, list);
    } else if (f.scope === "versioned") {
      const lang = checkLanguage(f.language, `${ctx} field ${f.hint}`);
      ensureVersion(lang, checkVersion(f.version, `${ctx} field ${f.hint}`)).push(f);
    } else {
      throw new Error(`Unknown field scope ${JSON.stringify((f as ExtractedField).scope)} in ${ctx}`);
    }
  }

  if (shared.length) {
    out.push("SharedFields:");
    pushFields(out, "", shared, ctx);
  }

  const languages = [...new Set([...unversioned.keys(), ...versioned.keys()])].sort(ordinal);
  if (languages.length) {
    out.push("Languages:");
    for (const lang of languages) {
      pushScalar(out, "", "- ", "Language", lang);
      const uv = unversioned.get(lang);
      if (uv && uv.length) {
        out.push("  Fields:");
        pushFields(out, "  ", uv, `${ctx} [${lang}]`);
      }
      const vers = versioned.get(lang);
      if (vers && vers.size) {
        out.push("  Versions:");
        for (const ver of [...vers.keys()].sort((a, b) => a - b)) {
          out.push(`  - Version: ${ver}`);
          const vf = vers.get(ver)!;
          if (vf.length) {
            out.push("    Fields:");
            pushFields(out, "    ", vf, `${ctx} [${lang}#${ver}]`);
          }
        }
      }
    }
  }

  const eol = opts.eol ?? "\n";
  return BOM + out.join(eol) + eol;
}

// ---------------------------------------------------------------------------------------
// File names / layout
// ---------------------------------------------------------------------------------------

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Map one item name to a file/folder name. */
export function fileNameForItem(name: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[$*:?"<>|\\/\u0000-\u001f]/g, "#").replace(/[. ]+$/, "");
  if (s === "") s = "#";
  // CONSERVATIVE: never observed; Windows cannot create these names at all.
  if (WIN_RESERVED.test(s)) s = "#" + s;
  return s;
}

function splitPath(p: string): string[] {
  return p.split("/").filter((s) => s !== "");
}

function normPathKey(p: string): string {
  return "/" + splitPath(p).join("/").toLowerCase();
}

function sanitizeIncludeName(path: string): string {
  const last = splitPath(path).pop() ?? "root";
  const s = last
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return s || "root";
}


// ---------------------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------------------

const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
/** Characters kept free below the limit, in case the CLI counts a separator we do not. */
const LENGTH_SAFETY = 2;

interface IncludeSpec {
  name: string;
  path: string;
  key: string;
  scope: "SingleItem" | "ItemAndDescendants";
  allowedPushOperations: "CreateOnly" | "CreateAndUpdate" | "CreateUpdateAndDelete";
}

interface Placed {
  item: ExtractedItem;
  /** Item names below the include root (root itself excluded). */
  below: string[];
  /** File names of `below`. */
  belowFiles: string[];
  /** File name of the include's root item. */
  rootFile: string;
}

/**
 * Long paths. The CLI hashes the parent folders of an item whose path below the include root
 * reaches the maximum relative path length, using an undocumented hash. The documented way to
 * get a predictable location instead is a rule with a path `alias` (docs: "Relative
 * serialization path hashing and aliasing"): the item at the rule path is stored as
 * `<include>/<alias>/<item name>.yml` and its descendants below that. Verified black-box with
 * `ser validate`: an alias rule must not carry a scope, and lengths inside an aliased subtree
 * are measured from the alias (`<alias>/<names...>`).
 *
 * Greedy and deterministic: items are visited shallowest first; an item whose measured path is
 * too long gets an alias on its PARENT (so siblings and their subtrees share it and get the most
 * headroom), or on itself when even that does not fit.
 */
function planAliases(placed: Placed[], limit: number, rootFile: string, ctx: string) {
  type Anchor = { depth: number; alias: string; ruleNames: string[] };
  const anchors = new Map<string, Anchor>(); // key: lowercased below[0..depth)
  const prefixKey = (segs: string[], d: number) => segs.slice(0, d).join("/").toLowerCase();
  let counter = 0;
  const peekAlias = () => {
    let n = counter;
    let a: string;
    do a = `cc${++n}`; while (a.toLowerCase() === rootFile.toLowerCase());
    return { a, n };
  };
  const nearest = (p: Placed): Anchor | undefined => {
    for (let d = p.below.length; d >= 1; d--) {
      const a = anchors.get(prefixKey(p.below, d));
      if (a) return a;
    }
    return undefined;
  };
  // Measure both the item names and the file names; use the longer.
  const measure = (p: Placed, alias: string | undefined, depth: number) => {
    const pick = (segs: string[]) => (alias ? [alias, ...segs.slice(depth - 1)] : segs).join("/").length;
    return Math.max(pick(p.below), pick(p.belowFiles));
  };
  const fits = (n: number) => n < limit - LENGTH_SAFETY;

  const order = [...placed].sort(
    (a, b) => a.below.length - b.below.length || ordinal(a.below.join("/"), b.below.join("/"))
  );
  for (const p of order) {
    const cur = nearest(p);
    if (fits(measure(p, cur?.alias, cur?.depth ?? 0))) continue;
    // Prefer the parent (shared by siblings and their subtrees), else the item itself.
    let done = false;
    const N = p.below.length;
    for (const d of [N - 1, N]) {
      if (done || d <= (cur?.depth ?? 0)) continue;
      const { a, n } = peekAlias();
      if (fits(measure(p, a, d))) {
        anchors.set(prefixKey(p.below, d), { depth: d, alias: a, ruleNames: p.below.slice(0, d) });
        counter = n;
        done = true;
      }
    }
    if (!done) throw new Error(`Item name too long to serialize within ${limit} characters: ${p.item.path} (${ctx})`);
  }

  // Final layout with the complete anchor set (re-checked: later anchors only shorten paths).
  const layout = new Map<Placed, string[]>();
  for (const p of placed) {
    const a = nearest(p);
    if (!fits(measure(p, a?.alias, a?.depth ?? 0))) throw new Error(`Internal: path still too long: ${p.item.path}`);
    layout.set(p, a ? [a.alias, ...p.belowFiles.slice(a.depth - 1)] : [p.rootFile, ...p.belowFiles]);
  }
  const rules = [...anchors.values()]
    .map((a) => ({ path: "/" + a.ruleNames.join("/"), alias: a.alias }))
    .sort((x, y) => ordinal(x.path, y.path));
  return { layout, rules };
}

export function renderScsModule(opts: {
  namespace: string;
  roots: ExtractRoot[];
  items: ExtractedItem[];
  database?: string;
  eol?: "\n" | "\r\n";
  /**
   * Maximum item path length below an include root before the CLI would hash folders.
   * Written to every include as `maxRelativePathLength`, so the project's sitecore.json
   * default does not matter. Default 100 (the observed project's value).
   */
  maxRelativeItemPathLength?: number;
}): ScsModule {
  const { namespace } = opts;
  if (typeof namespace !== "string" || namespace.length > 150 || !NAMESPACE_RE.test(namespace) || namespace.includes("..")) {
    throw new Error(`Invalid namespace: ${JSON.stringify(namespace)} (letters, digits, '.', '-'; must start alphanumeric)`);
  }
  const database = (opts.database ?? "master").trim() || "master";
  if (!/^[A-Za-z0-9_-]+$/.test(database)) throw new Error(`Invalid database: ${JSON.stringify(database)}`);
  if (!Array.isArray(opts.roots) || opts.roots.length === 0) throw new Error("At least one root is required.");
  const maxRel = opts.maxRelativeItemPathLength ?? DEFAULT_MAX_RELATIVE_ITEM_PATH;
  if (!Number.isInteger(maxRel) || maxRel < 40 || maxRel > 1000) {
    throw new Error(`Invalid maxRelativeItemPathLength: ${maxRel}`);
  }

  // Includes: one per root, in the caller's order (include order matters to the CLI).
  const usedNames = new Set<string>();
  const seenPaths = new Set<string>();
  const includes: IncludeSpec[] = opts.roots.map((r) => {
    if (!r || typeof r.path !== "string" || !r.path.startsWith("/") || splitPath(r.path).length === 0) {
      throw new Error(`Invalid root path: ${JSON.stringify(r?.path)}`);
    }
    const allowedPushOperations = mergeToPushOperations(r.mergeStrategy); // throws on LatestWin
    const scope = scopeToScs(r.scope);
    const key = normPathKey(r.path);
    if (seenPaths.has(key)) throw new Error(`Duplicate root path: ${r.path}`);
    seenPaths.add(key);
    const base = sanitizeIncludeName(r.path);
    let name = base;
    for (let n = 2; usedNames.has(name); n++) name = `${base}-${n}`;
    usedNames.add(name);
    return { name, path: "/" + splitPath(r.path).join("/"), key, scope, allowedPushOperations };
  });

  // Assign every item to the deepest include that actually covers it.
  const seenIds = new Set<string>();
  const byInclude = new Map<IncludeSpec, Placed[]>(includes.map((i) => [i, []]));
  for (const item of opts.items ?? []) {
    const itemKey = normPathKey(String(item?.path ?? ""));
    let best: IncludeSpec | undefined;
    for (const inc of includes) {
      const covers = itemKey === inc.key || (inc.scope === "ItemAndDescendants" && itemKey.startsWith(inc.key + "/"));
      if (covers && (!best || inc.key.length > best.key.length)) best = inc;
    }
    if (!best) throw new Error(`Item is outside every root: ${item?.path}`);
    const id = guid(item.id, `ID of ${item.path}`);
    if (seenIds.has(id)) throw new Error(`Duplicate item ID ${id} (${item.path})`);
    seenIds.add(id);
    const rel = splitPath(item.path).slice(splitPath(best.path).length - 1); // starts with the root item's name
    byInclude.get(best)!.push({
      item,
      below: rel.slice(1),
      belowFiles: rel.slice(1).map(fileNameForItem),
      rootFile: fileNameForItem(rel[0]),
    });
  }

  const files: ScsFile[] = [];
  const warnings: string[] = [];
  const seenRel = new Map<string, string>();
  const includeJson = includes.map((inc) => {
    const placed = byInclude.get(inc)!;
    const rootFile = fileNameForItem(splitPath(inc.path).pop()!);
    const { layout, rules } = planAliases(placed, maxRel, rootFile, inc.path);
    for (const p of placed) {
      const relPath = [ITEMS_FOLDER, inc.name, ...layout.get(p)!].join("/") + ".yml";
      const clash = seenRel.get(relPath.toLowerCase());
      // The CLI does not support duplicate item names on the same level (docs).
      if (clash) throw new Error(`Two items map to the same file ${relPath}: ${clash} and ${p.item.path}`);
      seenRel.set(relPath.toLowerCase(), p.item.path);
      files.push({ relPath, content: renderItemYaml(p.item, { eol: opts.eol }) });
    }
    if (rules.length) {
      warnings.push(`${rules.length} path alias(es) added under ${inc.path} to keep paths within ${maxRel} characters.`);
    }
    return {
      name: inc.name,
      path: inc.path,
      scope: inc.scope,
      allowedPushOperations: inc.allowedPushOperations,
      ...(database.toLowerCase() !== "master" ? { database } : {}),
      maxRelativePathLength: maxRel,
      ...(rules.length ? { rules } : {}),
    };
  });

  files.sort((a, b) => ordinal(a.relPath, b.relPath));
  const moduleObj = { namespace, items: { path: ITEMS_FOLDER, includes: includeJson } };
  return {
    namespace,
    moduleFileName: `${namespace}.module.json`,
    moduleJson: JSON.stringify(moduleObj, null, 2) + "\n",
    files,
    warnings,
  };
}
