import { Check, ShieldCheck } from "lucide-react";
import { REF_KIND_ICON, type RefKind } from "@/lib/ref-kind";
import { formatRelativeAgo } from "@/lib/relative-time";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { cn } from "@/lib/utils";
import { nextFreeRoleWire, roleSlug } from "@/lib/wire-names";
import {
  forgeChannelRefKey,
  forgeItemKindLabel,
  type ForgeChannelRef,
} from "@/lib/forge-channel-ref";

// ---------------------------------------------------------------------------
// Matching — pure, exported for unit tests
// ---------------------------------------------------------------------------

/**
 * Fuzzy match: every character of query appears in order in str (case-insensitive).
 * @example fuzzyMatch("DevOps", "dv") -> true (d...v found in order)
 * @example fuzzyMatch("Backend Dev", "bd") -> true (b...d found in order)
 * @example fuzzyMatch("DevOps", "xz") -> false (x not found)
 */
export function fuzzyMatch(str: string, query: string): boolean {
  const s = str.toLowerCase();
  const q = query.toLowerCase();
  let sIdx = 0;
  for (const char of q) {
    sIdx = s.indexOf(char, sIdx);
    if (sIdx === -1) return false;
    sIdx++;
  }
  return true;
}

/** Rows per section: a bare `@` previews each source, a query widens the search. */
export function mentionLimit(query: string): number {
  return query ? 10 : 5;
}

/** 0 = prefix, 1 = substring, 2 = in-order characters; null = no match. */
function matchTier(text: string, query: string): number | null {
  const s = text.toLowerCase();
  const q = query.toLowerCase();
  if (s.startsWith(q)) return 0;
  if (s.includes(q)) return 1;
  return fuzzyMatch(s, q) ? 2 : null;
}

/**
 * Filter, rank and cap. Each key is tried in order and a later key ranks below
 * every tier of an earlier one, so a file's basename beats its directory path.
 * The sort is stable: equal ranks keep the source order.
 */
function rankMatches<T>(items: readonly T[], query: string, keys: (item: T) => string[]): T[] {
  const limit = mentionLimit(query);
  if (!query) return items.slice(0, limit);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const score = keys(item).reduce<number | null>((best, key, i) => {
      if (best !== null) return best;
      const tier = matchTier(key, query);
      return tier === null ? null : i * 3 + tier;
    }, null);
    if (score !== null) scored.push({ item, score });
  }
  return scored
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

export function filterRoles<T extends { id: string; name: string }>(
  roles: readonly T[],
  query: string,
): T[] {
  return rankMatches(roles, query, (r) => [r.name]);
}

/** Natural order first, so `validator_3` precedes `validator_14`. */
export function filterAgents<T extends { wireName: string }>(
  agents: readonly T[],
  query: string,
): T[] {
  const sorted = [...agents].sort((a, b) =>
    a.wireName.localeCompare(b.wireName, undefined, { numeric: true }),
  );
  return rankMatches(sorted, query, (a) => [a.wireName]);
}

/** Files wait for a query: the first blobs of a repository are not a suggestion. */
export function filterFiles<T extends { path: string; type: string }>(
  files: readonly T[],
  query: string,
): T[] {
  if (!query) return [];
  const blobs = files.filter((f) => f.type === "blob");
  return rankMatches(blobs, query, (f) => [baseName(f.path), f.path]);
}

/**
 * The server matches titles and `12` / `#12`; this ranks and caps that page.
 * The number key comes first so `#12` keeps the task numbered 12 ahead of a
 * title that merely contains it.
 */
export function filterTasks<T extends { number: number; title: string }>(
  tasks: readonly T[],
  query: string,
): T[] {
  return rankMatches(tasks, query, (t) => [`#${String(t.number)}`, t.title]);
}

/** The server matches titles by substring; this ranks and caps that page. */
export function filterWireframes<T extends { title: string }>(
  wireframes: readonly T[],
  query: string,
): T[] {
  return rankMatches(wireframes, query, (w) => [w.title]);
}

export function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

// ---------------------------------------------------------------------------
// Row model — one ordered list drives rendering and keyboard selection
// ---------------------------------------------------------------------------

export interface MentionRow {
  key: string;
  testId: string;
  icon: RefKind;
  label: string;
  /** Identifiers (wire names, filenames) set in mono one step smaller. */
  mono: boolean;
  meta?: string;
  /** Image uploads: a thumbnail drawn in place of the icon. */
  thumbnail?: string;
  /** Validator role: the shield project settings shows beside the name. */
  validator?: boolean;
  /** Set on rows that can be checked (documents); true = already attached. */
  checked?: boolean;
  /** Link text and target the pick inserts. */
  text: string;
  url: string;
  /** Set on document rows: picking one also attaches the document. */
  documentRef?: string;
  forgeItem?: ForgeChannelRef;
  category?: ReferenceCategory;
  hideIcon?: boolean;
  updatedAt?: Date;
}

