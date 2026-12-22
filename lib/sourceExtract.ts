/**
 * Read-only extraction of Sitecore items from a cloud CM via the Authoring & Management
 * GraphQL API (`/sitecore/api/authoring/graphql/v1`) into the ExtractedItem contract
 * (lib/extractTypes.ts) consumed by the local serialization route.
 *
 * Server-side only, but no React / DOM / node built-ins / `@/` imports, so the pure helpers
 * compile standalone for `npm run test:local`.
 *
 * Schema notes (verified against a SitecoreAI CM by introspection):
 *  - Item.fields(ownFields!, excludeStandardFields!, withLanguageFallback!, first, after):
 *    all three booleans are NON_NULL and must be passed.
 *  - ItemField.containsStandardValue / containsFallbackValue / containsInheritedValue (clone)
 *    flag values that are not stored on the item itself; those are skipped.
 *  - ItemField.templateField.versioning is SHARED | UNVERSIONED | VERSIONED (NON_NULL in the
 *    schema) and is the primary scope classifier. The field definition item is read only when
 *    it is missing.
 *  - IDs default to "N" format; `itemId(format: D)` gives the dashed form.
 *  - There is no BranchId on Item (nor on any field), so `masterId` is always null.
 *  - Item.versions(allLanguages: true) returns one Item per language+version; each of those
 *    can be asked for its own `fields`, so one query covers every version of an item.
 */

import type { ExtractedField, ExtractedItem, ExtractRoot, FieldScope } from "./extractTypes";

export type GqlFn = <T = unknown>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export interface ExtractProgress {
  found: number;
  extracted: number;
  currentPath?: string;
}

export interface ExtractOptions {
  database?: string;
  maxItems?: number;
  concurrency?: number;
  onProgress?: (p: ExtractProgress) => void;
  /**
   * Called once per item that was found but NOT emitted. Today only media items (file items
   * with a blob) are skipped: Serialization push can't carry their binary yet. Media FOLDERS
   * are ordinary items and are kept; descendants of a skipped item are still walked.
   */
  onSkip?: (s: SkippedItem) => void;
  signal?: AbortSignal;
}

export interface SkippedItem {
  path: string;
  /** Lowercase dashed GUID, no braces. */
  id: string;
  reason: "media";
}

// ───────────────────────────── constants ─────────────────────────────

const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

/** System fields kept even when they would otherwise be skipped (e.g. inherited from standard values). */
const ALWAYS_KEEP = new Set([
  "8cdc337e-a112-42fb-bbb4-4143751e123f", // __Revision
  "25bed78c-4957-4165-998a-ca1b52f67497", // __Created
  "d9cf14b1-fa16-4ba6-9288-e8a174d4d522", // __Updated
]);

/** /sitecore/templates/System/Media/Unversioned/File and .../Versioned/File. */
export const MEDIA_FILE_TEMPLATE_IDS = [
  "962b53c4-f93b-4df9-9821-415c867b8903",
  "611933ac-ce0c-4ddc-9683-f2a7bd8b2d53",
];

const TEMPLATE_FIELD_TEMPLATE = "455a3e98-a627-4b40-8035-e683a0331ac7";
const SHARED_CHECKBOX = "{BE351A73-FCB0-4213-93FA-C302D8AB4F51}";
const UNVERSIONED_CHECKBOX = "{39847666-389D-409B-95BD-F2016F11EED5}";

const FIELD_PAGE = 200;
const CHILD_PAGE = 100;

// ───────────────────────────── GraphQL ─────────────────────────────

const FIELD_NODE = `fieldId(format: D) name value
        containsStandardValue containsFallbackValue containsInheritedValue
        templateField { versioning blob }`;

const FIELDS_ARGS = `ownFields: false, excludeStandardFields: false, withLanguageFallback: false`;

const MEDIA_IDS_GQL = MEDIA_FILE_TEMPLATE_IDS.map((id) => `"{${id.toUpperCase()}}"`).join(", ");

