"use client";

import { useMemo } from "react";
import { TaskLink } from "@/components/task-link";
import { trpc } from "@/components/providers";
import { TooltipContent } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-mobile";
import { useProjectSlugs, type ProjectSlugMap } from "@/contexts/project-slugs";
import { useEntityUrls } from "@/contexts/tenant-host";
import { relatedTaskChain } from "@/lib/related-task-chain";
import { stripMarkdownForDisplay } from "@/lib/strip-markdown";
import type { TaskItem } from "@/lib/task-status";
import { cn } from "@/lib/utils";

/** One ancestor line: enough to label and link it. */
export interface RelatedChainLine {
  id: string;
  projectId: string;
  number: number;
  title: string;
  briefExcerpt: string | null;
}

const EMPTY_POOL: ReadonlyMap<string, TaskItem> = new Map();
/** Indent of the first `└` line, then each deeper one adds a step. */
const CHAIN_BASE_INDENT_PX = 4;
const CHAIN_STEP_PX = 18;

/** Deepest indent step a row tooltip draws; deeper lines keep its indent so a
 *  long chain still leaves each title room in the narrow tooltip. */
const TOOLTIP_MAX_INDENT_DEPTH = 4;

/** Left padding of a tree line: the root sits flush, every `└` line steps in. */
export function treeLineIndentPx(depth: number): number {
  return depth === 0 ? 0 : CHAIN_BASE_INDENT_PX + CHAIN_STEP_PX * (depth - 1);
}

/** `treeLineIndentPx` for a row tooltip line, capped at `TOOLTIP_MAX_INDENT_DEPTH`. */
export function tooltipLineIndentPx(depth: number): number {
  return treeLineIndentPx(Math.min(depth, TOOLTIP_MAX_INDENT_DEPTH));
}

/**
 * A task and its related chain as tree lines, root first: the oldest ancestor
 * at depth 0, the task itself last and deepest. `chain` is nearest first, as
 * `useRelatedTaskChain` returns it.
 */
export function relatedChainTreeLines<T>(
  current: T,
  chain: readonly T[],
): { line: T; depth: number }[] {
  return [...chain]
    .reverse()
    .concat([current])
    .map((line, depth) => ({ line, depth }));
}

/** The `└` before every tree line below the root. */
export function TreeGlyph({ className }: { className?: string }) {
  return (
    <span aria-hidden className={className ?? "shrink-0 font-mono opacity-50"}>
      └
    </span>
  );
}

/**
 * The slug a task reference names when it lives outside the project being
 * viewed: null for the viewing project itself, and for a project the slug
 * directory does not (yet) hold.
 */
export function foreignProjectSlug(
  lineProjectId: string,
  contextProjectId: string,
  slugs: ProjectSlugMap,
): string | null {
  if (lineProjectId === contextProjectId) return null;
  return slugs.get(lineProjectId)?.projectSlug ?? null;
}

/**
 * The muted ` · slug` after a task title from another project. It shows in
 * full while the line has room. On a crowded line it shrinks with the title,
 * never below a few characters, and its `title` holds the full name.
 */
export function ProjectSuffix({
  slug,
  testId,
  className,
}: {
  slug: string | null;
  testId?: string;
  className?: string;
}) {
  if (slug === null) return null;
  return (
    <span
      data-testid={testId}
      title={slug}
      className={cn("min-w-[4ch] truncate", className ?? "opacity-60")}
    >
      · {slug}
    </span>
  );
}

/** A line's plain-text label: its title, capped at `titleMaxChars`, or for an
 *  untitled draft its brief excerpt at the default cap. */
function lineLabel(
  line: Pick<RelatedChainLine, "title" | "briefExcerpt">,
  titleMaxChars?: number,
): string {
  return line.title.length > 0
    ? stripMarkdownForDisplay(line.title, titleMaxChars)
    : stripMarkdownForDisplay(line.briefExcerpt ?? "Untitled");
}

/**
 * The related ancestors of a task, nearest first. Reads `pool` first and asks
 * `task.relatedChain` only when the pool runs out before the chain does, so a
 * pane that holds every ancestor never fetches. `enabled: false` skips the
 * fetch (a caller that has nothing to show).
 */
