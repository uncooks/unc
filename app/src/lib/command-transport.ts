import { getUntypedClient, type TRPCClient } from "@trpc/client";
import { z } from "zod";
import type { AppRouter } from "@/server/trpc/router";
import type { CommandRow } from "@/lib/command-contract";
import { commandFailure, type CommandTransport } from "@/lib/command-outbox";
import { isClientCacheGeneration } from "@/lib/client-cache/generation";

import {
  browserCommandKinds,
  browserCommandKindSchema,
  type BrowserCommandKind,
} from "@/lib/browser-command";
export type { BrowserCommandKind };

const outcomeSchema = z.object({
  commandId: z.string(),
  kind: browserCommandKindSchema,
  replayed: z.boolean(),
  committedVersion: z.number().nullable(),
  eventId: z.string().optional(),
  attemptId: z.string().optional(),
  state: z.enum(["accepted", "accepted_pending", "refused"]).optional(),
  refusal: z.string().optional(),
  settleBy: z.enum(["event", "slice"]).optional(),
});
const responseSchema = z.object({
  commandOutcome: outcomeSchema,
  warnings: z.array(z.string()).optional(),
});
const kinds = new Set<string>(browserCommandKinds);

export function createCommandTransport(
  client: TRPCClient<AppRouter>,
  notifyWarning?: (message: string) => void,
): CommandTransport {
  const rpc = getUntypedClient(client);
  function assertSession(row: CommandRow) {
    if (!isClientCacheGeneration(row.authGeneration)) throw new Error("Command session ended");
  }
  async function lookup(row: CommandRow, signal?: AbortSignal) {
    assertSession(row);
    const { taskId, projectId } = row;
    if (!taskId || !projectId) return null;
    const result = await client.task.commandOutcomes.query(
      {
        projectId,
        taskId,
        commands: [
          {
            kind: browserCommandKindSchema.parse(row.kind),
            commandId: row.commandId,
            requestHash: row.requestHash,
          },
        ],
      },
      { signal },
    );
    assertSession(row);
    return result.outcomes[0] ?? null;
  }
  return {
    /** The outbox looks up retained outcomes before it resends, so preparation runs only after an absent outcome. */
    async send(row, signal) {
      assertSession(row);
      if (!kinds.has(row.kind)) throw new Error("Unsupported browser command");
      if (row.preparation && row.kind === "sendCoordinatorInput") {
        await rpc.mutation("task.spawnCoordinator", row.preparation, { signal });
        assertSession(row);
      }
      const result = await rpc.mutation(`task.${row.kind}`, row.payload, { signal });
      assertSession(row);
      const response = responseSchema.parse(result);
      for (const warning of response.warnings ?? []) notifyWarning?.(warning);
      return response.commandOutcome;
    },
    lookup,
    failure: commandFailure,
  };
}
