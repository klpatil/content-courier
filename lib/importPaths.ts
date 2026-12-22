/**
 * Bulk-import parser for the "Content to move" list.
 *
 * Pure module — no React, no DOM, no fetch. The UI and any offline tooling
 * (see .claude/skills/converting-transfer-sheets) both go through here so that
 * import-time and edit-time rules can never diverge.
 *
 * THIS FILE IS THE THIRD INDEPENDENT "LatestWin" BLOCK. The other two are
 * MERGE_STRATEGIES in app/page.tsx and the 400 in app/api/transfer/initiate/route.ts.
 * All three must stay in place — see CLAUDE.md.
 */

import type { DataTree, MergeStrategy, Scope } from "./types";

/* ------------------------------------------------------------------ types */

export type ImportColumn = "ItemPath" | "Scope" | "MergeStrategy" | "Database" | "Include" | "Notes";

export type ImportReason =
  | "missing-path"
  | "bad-path-prefix"
  | "bad-path-chars"
  | "unknown-scope"
  | "unknown-merge-strategy"
  | "blocked-merge-strategy"
  | "unknown-include-flag"
  | "unknown-database"
  | "suspicious-path"
  | "excluded"
  | "duplicate";

export type RowStatus = "ok" | "excluded" | "duplicate" | "error";

export interface ParsedRow {
  /** 1-based line number in the pasted/loaded text, for error messages. */
  line: number;
  cells: string[];
  status: RowStatus;
  reasons: ImportReason[];
  /** One display-ready sentence. */
  message?: string;
  /** Present iff status === "ok". */
  tree?: DataTree;
  database?: string;
  notes?: string;
}

export type Delimiter = "\t" | "," | ";" | "|";

export interface ParseResult {
  rows: ParsedRow[];
  /** status === "ok" rows only, in source order. */
  trees: DataTree[];
  delimiter: Delimiter;
  /** True when no delimiter was found — one bare path per line. */
  singleColumn: boolean;
  headerDetected: boolean;
  columnMap: Partial<Record<ImportColumn, number>>;
  unmappedHeaders: string[];
  /** Distinct non-blank Database values seen. */
  databases: string[];
  databaseConflict: boolean;
  counts: {
    lines: number;
    ok: number;
    excluded: number;
    duplicate: number;
    error: number;
    blockedLatestWin: number;
  };
  /** Set when nothing usable was found at all. */
  fatal?: string;
}

export interface ParseOptions {
  /** Force a delimiter instead of auto-detecting. */
  delimiter?: Delimiter;
  /** Existing path keys, so Append mode dedupes against the current list. */
  existingPathKeys?: Set<string>;
  /** Default 5000; beyond it the parse is fatal. */
  maxRows?: number;
}

export interface RowIssue {
  level: "error" | "warn";
  reason: ImportReason;
  message: string;
}

/* ----------------------------------------------------------------- tables */

