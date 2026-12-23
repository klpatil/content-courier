/**
 * Shared contract for the LOCAL serialization route:
 *
 *   cloud source --(Authoring GraphQL, lib/sourceExtract.ts)--> ExtractedItem[]
 *     --(lib/scsYaml.ts)--> Sitecore Content Serialization module + YAML files
 *     --(lib/cliPush.ts)--> `dotnet sitecore ser push` into the local CM
 *
 * Why: on a default local container setup there is no Azure Blob Storage, and every
 * Sitecore transfer API (Content Transfer, Item Transfer v2/v3) requires it on the target.
 * See docs/LOCAL-TRANSFER-SPIKE.md.
 *
 * Pure types only — no imports with side effects — so tests can compile it standalone.
 */

import type { MergeStrategy, Scope } from "./types";

export type FieldScope = "shared" | "unversioned" | "versioned";

export interface ExtractedField {
  /** Field ID, lowercase dashed GUID, no braces. */
  id: string;
  /** Field name, used as the SCS `Hint`. */
  hint: string;
  /** Raw Sitecore storage value. */
  value: string;
  scope: FieldScope;
  /** Required for unversioned + versioned. */
  language?: string;
  /** Required for versioned. */
  version?: number;
}

export interface ExtractedItem {
  /** Lowercase dashed GUID, no braces. */
  id: string;
  parentId: string;
  templateId: string;
  /** Branch ID; null when none / unknown. */
  masterId: string | null;
  name: string;
  /** Full Sitecore path, e.g. "/sitecore/content/MyTenant/MySite/Home/Data-migrate". */
  path: string;
  /** Database the item was read from (normally "master"). */
  database: string;
  fields: ExtractedField[];
  /** Every language+version that exists on the item (also those with no own field values). */
  versions: { language: string; version: number }[];
}

/** One user-selected root, as entered in the Content-to-move rows. */
export interface ExtractRoot {
  path: string;
  scope: Scope;
  mergeStrategy: Exclude<MergeStrategy, "LatestWin">;
}