export interface MentionSection {
  id: string;
  label: string;
  rows: MentionRow[];
}

export interface MentionDocument {
  ref: string;
  title: string;
  kind: string | null;
  projectSlug: string;
  projectId?: string;
  updatedAt?: Date;
  /** Set only where a pick attaches the document; true = already attached. */
  attached?: boolean;
}

export interface MentionTask {
  ref: string;
  number: number;
  title: string;
  archived: boolean;
  updatedAt?: Date;
}

interface MentionForgeItem extends ForgeChannelRef {
  provider: "github" | "gitlab";
  title: string;
  url: string;
  updatedAt: string;
}

export interface MentionWireframe {
  updatedAt?: Date;
  ref: string;
  title: string;
}

/**
 * Files first, as the most mentioned source, with uploads beside them; then
 * agents (or roles), roles that join the task, documents, tasks, wireframes.
 * Files wait for a
 * query, so a bare `@` opens on uploads. Inputs arrive filtered; empty
 * sections are dropped.
 */
export function buildMentionSections(input: {
  agents?: readonly { wireName: string }[];
  roles?: readonly {
    id: string;
    name: string;
    isValidator?: boolean;
    coordinatesWorkflow?: boolean;
  }[];
  joinRoles?: readonly { id: string; name: string; isValidator?: boolean }[];
  /** Every wire name on the task: a joining role is labelled with the name it will get. */
  taskWires?: readonly string[];
  documents?: readonly MentionDocument[];
  tasks?: readonly MentionTask[];
  wireframes?: readonly MentionWireframe[];
  forgeItems?: readonly MentionForgeItem[];
  uploads?: readonly { id: string; filename: string; mimeType: string; createdAt: Date }[];
  files?: readonly { path: string }[];
  projectId?: string;
  people?: readonly { userId: string; name: string; email: string }[];
  now: Date;
}): MentionSection[] {
  const sections: MentionSection[] = [
    {
      id: "people",
      label: "People",
      rows: (input.people ?? []).map((person) => ({
        key: `user:${person.userId}`,
        testId: `mention-user-${person.userId}`,
        icon: "user",
        label: person.name,
        mono: false,
        meta: person.email,
        text: person.name,
        url: `user://${encodeURIComponent(person.userId)}`,
      })),
    },
    {
      id: "files",
      label: "Files",
      rows: (input.files ?? []).map((file) => ({
        key: `file:${file.path}`,
        testId: `mention-file-${file.path}`,
        icon: "file",
        label: baseName(file.path),
        mono: true,
        meta: parentDir(file.path) || undefined,
        text: baseName(file.path),
        url: `file://${file.path}`,
      })),
    },
    {
      id: "uploads",
      label: "Uploads",
      rows: (input.uploads ?? []).map((upload) => ({
        key: `upload:${upload.id}`,
        updatedAt: upload.createdAt,
        testId: `mention-upload-${upload.id}`,
        icon: "upload",
        thumbnail: servesAsImage(upload.mimeType)
          ? `/api/upload/${encodeURIComponent(upload.id)}`
          : undefined,
        label: upload.filename,
        mono: true,
        // Repeated names (five `image.png`) are told apart by age.
        meta: formatRelativeAgo(upload.createdAt, input.now),
        text: upload.filename,
        url: `upload://${upload.id}`,
      })),
    },
    {
      id: "agents",
      label: "Agents",
      rows: (input.agents ?? []).map((agent) => ({
        key: `agent:${agent.wireName}`,
        testId: `mention-agent-${agent.wireName}`,
        icon: "agent",
        label: agent.wireName,
        mono: true,
        text: `@${agent.wireName}`,
        url: `agent://${agent.wireName}`,
      })),
    },
    {
      id: "roles",
      label: "Roles",
      rows: (input.roles ?? []).map((role) => ({
        key: `role:${role.id}`,
        testId: `mention-role-${role.id}`,
        icon: "agent",
        label: role.name,
        mono: true,
        validator: role.isValidator,
        text: `@${role.coordinatesWorkflow ? COORDINATOR_WIRE_NAME : roleSlug(role.name)}`,
        url: `agent://${role.id}`,
      })),
    },
    {
      id: "join",
      label: "Add to task",
      rows: (input.joinRoles ?? []).map((role) => ({
        key: `join:${role.id}`,
        testId: `mention-join-role-${role.id}`,
        icon: "agent",
        label: role.name,
        mono: true,
        validator: role.isValidator,
        text: `@${nextFreeRoleWire(roleSlug(role.name), input.taskWires ?? [])}`,
        url: `agent://${role.id}`,
      })),
    },
    {
      id: "documents",
      label: "Documents",
      rows: (input.documents ?? []).map((document) => ({
        key: `document:${document.ref}`,
        testId: `mention-document-${document.ref}`,
        icon: "document",
        label: document.title,
        mono: false,
        meta:
          document.projectId === input.projectId
            ? (document.kind ?? "Document")
            : `${document.projectSlug} · ${document.kind ?? "Document"}`,
        updatedAt: document.updatedAt,
        checked: document.attached,
        text: document.title,
        url: document.ref,
        documentRef: document.ref,
      })),
    },
    {
      id: "tasks",
      label: "Tasks",
      rows: (input.tasks ?? []).map((task) => ({
        key: `task:${task.ref}`,
        updatedAt: task.updatedAt,
        testId: `mention-task-${task.ref}`,
        icon: "task",
        label: task.title,
        mono: false,
        meta: task.archived ? `#${String(task.number)} · archived` : `#${String(task.number)}`,
        text: task.title,
        url: task.ref,
      })),
    },
    {
      id: "channels",
      label: "Channels",
      rows: (input.forgeItems ?? []).map(
        ({ host, repoId, targetKind, number, provider, title, url, updatedAt }) => {
          const forgeItem = { host, repoId, targetKind, number };
          const text = `#${String(number)} ${title}`;
          return {
            key: `channel:${forgeChannelRefKey(forgeItem)}`,
            testId: `mention-channel-${targetKind}-${String(number)}`,
            icon: "link",
            label: title,
            mono: false,
            meta: `#${String(number)} · ${forgeItemKindLabel(provider, targetKind)}`,
            updatedAt: new Date(updatedAt),
            text,
            url,
            forgeItem,
          };
        },
      ),
    },
    {
      id: "wireframes",
      label: "Wireframes",
      rows: (input.wireframes ?? []).map((wireframe) => ({
        key: `wireframe:${wireframe.ref}`,
        updatedAt: wireframe.updatedAt,
        testId: `mention-wireframe-${wireframe.ref}`,
        icon: "wireframe",
        label: wireframe.title,
        mono: false,
        text: wireframe.title,
        url: wireframe.ref,
      })),
    },
  ];
  return sections.filter((section) => section.rows.length > 0);
}

