"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import type { DateRange } from "react-day-picker";
import {
  CHART_COLORS,
  SeriesChart,
  SeriesChartSkeleton,
  type ChartSeries,
  type ChartYAxis,
} from "@/components/analytics/series-chart";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useNow } from "@/hooks/use-now";

// ---------------------------------------------------------------------------
// Shared date-range / token-usage building blocks.
//
// Extracted from the project Analytics tab so the same "Token usage" section
// (range picker, hero metrics, over-time chart) can be reused for a per-user
// analytics surface. Nothing here is project- or user-specific: callers supply
// the resolved data and wire the range state.
// ---------------------------------------------------------------------------

export type RangeMode = "day" | "week" | "month" | "all" | "custom";
export type Granularity = "day" | "week";

export const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function shortDate(d: Date): string {
  return `${MONTH_SHORT[d.getMonth()] ?? ""} ${String(d.getDate())}`;
}

function parseDateInput(value: string, endOfDay: boolean): Date | undefined {
  if (!value) return undefined;
  const d = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Format a `Date` as a local-time `YYYY-MM-DD` string (no TZ rounding bugs). */
function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${String(y)}-${m}-${day}`;
}

/** Resolve `{ from, to }` for the active range. `all` returns `undefined` for both. */
export function resolveRange(
  mode: RangeMode,
  customFrom: string,
  customTo: string,
): { from: Date | undefined; to: Date | undefined } {
  if (mode === "all") return { from: undefined, to: undefined };
  if (mode === "custom") {
    return {
      from: parseDateInput(customFrom, false),
      to: parseDateInput(customTo, true),
    };
  }
  const now = new Date();
  const days = mode === "day" ? 1 : mode === "week" ? 7 : 30;
  return {
    from: new Date(now.getTime() - days * DAY_MS),
    to: now,
  };
}

/**
 * Choose bucket granularity for the chart: weekly for all-time / long spans,
 * daily otherwise, to keep the bar count sane.
 */
export function pickGranularity(
  mode: RangeMode,
  from: Date | undefined,
  to: Date | undefined,
): Granularity {
  if (mode === "all") return "week";
  if (from && to) {
    return to.getTime() - from.getTime() > 45 * DAY_MS ? "week" : "day";
  }
  return "day";
}

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

// ---------------------------------------------------------------------------
// Visual building blocks
// ---------------------------------------------------------------------------

/**
 * Compact section subheading — subordinate to the card's main title. A small
 * sans title with an optional inline hint and a right-aligned action slot.
 *
 * No bottom rule: settings sections are separated by heading weight and
 * spacing alone. This header carried a `border-b` that made
 * analytics the only tab drawing horizontal dividers between its sections.
 */
export function SectionHeader({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-baseline gap-2">
        <h4 className="shead-sub">{title}</h4>
        {hint ? <span className="text-13 text-[var(--t3)]">{hint}</span> : null}
      </div>
      {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
    </div>
  );
}

/**
 * The one deliberately oversized number per section. `text-4xl` sits outside
 * the 11–16 type scale on purpose: the scale governs UI text, and this is a
 * display figure whose whole job is to be read across the room. Its label and
 * hint DO follow the scale.
 *
 * Mono stays on the value (a long digit run wants fixed advance) but comes off
 * the label — mono is for identifiers, and "TOTAL TOKENS" is not one.
 */
export function HeroMetric({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="sect">{label}</span>
      <span className="font-mono text-4xl font-medium tabular-nums leading-none text-[var(--t1)]">
        {value}
      </span>
      {hint ? <span className="text-13 text-[var(--t3)]">{hint}</span> : null}
    </div>
  );
}

export function SubMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="sect">{label}</span>
      {/* tabular-nums on sans, not mono: these are quantities, not
          identifiers, and the figures still align in a column. */}
      <span className="text-16 font-medium tabular-nums text-[var(--t1)]">{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Token-usage-over-time bar chart
// ---------------------------------------------------------------------------

export interface TokenSeriesPoint {
  bucketStart: Date;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  subagentInputTokens: number;
  subagentOutputTokens: number;
  taskCount: number;
  runningMs: number;
}

interface ChartBucket {
  start: Date;
  input: number;
  cacheWrite: number;
  output: number;
  total: number;
  tasks: number;
  runningMs: number;
}

/** Short label for a bucket start, granularity-aware. */
function bucketLabel(d: Date, granularity: Granularity): string {
  return granularity === "week" ? `wk of ${shortDate(d)}` : shortDate(d);
}

/**
 * Expand sparse (non-empty-only) server buckets into a contiguous timeline at
 * the chosen granularity, so bars render without gaps between the first and last
 * active bucket.
 *
 * Server rows are already truncated to UTC bucket starts (Postgres
 * `date_trunc`), so consecutive buckets are an exact number of epoch ms apart
 * (86_400_000 for days, 7× that for weeks). Stepping by that fixed span — rather
 * than re-normalizing each start in local time — keeps the fill keyed on the
 * same instants the server emitted, avoiding any DST / timezone drift.
 */
function fillBuckets(points: readonly TokenSeriesPoint[], granularity: Granularity): ChartBucket[] {
  const firstPoint = points[0];
  const lastPoint = points[points.length - 1];
  if (!firstPoint || !lastPoint) return [];

  const step = granularity === "week" ? 7 * DAY_MS : DAY_MS;
  const byTime = new Map<number, TokenSeriesPoint>();
  for (const p of points) byTime.set(p.bucketStart.getTime(), p);

  const first = firstPoint.bucketStart.getTime();
  const last = lastPoint.bucketStart.getTime();

  const out: ChartBucket[] = [];
  // Guard against pathological ranges producing an unbounded loop.
  for (let t = first, i = 0; i < 1000 && t <= last; t += step, i++) {
    const hit = byTime.get(t);
    // Cache-write (cache-creation) counts as input cost, so it's stacked with
    // input and output to make up the bucket total. Cache-read is separate.
    const input = hit?.inputTokens ?? 0;
    const cacheWrite = hit?.cacheWriteTokens ?? 0;
    const output = hit?.outputTokens ?? 0;
    out.push({
      start: new Date(t),
      input,
      cacheWrite,
      output,
      total: input + cacheWrite + output,
      tasks: hit?.taskCount ?? 0,
      runningMs: hit?.runningMs ?? 0,
    });
  }
  return out;
}

// Token bars (output stacked on cache write on input) derive from the app
// accent; the tasks and agent-time lines use distinct hues so they read against
// the bars. Each line has a different unit (task count, hours) from the token
// bars, so each scales on its own separate (hidden) axis.
const TOKEN_SERIES: readonly ChartSeries[] = [
  {
    key: "input",
    label: "Input",
    color: CHART_COLORS.accentSoft,
    kind: "bar",
    axis: "tokens",
    stackId: "tokens",
  },
  {
    key: "cachewrite",
    label: "Cache write",
    color: CHART_COLORS.violet,
    kind: "bar",
    axis: "tokens",
    stackId: "tokens",
  },
  {
    key: "output",
    label: "Output",
    color: CHART_COLORS.accent,
    kind: "bar",
    axis: "tokens",
    stackId: "tokens",
    radius: [2, 2, 0, 0],
  },
  { key: "tasks", label: "Tasks", color: CHART_COLORS.amber, kind: "line", axis: "tasks" },
  // Agent time is a third unit — default it off to keep the chart calm.
  {
    key: "time",
    label: "Agent time (h)",
    color: CHART_COLORS.teal,
    kind: "line",
    axis: "time",
    hidden: true,
  },
];
const TOKEN_LEGEND_ORDER = ["output", "cachewrite", "input", "tasks", "time"];
const TOKEN_Y_AXES: readonly ChartYAxis[] = [
  { id: "tokens", hide: true },
  { id: "tasks", orientation: "right", hide: true },
  { id: "time", orientation: "right", hide: true },
];

export function TokenUsageChart({
  points,
  granularity,
}: {
  points: readonly TokenSeriesPoint[];
  granularity: Granularity;
}) {
  const data = useMemo(
    () =>
      fillBuckets(points, granularity).map((b) => ({
        label: bucketLabel(b.start, granularity),
        input: b.input,
        cachewrite: b.cacheWrite,
        output: b.output,
        tasks: b.tasks,
        // Running time in hours, rounded to one decimal for a readable tooltip.
        time: Math.round(b.runningMs / 3.6e5) / 10,
      })),
    [points, granularity],
  );
  const hasData = useMemo(() => data.some((d) => d.input + d.cachewrite + d.output > 0), [data]);

  if (data.length === 0 || !hasData) {
    // One empty-state style: 13px t3.
    return <div className="text-13 text-[var(--t3)]">No token usage in range</div>;
  }

  // Show ~6 x-axis ticks regardless of bucket count.
  const tickInterval = Math.max(0, Math.floor(data.length / 6) - 1);

  return (
    <SeriesChart
      series={TOKEN_SERIES}
      data={data}
      xAxis={{ dataKey: "label", interval: tickInterval, minTickGap: 16 }}
      yAxes={TOKEN_Y_AXES}
      legendOrder={TOKEN_LEGEND_ORDER}
      data-testid="analytics-token-chart"
    />
  );
}

// ---------------------------------------------------------------------------
// Range picker (top-right of the card header)
// ---------------------------------------------------------------------------

export function RangePicker({
  mode,
  setMode,
  customFrom,
  customTo,
  setCustomFrom,
  setCustomTo,
  firstEventAt,
}: {
  mode: RangeMode;
  setMode: (m: RangeMode) => void;
  customFrom: string;
  customTo: string;
  setCustomFrom: (v: string) => void;
  setCustomTo: (v: string) => void;
  firstEventAt: Date | null | undefined;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const now = useNow();

  const range = useMemo<DateRange | undefined>(() => {
    const from = customFrom ? parseDateInput(customFrom, false) : undefined;
    const to = customTo ? parseDateInput(customTo, true) : undefined;
    return from || to ? { from, to } : undefined;
  }, [customFrom, customTo]);

  const allLabel = firstEventAt ? `All · since ${shortDate(firstEventAt)}` : "All-time";
  const customLabel =
    customFrom && customTo
      ? `${shortDate(new Date(customFrom))} → ${shortDate(new Date(customTo))}`
      : "Custom";

  function handleRangeSelect(r: DateRange | undefined): void {
    setCustomFrom(r?.from ? toIsoDate(r.from) : "");
    setCustomTo(r?.to ? toIsoDate(r.to) : "");
    if (r?.from && r.to) setPopoverOpen(false);
  }

  return (
    <ToggleGroup
      value={[mode]}
      onValueChange={(v) => {
        if (v.length === 0) {
          // base-ui emits `[]` when an already-pressed item is re-clicked.
          // Re-opening the picker is handled below for `custom`; ignore here.
          return;
        }
        const next = v[v.length - 1] as RangeMode;
        setMode(next);
      }}
      ref={trackRef}
      className="flex-wrap"
      data-testid="analytics-range"
    >
      <ToggleGroupItem value="day">Day</ToggleGroupItem>
      <ToggleGroupItem value="week">Week</ToggleGroupItem>
      <ToggleGroupItem value="month">Month</ToggleGroupItem>
      <ToggleGroupItem value="all" className="text-13 tabular-nums">
        {allLabel}
      </ToggleGroupItem>
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger
          render={<ToggleGroupItem value="custom" className="text-13 tabular-nums" />}
          onClick={() => {
            // Activate custom mode regardless of whether the toggle group
            // already considers it pressed (clicking a pressed item emits
            // `[]`, which we ignore — so we set the mode imperatively here).
            setMode("custom");
            setPopoverOpen(true);
          }}
        >
          {customLabel}
        </PopoverTrigger>
        <PopoverContent anchor={trackRef} align="end" side="bottom" className="w-auto p-2">
          <Calendar
            mode="range"
            selected={range}
            onSelect={handleRangeSelect}
            numberOfMonths={2}
            defaultMonth={range?.from ?? now}
          />
          <div className="mt-1 flex items-center justify-between gap-2 px-1 pb-1 text-12 tabular-nums text-[var(--t3)]">
            <span>
              {range?.from ? shortDate(range.from) : "—"} → {range?.to ? shortDate(range.to) : "—"}
            </span>
            <button
              type="button"
              className="text-[var(--t3)] hover:text-[var(--t1)]"
              onClick={() => {
                setCustomFrom("");
                setCustomTo("");
              }}
            >
              clear
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </ToggleGroup>
  );
}

// ---------------------------------------------------------------------------
// Composed "Token usage" section — hero total, sub-metrics, over-time chart.
// ---------------------------------------------------------------------------

export interface TokenTotals {
  mode: "all-time" | "date-range";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  subagentInputTokens: number;
  subagentOutputTokens: number;
}

/**
 * The reusable "Token usage" section body: hero total + sub-metrics from
 * `tokens`, and the over-time chart from `points`. The section header (with the
 * range picker) is supplied by the caller so it can sit in different layouts.
 */
export function TokenUsageBody({
  tokens,
  tokensLoading,
  points,
  seriesLoading,
  granularity,
}: {
  tokens: TokenTotals | undefined;
  tokensLoading: boolean;
  points: readonly TokenSeriesPoint[];
  seriesLoading: boolean;
  granularity: Granularity;
}) {
  if (tokensLoading || !tokens) {
    // The panel's own grid — hero figure, four sub-metrics, chart — so the
    // numbers land where their bars stood.
    return (
      <SkeletonStatus className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-[minmax(180px,1fr)_2fr] sm:items-end">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3 w-3/5" />
            <Skeleton className="h-8 w-2/5" />
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="flex flex-col gap-1.5">
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-4 w-3/4" />
              </div>
            ))}
          </div>
        </div>
        <SeriesChartSkeleton />
      </SkeletonStatus>
    );
  }
  // In this app cache-write (cache-creation) counts as input cost, so it's part
  // of the headline total — but still shown as its own metric. Cache-read stays
  // separate (cheap re-reads, not new input).
  const total = tokens.inputTokens + tokens.outputTokens + tokens.cacheWriteTokens;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-[minmax(180px,1fr)_2fr] sm:items-end">
        <HeroMetric
          label="Total · input + output + cache write"
          value={formatNumber(total)}
          hint={`incl. ${formatNumber(tokens.subagentInputTokens + tokens.subagentOutputTokens)} from subagents`}
        />
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <SubMetric label="Input" value={formatNumber(tokens.inputTokens)} />
          <SubMetric label="Output" value={formatNumber(tokens.outputTokens)} />
          <SubMetric label="Cache write" value={formatNumber(tokens.cacheWriteTokens)} />
          <SubMetric label="Cache read" value={formatNumber(tokens.cacheReadTokens)} />
        </div>
      </div>
      {seriesLoading ? (
        <SkeletonStatus>
          <SeriesChartSkeleton />
        </SkeletonStatus>
      ) : (
        <TokenUsageChart points={points} granularity={granularity} />
      )}
    </div>
  );
}
