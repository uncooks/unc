import { z } from "zod";
import type { CodeTargetLaunch } from "@/server/db/json-types";
import type {
  durableLinkedRepoSchema,
  DurableSpawnLaunch,
} from "@/server/task-state/durable-spawn-launch";
import type { WireCommandId } from "@/server/runtime/command-id";
import type { EffectiveFirstStartLaunchSpec } from "@/server/task-state/effective-launch";
import type { GoalStartWitness } from "@/server/task-state/goal-start-witness";

export const runtimeRestartBudgetSchema = z.enum([
  "charge",
  "manual_reset",
  "none",
  "already_charged",
]);

/** Immutable identity of one armed logical SpawnAgent attempt. */
export interface RuntimeSpawnAttempt {
  readonly effectId: string;
  readonly credentialReissueRoot?: string;
  readonly credentialReissueRepo?: string;
  readonly launch?: DurableSpawnLaunch;
  readonly codeTargetLaunch?: CodeTargetLaunch;
  readonly taskId: string;
  readonly agentId: number;
  readonly runtimeId: string;
  readonly executionGeneration: number;
  readonly spawnIncarnationId: string;
  /** Stable wire command id, persisted as the effect payload requestId. */
  readonly commandId: WireCommandId;
  readonly originKey: string;
  readonly originCycle: number;
  /** First-start launch semantics are part of the durable logical request. */
  readonly autoResumeOnQuota?: boolean;
  readonly firstStart?: boolean;
  readonly firstStartLinkedRepos?: readonly z.infer<typeof durableLinkedRepoSchema>[];
  /** A follow-up creates a branch from its task base while retaining the session. */
  readonly freshBranch?: boolean;
  readonly firstStartParentBranch?: string;
  readonly firstStartExpectedParentSha?: string;
  readonly goalStartWitness?: GoalStartWitness;
  /** Exact launch capability/configuration committed by canonical first start. */
  readonly effectiveLaunch?: EffectiveFirstStartLaunchSpec;
  /** Persisted compatibility identity; decoded and compared, never admission authority. */
  readonly schedulerClaimId?: string | null;
  readonly schedulerClaim?: {
    readonly id: string;
    readonly projectId: string;
    readonly queueId: string;
    readonly runtimeId: string;
    readonly kind: "start";
    readonly cycle: number;
    readonly planId: null;
    readonly slotKey: string;
  } | null;
  /** Applied atomically at the socket send boundary. */
  readonly restartBudget: z.infer<typeof runtimeRestartBudgetSchema>;
  /** Database-only request whose delivery responsibility this child carries. */
  readonly recoveryRequestId?: string;
  /** Sent as the spawn's first input; its transcript row already exists. */
  readonly continueInput?: { readonly text: string; readonly triggeringEventId: string };
}

/** The reservation ACK arrived, but durable spawn evidence has not settled yet. */
export class RuntimeSpawnPostAckError extends Error {
  readonly cause: Error;

  constructor(cause: Error) {
    super(cause.message);
    this.name = "RuntimeSpawnPostAckError";
    this.cause = cause;
  }
}
