"use client";

import { isPlainPrimaryClick, TaskLink, useTaskNavigate } from "@/components/task-link";
import { useNormalizedTaskSearch } from "@/hooks/use-task-entity-cache";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { Autocomplete } from "@base-ui/react/autocomplete";
import { keepPreviousData } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { trpc } from "@/components/providers";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UserAvatar } from "@/components/user-avatar";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useModKey } from "@/hooks/use-mod-key";
import { useEntityUrls } from "@/contexts/tenant-host";
import { useMemoryLinkContext } from "@/contexts/memory-link";
import { useRoleLinkContext } from "@/contexts/role-link";
import { useWorkflowLinkContext } from "@/contexts/workflow-link";
import {
  SEARCH_GROUPS,
  SEARCH_QUERY_MAX_CHARS,
  splitHighlight,
  type SearchGroup,
} from "@/lib/search-highlight";
import { TaskStateDot } from "@/components/task-state/task-state-dot";
import { taskStateCompactLabel } from "@/lib/task-state/presentation";
import { cn } from "@/lib/utils";

/** Sentinel for "every project" — Select needs a real value for the option. */
const ALL_PROJECTS = "__all__";

/**
 * Quiet time before a typed query is sent. Traced keystrokes land 250 to 400ms
 * apart, so any shorter delay sends one search per character.
 */
export const SEARCH_DEBOUNCE_MS = 500;

const GROUP_LABEL: Record<SearchGroup, string> = {
  backlog: "Backlog",
  archive: "Archive",
  // "Docs", not "Documents", and "Chat", not "Messages": eight segments plus
  // their counts have to share one row inside a 720px dialog, and at the full
  // words the track overflowed it. Neither abbreviation costs any meaning.
  document: "Docs",
  message: "Chat",
  memory: "Memory",
  workflow: "Workflows",
  role: "Roles",
};

/**
 * One rendered result, reduced to a shape every group shares so the row
 * template is written once.
 *
 * The split that matters is `main` vs `sub`: `main` is the row's CONTENT and is
 * always `--t1`; `sub` is always subordinate metadata at `--t3`. Which field
 * plays which part flips per group — a task's content is its title, but a chat
 * message has no title, so the message body is the content and the author/task
 * it came from become the metadata. Rendering a message's author as the loud
 * line would put the least distinguishing text in the most prominent slot.
 */
interface Hit {
  /** Unique across groups (ids collide between tables). Also the Item value. */
  key: string;
  group: SearchGroup;
  /** Navigation target — task/document/message hits. Mutually exclusive with `onSelect`. */
  href?: string;
  /** A message hit: its `href` names the message, and on its own task page the
   *  focus request replaces the current history entry (see `samePageMessage`). */
  message?: boolean;
  /** Client action — memory/role/workflow hits open their drawer in place
   *  instead of navigating. */
  onSelect?: () => void;
  /** Fixed-width leading slot — a status dot, or empty, so every group's
   *  content starts on the same x and the rows form a column. */
  lead?: ReactNode;
  /** Mono identifier shown before the content (#num, memory kind). */
  ident?: string;
  /** The row's content. Always `--t1`. */
  main: ReactNode;
  /** Right-hand metadata (chips, avatar). NOT the project — that is deduped
   *  across the group, so the row template decides whether to draw it. */
  meta?: ReactNode;
  /** `account/project`, for the group-level dedup described in `grouped`. */
  project: string;
  /** Second line, always `--t3`. */
  sub?: ReactNode;
}

/**
 * True when `href` is a message on the task page already showing. Activating it
 * then only names the message in the URL, so it REPLACES the history entry: a
 * push would leave Back walking through copies of the same task page once the
 * page consumes the request and strips the parameter.
 */
function samePageMessage(hit: Hit): boolean {
  if (!hit.message || !hit.href) return false;
  const target = new URL(hit.href, window.location.origin);
  return target.origin === window.location.origin && target.pathname === window.location.pathname;
}

/**
 * Renders a `ts_headline` snippet, marking matched runs with a soft tint band
 * rather than bold weight — at 12px inside a quiet metadata line, `font-medium`
 * out-shouted the row titles above it, and a match landing at the start of a
 * snippet read as a heading.
 */