export type ReferenceCategory =
  | "tasks"
  | "documents"
  | "channels"
  | "uploads"
  | "wireframes"
  | "files";
type MentionInput = Parameters<typeof buildMentionSections>[0];

export function filterPeople<T extends { name: string; email: string }>(
  people: readonly T[],
  query: string,
): T[] {
  return rankMatches(
    [...people].sort((a, b) => a.name.localeCompare(b.name)),
    query,
    (p) => [p.name, p.email],
  );
}

export function buildAtMentionSections(input: MentionInput): MentionSection[] {
  const sections = buildMentionSections(input);
  return ["agents", "roles", "join", "people"].flatMap((id) => sections.filter((s) => s.id === id));
}

/** A common ranking across all reference types, before the flat/drill cap. */
export function buildReferenceSections(
  input: MentionInput & {
    query: string;
    category?: ReferenceCategory | null;
    hasRepo: boolean;
    hasUploads: boolean;
    hasForge?: boolean;
    limit?: number;
  },
): MentionSection[] {
  const types: ReferenceCategory[] = [
    "tasks",
    "documents",
    ...(input.hasForge ? ["channels" as const] : []),
    ...(input.hasUploads ? ["uploads" as const] : []),
    "wireframes",
    ...(input.hasRepo ? ["files" as const] : []),
  ];
  const sections = buildMentionSections(input).filter((s) =>
    types.includes(s.id as ReferenceCategory),
  );
  const all = flattenMentionSections(sections);
  if (!input.query && !input.category) {
    const categories: MentionRow[] = types.map((type) => ({
      key: `category:${type}`,
      testId: `mention-category-${type}`,
      icon: (
        {
          tasks: "task",
          documents: "document",
          channels: "link",
          uploads: "upload",
          wireframes: "wireframe",
          files: "file",
        } as const
      )[type],
      label: type.slice(0, 1).toUpperCase() + type.slice(1),
      mono: false,
      text: "",
      url: "",
      category: type,
    }));
    const recent = all
      .filter((r) => r.icon === "task" || r.icon === "document")
      .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0));
    const unique = recent
      .filter((row, index) => recent.findIndex((other) => other.url === row.url) === index)
      .slice(0, 3);
    return [
      { id: "categories", label: "References", rows: categories },
      ...(unique.length ? [{ id: "recent", label: "Recent", rows: unique }] : []),
    ];
  }
  const q = input.query.toLowerCase();
  const ranked = all
    .flatMap((row) => {
      const type = sections.find((s) => s.rows.includes(row))?.id;
      if (input.category && type !== input.category) return [];
      if (type === "files" && q.length < (input.category ? 1 : 2)) return [];
      const label = row.label.toLowerCase();
      const word = label.split(/[^\p{L}\p{N}_]+/u).some((w) => w.startsWith(q));
      const exact =
        (type === "tasks" || type === "channels") &&
        row.meta?.split(" · ")[0] === `#${q.replace(/^#/, "")}`;
      const tier = !q
        ? 0
        : exact
          ? 0
          : label.startsWith(q)
            ? 1
            : word
              ? 2
              : q.length === 1
                ? null
                : label.includes(q)
                  ? 3
                  : (type === "files" || type === "uploads") &&
                      fuzzyMatch(type === "files" ? row.url.slice(7) : label, q)
                    ? 4
                    : null;
      const effectiveTier = tier ?? (type === "channels" ? 5 : null);
      return effectiveTier === null
        ? []
        : [{ row, tier: effectiveTier, type: types.indexOf(type as ReferenceCategory) }];
    })
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        (b.row.updatedAt?.getTime() ?? 0) - (a.row.updatedAt?.getTime() ?? 0) ||
        a.row.label.length - b.row.label.length ||
        a.type - b.type,
    );
  return [
    {
      id: input.category ?? "matches",
      label: input.category
        ? input.category.slice(0, 1).toUpperCase() + input.category.slice(1)
        : "References",
      rows: ranked
        .slice(0, input.limit ?? (input.category ? 20 : 8))
        .map(({ row }) => ({ ...row, hideIcon: !!input.category })),
    },
  ];
}

