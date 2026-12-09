/**
 * Canonical builders for the human-readable app URL scheme. Every in-app link,
 * `router.push`, and server-generated path must go through these so the scheme
 * lives in exactly one place.
 *
 * Scheme:
 *   /<accountSlug>                          org (account) — resolves org context
 *   /<accountSlug>/<projectSlug>            project home (manager view)
 *   /<accountSlug>/<projectSlug>/<number>   task detail
 *   /<accountSlug>/<projectSlug>/documents/doc_<seq> document detail
 *   /<accountSlug>/<projectSlug>/documents/doc_<seq>/revisions/<revisionId>
 *                                           immutable document revision
 *
 * There is no `/documents` index route: the left sidebar's Docs pane IS the
 * project's document index, so `documents` only ever appears as the parent of a
 * `doc_<seq>` segment.
 *
 * Project, organization, and account settings open as a client-state modal
 * (see `contexts/settings-modal`), so they need no URL builders.
 */
import { isUncRefNumberSegment } from "@/lib/unc-ref";
import { hrefFor, type TenantHost } from "@/lib/tenant-host";

/** Org (account) page. */
export function orgPath(accountSlug: string): string {
  return `/${accountSlug}`;
}

/** Project home (manager view). */
export function projectPath(accountSlug: string, projectSlug: string): string {
  return `/${accountSlug}/${projectSlug}`;
}

/** Task detail page, keyed by the project-scoped task number. */
export function taskPath(
  accountSlug: string,
  projectSlug: string,
  taskNumber: number | string,
): string {
  return `/${accountSlug}/${projectSlug}/${String(taskNumber)}`;
}

/** Query parameter naming the transcript message a task page scrolls to and highlights. */
export const TASK_MESSAGE_PARAM = "message";

/** Shape of a task event id: a ULID, as `mintTaskEventId` produces it. */
export const TASK_EVENT_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Task detail page opened on one transcript message. */
export function taskMessagePath(
  accountSlug: string,
  projectSlug: string,
  taskNumber: number | string,
  eventId: string,
): string {
  return `${taskPath(accountSlug, projectSlug, taskNumber)}?${TASK_MESSAGE_PARAM}=${encodeURIComponent(eventId)}`;
}

/**
 * The unsaved-document editor.
 *
 * A static segment, so it is matched ahead of `documents/[documentWire]`, and
 * `parseDocumentWireSegment("new")` fails anyway — nothing can collide with it
 * because a document wire is always `doc_<n>`.
 */
export function documentCreatePath(accountSlug: string, projectSlug: string): string {
  return `/${accountSlug}/${projectSlug}/documents/new`;
}

/** Canonical project document page, keyed by its project-scoped wire id. */
export function documentPath(
  accountSlug: string,
  projectSlug: string,
  documentSeqOrWire: number | string,
): string {
  const wire =
    typeof documentSeqOrWire === "string" && documentSeqOrWire.startsWith("doc_")
      ? documentSeqOrWire
      : `doc_${String(documentSeqOrWire)}`;
  return `/${accountSlug}/${projectSlug}/documents/${wire}`;
}

/** Immutable document revision page. */
export function documentRevisionPath(
  accountSlug: string,
  projectSlug: string,
  documentSeqOrWire: number | string,
  revisionId: string,
): string {
  return `${documentPath(accountSlug, projectSlug, documentSeqOrWire)}/revisions/${encodeURIComponent(revisionId)}`;
}

export function createEntityUrls(tenant: TenantHost) {
  function bind<Args extends (string | number)[]>(
    builder: (accountSlug: string, ...args: Args) => string,
  ): (accountSlug: string, ...args: Args) => string {
    return (accountSlug, ...args) =>
      hrefFor({ accountSlug, canonicalPath: builder(accountSlug, ...args) }, tenant);
  }
  return {
    orgPath: bind(orgPath),
    projectPath: bind(projectPath),
    taskPath: bind(taskPath),
    taskMessagePath: bind(taskMessagePath),
    documentCreatePath: bind(documentCreatePath),
    documentPath: bind(documentPath),
    documentRevisionPath: bind(documentRevisionPath),
  };
}

/** Keep task-relative document authority while moving between document routes. */
export function withActingTaskContext(path: string, actingTaskId?: string): string {
  if (!actingTaskId) return path;
  const [base, fragment] = path.split("#", 2);
  const separator = base?.includes("?") ? "&" : "?";
  return `${base ?? path}${separator}actingTaskId=${encodeURIComponent(actingTaskId)}${fragment ? `#${fragment}` : ""}`;
}

/**
 * The inverse of {@link taskPath}, {@link documentPath} and
 * {@link documentRevisionPath}.
 *
 * Every builder above turns identifiers into a path; this turns a path back
 * into identifiers, so the scheme still lives in one file. Pure and
 * client-safe on purpose — the origin check belongs to the caller, because
 * only the server knows what this deployment's origin is.
 *
 * Nothing here touches the database. A successful parse means "this string is
 * SHAPED like a task or document link", never "this task exists" and certainly
 * never "you may see it".
 */
