"use client";

import { useMemo, useState, type ComponentProps, type ReactNode } from "react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  XAxis,
  YAxis,
  type XAxisProps,
  type YAxisProps,
} from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// The analytics chart: a toggle legend over one recharts plot of bars and/or
// lines, each series on a named y-axis. Callers describe series and axes; the
// container, legend, tooltip, grid and axis styling are shared so every chart in
// the app reads the same.
// ---------------------------------------------------------------------------

/** Series hues the analytics charts share. */
export const CHART_COLORS = {
  accent: "var(--accent)",
  accentSoft: "color-mix(in oklab, var(--accent) 45%, transparent)",
  // Distinct violet so it reads clearly against the accent bars and the amber /
  // teal lines.
  violet: "var(--series-violet)",
  amber: "var(--series-amber)",
  teal: "var(--series-teal)",
  neutral: "var(--t3)",
} as const;

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  kind: "bar" | "line";
  /** The `id` of the y-axis it scales on. */
  axis: string;
  /** Bars sharing a stack id stack, in series order (first is the base). */
  stackId?: string;
  radius?: [number, number, number, number];
  /** Line interpolation; `stepAfter` for values that hold until they change. */
  curve?: "monotone" | "stepAfter";
  /** Starts toggled off in the legend. */
  hidden?: boolean;
}

export interface ChartYAxis {
  id: string;
  orientation?: "left" | "right";
  /** Hidden axes still scale their series; units that would distort each other get one each. */
  hide?: boolean;
  domain?: YAxisProps["domain"];
  /** Clip to `domain` instead of stretching it to fit the data. */
  allowDataOverflow?: boolean;
  tickFormatter?: (value: number) => string;
  width?: number;
}

/** The plot box's own height, as one block, for loading states. */
export function SeriesChartSkeleton({ className = "h-40" }: { className?: string }) {
  return <Skeleton className={cn("w-full", className)} />;
}

/**
 * recharts orders the raw tooltip payload by internal item registration, which
 * interleaves lines between bars; this lists rows in series order instead.
 */
function SortedTooltip({
  rank,
  ...props
}: ComponentProps<typeof ChartTooltipContent> & { rank: ReadonlyMap<string, number> }) {
  const { payload } = props;
  const sorted = payload
    ? [...payload].sort(
        (a, b) => (rank.get(String(a.dataKey)) ?? 99) - (rank.get(String(b.dataKey)) ?? 99),
      )
    : payload;
  return <ChartTooltipContent {...props} payload={sorted} indicator="dot" />;
}

export function SeriesChart({
  series,
  data,
  xAxis,
  yAxes,
  legendOrder,
  legendStart,
  referenceLines = [],
  tooltipLabelFormatter,
  plotClassName = "h-40",
  "data-testid": testId,
}: {
  /** In render order: stacks build up from the first, and the tooltip lists them this way. */
  series: readonly ChartSeries[];
  data: readonly object[];
  xAxis: Pick<
    XAxisProps,
    "dataKey" | "type" | "scale" | "domain" | "tickFormatter" | "interval" | "minTickGap"
  >;
  yAxes: readonly ChartYAxis[];
  /** Legend order by series key, when it differs from render order. */
  legendOrder?: readonly string[];
  /** Left of the legend, e.g. a caption. */
  legendStart?: ReactNode;
  /** Dashed neutral lines, e.g. a cap. */
  referenceLines?: readonly { axis: string; y: number }[];
  tooltipLabelFormatter?: ComponentProps<typeof ChartTooltipContent>["labelFormatter"];
  plotClassName?: string;
  "data-testid"?: string;
}) {
  const [hidden, setHidden] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(series.map((s) => [s.key, s.hidden === true])),
  );
  const config = useMemo<ChartConfig>(
    () => Object.fromEntries(series.map((s) => [s.key, { label: s.label, color: s.color }])),
    [series],
  );
  const legend = useMemo(
    () =>
      legendOrder ? legendOrder.flatMap((key) => series.filter((s) => s.key === key)) : [...series],
    [legendOrder, series],
  );
  const rank = useMemo(() => new Map(series.map((s, i) => [s.key, i])), [series]);

  return (
    <div className="flex flex-col gap-2" data-testid={testId}>
      {/* Clickable legend — toggles each series. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>{legendStart}</div>
        <div className="flex items-center gap-3">
          {legend.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => {
                setHidden((h) => ({ ...h, [s.key]: !h[s.key] }));
              }}
              className={cn(
                // `.sect` is the app's 11px tracked-caps label; it carries t2
                // rather than a t3 fade, because at this size caps disappear
                // in the muted tier and these are interactive.
                "sect flex items-center gap-1.5 transition-opacity hover:text-[var(--t1)]",
                hidden[s.key] && "opacity-40",
              )}
              aria-pressed={!hidden[s.key]}
            >
              <span
                className="inline-block size-2 rounded-[2px]"
                style={{ backgroundColor: s.color }}
                aria-hidden
              />
              {s.label}
            </button>
          ))}
        </div>
      </div>
      <ChartContainer config={config} className={cn("aspect-auto w-full", plotClassName)}>
        <ComposedChart data={[...data]} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis {...xAxis} tickLine={false} axisLine={false} tickMargin={8} />
          {yAxes.map((a) => (
            <YAxis
              key={a.id}
              yAxisId={a.id}
              orientation={a.orientation}
              hide={a.hide}
              domain={a.domain}
              allowDataOverflow={a.allowDataOverflow}
              tickFormatter={a.tickFormatter}
              width={a.width}
              tickLine={false}
              axisLine={false}
            />
          ))}
          <ChartTooltip
            cursor={false}
            content={<SortedTooltip rank={rank} labelFormatter={tooltipLabelFormatter} />}
          />
          {referenceLines.map((r) => (
            <ReferenceLine
              key={`${r.axis}:${String(r.y)}`}
              yAxisId={r.axis}
              y={r.y}
              stroke={CHART_COLORS.neutral}
              strokeDasharray="4 4"
            />
          ))}
          {series.map((s) =>
            s.kind === "bar" ? (
              <Bar
                key={s.key}
                yAxisId={s.axis}
                dataKey={s.key}
                stackId={s.stackId}
                fill={`var(--color-${s.key})`}
                radius={s.radius}
                hide={hidden[s.key]}
              />
            ) : (
              <Line
                key={s.key}
                yAxisId={s.axis}
                dataKey={s.key}
                type={s.curve ?? "monotone"}
                stroke={`var(--color-${s.key})`}
                strokeWidth={2}
                dot={false}
                hide={hidden[s.key]}
              />
            ),
          )}
        </ComposedChart>
      </ChartContainer>
    </div>
  );
}
