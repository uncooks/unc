import { AsyncLocalStorage } from "node:async_hooks";
import type { OrderedProjectionStateSignal } from "./protocol";

export type RuntimeSignalAck = "completed" | "replayed" | "none";
export type ActiveAgentsOutcome =
  | {
      accepted: true;
      epoch: string;
      highWater: number;
      skippedTaskIds: string[];
      skippedAgentIds: number[];
    }
  | { accepted: false; reason: string };
export interface RuntimeSignalOutcome {
  snapshotAdmission?: ActiveAgentsOutcome;
  ack: RuntimeSignalAck;
  ackAt: "commit" | "effects";
  effects?: () => Promise<void>;
}
export interface SignalExecution {
  snapshotAdmission?: ActiveAgentsOutcome;
  ackAt: "commit" | "effects";
  effects: (() => Promise<void>)[];
  deferEffects: boolean;
  capacityRequired: boolean;
  orderedSignal: OrderedProjectionStateSignal | null;
}
export const signalExecution = new AsyncLocalStorage<SignalExecution>();
export class RuntimeCapacityRetryRequired extends Error {
  constructor() {
    super("Retry runtime signal with capacity locked before owners");
  }
}
export function acknowledgeRuntimeSignalAtCommit(): void {
  const execution = signalExecution.getStore();
  if (execution) execution.ackAt = "commit";
}