export type ParsedEntityPath =
  | { kind: "task"; accountSlug: string; projectSlug: string; taskNumber: number }
  | { kind: "document"; accountSlug: string; projectSlug: string; documentSeq: number }
  | {
      kind: "documentRevision";
      accountSlug: string;
      projectSlug: string;
      documentSeq: number;
      revisionId: string;
    };

/**
 * What an account or project segment may look like IN A URL.
 *
 * Deliberately NOT `SLUG_REGEX`. That one is the slug *policy* enforced when a
 * slug is created (lowercase, letter-initial); this is the *URL* question, and
 * pinning the parser to the write-time policy would silently stop unfurling
 * links to any account whose slug predates or sidesteps it. This alphabet is a
 * strict superset of `SLUG_REGEX`'s and still admits nothing dangerous: no `%`,
 * so a percent-encoded traversal cannot survive; no `.`, so neither can a dot
 * segment; no unicode, so no homoglyph reaches a query.
 */
const PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * A revision id segment. Revision ids are `revision_<ulid>`, which
 * `encodeURIComponent` leaves unchanged, so the encoded and decoded forms are
 * the same string. No `%` and no `.` for the same reason as {@link PATH_SEGMENT}.
 */
const REVISION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * A URL path segment as a positive task number, or null.
 *
 * The shared ref parser bounds this to a positive Postgres `integer`.
 * An unbounded value does not miss —
 * it reaches `eq(tasks.number, …)` and Postgres RAISES
 * `value out of range for type integer`, turning an unknown reference into a
 * thrown error in whatever was calling. See `lib/pg-limits.ts`.
 *
 * Canonical decimal validation before `Number()` is the other half:
 * `Number()` alone accepts `" 12"`, `"0x0c"`, `"1e1"` and `"+12"`, none of
 * which is a path segment.
 * This shares the canonical decimal grammar and Postgres integer bound with
 * canonical entity refs. A leading zero is not a second spelling for the same entity.
 */
export function parseTaskNumber(segment: string): number | null {
  return isUncRefNumberSegment(segment) ? Number(segment) : null;
}

/** An exact canonical `doc_<positive integer>` segment. Same bound, same reason. */
export function parseDocumentWireSegment(segment: string): number | null {
  const match = /^doc_([0-9]+)$/.exec(segment);
  if (!match?.[1]) return null;
  return parseTaskNumber(match[1]);
}

/**
 * Read a task, document or document revision path. Returns null for anything else, including the
 * org and project pages — they are real routes, they are simply not entities
 * this function knows how to name.
 *
 * `pathname` is a URL pathname, still percent-encoded. Slugs are matched
 * against {@link PATH_SEGMENT} rather than decoded, so `%2e%2e`, a `+`, or a
 * unicode homoglyph fails to parse instead of reaching a database query.
 *
 * Numbers go through {@link parseTaskNumber} / {@link parseDocumentWireSegment},
 * which are the SAME functions the `/[accountSlug]/[projectSlug]/[taskNumber]`
 * and `documents/[documentWire]` route pages parse with. An inverse that
 * disagreed with the route it inverts would be a bug either way round: refusing
 * a link the app serves, or accepting one it does not.
 */
export function parseEntityPath(pathname: string): ParsedEntityPath | null {
  // `split("/")` on a leading-slash path yields a leading empty segment; a
  // trailing slash yields a trailing one. Both are dropped, and any OTHER
  // empty segment (`//`, `/a//b`) makes the path unparseable rather than
  // collapsing into a shorter one that happens to match.
  const raw = pathname.split("/");
  if (raw[0] === "") raw.shift();
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  if (raw.some((segment) => segment === "")) return null;

  const [accountSlug, projectSlug, third, fourth, fifth, sixth] = raw;
  if (!accountSlug || !projectSlug) return null;
  if (!PATH_SEGMENT.test(accountSlug) || !PATH_SEGMENT.test(projectSlug)) return null;

  // Order matters and is the order the scheme itself resolves in: a numeric
  // third segment is a task number, and `documents` is the one reserved word
  // that can occupy that position. A project could never have a task numbered
  // "documents", so the two cannot collide.
  if (raw.length === 3 && third !== undefined) {
    const taskNumber = parseTaskNumber(third);
    return taskNumber === null ? null : { kind: "task", accountSlug, projectSlug, taskNumber };
  }

  if (raw.length === 4 && third === "documents" && fourth !== undefined) {
    const documentSeq = parseDocumentWireSegment(fourth);
    return documentSeq === null
      ? null
      : { kind: "document", accountSlug, projectSlug, documentSeq };
  }

  if (
    raw.length === 6 &&
    third === "documents" &&
    fourth !== undefined &&
    fifth === "revisions" &&
    sixth !== undefined &&
    REVISION_SEGMENT.test(sixth)
  ) {
    const documentSeq = parseDocumentWireSegment(fourth);
    return documentSeq === null
      ? null
      : { kind: "documentRevision", accountSlug, projectSlug, documentSeq, revisionId: sixth };
  }

  return null;
}
