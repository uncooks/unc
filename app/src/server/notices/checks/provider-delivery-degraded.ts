import { and, eq, gte } from "drizzle-orm";
import { integrationProviderHealth } from "@/server/db/schema";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import type { NoticeSource } from "../types";

export const providerDeliveryDegradedSource: NoticeSource = {
  kinds: ["providerDeliveryDegraded"],
  async run(ctx) {
    if (ctx.accountId === null) return [];
    const rows = await ctx.db
      .select()
      .from(integrationProviderHealth)
      .where(
        and(
          eq(integrationProviderHealth.accountId, ctx.accountId),
          gte(integrationProviderHealth.consecutiveFailures, 3),
        ),
      );
    return rows.map((row) => ({
      key: `providerDeliveryDegraded:${row.accountId}:${row.provider}`,
      kind: "providerDeliveryDegraded" as const,
      level: "warning" as const,
      message: `Deliveries to ${getIntegrationProvider(row.provider).label ?? row.provider} are failing.`,
      fingerprint: row.episodeStartedAt?.toISOString() ?? "",
    }));
  },
};
