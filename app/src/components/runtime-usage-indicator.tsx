"use client";

import type {
  RuntimeUsageByAdapter,
  RuntimeUsageSnapshot,
  UsageWindow,
} from "@/server/db/json-types";

interface WindowEntry {
  label: string;
  w: UsageWindow;
}

const USAGE_ADAPTERS = ["claude", "codex"] as const;
type UsageAdapter = (typeof USAGE_ADAPTERS)[number];

const ADAPTER_WINDOWS: Record<
  UsageAdapter,
  readonly [label: string, key: "fiveHour" | "sevenDay" | "sevenDaySonnet"][]
> = {
  claude: [
    ["Claude session", "fiveHour"],
    ["Claude week", "sevenDay"],
    ["Claude Sonnet", "sevenDaySonnet"],
  ],
  codex: [
    ["Codex session", "fiveHour"],
    ["Codex week", "sevenDay"],
  ],
};

/** The rows one adapter's snapshot contributes. */
function adapterWindows(adapter: UsageAdapter, snapshot: RuntimeUsageSnapshot): WindowEntry[] {
  return ADAPTER_WINDOWS[adapter].flatMap(([label, key]) => {
    const w = snapshot[key];
    return w ? [{ label, w }] : [];
  });
}

/**
 * Build the per-window rows from a `runtimes.lastUsage` snapshot.
 */
function buildWindowsFromSnapshot(
  snapshot: RuntimeUsageByAdapter | null | undefined,
): WindowEntry[] {
  return USAGE_ADAPTERS.flatMap((adapter) => {
    const adapterSnapshot = snapshot?.[adapter];
    return adapterSnapshot ? adapterWindows(adapter, adapterSnapshot) : [];
  });
}

/**
 * When the shown rows were last measured: the latest `capturedAt` among the
 * adapters that contributed a row. An adapter whose snapshot carries no window
 * shows nothing, so its timestamp would date rows that are not there. `null`
 * when no adapter contributed or no timestamp parses.
 */
export function latestUsageCapturedAt(
  snapshot: RuntimeUsageByAdapter | null | undefined,
): Date | null {
  let latest: number | null = null;
  for (const adapter of USAGE_ADAPTERS) {
    const adapterSnapshot = snapshot?.[adapter];
    if (!adapterSnapshot || adapterWindows(adapter, adapterSnapshot).length === 0) continue;
    const at = Date.parse(adapterSnapshot.capturedAt);
    if (!Number.isNaN(at) && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : new Date(latest);
}

/**
 * Reusable rows-renderer for adapter usage windows. The caller supplies the
 * `runtimes.lastUsage` snapshot — typically from a procedure that already
 * trust-resolved the runtime by id (e.g. `task.sidebarContext`), so the
 * tooltip works regardless of the session's active org.
 */
export function RuntimeUsageWindows({
  snapshot,
}: {
  snapshot: RuntimeUsageByAdapter | null | undefined;
}) {
  const windows = buildWindowsFromSnapshot(snapshot);
  if (windows.length === 0) {
    return <div className="text-[0.7rem] opacity-70">No usage data yet</div>;
  }
  const checkedAt = latestUsageCapturedAt(snapshot);
  return (
    <div className="font-mono text-[0.7rem] tabular-nums leading-tight">
      <div className="grid grid-cols-[auto_auto_1fr] items-baseline gap-x-3 gap-y-0.5">
        {windows.map(({ label, w }) => (
          <UsageRow key={label} label={label} w={w} />
        ))}
      </div>
      {checkedAt && (
        <div className="mt-1 opacity-50" data-testid="runtime-usage-checked-at">
          Checked {formatUsageInstant(checkedAt)}
        </div>
      )}
    </div>
  );
}

function UsageRow({ label, w }: { label: string; w: UsageWindow }) {
  return (
    <>
      <span className="opacity-70">{label}</span>
      <span className="text-right font-medium">{String(w.utilizationPct)}%</span>
      <span className="text-right opacity-70">{formatReset(w.resetsAt)}</span>
    </>
  );
}

function formatReset(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return "—";
  if (ms < 24 * 60 * 60 * 1000) {
    const totalMin = Math.round(ms / 60_000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0) return `in ${String(m)}m`;
    return `in ${String(h)}h ${String(m)}m`;
  }
  return formatUsageInstant(d);
}

/** A usage instant as "Nov 19, 06:00": far reset times and the last check. */
function formatUsageInstant(d: Date): string {
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
