"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { errorText } from "@/lib/error-text";
import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Filter, Leaf } from "lucide-react";
import { toast } from "sonner";
import { useCreateManagerTask } from "@/hooks/use-create-manager-task";
import { useSettingsModal } from "@/contexts/settings-modal";
import { trpc } from "@/components/providers";
import { useMemoryLinkContext } from "@/contexts/memory-link";
import {
  HintedHead,
  SettingsLoading,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatRelativeAgoOrNever } from "@/lib/relative-time";
import {
  formatNumber,
  pickGranularity,
  RangePicker,
  resolveRange,
  TokenUsageBody,
  type Granularity,
  type RangeMode,
  type TokenSeriesPoint,
} from "@/components/analytics/token-usage";

interface MemoryHealthFlags {
  orphan: boolean;
  cold: boolean;
  dead: boolean;
  foundational: boolean;
  linkSuggested: boolean;
  mergeReview: boolean;
}

interface MemoryRow {
  id: string;
  seq: number;
  description: string;
  kindName: string;
  contentChars: number;
  reads: number;
  agentsRead: number;
  searchHits: number;
  updates: number;
  distinctTasks: number;
  lastReadAt: Date | null;
  lastUpdatedAt: Date | null;
  // Health fields
  degree: number;
  nearestDup: { seq: number; cosine: number } | null;
  linkSuggestedTarget: number | null;
  flags: MemoryHealthFlags;
}

type SortColumn =
  | "seq"
  | "kindName"
  | "description"
  | "reads"
  | "agentsRead"
  | "searchHits"
  | "updates"
  | "distinctTasks"
  | "lastReadAt"
  | "lastUpdatedAt"
  | "contentChars"
  | "degree";
type SortDirection = "asc" | "desc";

function compareNullableDate(a: Date | null, b: Date | null, direction: SortDirection): number {
  // Nulls always sort last regardless of direction.
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction === "asc" ? a.getTime() - b.getTime() : b.getTime() - a.getTime();
}

function sortMemoryRows(
  rows: readonly MemoryRow[],
  column: SortColumn,
  direction: SortDirection,
): MemoryRow[] {
  const sorted = [...rows];
  const sign = direction === "asc" ? 1 : -1;
  sorted.sort((a, b) => {
    let primary = 0;
    switch (column) {
      case "seq":
      case "reads":
      case "agentsRead":
      case "searchHits":
      case "updates":
      case "distinctTasks":
      case "contentChars":
      case "degree":
        primary = sign * (a[column] - b[column]);
        break;
      case "kindName":
      case "description":
        primary = sign * a[column].localeCompare(b[column]);
        break;
      case "lastReadAt":
      case "lastUpdatedAt":
        primary = compareNullableDate(a[column], b[column], direction);
        break;
    }
    if (primary !== 0) return primary;
    // Stable tiebreaker: ascending seq.
    return a.seq - b.seq;
  });
  return sorted;
}

// ---------------------------------------------------------------------------
// Visual building blocks (memory-table specific)
// ---------------------------------------------------------------------------

/**
 * A labelled group of related counts.
 *
 * Use `--line` for the rail, not a per-cluster hue. "Read activity" versus
 * "mutations" is a category, not a status. Status colours come from
 * `status-tone.ts`, not ad-hoc Tailwind classes.
 */
