import type { BeforeRuntimeDispatch, RuntimeDispatchFence } from "@/server/runtime/dispatch-policy";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import type { CommandAckMessage, ControlPlaneToRuntimeMessage } from "@/server/runtime/protocol";

export interface RuntimePresence {
  runtimeId: string;
  connectionId: string;
  activeConnectionSeq: number;
  capabilities: string[];
  ready: boolean;
  maintenanceRun?: string;
}
export interface RuntimeRelayRequest {
  runtimeId: string;
  message: ControlPlaneToRuntimeMessage;
  timeoutMs: number;
  requiredCapabilities: readonly string[];
  authority?: SessionAuthority;
  beforeDispatch?: BeforeRuntimeDispatch;
  dispatchFence?: RuntimeDispatchFence;
}
export interface RuntimeReplicaPort {
  changed(): void;
  remote(runtimeId: string): RuntimePresence | undefined;
  remoteIds(): string[];
  /** False while transport is unready or discovery has not refilled since an interruption. */
  presenceComplete(): boolean;
  send(request: RuntimeRelayRequest): Promise<CommandAckMessage>;
}
const globalPort = globalThis as { __runtimeReplicaPort?: RuntimeReplicaPort };
export function runtimeReplicaPort(): RuntimeReplicaPort | undefined {
  return globalPort.__runtimeReplicaPort;
}
export function installRuntimeReplicaPort(port: RuntimeReplicaPort | undefined): void {
  globalPort.__runtimeReplicaPort = port;
}
