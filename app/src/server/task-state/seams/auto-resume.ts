/** ActiveAgents current-truth facts passed into composite reconnect recovery. */
import type { SessionAuthority } from "@/server/runtime/session-authority";
export interface RuntimeSnapshotIdentity {
  executionGeneration: number;
  spawnIncarnationId: string | null;
}

export type RuntimeSnapshotAgentFact =
  | { present: true; identity: RuntimeSnapshotIdentity }
  | { present: false };

export interface ResumeInterruptedAgentsInput {
  runtimeId: string;
  excludeAgentIds?: ReadonlySet<number>;
  excludedTaskIds?: ReadonlySet<string>;
  authority?: SessionAuthority;
  /**
   * Current-truth identity captured by the authoritative ActiveAgents snapshot.
   * An absent entry deliberately carries no tuple; after reconciliation has
   * parked the owner, the stored launch identity is compared with itself.
   */
  snapshotAgents?: ReadonlyMap<number, RuntimeSnapshotAgentFact>;
}