function MetricCluster({
  label,
  metrics,
}: {
  label: string;
  metrics: { label: string; value: string }[];
}) {
  return (
    <div className="flex flex-col gap-2 border-l-2 border-[var(--line)] pl-3.5">
      <span className="sect">{label}</span>
      <div className="grid grid-cols-2 gap-x-5 gap-y-2.5 sm:grid-cols-4">
        {metrics.map((m) => (
          <div key={m.label} className="flex flex-col gap-0.5">
            <span className="text-11 text-[var(--t3)]">{m.label}</span>
            <span className="text-16 font-medium tabular-nums text-[var(--t1)]">{m.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Numeric table cell with a thin sparkbar at the bottom indicating magnitude
 * relative to the column's max. Bar is purely decorative (aria-hidden).
 *
 * `tabular-nums` on sans rather than mono: mono is for identifiers, not counts.
 * Tabular figures align because they share an advance width.
 */
function BarCell({ value, max, display }: { value: number; max: number; display?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <TableCell className="relative pr-3 text-end tabular-nums">
      <div
        className="pointer-events-none absolute inset-x-2 bottom-1 h-px rounded-full bg-[var(--sel)]"
        aria-hidden
      >
        <div
          className="h-full rounded-full bg-[var(--primary)]"
          style={{ width: `${String(pct)}%` }}
        />
      </div>
      <span className="relative">{display ?? value.toLocaleString()}</span>
    </TableCell>
  );
}

/**
 * A health flag in the Flags column: the app's `chip`, toned from the canonical
 * status set, wrapped in a tooltip explaining what the flag means. It used to
 * be a shadcn `Badge` at 10px with its own border treatment — the only badge
 * left in the settings surfaces after everything else moved to `chip`.
 */
function FlagChip({
  label,
  tone,
  description,
}: {
  label: string;
  tone: string;
  description: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={cn("chip", tone)} />}>{label}</TooltipTrigger>
      <TooltipContent className="max-w-xs">{description}</TooltipContent>
    </Tooltip>
  );
}

/** Render all active flags for a row as a compact cluster of chips. */
function FlagCell({
  flags,
  linkSuggestedTarget,
  nearestDup,
}: {
  flags: MemoryHealthFlags;
  linkSuggestedTarget: number | null;
  nearestDup: { seq: number; cosine: number } | null;
}) {
  const active =
    flags.foundational ||
    flags.dead ||
    flags.orphan ||
    flags.cold ||
    flags.mergeReview ||
    flags.linkSuggested;
  if (!active) return <TableCell />;
  return (
    <TableCell>
      <div className="flex flex-wrap gap-1">
        {flags.foundational && (
          <FlagChip
            key="f"
            label="foundational"
            tone="active"
            description="Foundational memory — a core anchor. Excluded from gardening flags."
          />
        )}
        {flags.dead && (
          <FlagChip
            key="d"
            label="dead"
            tone="error"
            description="Dead — no links, cold, and no near-duplicates. Consider removing if it's no longer relevant."
          />
        )}
        {flags.orphan && (
          <FlagChip
            key="o"
            label="orphan"
            tone="attention"
            description="Orphan — not linked to any other memory. Add connections to related memories."
          />
        )}
        {flags.cold && (
          <FlagChip
            key="c"
            label="cold"
            tone="inactive"
            description="Cold — rarely read or searched. Verify it's still relevant."
          />
        )}
        {flags.mergeReview && (
          <FlagChip
            key="mr"
            label="merge?"
            tone="attention"
            description={
              nearestDup
                ? `Possible duplicate of memory://${String(nearestDup.seq)} (cosine ${nearestDup.cosine.toFixed(3)}). May be intentional siblings — verify before merging.`
                : "Possible duplicate of another memory. Verify before merging."
            }
          />
        )}
        {flags.linkSuggested && (
          <FlagChip
            key="ls"
            label="link"
            tone="inactive"
            description={
              linkSuggestedTarget !== null
                ? `Link suggested — consider connecting to memory://${String(linkSuggestedTarget)}.`
                : "Link suggested — connect to a related memory."
            }
          />
        )}
      </div>
    </TableCell>
  );
}

const MEMORY_COLUMNS = [
  { key: "seq", label: "#", className: "w-10", sortable: true },
  { key: "kindName", label: "Kind", sortable: true },
  // The only elastic column. Every other one is a short number, a date or a
  // chip cluster and stays at its content width; the description takes what is
  // left, so 13 columns fit the pane instead of overflowing into a horizontal
  // scroll that hides half of them.
  { key: "description", label: "Description", className: "w-full", sortable: true },
  {
    key: "flags",
    label: (
      <HintedHead
        label="Flags"
        hint="Gardening signals raised by the health pass. Hover a flag for what it means and what to do about it."
      />
    ),
  },
  {
    key: "degree",
    label: (
      <HintedHead
        label="Links"
        hint="Connections to and from other memories, counted in both directions. Zero is what makes a memory an orphan."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
  {
    key: "reads",
    label: (
      <HintedHead
        label="Reads"
        hint="Times an agent loaded this memory's full content, over the selected range."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
  {
    key: "agentsRead",
    label: (
      <HintedHead
        label="Agents"
        hint="Distinct agents that read it — breadth of use, where Reads is volume."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
  {
    key: "searchHits",
    label: (
      <HintedHead
        label="Hits"
        hint="Times it came back in a memory search. Found often but read rarely is what marks a weak description."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
  {
    key: "updates",
    label: <HintedHead label="Upd" hint="Times its content was edited, over the selected range." />,
    align: "end" as const,
    sortable: true,
  },
  {
    key: "distinctTasks",
    label: (
      <HintedHead
        label="Tasks"
        hint="Distinct tasks it was read in. Read across many tasks means it is general; read in only one may mean it belongs to that task."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
  { key: "lastReadAt", label: "Last read", align: "end" as const, sortable: true },
  { key: "lastUpdatedAt", label: "Last upd", align: "end" as const, sortable: true },
  {
    key: "contentChars",
    label: (
      <HintedHead
        label="Size"
        hint="Content length in characters. Large memories cost context on every agent that loads them."
      />
    ),
    align: "end" as const,
    sortable: true,
  },
];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function ProjectSettingsAnalytics({ projectId }: { projectId: string }) {
  const memoryLink = useMemoryLinkContext();

  const [mode, setMode] = useState<RangeMode>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [onlyProblematic, setOnlyProblematic] = useState(false);
  const [sending, setSending] = useState(false);

  const range = useMemo(
    () => resolveRange(mode, customFrom, customTo),
    [mode, customFrom, customTo],
  );

  const { data: firstEvent } = trpc.analytics.firstEventAt.useQuery({ projectId });
  const { data: overview, isLoading: overviewLoading } = trpc.analytics.memoryOverview.useQuery({
    projectId,
    from: range.from,
    to: range.to,
  });
  const { data: tokens, isLoading: tokensLoading } = trpc.analytics.tokenUsage.useQuery({
    projectId,
    from: range.from,
    to: range.to,
  });
  // Weekly buckets for all-time / long spans, daily otherwise, to keep bar count sane.
  const granularity = useMemo<Granularity>(
    () => pickGranularity(mode, range.from, range.to),
    [mode, range.from, range.to],
  );
  const { data: tokenSeries, isLoading: tokenSeriesLoading } =
    trpc.analytics.tokenUsageSeries.useQuery({
      projectId,
      from: range.from,
      to: range.to,
      bucket: granularity,
    });
  const { data: rows, isLoading: rowsLoading } = trpc.analytics.memoryPerMemory.useQuery({
    projectId,
    from: range.from,
    to: range.to,
  });
  const managerCreation = useCreateManagerTask(projectId);
  const { close: closeSettings } = useSettingsModal();
  const gardeningCommand = managerCreation.isPending;

  const [sortColumn, setSortColumn] = useState<SortColumn>("reads");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");

  function toggleSort(column: SortColumn) {
    if (column === sortColumn) {
      setSortDirection((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortColumn(column);
      // Numeric columns default to descending (largest first); strings to ascending.
      const stringCol = column === "kindName" || column === "description";
      setSortDirection(stringCol ? "asc" : "desc");
    }
  }

  const sortedRows = useMemo<MemoryRow[]>(() => {
    if (!rows) return [];
    // Server returns `lastReadAt` / `lastUpdatedAt` as strings over the wire — coerce to Date.
    const normalized = rows.map((r) => ({
      ...r,
      lastReadAt: r.lastReadAt ? new Date(r.lastReadAt) : null,
      lastUpdatedAt: r.lastUpdatedAt ? new Date(r.lastUpdatedAt) : null,
      degree: r.degree,
      nearestDup: r.nearestDup,
      linkSuggestedTarget: r.linkSuggestedTarget,
      flags: r.flags,
    }));
    return sortMemoryRows(normalized, sortColumn, sortDirection);
  }, [rows, sortColumn, sortDirection]);

  const visibleRows = useMemo<MemoryRow[]>(() => {
    if (!onlyProblematic) return sortedRows;
    return sortedRows.filter(
      (r) =>
        r.flags.orphan ||
        r.flags.cold ||
        r.flags.dead ||
        r.flags.linkSuggested ||
        r.flags.mergeReview,
    );
  }, [sortedRows, onlyProblematic]);

  /** Build and send a gardening pass to the manager agent. */
  const sendGardeningPass = useCallback(async () => {
    const flaggedRows = sortedRows.filter(
      (r) =>
        r.flags.orphan ||
        r.flags.cold ||
        r.flags.dead ||
        r.flags.linkSuggested ||
        r.flags.mergeReview,
    );
    if (flaggedRows.length === 0) return;
    setSending(true);
    try {
      const lines = flaggedRows.map((r) => {
        const ref = `memory://${String(r.seq)}`;
        const parts: string[] = [];
        if (r.flags.dead)
          parts.push(
            "dead (no links, cold, no near-duplicates) — consider removing if no longer relevant",
          );
        else if (r.flags.orphan)
          parts.push("orphan (no links) — add connections to related memories");
        else if (r.flags.cold) parts.push("cold (rarely read/searched) — verify still relevant");
        if (r.flags.mergeReview && r.nearestDup)
          parts.push(
            `possible duplicate of memory://${String(r.nearestDup.seq)} (cosine ${r.nearestDup.cosine.toFixed(3)}) — may be intentional siblings, verify before considering a merge`,
          );
        if (r.flags.linkSuggested && r.linkSuggestedTarget !== null)
          parts.push(`link suggestion: connect to memory://${String(r.linkSuggestedTarget)}`);
        return `- ${ref} "${r.description}" — ${parts.join("; ")}`;
      });
      const text =
        `Memory gardening pass — ${String(flaggedRows.length)} flagged memor${flaggedRows.length === 1 ? "y" : "ies"}:\n\n` +
        lines.join("\n") +
        "\n\nPlease review each and take appropriate action: link related memories to the ones listed above with memory://N references, investigate possible duplicates (they may be intentional siblings — do not blindly merge), and remove dead/obsolete entries with `mem rm N`.";
      // Lands in setup: the user reviews the pass and presses Go.
      await managerCreation.create(text, { open: true });
      closeSettings();
    } catch (err) {
      toast.error(errorText(err, "Failed to send gardening pass"));
    } finally {
      setSending(false);
    }
  }, [sortedRows, managerCreation, closeSettings]);

  /** Per-column maximums for the sparkbars. */
  const columnMax = useMemo(() => {
    const init = {
      reads: 0,
      agentsRead: 0,
      searchHits: 0,
      updates: 0,
      distinctTasks: 0,
      contentChars: 0,
      degree: 0,
    };
    for (const r of sortedRows) {
      if (r.reads > init.reads) init.reads = r.reads;
      if (r.agentsRead > init.agentsRead) init.agentsRead = r.agentsRead;
      if (r.searchHits > init.searchHits) init.searchHits = r.searchHits;
      if (r.updates > init.updates) init.updates = r.updates;
      if (r.distinctTasks > init.distinctTasks) init.distinctTasks = r.distinctTasks;
      if (r.contentChars > init.contentChars) init.contentChars = r.contentChars;
      if (r.degree > init.degree) init.degree = r.degree;
    }
    return init;
  }, [sortedRows]);

  const flaggedCount = useMemo(
    () =>
      sortedRows.filter(
        (r) =>
          r.flags.orphan ||
          r.flags.cold ||
          r.flags.dead ||
          r.flags.linkSuggested ||
          r.flags.mergeReview,
      ).length,
    [sortedRows],
  );

  function openMemory(seq: number) {
    // Open the memory edit drawer overlaid on the current Analytics page via the
    // global MemoryLinkContext. Avoids switching tabs / mutating URL params.
    memoryLink?.openMemoryLink(seq, { projectId });
  }

  // Server returns `bucketStart` as a Date; over the wire it arrives as a string.
  const tokenSeriesPoints = useMemo<TokenSeriesPoint[]>(
    () =>
      (tokenSeries ?? []).map((p) => ({
        bucketStart: new Date(p.bucketStart),
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        cacheWriteTokens: p.cacheWriteTokens,
        subagentInputTokens: p.subagentInputTokens,
        subagentOutputTokens: p.subagentOutputTokens,
        taskCount: p.taskCount,
        runningMs: p.runningMs,
      })),
    [tokenSeries],
  );

  const firstEventDate = firstEvent?.at ? new Date(firstEvent.at) : null;

  return (
    <SettingsSection
      title="Analytics"
      description="Memory MCP activity and project-wide token usage."
      data-testid="settings-analytics-section"
      action={
        <div className="flex flex-wrap items-start gap-2 self-start">
          <RangePicker
            mode={mode}
            setMode={setMode}
            customFrom={customFrom}
            customTo={customTo}
            setCustomFrom={setCustomFrom}
            setCustomTo={setCustomTo}
            firstEventAt={firstEventDate}
          />
        </div>
      }
    >
      <div className="flex flex-col gap-8">
        {/* §01 — Token usage */}
        <SettingsSection
          variant="sub"
          title="Token usage"
          description={tokens?.mode === "date-range" ? "agents created in range" : undefined}
        >
          <TokenUsageBody
            tokens={tokens}
            tokensLoading={tokensLoading}
            points={tokenSeriesPoints}
            seriesLoading={tokenSeriesLoading}
            granularity={granularity}
          />
        </SettingsSection>

        {/* §02 — Memory MCP */}
        <SettingsSection variant="sub" title="Memory MCP">
          {overviewLoading || !overview ? (
            <SettingsLoading />
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
              <MetricCluster
                label="Read activity"
                metrics={[
                  { label: "Calls", value: formatNumber(overview.calls) },
                  { label: "Reads", value: formatNumber(overview.reads) },
                  { label: "Searches", value: formatNumber(overview.searches) },
                  { label: "Zero-result", value: formatNumber(overview.zeroResultSearches) },
                ]}
              />
              <MetricCluster
                label="Mutations"
                metrics={[
                  { label: "Creates", value: formatNumber(overview.creates) },
                  { label: "Updates", value: formatNumber(overview.updates) },
                  { label: "Deletes", value: formatNumber(overview.deletes) },
                ]}
              />
              <MetricCluster
                label="Reach"
                metrics={[
                  {
                    label: "Distinct mem.",
                    value: formatNumber(overview.distinctMemoriesAccessed),
                  },
                  { label: "Distinct agents", value: formatNumber(overview.distinctAgents) },
                ]}
              />
            </div>
          )}
        </SettingsSection>

        {/* §03 — Per memory */}
        <SettingsSection
          variant="sub"
          title="Per memory"
          description={
            visibleRows.length > 0
              ? onlyProblematic
                ? `${String(visibleRows.length)} of ${String(sortedRows.length)} flagged`
                : `${String(sortedRows.length)} entries`
              : undefined
          }
          action={
            <div className="flex flex-wrap items-center gap-2">
              {/* A filter toggle, not a create action. Reserve the filled primary
                  for the one create action per screen; the toggle uses the
                  ghost's darker tint when pressed, like `.iconbtn.on`. */}
              <button
                type="button"
                className={cn(
                  "btn btn-ghost",
                  onlyProblematic && "bg-[var(--sel)] text-[var(--t1)]",
                )}
                aria-pressed={onlyProblematic}
                data-testid="analytics-only-problematic"
                onClick={() => {
                  setOnlyProblematic((v) => !v);
                }}
              >
                <Filter width={14} height={14} />
                {onlyProblematic ? "All memories" : "Only problematic"}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={sending || gardeningCommand || flaggedCount === 0}
                data-testid="analytics-gardening-pass"
                onClick={() => {
                  void sendGardeningPass();
                }}
              >
                <PendingIcon
                  pending={sending || gardeningCommand}
                  icon={Leaf}
                  className="size-3.5"
                />
                Send gardening pass
                {flaggedCount > 0 ? (
                  <span className="chip inactive tabular-nums">{flaggedCount}</span>
                ) : null}
              </button>
            </div>
          }
        >
          {rowsLoading ? (
            <SettingsLoading />
          ) : sortedRows.length === 0 ? (
            <div className="text-13 text-[var(--t3)]">No memories yet.</div>
          ) : visibleRows.length === 0 ? (
            <div className="text-13 text-[var(--t3)]">No problematic memories found.</div>
          ) : (
            <SettingsTable
              columns={MEMORY_COLUMNS}
              data-testid="analytics-memory-table"
              sort={{ key: sortColumn, direction: sortDirection }}
              onSort={(key: string) => {
                toggleSort(key as SortColumn);
              }}
            >
              {visibleRows.map((r) => (
                <TableRow
                  key={r.id}
                  data-testid="analytics-memory-row"
                  className="cursor-pointer"
                  onClick={() => {
                    openMemory(r.seq);
                  }}
                >
                  {/* Mono here IS right — a sequence number is an identifier,
                      and `name` because the seq is what addresses a memory
                      everywhere in the app (`#25`). */}
                  <TableCell className="mono name">{r.seq}</TableCell>
                  <TableCell className="mono whitespace-nowrap">{r.kindName}</TableCell>
                  <TableCell className="w-full max-w-0 truncate" title={r.description}>
                    {r.description}
                  </TableCell>
                  <FlagCell
                    flags={r.flags}
                    linkSuggestedTarget={r.linkSuggestedTarget}
                    nearestDup={r.nearestDup}
                  />
                  <BarCell value={r.degree} max={columnMax.degree} />
                  <BarCell value={r.reads} max={columnMax.reads} />
                  <BarCell value={r.agentsRead} max={columnMax.agentsRead} />
                  <BarCell value={r.searchHits} max={columnMax.searchHits} />
                  <BarCell value={r.updates} max={columnMax.updates} />
                  <BarCell value={r.distinctTasks} max={columnMax.distinctTasks} />
                  <TableCell className="text-end tabular-nums text-[var(--t3)]">
                    {formatRelativeAgoOrNever(r.lastReadAt)}
                  </TableCell>
                  <TableCell className="text-end tabular-nums text-[var(--t3)]">
                    {formatRelativeAgoOrNever(r.lastUpdatedAt)}
                  </TableCell>
                  <BarCell
                    value={r.contentChars}
                    max={columnMax.contentChars}
                    display={r.contentChars.toLocaleString()}
                  />
                </TableRow>
              ))}
            </SettingsTable>
          )}
        </SettingsSection>
      </div>
    </SettingsSection>
  );
}
