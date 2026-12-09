import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import type { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  RUNTIME_PROTOCOL_VERSION,
  worktreeStatusResultSchema,
  type WorktreeStatusResult,
} from "@/server/runtime/protocol";

/**
 * A repository Result submission refuses unless the coordinator's runtime is
 * connected and answers `WorktreeStatus`. Specs about what happens after a
 * submission give the coordinator one of these runtimes. Only the runtimes in
 * this set are reported connected and answered; every other runtime keeps the
 * real connection and command behavior.
 *
 * Module mocks of `@/server/runtime/connection` and `/commands` import this
 * file from their factories, so it must not import either module, directly or
 * through a fixture. A cycle there hangs the spec at load.
 */
export const resultProbeRuntimeIds = new Set<string>();

/**
 * A connected runtime too old to report the assigned ref. The freeze then takes
 * the head from the record (commit artifact, branch journal, commit fact), the
 * path these specs were written against.
 */
export function legacyWorktreeStatus(): WorktreeStatusResult {
  return { gitBacked: true, head: "f".repeat(40), branch: "some/detour", dirty: false };
}

/**
 * Give `agentId` a connected probe runtime and a live incarnation, keeping the
 * runtime and incarnation it already has.
 */
export async function connectResultProbeRuntime(db: AppDb, agentId: number): Promise<string> {
  const [agent] = await db
    .select({ runtimeId: agents.runtimeId, turnIncarnationId: agents.turnIncarnationId })
    .from(agents)
    .where(eq(agents.id, agentId));
  const { createTestRuntime } = await import("./runtime-fixtures");
  const runtimeId =
    agent?.runtimeId ?? (await createTestRuntime(db, { accountId: crypto.randomUUID() })).runtimeId;
  await db
    .update(agents)
    .set({ runtimeId, turnIncarnationId: agent?.turnIncarnationId ?? crypto.randomUUID() })
    .where(eq(agents.id, agentId));
  resultProbeRuntimeIds.add(runtimeId);
  return runtimeId;
}

/** `isRuntimeConnected` for a module mock: probe runtimes are connected. */
export function resultProbeConnected(
  actual: (runtimeId: string) => boolean,
): (runtimeId: string) => boolean {
  return (runtimeId) => resultProbeRuntimeIds.has(runtimeId) || actual(runtimeId);
}

/**
 * `sendRuntimeCommand` for a mock: a probe runtime's `WorktreeStatus` goes to
 * `actual` first, and a missing, rejected or unreadable answer becomes a legacy
 * status. A spec that answers the probe itself keeps its answer. Every other
 * command goes to `actual` unchanged.
 */
export function answerResultProbe(actual: typeof sendRuntimeCommand): typeof sendRuntimeCommand {
  return async (...args) => {
    const [runtimeId, command] = args;
    if (command.type !== "WorktreeStatus" || !resultProbeRuntimeIds.has(runtimeId)) {
      return actual(...args);
    }
    const ack = await actual(...args).catch(() => null);
    if (ack?.accepted && worktreeStatusResultSchema.safeParse(ack.result).success) return ack;
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck" as const,
      commandId: ack?.commandId ?? "result-probe",
      accepted: true,
      result: legacyWorktreeStatus(),
    };
  };
}
