import type { events } from "@/server/db/schema";

export interface WebhookPublications {
  events: (typeof events.$inferSelect)[];
  taskIds: string[];
  terminalResults: {
    input: import("@/server/engine/results/provider-terminal").ProviderTerminalIngressInput;
    result: import("@/server/engine/results/provider-terminal").ProviderTerminalIngressResult;
  }[];
}
export interface WebhookCoreResult {
  publications: WebhookPublications;
  effectIds: string[];
}
export function emptyWebhookCoreResult(): WebhookCoreResult {
  return { publications: { events: [], taskIds: [], terminalResults: [] }, effectIds: [] };
}
