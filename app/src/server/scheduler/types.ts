import type { SchedulerWakeupLane } from "./wakeups";
import type { AppDb } from "@/server/db/client";
import type { SessionAuthority } from "@/server/runtime/session-authority";
export interface RuntimeStageResult {
  /** Positive bounded progress: an input drain that progressed and left eligible backlog, or completed effects. */
  continuation?: boolean;
  more: boolean;
  nextDueAt: Date | null;
}

/** `selfRearm` marks a pass that asked to run again now through its own work. */
export interface RuntimePassResult extends RuntimeStageResult {
  selfRearm: boolean;
}

export type RuntimeStage = (context: RuntimeStageContext) => Promise<RuntimeStageResult>;

export interface RuntimeStageContext {
  lane?: SchedulerWakeupLane;
  db: AppDb;
  runtimeId: string;
  leaseToken: string;
  authority: SessionAuthority;
  passStartedAt: Date;
  now: Date;
  leaseNow?: () => Date;
  /** An admission transaction of this pass wrote due-now demand for its own runtime. */
  selfRearmed?: boolean;
  /** Connected runtimes read once at pass entry. */
  connectedRuntimeIds?: ReadonlySet<string>;
}

/** Dependency hooks are supplied at the runtime pass boundary for deterministic tests. */
export interface RuntimePassDeps {
  db: AppDb;
  now: () => Date;
  isRuntimeConnected: (runtimeId: string) => Promise<boolean>;
  stages?: readonly RuntimeStage[];
  beforeStage?: (index: number, context: RuntimeStageContext) => Promise<void>;
  afterStage?: (
    index: number,
    result: RuntimeStageResult,
    context: RuntimeStageContext,
  ) => Promise<void>;
  log?: (message: string) => void;
}
