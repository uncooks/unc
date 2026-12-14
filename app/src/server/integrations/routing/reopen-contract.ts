import type { ReopenParticipant } from "@/server/engine/reopen-participants";
import type { Tx } from "@/server/task-state/tx";
import type { agents } from "@/server/db/schema";
import type { EmittedSystemInputs } from "@/server/engine/pending-input-insert";

export interface AuthenticatedIntegrationDelivery {
  deliveryId: string;
  claimToken: string;
  basis:
    | { kind: "claim"; taskSubscriptionId: string; generation: number }
    | { kind: "resolver"; revisionId: string; ownerTaskId: string }
    | { kind: "rearmed_input" };
}
export interface IntegrationReopenOptions {
  authenticatedHandoffReturn?: import("@/server/engine/handoff-return-contract").AuthenticatedHandoffReturn;
  authenticatedIntegrationDelivery?: AuthenticatedIntegrationDelivery;
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  reviewPrelock?: (tx: Tx) => Promise<void>;
  reopenParticipants?: readonly ReopenParticipant[];
  integrationSettlement?: (
    tx: Tx,
    owner: {
      agent: typeof agents.$inferSelect;
      executionGeneration: number;
      branchName: string;
      emitted: EmittedSystemInputs;
      reopening: boolean;
      reopenedEventId?: string;
    },
  ) => Promise<void>;
}