/** Lowercase, strip everything that isn't a letter or digit. */
function key(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const HEADER_ALIASES: Record<string, ImportColumn> = {
  itempath: "ItemPath",
  path: "ItemPath",
  item: "ItemPath",
  itemname: "ItemPath",
  sitecorepath: "ItemPath",
  fullpath: "ItemPath",

  scope: "Scope",

  mergestrategy: "MergeStrategy",
  merge: "MergeStrategy",
  strategy: "MergeStrategy",
  mergemode: "MergeStrategy",

  database: "Database",
  db: "Database",

  include: "Include",
  included: "Include",
  enabled: "Include",
  active: "Include",

  notes: "Notes",
  note: "Notes",
  comment: "Notes",
  comments: "Notes",
  description: "Notes",
};

// Exact map lookup, never prefix matching — "item" and "itemanddescendants"
// collide under prefix matching.
const SCOPE_ALIASES: Record<string, Scope> = {
  singleitem: "SingleItem",
  single: "SingleItem",
  item: "SingleItem",
  itemonly: "SingleItem",
  justtheitem: "SingleItem",
  self: "SingleItem",
  one: "SingleItem",
  no: "SingleItem",
  false: "SingleItem",

  itemanddescendants: "ItemAndDescendants",
  itemdescendants: "ItemAndDescendants",
  itemplusdescendants: "ItemAndDescendants",
  descendants: "ItemAndDescendants",
  itemandchildren: "ItemAndDescendants",
  children: "ItemAndDescendants",
  tree: "ItemAndDescendants",
  subtree: "ItemAndDescendants",
  recursive: "ItemAndDescendants",
  all: "ItemAndDescendants",
  yes: "ItemAndDescendants",
  true: "ItemAndDescendants",
};

// Note: bare "replace"/"overwrite" map to the NARROWER OverrideExistingItem.
// Tree override destroys a whole subtree on the target; when an alias is
// ambiguous, resolve to the less destructive operation.
const MERGE_ALIASES: Record<string, MergeStrategy> = {
  overrideexistingitem: "OverrideExistingItem",
  overrideitem: "OverrideExistingItem",
  override: "OverrideExistingItem",
  overwrite: "OverrideExistingItem",
  replace: "OverrideExistingItem",
  replaceitem: "OverrideExistingItem",
  force: "OverrideExistingItem",

  keepexistingitem: "KeepExistingItem",
  keepitem: "KeepExistingItem",
  keep: "KeepExistingItem",
  skip: "KeepExistingItem",
  skipexisting: "KeepExistingItem",
  ignore: "KeepExistingItem",
  dontoverwrite: "KeepExistingItem",

  overrideexistingtree: "OverrideExistingTree",
  overridetree: "OverrideExistingTree",
  replacetree: "OverrideExistingTree",
  overwritetree: "OverrideExistingTree",

  // Recognised ONLY so it can be rejected with a specific message.
  latestwin: "LatestWin",
  latestwins: "LatestWin",
  latest: "LatestWin",
  newestwins: "LatestWin",
};

const INCLUDE_TRUE = new Set([
  "",
  "true",
  "yes",
  "y",
  "1",
  "x",
  "include",
  "included",
  "on",
  "enabled",
]);
const INCLUDE_FALSE = new Set([
  "false",
  "no",
  "n",
  "0",
  "exclude",
  "excluded",
  "off",
  "disabled",
  "skip",
]);

const DATABASES = new Set(["master", "web", "core"]);

export const DEFAULT_SCOPE: Scope = "SingleItem";
export const DEFAULT_MERGE_STRATEGY: MergeStrategy = "OverrideExistingItem";

/* ----------------------------------------------------------- normalizers */

/**
 * Normalizes an item path. The prefix case-fix is load-bearing: the live
 * validity check is case-sensitive, so "/Sitecore/content/Home" would
 * otherwise be silently dropped.
 */
export function normalizeItemPath(raw: string): string {
  let s = (raw ?? "").replace(/^﻿/, "").trim();
  // Strip one layer of hand-typed surrounding quotes (the CSV reader already
  // handles real quoting).
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  if (/^\/sitecore\//i.test(s)) s = "/sitecore/" + s.slice("/sitecore/".length);
  return s;
}

/** Dedupe key for an ALREADY-normalized path. Avoids re-normalizing in hot loops. */
function keyOfNormalized(normalized: string): string {
  return normalized.toLowerCase().replace(/\/+$/, "");
}

/** Dedupe key: Sitecore paths are case-insensitive. */
export function pathKey(path: string): string {
  return keyOfNormalized(normalizeItemPath(path));
}

export function normalizeScope(raw: string): Scope | null {
  const k = key(raw ?? "");
  if (!k) return DEFAULT_SCOPE;
  return SCOPE_ALIASES[k] ?? null;
}

/** May return "LatestWin" — callers must reject it. */
export function normalizeMergeStrategy(raw: string): MergeStrategy | null {
  const k = key(raw ?? "");
  if (!k) return DEFAULT_MERGE_STRATEGY;
  return MERGE_ALIASES[k] ?? null;
}

export function normalizeIncludeFlag(raw: string): boolean | null {
  const k = key(raw ?? "");
  if (INCLUDE_TRUE.has(k)) return true;
  if (INCLUDE_FALSE.has(k)) return false;
  return null;
}

export function normalizeDatabase(raw: string): string | null {
  const k = (raw ?? "").trim().toLowerCase();
  if (!k) return "";
  return DATABASES.has(k) ? k : null;
}

const BAD_PATH_CHARS = /[*?|<>"\n\r\t]/;

/** Validates an already-normalized path. */
function checkPath(path: string): RowIssue | null {
  if (!path) {
    return { level: "error", reason: "missing-path", message: "no item path" };
  }
  if (!path.startsWith("/sitecore/")) {
    return { level: "error", reason: "bad-path-prefix", message: "must start with /sitecore/" };
  }
  if (BAD_PATH_CHARS.test(path)) {
    return { level: "error", reason: "bad-path-chars", message: "contains invalid characters" };
  }
  if (path.includes("..")) {
    return { level: "warn", reason: "suspicious-path", message: "contains '..'" };
  }
  if (path === "/sitecore" || path === "/sitecore/") {
    return {
      level: "warn",
      reason: "suspicious-path",
      message: "targets the entire /sitecore tree",
    };
  }
  return null;
}

/* -------------------------------------------------------------- splitting */

const DELIMITERS: Delimiter[] = ["\t", ",", ";", "|"];

/** Counts delimiter occurrences outside double quotes. */
function countOutsideQuotes(line: string, delim: string): number {
  let n = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && ch === delim) {
      n++;
    }
  }
  return n;
}

export function detectDelimiter(text: string): { delimiter: Delimiter; singleColumn: boolean } {
  const sample = text
    .replace(/^﻿/, "")
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .slice(0, 5);

  if (!sample.length) return { delimiter: "\t", singleColumn: true };

  let best: { delimiter: Delimiter; score: number } | null = null;
  for (const d of DELIMITERS) {
    const counts = sample.map((l) => countOutsideQuotes(l, d));
    const present = counts.filter((c) => c > 0).length;
    if (present === 0) continue;
    // Reward appearing on most lines, and a consistent per-line count.
    const total = counts.reduce((a, b) => a + b, 0);
    const nonZero = counts.filter((c) => c > 0);
    const mode = nonZero.sort((a, b) => a - b)[Math.floor(nonZero.length / 2)];
    const consistent = counts.filter((c) => c === mode).length;
    const score = present * 100 + consistent * 10 + Math.min(total, 9);
    // Ties break tab-first: pasting an Excel range puts TSV on the clipboard.
    if (!best || score > best.score) best = { delimiter: d, score };
  }

  return best ? { delimiter: best.delimiter, singleColumn: false } : { delimiter: "\t", singleColumn: true };
}

/**
 * Minimal RFC 4180 reader. Returns one string[] per record; records are
 * tagged with their starting line number by the caller via `lineOf`.
 */
export function splitDelimited(text: string, delimiter: Delimiter): string[][] {
  const src = text.replace(/^﻿/, "").replace(/\r\n|\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let fieldWasQuoted = false;
  let atFieldStart = true;

  const endField = () => {
    row.push(fieldWasQuoted ? field : field.trim());
    field = "";
    fieldWasQuoted = false;
    atFieldStart = true;
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];

    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && atFieldStart) {
      quoted = true;
      fieldWasQuoted = true;
      atFieldStart = false;
      continue;
    }
    if (ch === delimiter) {
      endField();
      continue;
    }
    if (ch === "\n") {
      endRow();
      continue;
    }
    field += ch;
    atFieldStart = false;
  }
  // Trailing field/row (no final newline).
  if (field !== "" || fieldWasQuoted || row.length) endRow();

  return rows;
}

