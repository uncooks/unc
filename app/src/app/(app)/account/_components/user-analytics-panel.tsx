"use client";

import { useMemo, useState } from "react";
import { trpc } from "@/components/providers";
import { SettingsSection } from "@/components/ui/settings";
import {
  pickGranularity,
  RangePicker,
  resolveRange,
  SectionHeader,
  TokenUsageBody,
  type Granularity,
  type RangeMode,
  type TokenSeriesPoint,
} from "@/components/analytics/token-usage";

/**
 * Account → Analytics tab. Shows the signed-in user's token usage aggregated
 * across every task they created, over all their projects — the same "Token
 * usage" section as the project Analytics tab, self-scoped on the server via
 * `tasks.created_by`.
 */
export function UserAnalyticsPanel() {
  const [mode, setMode] = useState<RangeMode>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");

  const range = useMemo(
    () => resolveRange(mode, customFrom, customTo),
    [mode, customFrom, customTo],
  );

  const { data: firstEvent } = trpc.analytics.userFirstEventAt.useQuery();
  const { data: tokens, isLoading: tokensLoading } = trpc.analytics.userTokenUsage.useQuery({
    from: range.from,
    to: range.to,
  });
  const granularity = useMemo<Granularity>(
    () => pickGranularity(mode, range.from, range.to),
    [mode, range.from, range.to],
  );
  const { data: tokenSeries, isLoading: tokenSeriesLoading } =
    trpc.analytics.userTokenUsageSeries.useQuery({
      from: range.from,
      to: range.to,
      bucket: granularity,
    });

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
      description="Token usage across every task you’ve run, over all your projects."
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
        <section className="flex flex-col gap-4">
          <SectionHeader
            title="Token usage"
            hint={tokens?.mode === "date-range" ? "agents created in range" : undefined}
          />
          <TokenUsageBody
            tokens={tokens}
            tokensLoading={tokensLoading}
            points={tokenSeriesPoints}
            seriesLoading={tokenSeriesLoading}
            granularity={granularity}
          />
        </section>
      </div>
    </SettingsSection>
  );
}
