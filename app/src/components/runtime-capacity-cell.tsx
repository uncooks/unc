"use client";

import { effectiveRuntimeMaxAgents } from "@/lib/runtime-limits";
import { formatDistance } from "date-fns";
import { useNow } from "@/hooks/use-now";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "Unavailable";
  return `${(bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 1 })} GiB`;
}

/** Running agents and the owner limit, accompanied by live host resources. */
export function RuntimeCapacityCell({
  runningAgentCount,
  maxAgents,
  cpuCores,
  totalRamBytes,
  memUsedBytes,
  memAvailableBytes,
  diskUsedBytes,
  diskAvailableBytes,
  resourcesSampledAt,
  redactionNeedleCount,
  redactionNeedleBytes,
  redactionFull,
}: {
  runningAgentCount: number;
  maxAgents: number | null;
  cpuCores: number | null;
  totalRamBytes: number | null;
  memUsedBytes?: number | null;
  memAvailableBytes?: number | null;
  diskUsedBytes?: number | null;
  diskAvailableBytes?: number | null;
  resourcesSampledAt?: Date | null;
  redactionNeedleCount?: number | null;
  redactionNeedleBytes?: number | null;
  redactionFull?: boolean | null;
}) {
  const now = useNow(30_000);
  const fresh = resourcesSampledAt != null && now.getTime() - resourcesSampledAt.getTime() < 90_000;
  const low = (used: number | null | undefined, available: number | null | undefined) =>
    fresh &&
    used != null &&
    available != null &&
    used + available > 0 &&
    available / (used + available) < 0.1;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1">
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="cursor-default tabular-nums">
              {runningAgentCount} / {effectiveRuntimeMaxAgents(maxAgents)}
            </span>
          }
        />
        <TooltipContent className="max-w-xs flex-col items-start gap-0">
          <div className="font-medium">Running agents / limit</div>
          <div className="mt-0.5 opacity-80">
            {cpuCores != null && totalRamBytes != null
              ? `${String(cpuCores)} cores · ${formatBytes(totalRamBytes)} RAM`
              : "Host resources not reported yet"}
          </div>
          <div className="mt-1">
            Memory: {formatBytes(memUsedBytes)} used / {formatBytes(memAvailableBytes)} available
          </div>
          <div>
            Disk: {formatBytes(diskUsedBytes)} used / {formatBytes(diskAvailableBytes)} available
          </div>
          {redactionNeedleCount !== undefined ? (
            <div>
              Redaction: {redactionNeedleCount?.toLocaleString() ?? "Unavailable"} values /{" "}
              {redactionNeedleBytes?.toLocaleString() ?? "Unavailable"} bytes
              {redactionFull ? " (full)" : ""}
            </div>
          ) : null}
          <div className="mt-1 opacity-80">
            {resourcesSampledAt
              ? `Sampled ${formatDistance(resourcesSampledAt, now, { addSuffix: true })}`
              : "Resources not reported yet"}
          </div>
        </TooltipContent>
      </Tooltip>
      {low(memUsedBytes, memAvailableBytes) && (
        <span className="chip attention text-xs">Low memory</span>
      )}
      {low(diskUsedBytes, diskAvailableBytes) && (
        <span className="chip attention text-xs">Low disk</span>
      )}
    </span>
  );
}