/** Line number each record starts on, accounting for newlines inside quotes. */
function recordLineNumbers(text: string, delimiter: Delimiter): number[] {
  const src = text.replace(/^﻿/, "").replace(/\r\n|\r/g, "\n");
  const lines: number[] = [];
  let line = 1;
  let quoted = false;
  let started = false;
  let atFieldStart = true;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!started) {
      lines.push(line);
      started = true;
    }
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') i++;
        else quoted = false;
      } else if (ch === "\n") {
        line++;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
      continue;
    }
    if (ch === delimiter) {
      atFieldStart = true;
      continue;
    }
    if (ch === "\n") {
      line++;
      started = false;
      atFieldStart = true;
      continue;
    }
    atFieldStart = false;
  }
  return lines;
}

/* ------------------------------------------------------------ header scan */

function looksLikePath(cell: string): boolean {
  return /^\/sitecore\//i.test(cell.trim().replace(/^["']|["']$/g, ""));
}

function mapHeader(cells: string[]): {
  columnMap: Partial<Record<ImportColumn, number>>;
  unmapped: string[];
} {
  const columnMap: Partial<Record<ImportColumn, number>> = {};
  const unmapped: string[] = [];
  cells.forEach((cell, i) => {
    const col = HEADER_ALIASES[key(cell)];
    if (col && columnMap[col] === undefined) columnMap[col] = i;
    else if (cell.trim()) unmapped.push(cell.trim());
  });
  return { columnMap, unmapped };
}