export function useRelatedTaskChain(
  projectId: string,
  task: Pick<TaskItem, "id" | "relatedTaskId">,
  pool: ReadonlyMap<string, TaskItem> = EMPTY_POOL,
): RelatedChainLine[] {
  const local = useMemo(() => relatedTaskChain(task, pool), [task, pool]);
  const remote = trpc.task.relatedChain.useQuery(
    { projectId, taskId: task.id },
    { enabled: !local.complete, staleTime: 30_000 },
  );
  if (!local.complete && remote.data) return remote.data;
  return local.rows;
}

/** Tooltip body for a sidebar task row: its related chain root first, the
 *  task itself on the last line. The row truncates its title, so every line
 *  here wraps and shows its whole title. A chain taller than the viewport
 *  scrolls inside the body (`--available-height` comes from the tooltip
 *  positioner); this inner scroll region preserves the popup arrow. Its
 *  width follows `--available-width`, so it never runs past the viewport. */
export function TaskRowTooltipBody({
  projectId,
  task,
  pool,
  contextProjectId = task.projectId,
  children,
}: {
  projectId: string;
  task: TaskItem;
  pool?: ReadonlyMap<string, TaskItem>;
  /** The project the row is shown in; a line from any other names its slug. */
  contextProjectId?: string;
  children?: React.ReactNode;
}) {
  const slugs = useProjectSlugs();
  const chain = useRelatedTaskChain(projectId, task, pool);
  const lines = relatedChainTreeLines<RelatedChainLine>(task, chain);
  return (
    <span
      data-testid={`sidebar-task-tooltip-${task.id}`}
      className="flex max-h-[calc(var(--available-height)-0.75rem)] max-w-[calc(var(--available-width)-1.5rem)] min-w-0 flex-col overflow-y-auto overscroll-contain text-xs leading-relaxed"
    >
      {lines.map(({ line, depth }) => (
        <span
          key={line.id}
          data-testid={line.id === task.id ? undefined : `sidebar-task-tooltip-chain-${line.id}`}
          className="flex min-w-0 shrink-0 items-baseline gap-1.5"
          style={
            depth > 0 ? { paddingLeft: `${tooltipLineIndentPx(depth).toFixed(0)}px` } : undefined
          }
        >
          {depth > 0 ? <TreeGlyph /> : null}
          <span className="shrink-0 font-mono whitespace-nowrap opacity-60">#{line.number}</span>
          <span
            data-testid={`sidebar-task-tooltip-title-${line.id}`}
            className="min-w-0 wrap-anywhere"
          >
            {lineLabel(line, Infinity)}
          </span>
          <ProjectSuffix
            slug={foreignProjectSlug(line.projectId, contextProjectId, slugs)}
            testId={`related-task-chain-project-${line.id}`}
          />
        </span>
      ))}
      {children}
    </span>
  );
}

/**
 * The row tooltip popup. On a phone the rows sit in a drawer that leaves only
 * a sliver of screen beside it, so the tooltip opens below the row there,
 * across the full width; elsewhere it opens on `side`.
 */
export function TaskRowTooltipContent({
  side,
  ...body
}: React.ComponentProps<typeof TaskRowTooltipBody> & { side: "left" | "right" }) {
  const isMobile = useIsMobile();
  return (
    <TooltipContent side={isMobile ? "bottom" : side} align="center" className="max-w-lg">
      <TaskRowTooltipBody {...body} />
    </TooltipContent>
  );
}

/** How much of a chain shows: the nearest `limit` ancestors until `expanded`. */
export interface ChainBounds {
  limit?: number;
  expanded?: boolean;
  /** Deepest indent step drawn; deeper lines keep its indent. */
  maxIndentDepth?: number;
}

/**
 * The ancestors a bounded chain shows, root first, each with the depth it is
 * drawn at, and how many older ones the "N more" toggle stands in for. The
 * toggle takes the root's place at depth 0, so the shown lines start below it.
 */
export function boundedChainLines<T>(
  chain: readonly T[],
  { limit, expanded = false, maxIndentDepth = Number.POSITIVE_INFINITY }: ChainBounds = {},
): { lines: { line: T; depth: number }[]; hidden: number; current: number } {
  const ordered = [...chain].reverse();
  const hidden = limit !== undefined && !expanded ? Math.max(0, ordered.length - limit) : 0;
  const offset = hidden > 0 ? 1 : 0;
  const lines = ordered
    .slice(hidden)
    .map((line, index) => ({ line, depth: Math.min(index + offset, maxIndentDepth) }));
  return {
    lines,
    hidden,
    current: Math.min(ordered.length - hidden + offset, maxIndentDepth),
  };
}

