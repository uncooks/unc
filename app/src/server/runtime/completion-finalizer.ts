import type { AppDb } from "@/server/db/client";
import type { RuntimeSignal } from "./protocol";
import type { SessionAuthority } from "./session-authority";
import { completeDevServerRequest } from "./dev-server-waiter";
import { completeWireframePresentation } from "./wireframe-waiter";

/** Call only after the exact completed receipt is visible, before signalAck. */
export async function finalizeRuntimeCompletion(
  db: AppDb,
  runtimeId: string,
  signal: RuntimeSignal,
  authority: SessionAuthority,
): Promise<void> {
  if (signal.type === "DevServerStarted" || signal.type === "DevServerFailed")
    await completeDevServerRequest(db, runtimeId, signal, authority);
  else if (signal.type === "WireframePresented")
    await completeWireframePresentation(db, runtimeId, signal, authority);
}