/* --------------------------------------------------------------- parsing */

export function parseImport(text: string, opts: ParseOptions = {}): ParseResult {
  const maxRows = opts.maxRows ?? 5000;
  const detected = detectDelimiter(text);
  const delimiter = opts.delimiter ?? detected.delimiter;
  const singleColumn = opts.delimiter ? false : detected.singleColumn;

  const empty: ParseResult = {
    rows: [],
    trees: [],
    delimiter,
    singleColumn,
    headerDetected: false,
    columnMap: {},
    unmappedHeaders: [],
    databases: [],
    databaseConflict: false,
    counts: { lines: 0, ok: 0, excluded: 0, duplicate: 0, error: 0, blockedLatestWin: 0 },
  };

  if (!text.trim()) return { ...empty, fatal: "Nothing to import." };

  const allRecords = splitDelimited(text, delimiter);
  const allLines = recordLineNumbers(text, delimiter);

  // Drop blank records and # comments, keeping line numbers aligned.
  const records: { cells: string[]; line: number }[] = [];
  allRecords.forEach((cells, i) => {
    const first = (cells[0] ?? "").trim();
    if (first.startsWith("#")) return;
    if (cells.every((c) => !c.trim())) return;
    records.push({ cells, line: allLines[i] ?? i + 1 });
  });

  if (!records.length) return { ...empty, fatal: "No data rows found." };
  if (records.length > maxRows) {
    return {
      ...empty,
      fatal: `${records.length} rows exceeds the ${maxRows}-row limit. Split the file.`,
    };
  }

  // Header iff something maps AND no cell looks like a path.
  let columnMap: Partial<Record<ImportColumn, number>> = {};
  let unmappedHeaders: string[] = [];
  let headerDetected = false;
  let dataStart = 0;

  if (!singleColumn) {
    const first = records[0].cells;
    const mapped = mapHeader(first);
    const hasMapping = Object.keys(mapped.columnMap).length > 0;
    const hasPath = first.some(looksLikePath);
    if (hasMapping && !hasPath) {
      headerDetected = true;
      columnMap = mapped.columnMap;
      unmappedHeaders = mapped.unmapped;
      dataStart = 1;
    }
  }
  if (!headerDetected) {
    // Positional, matching the on-screen column order.
    columnMap = singleColumn
      ? { ItemPath: 0 }
      : { ItemPath: 0, Scope: 1, MergeStrategy: 2 };
  }

  const cellAt = (cells: string[], col: ImportColumn): string => {
    const i = columnMap[col];
    return i === undefined ? "" : cells[i] ?? "";
  };

  const rows: ParsedRow[] = [];
  const trees: DataTree[] = [];
  const seen = new Set<string>(opts.existingPathKeys ?? []);
  const databases = new Set<string>();
  const counts = { lines: 0, ok: 0, excluded: 0, duplicate: 0, error: 0, blockedLatestWin: 0 };

  for (let r = dataStart; r < records.length; r++) {
    const { cells, line } = records[r];
    counts.lines++;

    const reasons: ImportReason[] = [];
    const messages: string[] = [];
    const push = (reason: ImportReason, message: string) => {
      reasons.push(reason);
      messages.push(message);
    };

    const path = normalizeItemPath(cellAt(cells, "ItemPath"));
    const pathIssue = checkPath(path);

    const scope = normalizeScope(cellAt(cells, "Scope"));
    if (scope === null) push("unknown-scope", `unrecognised Scope "${cellAt(cells, "Scope").trim()}"`);

    const rawMerge = cellAt(cells, "MergeStrategy");
    const merge = normalizeMergeStrategy(rawMerge);
    if (merge === null) {
      push("unknown-merge-strategy", `unrecognised MergeStrategy "${rawMerge.trim()}"`);
    } else if (merge === "LatestWin") {
      counts.blockedLatestWin++;
      push(
        "blocked-merge-strategy",
        "MergeStrategy LatestWin is blocked — it is not implemented in SitecoreAI and can crash the environment"
      );
    }

    const include = normalizeIncludeFlag(cellAt(cells, "Include"));
    if (include === null) {
      push("unknown-include-flag", `unrecognised Include value "${cellAt(cells, "Include").trim()}"`);
    }

    const rawDb = cellAt(cells, "Database");
    const db = normalizeDatabase(rawDb);
    if (db === null) push("unknown-database", `unrecognised Database "${rawDb.trim()}"`);
    else if (db) databases.add(db);

    const notes = cellAt(cells, "Notes").trim() || undefined;

    // Hard errors first.
    if (pathIssue?.level === "error") {
      push(pathIssue.reason, pathIssue.message);
    }
    const hasError = reasons.some((x) =>
      [
        "missing-path",
        "bad-path-prefix",
        "bad-path-chars",
        "unknown-scope",
        "unknown-merge-strategy",
        "blocked-merge-strategy",
        "unknown-include-flag",
        "unknown-database",
      ].includes(x)
    );

    if (hasError) {
      counts.error++;
      rows.push({ line, cells, status: "error", reasons, message: messages.join("; "), notes });
      continue;
    }

    if (include === false) {
      counts.excluded++;
      rows.push({
        line,
        cells,
        status: "excluded",
        reasons: ["excluded"],
        message: "Include is set to no",
        notes,
      });
      continue;
    }

    const k = pathKey(path);
    if (seen.has(k)) {
      counts.duplicate++;
      rows.push({
        line,
        cells,
        status: "duplicate",
        reasons: ["duplicate"],
        message: `duplicate of an earlier row (${path})`,
        notes,
      });
      continue;
    }
    seen.add(k);

    const tree: DataTree = {
      ItemPath: path,
      Scope: scope as Scope,
      MergeStrategy: merge as MergeStrategy,
    };
    trees.push(tree);
    counts.ok++;
    rows.push({
      line,
      cells,
      status: "ok",
      reasons: pathIssue ? [pathIssue.reason] : [],
      message: pathIssue?.message,
      tree,
      database: db || undefined,
      notes,
    });
  }

  const dbList = [...databases].sort();
  return {
    rows,
    trees,
    delimiter,
    singleColumn,
    headerDetected,
    columnMap,
    unmappedHeaders,
    databases: dbList,
    databaseConflict: dbList.length > 1,
    counts,
    fatal: counts.ok === 0 && counts.lines === 0 ? "No data rows found." : undefined,
  };
}