/**
 * Ancestor lines as links, root first. The caller renders the task itself
 * below them at depth `boundedChainLines(...).current` (see `treeLineIndentPx`).
 *
 * With a `limit`, only the nearest ancestors show and an "N more" toggle
 * reveals the rest; revealed, the chain scrolls inside a 10rem region so it
 * never pushes the task off screen.
 */
export function RelatedChainLinks({
  taskId,
  projectId,
  chain,
  limit,
  expanded = false,
  onExpandedChange,
  maxIndentDepth,
  className,
}: {
  taskId: string;
  /** The viewed task's project; a line from any other names its slug. */
  projectId: string;
  /** Nearest first, as `useRelatedTaskChain` returns it. */
  chain: readonly RelatedChainLine[];
  className?: string;
  onExpandedChange?: (expanded: boolean) => void;
} & ChainBounds) {
  const { taskPath } = useEntityUrls();
  const slugs = useProjectSlugs();
  if (chain.length === 0) return null;
  const bounded = boundedChainLines(chain, { limit, expanded, maxIndentDepth });
  const toggleable = limit !== undefined && chain.length > limit && onExpandedChange;
  return (
    <nav
      aria-label="Related tasks"
      data-testid={`related-task-chain-${taskId}`}
      className={cn(
        className ?? "flex min-w-0 flex-col items-start gap-0.5",
        toggleable && expanded && "max-h-40 overflow-y-auto",
      )}
    >
      {toggleable ? (
        <button
          type="button"
          aria-expanded={expanded}
          data-testid={`related-task-chain-toggle-${taskId}`}
          className="-ml-1 rounded py-px pr-1.5 pl-1 text-12 text-t3 hover:bg-bubble hover:text-t1"
          onClick={() => {
            onExpandedChange(!expanded);
          }}
        >
          {expanded ? "Show fewer" : `${String(bounded.hidden)} more`}
        </button>
      ) : null}
      {bounded.lines.map(({ line, depth }) => {
        const info = slugs.get(line.projectId);
        return (
          <TaskLink
            key={line.id}
            href={info ? taskPath(info.accountSlug, info.projectSlug, line.number) : "#"}
            prefetch={false}
            data-testid={`related-task-chain-link-${line.id}`}
            className="group/chain -ml-1 flex max-w-full min-w-0 items-baseline gap-1.5 rounded py-px pr-1.5 pl-1 text-13 whitespace-nowrap text-t2 hover:bg-bubble hover:text-t1"
            style={
              depth > 0
                ? { paddingLeft: `${(4 + treeLineIndentPx(depth)).toFixed(0)}px` }
                : undefined
            }
          >
            {depth > 0 ? <TreeGlyph className="shrink-0 font-mono text-xs text-t3" /> : null}
            <span className="shrink-0 font-mono text-xs text-t3 group-hover/chain:text-t2">
              #{line.number}
            </span>
            <span className="min-w-8 truncate">{lineLabel(line)}</span>
            <ProjectSuffix
              slug={foreignProjectSlug(line.projectId, projectId, slugs)}
              testId={`related-task-chain-project-${line.id}`}
              className="text-xs text-t3"
            />
          </TaskLink>
        );
      })}
    </nav>
  );
}

/**
 * The related chain as links, root first, for the task drawer. `current` adds
 * the drawer's own task as the last, unlinked tree line. Renders nothing for a
 * task with no related ancestor.
 */
export function RelatedTaskChain({
  projectId,
  task,
  current,
}: {
  projectId: string;
  task: Pick<TaskItem, "id" | "relatedTaskId">;
  current?: Pick<RelatedChainLine, "number" | "title" | "briefExcerpt">;
}) {
  const chain = useRelatedTaskChain(projectId, task);
  if (task.relatedTaskId == null || chain.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <RelatedChainLinks taskId={task.id} projectId={projectId} chain={chain} />
      {current ? (
        <span
          data-testid={`related-task-chain-current-${task.id}`}
          className="flex max-w-full min-w-0 items-baseline gap-1.5 py-px text-13 whitespace-nowrap text-t1"
          style={{ paddingLeft: `${treeLineIndentPx(chain.length).toFixed(0)}px` }}
        >
          <TreeGlyph className="shrink-0 font-mono text-xs text-t3" />
          <span className="shrink-0 font-mono text-xs text-t3">#{current.number}</span>
          <span className="min-w-0 truncate">{lineLabel(current)}</span>
        </span>
      ) : null}
    </div>
  );
}