/**
 * The types `/api/upload/[id]` serves inline as an image: `image/*` minus SVG,
 * which it downloads instead.
 */
function servesAsImage(mimeType: string): boolean {
  const essence = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  return essence.startsWith("image/") && essence !== "image/svg+xml";
}

export function flattenMentionSections(sections: readonly MentionSection[]): MentionRow[] {
  return sections.flatMap((section) => section.rows);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Popover surface classes shared by both mention popovers: the floating
 * surface with compact 32px rows.
 */
export const MENTION_POPOVER_CLASS = "floating dense fixed z-50 w-80 overflow-y-auto";

export function MentionSectionList({
  sections,
  selected,
  onHover,
  onPick,
}: {
  sections: readonly MentionSection[];
  selected: number;
  onHover: (index: number) => void;
  onPick: (row: MentionRow) => void;
}) {
  let index = 0;
  return sections.map((section) => (
    <div key={section.id} role="group" aria-label={section.label} className="not-first:mt-1">
      <div className="sect px-2.5 pt-1.5 pb-1">{section.label}</div>
      {section.rows.map((row) => {
        const rowIndex = index++;
        const Icon = REF_KIND_ICON[row.icon];
        return (
          <button
            key={row.key}
            type="button"
            data-testid={row.testId}
            data-mention-index={rowIndex}
            className={cn("itm w-full min-w-0 outline-none", rowIndex === selected && "sel")}
            onMouseMove={() => {
              onHover(rowIndex);
            }}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(row);
            }}
          >
            {row.thumbnail ? (
              // 20px drawn, 16px held: the negative margins keep labels on the
              // icon column's axis. Same-origin authenticated route, which
              // next/image cannot fetch with the session.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={row.thumbnail}
                alt=""
                loading="lazy"
                className="-mx-0.5 size-5 shrink-0 rounded-6 bg-tint object-cover"
              />
            ) : (
              // t3, as the settings rail draws its icons: the label leads.
              !row.hideIcon && <Icon aria-hidden className="text-t3" />
            )}
            <span className={cn("min-w-0 truncate", row.mono && "font-mono text-12")}>
              {row.label}
            </span>
            {row.validator && (
              // Muted and smaller, as in project settings: a property of the
              // role, not a status.
              <ShieldCheck role="img" aria-label="Validator" className="size-3.5 text-t3" />
            )}
            {/* Zero basis: the meta only takes what the name leaves, so a path
                truncates before the name does. */}
            {row.meta && (
              <span className="min-w-0 flex-1 basis-0 truncate pl-2 text-right font-mono text-12 text-t3">
                {row.meta}
              </span>
            )}
            {/* A checkable row always holds the slot, so checked and unchecked
                rows keep their meta aligned. */}
            {row.checked !== undefined && (
              <span className="ml-auto flex size-4 shrink-0 items-center">
                {row.checked && <Check role="img" aria-label="Attached" />}
              </span>
            )}
          </button>
        );
      })}
    </div>
  ));
}