/* ------------------------------------------------------------ validation */

/**
 * Shared validator for the live row list. Index-aligned with the input so the
 * UI can render a message against the exact row.
 */
const VALID_SCOPES = new Set<string>(["SingleItem", "ItemAndDescendants"]);
/** LatestWin is deliberately absent: it is rejected earlier with its own reason and count. */
const VALID_MERGE_STRATEGIES = new Set<string>(["OverrideExistingItem", "KeepExistingItem", "OverrideExistingTree"]);

export function validateTrees(trees: DataTree[]): {
  valid: DataTree[];
  issues: (RowIssue | null)[];
  /** Per-row `level|message`, or "" when clean. Primitives so React.memo works. */
  issueTags: string[];
  /** Dedupe keys of every non-blank row, computed in the same pass. */
  pathKeys: Set<string>;
  blockedCount: number;
  duplicateCount: number;
} {
  const issues: (RowIssue | null)[] = [];
  const issueTags: string[] = [];
  const valid: DataTree[] = [];
  const seen = new Set<string>();
  let blockedCount = 0;
  let duplicateCount = 0;

  const push = (issue: RowIssue | null) => {
    issues.push(issue);
    issueTags.push(issue ? `${issue.level}|${issue.message}` : "");
  };

  for (const t of trees) {
    const path = normalizeItemPath(t.ItemPath ?? "");

    if (t.MergeStrategy === "LatestWin") {
      blockedCount++;
      push({
        level: "error",
        reason: "blocked-merge-strategy",
        message: "LatestWin is blocked — it can crash the target environment",
      });
      continue;
    }

    // An untouched blank starter row is not an error.
    if (!path) {
      push(null);
      continue;
    }

    const pathIssue = checkPath(path);
    if (pathIssue?.level === "error") {
      push(pathIssue);
      continue;
    }

    // UI rows always hold valid enums, but API bodies are hand-craftable: reject unknown
    // values here so a route fails with 400 up front, not after a long extraction.
    if (!VALID_SCOPES.has(t.Scope)) {
      push({ level: "error", reason: "unknown-scope", message: `unknown scope '${String(t.Scope)}'` });
      continue;
    }
    if (!VALID_MERGE_STRATEGIES.has(t.MergeStrategy)) {
      push({
        level: "error",
        reason: "unknown-merge-strategy",
        message: `unknown merge strategy '${String(t.MergeStrategy)}'`,
      });
      continue;
    }

    const k = keyOfNormalized(path);
    if (seen.has(k)) {
      duplicateCount++;
      push({ level: "error", reason: "duplicate", message: "duplicate item path" });
      continue;
    }
    seen.add(k);

    push(pathIssue ?? null);
    valid.push({ ItemPath: path, Scope: t.Scope, MergeStrategy: t.MergeStrategy });
  }

  return { valid, issues, issueTags, pathKeys: seen, blockedCount, duplicateCount };
}

/* --------------------------------------------------------------- writing */

const CSV_HEADER = "ItemPath,Scope,MergeStrategy,Database,Include,Notes";

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(trees: DataTree[], database = ""): string {
  const lines = [CSV_HEADER];
  for (const t of trees) {
    lines.push(
      [t.ItemPath, t.Scope, t.MergeStrategy, database, "yes", ""].map(csvCell).join(",")
    );
  }
  return lines.join("\r\n") + "\r\n";
}

export const TEMPLATE_FILENAME = "content-courier-import-template.csv";

// No "#" comment lines here — Excel renders them as junk rows in column A.
// Column documentation lives in the README and the in-app hint. Row 2 carries a
// quoted comma on purpose so the template exercises the quoting rules.
export const IMPORT_TEMPLATE_CSV =
  [
    CSV_HEADER,
    '/sitecore/content/MySite/Home,ItemAndDescendants,OverrideExistingItem,master,yes,"Homepage, plus all descendants"',
    "/sitecore/content/MySite/Settings,SingleItem,KeepExistingItem,master,yes,Do not clobber target settings",
    "/sitecore/content/MySite/Legacy,SingleItem,OverrideExistingItem,master,no,Disabled row - kept for reference",
  ].join("\r\n") + "\r\n";
