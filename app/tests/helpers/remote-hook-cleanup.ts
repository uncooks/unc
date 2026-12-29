import type { RemoteHookDispatchFence } from "@/server/git/remote-hook-contracts";

export type RemoteHookCleanupFence = Extract<RemoteHookDispatchFence, { kind: "cleanup" }>;
