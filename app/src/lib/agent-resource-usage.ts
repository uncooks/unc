import { z } from "zod";

export const agentResourceUsageSchema = z
  .object({
    rssBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    cpuPercent: z.number().nonnegative().nullable(),
  })
  .strict();

export type AgentResourceUsage = z.infer<typeof agentResourceUsageSchema>;

export interface AgentResourceUsageRow {
  hasProcess: boolean;
  resourceUsage?: AgentResourceUsage | null;
}

export function shownResourceUsage(row: AgentResourceUsageRow): AgentResourceUsage | null {
  // An open tab can read an agent slice from a control plane without this field.
  return row.hasProcess ? (row.resourceUsage ?? null) : null;
}

export function sumResourceUsage(
  samples: readonly (AgentResourceUsage | null | undefined)[],
): AgentResourceUsage | null {
  let total: AgentResourceUsage | null = null;
  for (const sample of samples) {
    if (sample == null) continue;
    total ??= { rssBytes: 0, cpuPercent: null };
    total.rssBytes += sample.rssBytes;
    if (sample.cpuPercent !== null) {
      total.cpuPercent = (total.cpuPercent ?? 0) + sample.cpuPercent;
    }
  }
  return total;
}

export function formatCpuPercent(n: number): string {
  return `${String(Math.round(n))}%`;
}
