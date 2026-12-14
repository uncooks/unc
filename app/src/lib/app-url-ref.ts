import {
  documentPath,
  documentRevisionPath,
  parseEntityPath,
  type ParsedEntityPath,
  taskPath,
} from "@/lib/entity-urls";
import { parseAppUrl, type UrlPolicy } from "@/lib/tenant-host";
import { formatDocumentRef, formatTaskRef, isUncRefProjectSegment } from "@/lib/unc-ref";

/** The canonical path for a parsed entity, from the same builders the app links with. */
function canonicalPath(parsed: ParsedEntityPath): string {
  switch (parsed.kind) {
    case "task":
      return taskPath(parsed.accountSlug, parsed.projectSlug, parsed.taskNumber);
    case "document":
      return documentPath(parsed.accountSlug, parsed.projectSlug, parsed.documentSeq);
    case "documentRevision":
      return documentRevisionPath(
        parsed.accountSlug,
        parsed.projectSlug,
        parsed.documentSeq,
        parsed.revisionId,
      );
  }
}

/**
 * Read an app page URL as an entity, or null.
 *
 * The URL has to be an admitted app URL, carry no credentials, and have exactly the
 * path the builders in `entity-urls.ts` produce. `ignoredParams` names query
 * parameters that only carry view state and are dropped; any other query
 * parameter, and any hash, rejects the URL. The policy also fixes the scheme,
 * so an `https` origin only ever admits `https` URLs.
 */
export function parseAppEntityUrl(
  value: string,
  policy: UrlPolicy,
  ignoredParams: readonly string[] = [],
): ParsedEntityPath | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hash) return null;
  const appUrl = parseAppUrl(url, policy);
  if (
    !appUrl ||
    (appUrl.origin !== policy.canonicalOrigin && url.pathname === appUrl.canonicalPath)
  )
    return null;
  // Deleting re-serializes the query, so a leftover `?` or `?&` reads as empty.
  for (const param of ignoredParams) url.searchParams.delete(param);
  if (url.search !== "") return null;
  const parsed = parseEntityPath(appUrl.canonicalPath);
  if (!parsed || appUrl.canonicalPath !== canonicalPath(parsed)) return null;
  return parsed;
}

/** A revision page URL names a revision by id; the ref needs its version number. */
export interface DocumentRevisionLookup {
  accountSlug: string;
  projectSlug: string;
  documentSeq: number;
  revisionId: string;
}

export type AppUrlRef =
  | { kind: "ref"; href: string }
  | { kind: "documentRevision"; lookup: DocumentRevisionLookup };

/** Query parameters the app adds for view state. They say nothing about the entity. */
const VIEW_STATE_PARAMS = ["actingTaskId", "planId"] as const;

/**
 * An app URL for a task, document or document revision in the current
 * account → the canonical entity ref it names.
 *
 * Tasks and documents convert directly. A revision URL carries the revision
 * id, while its ref carries the version number, so the caller resolves the
 * returned lookup with `document.revisionRef`.
 */
export function appUrlToUncRef(
  value: string,
  context: { policy: UrlPolicy; accountSlug: string },
): AppUrlRef | null {
  const parsed = parseAppEntityUrl(value, context.policy, VIEW_STATE_PARAMS);
  if (!parsed || parsed.accountSlug !== context.accountSlug) return null;
  try {
    switch (parsed.kind) {
      case "task":
        return { kind: "ref", href: formatTaskRef(parsed.projectSlug, parsed.taskNumber) };
      case "document":
        return { kind: "ref", href: formatDocumentRef(parsed.projectSlug, parsed.documentSeq) };
      case "documentRevision":
        if (!isUncRefProjectSegment(parsed.projectSlug)) return null;
        return {
          kind: "documentRevision",
          lookup: {
            accountSlug: parsed.accountSlug,
            projectSlug: parsed.projectSlug,
            documentSeq: parsed.documentSeq,
            revisionId: parsed.revisionId,
          },
        };
    }
  } catch {
    // A URL path segment admits slugs a ref does not; such a URL has no ref.
    return null;
  }
}