const ITEM_BODY = `
    itemId(format: D) name path
    parent { itemId(format: D) }
    template { templateId(format: D) hasMedia: hasAnyOfBaseTemplates(templateIds: [${MEDIA_IDS_GQL}]) }
    hasChildren(includeHiddenItems: true)
    versions(allLanguages: true) {
      version language { name }
      fields(${FIELDS_ARGS}, first: ${FIELD_PAGE}) {
        nodes { ${FIELD_NODE} }
        pageInfo { hasNextPage endCursor }
      }
    }`;

// `language: "en"` only selects which language the root Item object is materialised in;
// without existingVersionOnly the item is returned even if it has no "en" version, and
// `versions(allLanguages: true)` lists every language regardless.
const Q_ITEM_BY_PATH = `query ItemByPath($path: String!, $db: String!) {
  item(where: { path: $path, database: $db, language: "en" }) {${ITEM_BODY}
  }
}`;

const Q_ITEM_BY_ID = `query ItemById($id: ID!, $db: String!) {
  item(where: { itemId: $id, database: $db, language: "en" }) {${ITEM_BODY}
  }
}`;

const Q_VERSION_FIELDS = `query VersionFields($id: ID!, $db: String!, $lang: String!, $ver: Int!, $after: String) {
  item(where: { itemId: $id, database: $db, language: $lang, version: $ver, existingVersionOnly: true }) {
    fields(${FIELDS_ARGS}, first: ${FIELD_PAGE}, after: $after) {
      nodes { ${FIELD_NODE} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

// Same field selection as Q_VERSION_FIELDS, without a version: used only for items that have
// NO versions, whose shared fields are otherwise invisible (they are read via versions{}).
const Q_UNVERSIONED_ITEM_FIELDS = `query ItemSharedFields($id: ID!, $db: String!, $after: String) {
  item(where: { itemId: $id, database: $db, language: "en" }) {
    fields(${FIELDS_ARGS}, first: ${FIELD_PAGE}, after: $after) {
      nodes { ${FIELD_NODE} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const Q_CHILDREN = `query Children($id: ID!, $db: String!, $after: String) {
  item(where: { itemId: $id, database: $db, language: "en" }) {
    children(first: ${CHILD_PAGE}, after: $after, includeHiddenItems: true) {
      nodes { itemId(format: D) path }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const Q_FIELD_DEF = `query FieldDef($id: ID!, $db: String!) {
  item(where: { itemId: $id, database: $db, language: "en" }) {
    template { templateId(format: D) }
    shared: field(name: "${SHARED_CHECKBOX}") { value }
    unversioned: field(name: "${UNVERSIONED_CHECKBOX}") { value }
  }
}`;

// ───────────────────────────── raw response shapes ─────────────────────────────

interface PageInfo { hasNextPage: boolean; endCursor: string | null }

export interface RawField {
  fieldId: string;
  name: string;
  value: string | null;
  containsStandardValue?: boolean;
  containsFallbackValue?: boolean;
  containsInheritedValue?: boolean;
  templateField?: { versioning?: string | null; blob?: boolean | null } | null;
}

interface RawVersion {
  version: number;
  language: { name: string };
  fields: { nodes: RawField[]; pageInfo: PageInfo };
}

interface RawItem {
  itemId: string;
  name: string;
  path: string;
  parent: { itemId: string } | null;
  template: { templateId: string; hasMedia: boolean };
  hasChildren: boolean;
  versions: RawVersion[];
}

/** One language+version with all of its field nodes (all pages). */
export interface VersionFields {
  language: string;
  version: number;
  fields: RawField[];
}

// ───────────────────────────── pure helpers ─────────────────────────────

/** Normalise any GUID form (N, D, B) to lowercase dashed without braces. */
export function guid(s: string): string {
  const h = String(s).replace(/[{}\-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) throw new Error(`Not a GUID: ${s}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Map templateField.versioning to a FieldScope; null when absent or unrecognised. */
export function scopeFromVersioning(v: string | null | undefined): FieldScope | null {
  switch ((v ?? "").toUpperCase()) {
    case "SHARED": return "shared";
    case "UNVERSIONED": return "unversioned";
    case "VERSIONED": return "versioned";
    default: return null;
  }
}

/**
 * True when the field's value is stored on the item itself: not a standard value, not a
 * language-fallback value, not a clone-inherited value, and not empty. __Revision /
 * __Created / __Updated are kept whenever non-empty.
 */
export function isOwnValue(f: RawField): boolean {
  const value = f.value ?? "";
  if (value === "") return false;
  if (ALWAYS_KEEP.has(guid(f.fieldId))) return true;
  return !f.containsStandardValue && !f.containsFallbackValue && !f.containsInheritedValue;
}

/**
 * Media detection, kept separate so blob support can replace the rejection later.
 * An item is media when its template is or inherits Unversioned/Versioned File, or when it
 * carries a non-empty value in a blob (Attachment) field.
 */
export function isMediaItem(info: {
  templateId: string;
  inheritsMediaFile: boolean;
  fields: Pick<RawField, "value" | "templateField">[];
}): boolean {
  if (info.inheritsMediaFile) return true;
  if (MEDIA_FILE_TEMPLATE_IDS.includes(guid(info.templateId))) return true;
  return info.fields.some((f) => !!f.templateField?.blob && (f.value ?? "") !== "");
}

/**
 * Turn per-version field nodes into ExtractedFields. Order: versions sorted by language
 * then version number, fields in API order within each version.
 *  - shared: emitted once (first occurrence).
 *  - unversioned: emitted once per language, taken from that language's latest version.
 *  - versioned: emitted per language+version.
 * `resolveScope` is consulted only for fields whose templateField.versioning is missing.
 */
export async function buildFields(
  versions: VersionFields[],
  resolveScope: (fieldId: string) => Promise<FieldScope | null>,
): Promise<ExtractedField[]> {
  const sorted = [...versions].sort((a, b) => a.language.localeCompare(b.language) || a.version - b.version);
  const latestByLang = new Map<string, number>();
  for (const v of sorted) latestByLang.set(v.language, Math.max(latestByLang.get(v.language) ?? 0, v.version));

  // Resolve every scope the schema didn't supply in one parallel batch (the resolver caches),
  // instead of one awaited lookup per field inside the loop below.
  const unresolved = new Set<string>();
  for (const v of sorted) {
    for (const f of v.fields) {
      if (isOwnValue(f) && !scopeFromVersioning(f.templateField?.versioning)) unresolved.add(guid(f.fieldId));
    }
  }
  const resolved = new Map<string, FieldScope | null>();
  await Promise.all([...unresolved].map(async (id) => { resolved.set(id, await resolveScope(id)); }));

  const out: ExtractedField[] = [];
  const seenShared = new Set<string>();
  const seenUnversioned = new Set<string>();

  for (const v of sorted) {
    for (const f of v.fields) {
      if (!isOwnValue(f)) continue;
      const id = guid(f.fieldId);
      const scope = scopeFromVersioning(f.templateField?.versioning) ?? resolved.get(id) ?? "versioned";
      const base = { id, hint: f.name, value: f.value ?? "" };
      if (scope === "shared") {
        if (seenShared.has(id)) continue;
        seenShared.add(id);
        out.push({ ...base, scope });
      } else if (scope === "unversioned") {
        if (v.version !== latestByLang.get(v.language)) continue;
        const k = `${id}|${v.language}`;
        if (seenUnversioned.has(k)) continue;
        seenUnversioned.add(k);
        out.push({ ...base, scope, language: v.language });
      } else {
        out.push({ ...base, scope, language: v.language, version: v.version });
      }
    }
  }
  return out;
}

function pathDepth(p: string): number {
  return p.split("/").filter(Boolean).length;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Extraction aborted");
  }
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      throwIfAborted(signal);
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

// ───────────────────────────── GraphQL client ─────────────────────────────

export function makeGql(host: string, token: string, fetchImpl: typeof fetch = fetch): GqlFn {
  const base = host.trim().replace(/\/+$/, "");
  const url = (/^https?:\/\//i.test(base) ? base : `https://${base}`) + "/sitecore/api/authoring/graphql/v1";
  return async <T = unknown>(query: string, variables?: Record<string, unknown>): Promise<T> => {
    if (/\bmutation\b/i.test(query)) {
      throw new Error("Read-only GraphQL client: queries containing 'mutation' are refused");
    }
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables }),
      });
    } catch (e) {
      throw new Error(`Authoring GraphQL request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    let json: { data?: T; errors?: { message?: string }[] } | undefined;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) {
      const detail = json?.errors?.map((e) => e.message).join("; ") || text.slice(0, 300) || res.statusText;
      throw new Error(`Authoring GraphQL HTTP ${res.status}: ${detail}`);
    }
    if (json?.errors?.length) {
      throw new Error(`Authoring GraphQL error: ${json.errors.map((e) => e.message ?? JSON.stringify(e)).join("; ")}`);
    }
    if (!json || json.data === undefined) throw new Error("Authoring GraphQL: response had no data");
    return json.data as T;
  };
}

// ───────────────────────────── extraction ─────────────────────────────

/** Fetch the remaining pages of one version's fields (first page already in hand). */
async function completeVersion(gql: GqlFn, id: string, db: string, v: RawVersion, signal?: AbortSignal): Promise<VersionFields> {
  const fields = [...v.fields.nodes];
  let after = v.fields.pageInfo.hasNextPage ? v.fields.pageInfo.endCursor : null;
  while (after) {
    throwIfAborted(signal);
    const d = await gql<{ item: { fields: { nodes: RawField[]; pageInfo: PageInfo } } | null }>(
      Q_VERSION_FIELDS, { id, db, lang: v.language.name, ver: v.version, after });
    if (!d.item) throw new Error(`Version ${v.language.name}#${v.version} disappeared while reading item ${id}`);
    fields.push(...d.item.fields.nodes);
    after = d.item.fields.pageInfo.hasNextPage ? d.item.fields.pageInfo.endCursor : null;
  }
  return { language: v.language.name, version: v.version, fields };
}

/** All field nodes of an item with no versions (for its shared values only). */
async function versionlessFields(gql: GqlFn, id: string, db: string, signal?: AbortSignal): Promise<RawField[]> {
  const fields: RawField[] = [];
  let after: string | null = null;
  do {
    throwIfAborted(signal);
    const d: { item: { fields: { nodes: RawField[]; pageInfo: PageInfo } } | null } = await gql(
      Q_UNVERSIONED_ITEM_FIELDS, { id, db, after });
    if (!d.item) throw new Error(`Item ${id} disappeared while reading its shared fields`);
    fields.push(...d.item.fields.nodes);
    after = d.item.fields.pageInfo.hasNextPage ? d.item.fields.pageInfo.endCursor : null;
  } while (after);
  return fields;
}

async function listChildren(gql: GqlFn, id: string, db: string, signal?: AbortSignal): Promise<{ itemId: string; path: string }[]> {
  const kids: { itemId: string; path: string }[] = [];
  let after: string | null = null;
  do {
    throwIfAborted(signal);
    const d: { item: { children: { nodes: { itemId: string; path: string }[]; pageInfo: PageInfo } } | null } =
      await gql(Q_CHILDREN, { id, db, after });
    if (!d.item) throw new Error(`Item ${id} disappeared while listing its children`);
    kids.push(...d.item.children.nodes);
    after = d.item.children.pageInfo.hasNextPage ? d.item.children.pageInfo.endCursor : null;
  } while (after);
  return kids;
}

function makeScopeResolver(gql: GqlFn, db: string): (fieldId: string) => Promise<FieldScope | null> {
  const cache = new Map<string, Promise<FieldScope | null>>();
  return (fieldId) => {
    let p = cache.get(fieldId);
    if (!p) {
      p = (async () => {
        const d = await gql<{ item: { template: { templateId: string }; shared: { value: string } | null; unversioned: { value: string } | null } | null }>(
          Q_FIELD_DEF, { id: `{${fieldId}}`, db });
        const def = d.item;
        if (!def || guid(def.template.templateId) !== TEMPLATE_FIELD_TEMPLATE) return null;
        return def.shared?.value === "1" ? "shared" : def.unversioned?.value === "1" ? "unversioned" : "versioned";
      })();
      cache.set(fieldId, p);
    }
    return p;
  };
}

/** Returns null for a media item (skipped — Serialization push can't carry blobs yet). */
async function toExtracted(
  gql: GqlFn, raw: RawItem, db: string, resolveScope: (id: string) => Promise<FieldScope | null>, signal?: AbortSignal,
): Promise<ExtractedItem | null> {
  // Versions page independently; results keep input order.
  const versions: VersionFields[] = await Promise.all(
    raw.versions.map((v) => completeVersion(gql, raw.itemId, db, v, signal)));

  // An item with no versions still carries shared values (sort order, insert options, shared
  // layout…). Fields are otherwise read only through versions{}, so fetch them separately and
  // keep the shared ones: there is no language/version to attach anything else to.
  let fields: ExtractedField[];
  let mediaProbe: RawField[];
  if (versions.length) {
    fields = await buildFields(versions, resolveScope);
    mediaProbe = versions.flatMap((v) => v.fields);
  } else {
    mediaProbe = await versionlessFields(gql, raw.itemId, db, signal);
    const all = await buildFields([{ language: "", version: 0, fields: mediaProbe }], resolveScope);
    fields = all.filter((f) => f.scope === "shared");
  }

  if (isMediaItem({ templateId: raw.template.templateId, inheritsMediaFile: raw.template.hasMedia, fields: mediaProbe })) {
    return null;
  }

  return {
    id: guid(raw.itemId),
    parentId: raw.parent ? guid(raw.parent.itemId) : ZERO_GUID,
    templateId: guid(raw.template.templateId),
    masterId: null, // BranchId is not exposed by the Authoring GraphQL schema
    name: raw.name,
    path: raw.path,
    database: db,
    fields,
    versions: versions
      .map((v) => ({ language: v.language, version: v.version }))
      .sort((a, b) => a.language.localeCompare(b.language) || a.version - b.version),
  };
}

/**
 * Extract every item selected by `roots`, read-only. SingleItem → the root only;
 * ItemAndDescendants → breadth-first over children (hidden included). Items reached by
 * several roots appear once; the result is ordered so every parent precedes its children.
 * Media items (roots included) are not emitted: each is reported once via `opts.onSkip`,
 * and its descendants are still walked.
 *
 * Cost per item: 1 query (item + all versions + first 200 fields of each version),
 * + 1 per extra 200-field page per version, + 1 per 100 children when it has children,
 * + 1 cached definition lookup per distinct field lacking templateField.versioning.
 */
export async function extractTrees(gql: GqlFn, roots: ExtractRoot[], opts: ExtractOptions = {}): Promise<ExtractedItem[]> {
  const db = opts.database ?? "master";
  const maxItems = opts.maxItems ?? 5000;
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const { signal, onProgress, onSkip } = opts;
  const resolveScope = makeScopeResolver(gql, db);

  const emitted = new Map<string, ExtractedItem>(); // id → item, insertion order = discovery order
  const skipped = new Set<string>(); // ids found but not emitted (media)
  const seen = (id: string) => emitted.has(id) || skipped.has(id);
  const keep = (raw: RawItem, item: ExtractedItem | null) => {
    if (item) { emitted.set(item.id, item); return; }
    const id = guid(raw.itemId);
    if (skipped.has(id)) return;
    skipped.add(id);
    onSkip?.({ path: raw.path, id, reason: "media" });
  };
  const expanded = new Set<string>(); // ids whose descendants have been walked
  let found = 0;
  let extracted = 0;

  const report = (currentPath?: string) => onProgress?.({ found, extracted, currentPath });
  const count = (path: string) => {
    found++;
    if (found > maxItems) {
      throw new Error(
        `The selection contains more than ${maxItems} items (limit reached at ${path}). ` +
        `Split the transfer into smaller roots or narrower scopes.`);
    }
  };

  const fetchById = async (id: string): Promise<RawItem> => {
    throwIfAborted(signal);
    const d = await gql<{ item: RawItem | null }>(Q_ITEM_BY_ID, { id: `{${guid(id)}}`, db });
    if (!d.item) throw new Error(`Item ${id} was not found in ${db} while extracting`);
    return d.item;
  };

  // LatestWin is rejected before any request is made (project invariant).
  for (const root of roots) {
    if ((root.mergeStrategy as string) === "LatestWin") {
      throw new Error("Merge strategy 'LatestWin' is not supported");
    }
  }

  // Roots are independent, so resolve and extract them with bounded concurrency rather than
  // one by one (a 300-row bulk import was ~300 serial round trips). Duplicate roots are
  // extracted once; emission order below is still root order.
  const rootRaws = await mapPool(roots, concurrency, async (root) => {
    const path = root.path.trim();
    const d = await gql<{ item: RawItem | null }>(Q_ITEM_BY_PATH, { path, db });
    if (!d.item) throw new Error(`Item not found in ${db}: ${path}`);
    return d.item;
  }, signal);
  const uniqueRoots: RawItem[] = [];
  const rootRawById = new Map<string, RawItem>();
  for (const raw of rootRaws) {
    const id = guid(raw.itemId);
    if (rootRawById.has(id)) continue;
    rootRawById.set(id, raw);
    count(raw.path);
    uniqueRoots.push(raw);
  }
  report();
  const rootItems = new Map<string, ExtractedItem | null>();
  await mapPool(uniqueRoots, concurrency, async (raw) => {
    rootItems.set(guid(raw.itemId), await toExtracted(gql, raw, db, resolveScope, signal));
    extracted++;
    report(raw.path);
  }, signal);

  for (const [ri, root] of roots.entries()) {
    throwIfAborted(signal);
    const rootRaw = rootRaws[ri];
    const rootId = guid(rootRaw.itemId);

    if (!seen(rootId)) keep(rootRaw, rootItems.get(rootId) ?? null);
    if (root.scope !== "ItemAndDescendants" || expanded.has(rootId)) continue;

    // Breadth-first, level by level: list children of the current level, then extract the
    // new ones with bounded concurrency. Already-expanded subtrees are skipped entirely.
    let level: { id: string; hasChildren: boolean }[] = [{ id: rootId, hasChildren: rootRaw.hasChildren }];
    while (level.length) {
      const toList = level.filter((n) => !expanded.has(n.id));
      toList.forEach((n) => expanded.add(n.id));
      const childLists = await mapPool(toList, concurrency,
        (n) => (n.hasChildren ? listChildren(gql, n.id, db, signal) : Promise.resolve([])), signal);

      const nextIds: { id: string; path: string }[] = [];
      const inNext = new Set<string>();
      const pending: { id: string; path: string }[] = [];
      const hasKids = new Map<string, boolean>();
      for (const kids of childLists) {
        for (const k of kids) {
          const id = guid(k.itemId);
          if (expanded.has(id) || inNext.has(id)) continue;
          inNext.add(id);
          nextIds.push({ id, path: k.path });
          if (seen(id)) continue;
          const asRoot = rootRawById.get(id);
          if (asRoot) {
            // A later root inside this subtree: already counted and extracted up front;
            // emit it here so discovery order matches the sequential walk.
            keep(asRoot, rootItems.get(id) ?? null);
            hasKids.set(id, asRoot.hasChildren);
          } else {
            count(k.path);
            pending.push({ id, path: k.path });
          }
        }
      }
      report();

      const fetched = await mapPool(pending, concurrency, async (n) => {
        const raw = await fetchById(n.id);
        const item = await toExtracted(gql, raw, db, resolveScope, signal);
        extracted++;
        report(raw.path);
        return { raw, item, hasChildren: raw.hasChildren };
      }, signal);
      fetched.forEach((f, i) => { keep(f.raw, f.item); hasKids.set(pending[i].id, f.hasChildren); });

      // Items already emitted (as an earlier SingleItem root) still need expanding; we
      // don't know hasChildren for them, so assume true and let listChildren find out.
      level = nextIds.map((n) => ({ id: n.id, hasChildren: hasKids.get(n.id) ?? true }));
    }
  }

  // Stable sort by depth: keeps BFS/discovery order within a depth and guarantees parents
  // precede children even when overlapping roots were given deepest-first.
  return [...emitted.values()]
    .map((item, i) => ({ item, i, depth: pathDepth(item.path) }))
    .sort((a, b) => a.depth - b.depth || a.i - b.i)
    .map((x) => x.item);
}

// ───────────────────────────── skipped items → push plan ─────────────────────────────

export interface SkipPlan {
  /** Roots that still get an include (a root that was itself skipped is dropped). */
  roots: ExtractRoot[];
  /** Items to render and push. */
  items: ExtractedItem[];
  /**
   * `Ignored` rules to put FIRST in an include, keyed by that root's `path` as given. Only for
   * OverrideExistingTree (CreateUpdateAndDelete) trees: there a skipped item with no YAML file
   * would otherwise be DELETED from the target by `ser push`.
   */
  ignoreRules: Map<string, string[]>;
  /** Paths of extracted items that can't be pushed because they sit under a skipped item. */
  notPushed: string[];
}

const segs = (p: string) => p.split("/").filter((s) => s !== "");
const pathKey = (p: string) => "/" + segs(p).join("/").toLowerCase();

/**
 * Pure. Turns the skipped items of an extraction into a safe push plan: drops includes whose
 * root was skipped, protects skipped items inside delete-capable trees with `Ignored` rules, and
 * drops the (rare) extracted items that end up under an ignored or dropped path. Coverage uses
 * the same rule as lib/scsYaml.ts: the deepest root that covers the path.
 */
export function planSkippedPush(roots: ExtractRoot[], items: ExtractedItem[], skipped: { path: string }[]): SkipPlan {
  const skippedKeys = new Set(skipped.map((s) => pathKey(s.path)));
  // Root keys computed once (owner() runs per item; recomputing was O(items × roots) string work).
  const kept = roots
    .filter((r) => !skippedKeys.has(pathKey(r.path)))
    .map((r) => ({ r, key: pathKey(r.path) }));
  const owner = (key: string): ExtractRoot | undefined => {
    let best: ExtractRoot | undefined;
    let bestLen = -1;
    for (const { r, key: rk } of kept) {
      const covers = key === rk || (r.scope === "ItemAndDescendants" && key.startsWith(rk + "/"));
      if (covers && rk.length > bestLen) { best = r; bestLen = rk.length; }
    }
    return best;
  };

  const ignoreRules = new Map<string, string[]>();
  // Skipped items inside a kept root, grouped by that root. Whatever the merge strategy, an
  // extracted item below one of them can't be pushed: its parent never reaches the target.
  const skippedUnder = new Map<ExtractRoot, string[]>();
  for (const s of skipped) {
    const key = pathKey(s.path);
    const r = owner(key);
    if (!r || key === pathKey(r.path)) continue;
    skippedUnder.set(r, [...(skippedUnder.get(r) ?? []), key]);
    // Only delete-capable trees need an Ignored rule, or ser push would DELETE the item.
    if (r.mergeStrategy !== "OverrideExistingTree") continue;
    const rel = "/" + segs(s.path).slice(segs(r.path).length).join("/");
    const list = ignoreRules.get(r.path) ?? [];
    if (!list.some((x) => x.toLowerCase() === rel.toLowerCase())) list.push(rel);
    ignoreRules.set(r.path, list);
  }

  const out: ExtractedItem[] = [];
  const notPushed: string[] = [];
  for (const item of items) {
    const key = pathKey(item.path);
    const r = owner(key);
    if (!r || (skippedUnder.get(r) ?? []).some((g) => key.startsWith(g + "/"))) notPushed.push(item.path);
    else out.push(item);
  }
  return { roots: kept.map((k) => k.r), items: out, ignoreRules, notPushed };
}