function Snippet({ text }: { text: string }) {
  const parts = splitHighlight(text);
  if (parts.length === 0) return null;
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          <mark key={i} className="rounded-[3px] bg-[var(--primary-soft)] px-0.5 text-inherit">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

export function SearchPalette({
  open,
  onOpenChange,
  userId,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  userId: string;
}) {
  // Task hits switch in place from the task page; every other hit is a
  // normal navigation.
  const navigate = useTaskNavigate();
  const urls = useEntityUrls();
  const mod = useModKey();
  const memoryLink = useMemoryLinkContext();
  const roleLink = useRoleLinkContext();
  const workflowLink = useWorkflowLinkContext();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<SearchGroup | "all">("all");
  // `null` = every project the viewer belongs to.
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectOpen, setProjectOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounced = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);
  const trimmed = debounced.trim();

  // The highlighted row, tracked manually because Enter has to be handled by
  // us: Base UI does not synthesize a click on link items (`useButton`'s
  // `shouldClick` is false for anchors) and focus stays on the input, so the
  // browser's native "Enter activates the focused link" never fires either.
  const [highlighted, setHighlighted] = useState<string | null>(null);

  // Reset on the CLOSED→OPEN edge, adjusted during render rather than in an
  // effect (same pattern as the sidebar's mode auto-switch): an effect would
  // paint the previous session's query for one frame first. Resetting on open
  // rather than on close also keeps the list intact through the exit animation.
  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open) {
      setQuery("");
      setGroup("all");
      setProjectId(null);
      setProjectOpen(false);
      setHighlighted(null);
    }
  }

  const { data: projects } = trpc.project.list.useQuery(undefined, { enabled: open });
  const projectOptions = useMemo(
    () =>
      (projects ?? [])
        .map((p) => ({ id: p.id, label: `${p.accountSlug}/${p.slug}` }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [projects],
  );

  const {
    data: searchData,
    isFetching,
    isError,
  } = useNormalizedTaskSearch(
    {
      query: trimmed,
      groups: group === "all" ? undefined : [group],
      projectId: projectId ?? undefined,
    },
    {
      enabled: open && trimmed.length > 0,
      placeholderData: keepPreviousData,
      // A changed query leaves the previous search without an observer, and
      // react-query aborts its HTTP request. Search runs on its own unbatched
      // link (`createAppTrpcLinks`), so the abort reaches exactly that request.
      trpc: { abortOnUnmount: true },
    },
  );
  // A failed search keeps react-query's last successful data. The error view
  // replaces the list, so every derived hit, count and Enter target reads
  // from nothing while it shows.
  const failed = isError && !isFetching;
  const data = failed ? undefined : searchData;

  const { sections: grouped, multiProject } = useMemo<{
    sections: { group: SearchGroup; hits: Hit[]; sharedProject: string | null }[];
    multiProject: boolean;
  }>(() => {
    if (!data) return { sections: [], multiProject: false };
    const out: { group: SearchGroup; hits: Hit[] }[] = [];

    const taskHits = (rows: typeof data.backlog, taskGroup: "backlog" | "archive"): Hit[] =>
      rows.map((row) => ({
        key: `${taskGroup}:${row.id}`,
        group: taskGroup,
        href: urls.taskPath(row.accountSlug, row.projectName, row.number),
        lead: <TaskStateDot state={row} facts={row} decorative />,
        ident: `#${String(row.number)}`,
        project: `${row.accountSlug}/${row.projectName}`,
        main: row.title.length > 0 ? row.title : (row.briefExcerpt ?? "Untitled"),
        meta:
          row.createdBy !== userId ? (
            <UserAvatar name={row.creatorName} image={row.creatorImage} className="size-4" />
          ) : null,
        sub: (
          <>
            <span>{taskStateCompactLabel(row, row)}</span>
            {row.snippet ? (
              <>
                {" · "}
                <Snippet text={row.snippet} />
              </>
            ) : null}
          </>
        ),
      }));

    const backlog = taskHits(data.backlog, "backlog");
    const archive = taskHits(data.archive, "archive");
    // A query naming a task number puts that task on the first row, so Enter
    // opens it even when it is archived and the Backlog only mentions it.
    const archiveFirst =
      data.archive[0]?.numberMatch === true && data.backlog[0]?.numberMatch !== true;
    const taskSections: { group: SearchGroup; hits: Hit[] }[] = [
      { group: "backlog", hits: backlog },
      { group: "archive", hits: archive },
    ];
    if (archiveFirst) taskSections.reverse();
    for (const section of taskSections) if (section.hits.length > 0) out.push(section);

    const documents: Hit[] = data.documents.map((r) => ({
      key: `document:${r.id}`,
      group: "document" as const,
      href: urls.documentPath(r.accountSlug, r.projectName, r.wire),
      ident: r.wire,
      project: `${r.accountSlug}/${r.projectName}`,
      main: r.title,
      meta: <span className="chip">{r.kind}</span>,
      sub: (
        <>
          {r.snippet ? (
            <>
              <Snippet text={r.snippet} />
              {" · "}
            </>
          ) : null}
          <span className="font-mono">#{r.taskNumber}</span> {r.taskTitle}
        </>
      ),
    }));
    if (documents.length > 0) out.push({ group: "document", hits: documents });

    // Inverted on purpose (see `Hit`): the message body is the content, the
    // author and the task it was said in are the metadata.
    const messages: Hit[] = data.messages.map((r) => ({
      key: `message:${r.id}`,
      group: "message" as const,
      href: urls.taskMessagePath(r.accountSlug, r.projectName, r.taskNumber, r.id),
      message: true,
      project: `${r.accountSlug}/${r.projectName}`,
      main: <Snippet text={r.snippet} />,
      sub: (
        <>
          {r.eventType === "UserChat" ? (r.userName ?? "You") : (r.agentName ?? "agent")}
          {" · "}
          <span className="font-mono">#{r.taskNumber}</span> {r.taskTitle}
        </>
      ),
    }));
    if (messages.length > 0) out.push({ group: "message", hits: messages });

    const memories: Hit[] = data.memories.map((r) => ({
      key: `memory:${r.id}`,
      group: "memory" as const,
      onSelect: () => {
        memoryLink?.openMemoryLink(r.seq, { projectId: r.projectId });
      },
      ident: r.kindName,
      project: `${r.accountSlug}/${r.projectName}`,
      main: r.description,
      sub: <Snippet text={r.snippet} />,
    }));
    if (memories.length > 0) out.push({ group: "memory", hits: memories });

    const workflows: Hit[] = data.workflows.map((r) => ({
      key: `workflow:${r.id}`,
      group: "workflow" as const,
      onSelect: () => {
        workflowLink?.openWorkflowLink(r.id, { projectId: r.projectId });
      },
      project: `${r.accountSlug}/${r.projectName}`,
      main: r.name,
      meta: r.isGoalWorkflow ? <span className="chip">goal</span> : null,
      sub: <Snippet text={r.snippet} />,
    }));
    if (workflows.length > 0) out.push({ group: "workflow", hits: workflows });

    const roles: Hit[] = data.roles.map((r) => ({
      key: `role:${r.id}`,
      group: "role" as const,
      onSelect: () => {
        roleLink?.openRoleLink(r.id, { projectId: r.projectId });
      },
      project: `${r.accountSlug}/${r.projectName}`,
      main: r.name,
      meta: r.isValidator ? <span className="chip">validator</span> : null,
      sub: <Snippet text={r.snippet} />,
    }));
    if (roles.length > 0) out.push({ group: "role", hits: roles });

    // Only the selected tab's sections render. The tab switches on click,
    // while `keepPreviousData` still holds the previous request's response:
    // leaving an All response unfiltered would show every group under the new
    // tab until the focused response lands, and a response from another tab
    // would show that tab's rows.
    const visible = group === "all" ? out : out.filter((g) => g.group === group);

    // The `account/project` slug only carries information when the visible
    // results span more than one project; otherwise it is left off entirely.
    const projectsSeen = new Set(visible.flatMap((g) => g.hits.map((h) => h.project)));
    const multiProject = projectsSeen.size > 1;

    // Project labelling, resolved per group rather than per row. Three cases:
    //  - the palette only ever touched one project → say nothing, the slug is
    //    constant and therefore carries no information;
    //  - a group is entirely one project → say it ONCE, in the group header;
    //  - a group is mixed → fall through to the row, which prints the slug only
    //    when it changes (see `showProject` below).
    // Per-row labelling would spend the palette's widest column restating the
    // least surprising fact on screen.
    const sections = visible.map((g) => {
      const first = g.hits[0]?.project ?? null;
      const uniform = first !== null && g.hits.every((h) => h.project === first);
      return { ...g, sharedProject: multiProject && uniform ? first : null };
    });
    return { sections, multiProject };
  }, [data, group, userId, memoryLink, roleLink, workflowLink, urls]);

  const flat = useMemo(() => grouped.flatMap((g) => g.hits), [grouped]);
  const counts = data?.counts;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0;

  // DERIVED, not stored: the highlight falls back to the first row whenever the
  // stored key is absent from the current results. Storing it would mean an
  // effect that re-points it after every query settles, which is both a
  // cascading render and a frame where Enter has no target.
  const activeKey =
    highlighted !== null && flat.some((h) => h.key === highlighted)
      ? highlighted
      : (flat[0]?.key ?? null);

  function activate(hit: Hit): void {
    onOpenChange(false);
    if (hit.onSelect) hit.onSelect();
    else if (hit.href && samePageMessage(hit)) window.history.replaceState(null, "", hit.href);
    else if (hit.href) navigate(hit.href);
  }

  /**
   * Walks the highlight `delta` rows through the flattened list, wrapping at
   * both ends, and keeps the target row on screen. Written by hand rather than
   * delegated because Base UI's cursor and ours would otherwise disagree the
   * moment the pointer moved: arrowing after a hover would resume from
   * wherever the keyboard last was, not from the row under the mouse.
   */
  function moveHighlight(delta: number): void {
    if (flat.length === 0) return;
    const at = flat.findIndex((h) => h.key === activeKey);
    const next = flat[((at < 0 ? 0 : at) + delta + flat.length) % flat.length];
    if (!next) return;
    setHighlighted(next.key);
    document
      .querySelector(`[data-hit="${CSS.escape(next.key)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // `sm:max-w-[720px]` is load-bearing: `DialogContent`'s own base classes
        // end in `sm:max-w-sm`, and tailwind-merge does NOT dedupe that against
        // an unprefixed `max-w-*` (different responsive variant), so any plain
        // width here silently collapses to 384px above the `sm` breakpoint.
        //
        // Top-anchored rather than centred: a palette grows downward as you
        // type, and a vertically-centred box would shift its own first row out
        // from under the cursor on every keystroke.
        className="top-[12vh] w-[720px] max-w-[calc(100vw-2rem)] translate-y-0 gap-0 overflow-hidden rounded-12 p-0 sm:max-w-[720px]"
        data-testid="search-palette"
        // Tab / ⇧Tab cycle the segmented control, leaving ←/→ to the caret —
        // the input is a text field first, and stealing the arrows broke
        // editing mid-query.
        //
        // CAPTURE phase, on the popup rather than the input, because
        // `preventDefault` alone was not enough: it suppresses the BROWSER's
        // focus traversal, but Base UI's composite list moves focus
        // programmatically from its own bubble-phase handler, which
        // preventDefault cannot reach. Capturing here runs first and
        // `stopPropagation` keeps the event away from that handler entirely,
        // so Tab switches the filter instead of walking into the segments.
        //
        // Taking Tab from focus traversal is affordable HERE because the
        // palette is a modal whose only other focusables ARE those segments —
        // this replaces the traversal with a faster path to the same control.
        // The cycle wraps so neither end is a dead key.
        onKeyDownCapture={(e) => {
          // Escape has to be handled here: the Autocomplete is held permanently
          // `open`, so it treats Escape as "close my list" and consumes it
          // before the Dialog's own dismiss ever sees it.
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
            return;
          }
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
            // ⌘/Ctrl+P opens the project scope. `preventDefault` is what stops
            // the browser's Print dialog. Opening (rather than focusing) hands
            // the keyboard to the dropdown, whose own ↑↓ and type-ahead cannot
            // collide with the result list's ↑↓ — those are bound to the input,
            // which no longer holds focus while the popup is up.
            e.preventDefault();
            e.stopPropagation();
            setProjectOpen(true);
            return;
          }
          if (e.key !== "Tab") return;
          e.preventDefault();
          e.stopPropagation();
          const order: (SearchGroup | "all")[] = ["all", ...SEARCH_GROUPS];
          const at = order.indexOf(group);
          const next = e.shiftKey ? at - 1 : at + 1;
          setGroup(order[(next + order.length) % order.length] ?? "all");
        }}
      >
        <DialogTitle className="sr-only">Search everything</DialogTitle>
        <Autocomplete.Root
          // `none`: the list is server-filtered, so Base UI must not filter it
          // again, and the input value must not be rewritten by the highlight.
          mode="none"
          open
          value={query}
          onValueChange={(v) => {
            setQuery(v);
          }}
          // Base UI must not drive the highlight. Its hover tracking fires
          // `onItemHighlighted(undefined)` on mouseleave, which clobbered the
          // row the pointer had just chosen and snapped selection back to the
          // keyboard's — two writers, one piece of state. `highlighted` below
          // is now the ONLY source of truth, written by both pointer and keys.
          highlightItemOnHover={false}
          openOnInputClick={false}
        >
          <div className="flex items-center gap-2 border-b border-[var(--line)] px-3.5">
            <Search className="size-4 shrink-0 text-t3" aria-hidden />
            <Autocomplete.Input
              ref={inputRef}
              autoFocus
              // Not an enumeration of the groups: the segmented control
              // directly below already spells them out.
              placeholder="Search everything…"
              data-testid="search-palette-input"
              maxLength={SEARCH_QUERY_MAX_CHARS}
              // `text-base` below `md`: this is the field most likely to be
              // tapped on a phone, and under 16px iOS zooms in on focus and
              // never zooms back out.
              className="min-w-0 flex-1 bg-transparent py-3 text-base text-t1 outline-none placeholder:text-t3 md:text-sm"
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  moveHighlight(e.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if (e.key !== "Enter") return;
                const hit = flat.find((h) => h.key === activeKey);
                if (!hit) return;
                e.preventDefault();
                activate(hit);
              }}
            />
            {isFetching ? <span className="shrink-0 text-11 text-t3">…</span> : null}
            {/* Project scope, right-aligned inside the field. Uses the app's
                Select (as everywhere else) rather than a native control —
                `SelectContent` already pauses the surrounding focus trap via
                `FocusScope trapped={false}`, which is what makes a dropdown
                safe to nest inside this modal.

                The trigger is stripped of its border/height so it recedes into
                the field: it qualifies the query, it is not a form input.
                `--t2`, NOT `--t3` — t3 is for descriptions and metadata, and on
                an interactive control it reads as disabled; an off-state
                control label is t2, resolving to t1 on hover. */}
            <Select
              value={projectId ?? ALL_PROJECTS}
              onValueChange={(v) => {
                setProjectId(typeof v === "string" && v !== ALL_PROJECTS ? v : null);
              }}
              open={projectOpen}
              onOpenChange={(next) => {
                setProjectOpen(next);
                // Hand the keyboard back to the query on close — whether the
                // scope was picked or dismissed. Deferred a frame because Base
                // UI restores focus to the TRIGGER as the popup unmounts, so
                // focusing synchronously here would be immediately undone and
                // the next keystroke would land on the dropdown, not the query.
                if (!next) requestAnimationFrame(() => inputRef.current?.focus());
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label="Limit search to a project"
                data-testid="search-palette-project"
                className="h-7 max-w-56 shrink-0 gap-1 border-0 px-1 font-mono text-12 text-t2 shadow-none hover:text-t1"
              >
                <SelectValue>
                  {projectId === null
                    ? "All projects"
                    : (projectOptions.find((o) => o.id === projectId)?.label ?? "All projects")}
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                {projectOptions.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Segmented control, matching the settings pages. Counts come from
              the server for EVERY group, so a zero-count segment stays visible
              and dimmed rather than vanishing — "no messages match" is itself
              an answer, and a segment that disappears moves the ones beside it
              out from under the pointer. */}
          {/* Centred: the track is narrower than the palette, and left-aligning
              it under a full-width input left a large dead gap on the right. */}
          <div className="flex justify-center px-3.5 py-2.5">
            <div
              className="seg max-w-full flex-wrap justify-center gap-y-0.5"
              role="group"
              aria-label="Result type"
            >
              <button
                type="button"
                onClick={() => {
                  setGroup("all");
                }}
                data-testid="search-palette-seg-all"
                className={cn("seg-item shrink-0 px-2", group === "all" && "active")}
              >
                All
                {trimmed.length > 0 ? (
                  <span className="ml-1.5 text-11 text-t3">{total}</span>
                ) : null}
              </button>
              {SEARCH_GROUPS.map((g) => {
                const n = counts?.[g] ?? 0;
                return (
                  <button
                    key={g}
                    type="button"
                    onClick={() => {
                      setGroup(g);
                    }}
                    data-testid={`search-palette-seg-${g}`}
                    className={cn(
                      "seg-item shrink-0 px-2",
                      group === g && "active",
                      trimmed.length > 0 && n === 0 && "opacity-40",
                    )}
                  >
                    {GROUP_LABEL[g]}
                    {trimmed.length > 0 ? (
                      <span className="ml-1.5 text-11 text-t3">{n}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <Autocomplete.List className="max-h-[52vh] overflow-x-hidden overflow-y-auto px-1.5 pb-1.5">
            {trimmed.length === 0 ? (
              <p className="px-2 py-6 text-center text-13 text-t3">
                Search tasks, documents, memory, messages, workflows and roles across every project.
              </p>
            ) : failed ? (
              <p
                className="px-2 py-6 text-center text-13 text-t3"
                data-testid="search-palette-error"
              >
                Search failed. Edit the query to retry.
              </p>
            ) : flat.length === 0 && isFetching ? (
              // A tab with no rows in hand yet: say so instead of a blank list.
              <p
                className="px-2 py-6 text-center text-13 text-t3"
                data-testid="search-palette-loading"
              >
                Searching…
              </p>
            ) : flat.length === 0 ? (
              <p
                className="px-2 py-6 text-center text-13 text-t3"
                data-testid="search-palette-empty"
              >
                No matches for “{trimmed}”
              </p>
            ) : (
              grouped.map((g) => (
                <Autocomplete.Group key={g.group} className="pt-2 first:pt-0.5">
                  {/* The "N of M" counter sits OUTSIDE `.sect` — inside it, it
                      inherits the label's uppercase + wide tracking and reads
                      as part of the heading rather than as a count. */}
                  <div className="flex items-baseline gap-2 px-2 pb-1">
                    <Autocomplete.GroupLabel className="sect">
                      {GROUP_LABEL[g.group]}
                    </Autocomplete.GroupLabel>
                    {counts && counts[g.group] > g.hits.length ? (
                      <span className="text-11 text-t3">
                        {g.hits.length} of {counts[g.group]}
                      </span>
                    ) : null}
                    <span className="flex-1" />
                    {g.sharedProject ? (
                      <span className="shrink-0 truncate font-mono text-11 text-t3">
                        {g.sharedProject}
                      </span>
                    ) : null}
                  </div>
                  {g.hits.map((hit, i) => (
                    <Autocomplete.Item
                      key={hit.key}
                      value={hit.key}
                      data-hit={hit.key}
                      data-testid={`search-palette-result-${hit.key}`}
                      // Pointer moves the SAME cursor the keyboard does, so
                      // what looks selected is always what Enter opens.
                      onMouseEnter={() => {
                        setHighlighted(hit.key);
                      }}
                      // Deliberately NOT `.itm`: that primitive owns a `:hover`
                      // tint, which is a second highlight competing with
                      // `activeKey`. Hover is not a state of its own here — it
                      // moves `activeKey`, and `--sel` is the only thing that
                      // ever renders as selected. The `hover:` rule is a
                      // paint-level fallback in the same colour, so the row
                      // never lags the pointer.
                      className={cn(
                        // `w-full text-left`: memory, workflow and role rows are
                        // `<button>`s, which size to their content and centre
                        // their text unless told otherwise.
                        "block w-full cursor-pointer rounded-8 px-2 py-1.5 text-left hover:bg-[var(--sel)]",
                        activeKey === hit.key && "bg-[var(--sel)]",
                      )}
                      // The two branches below render different elements, and
                      // Base UI has to be told which: it assumes a non-`<button>`
                      // and applies `role`/`aria-disabled` itself, which on a
                      // real `<button>` duplicates what the element already does.
                      nativeButton={hit.onSelect !== undefined}
                      render={
                        hit.onSelect ? (
                          <button
                            type="button"
                            onClick={() => {
                              activate(hit);
                            }}
                          />
                        ) : (
                          <TaskLink
                            href={hit.href ?? "#"}
                            prefetch={false}
                            onClick={(event) => {
                              onOpenChange(false);
                              // Modified clicks keep the anchor's own behaviour
                              // (a new tab on the message URL).
                              if (!isPlainPrimaryClick(event) || !samePageMessage(hit)) return;
                              event.preventDefault();
                              window.history.replaceState(null, "", hit.href);
                            }}
                          />
                        )
                      }
                    >
                      {/* Fixed meta column, so titles all truncate at the same
                          x instead of wherever the row's own metadata happens
                          to end. */}
                      <span className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="flex size-2 shrink-0 items-center justify-center">
                            {hit.lead}
                          </span>
                          {hit.ident ? (
                            <span className="shrink-0 font-mono text-12 text-t3">{hit.ident}</span>
                          ) : null}
                          <span className="min-w-0 flex-1 truncate text-sm text-t1">
                            {hit.main}
                          </span>
                        </span>
                        {(() => {
                          // Mixed-project group: the slug repeats only when it
                          // actually changes from the row above, so a run of
                          // hits from one project is labelled once.
                          const showProject =
                            multiProject &&
                            g.sharedProject === null &&
                            (i === 0 || g.hits[i - 1]?.project !== hit.project);
                          if (!hit.meta && !showProject) return null;
                          return (
                            <span className="flex shrink-0 items-center gap-1.5">
                              {hit.meta}
                              {showProject ? (
                                <span className="truncate font-mono text-11 text-t3">
                                  {hit.project}
                                </span>
                              ) : null}
                            </span>
                          );
                        })()}
                      </span>
                      {/* Indented past the 8px lead slot + its 8px gap so the
                          second line hangs under the content it belongs to,
                          rather than under the status dot of its own row. */}
                      {hit.sub ? (
                        <span className="block truncate pl-4 text-12 text-t3">{hit.sub}</span>
                      ) : null}
                    </Autocomplete.Item>
                  ))}
                </Autocomplete.Group>
              ))
            )}
          </Autocomplete.List>

          <div className="flex items-center gap-3 border-t border-[var(--line)] px-3.5 py-2 text-11 text-t3">
            <span>
              <kbd className="font-mono">↑↓</kbd> navigate
            </span>
            <span>
              <kbd className="font-mono">TAB</kbd> switch filter
            </span>
            <span>
              <kbd className="font-mono">{mod}P</kbd> project
            </span>
            <span>
              <kbd className="font-mono">↵</kbd> open
            </span>
            <span>
              <kbd className="font-mono">esc</kbd> close
            </span>
            <span className="flex-1" />
            {trimmed.length > 0 ? <span>{total} results</span> : null}
            {/* The shortcut that opens this palette, pinned right — the one
                moment someone is guaranteed to read it is while looking at
                what it opens. */}
            <span>
              <kbd className="font-mono">{mod}K</kbd> search
            </span>
          </div>
        </Autocomplete.Root>
      </DialogContent>
    </Dialog>
  );
}
