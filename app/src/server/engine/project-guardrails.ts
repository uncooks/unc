import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AGENT_AUDIENCES,
  audienceMaskFromNames,
  pollGuardrailSettingsSchema,
} from "@/lib/guardrails";
import type { AppDb } from "@/server/db/client";
import { pollGuardrailEpisodes, projects, tasks } from "@/server/db/schema";
import type { PollGuardrailSettings } from "@/server/db/json-types";
import {
  armPollGuardrailRetention,
  POLL_GUARDRAIL_RETENTION_DAYS,
} from "@/server/engine/poll-guardrails";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export const editablePollGuardrailSettingsSchema = z
  .object({
    mode: z.enum(["off", "nudge", "nudge_then_interrupt"]),
    audiences: z.array(z.enum(AGENT_AUDIENCES)).max(AGENT_AUDIENCES.length),
    windowMs: z.number().int(),
    nudgeThreshold: z.number().int(),
    interruptThreshold: z.number().int(),
    interruptDelayMs: z.number().int(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const parsed = pollGuardrailSettingsSchema.safeParse({
      version: 1,
      revision: 0,
      mode: input.mode,
      audienceMask: audienceMaskFromNames(input.audiences),
      windowMs: input.windowMs,
      nudgeThreshold: input.nudgeThreshold,
      interruptThreshold: input.interruptThreshold,
      interruptDelayMs: input.interruptDelayMs,
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
    }
  });

export type EditablePollGuardrailSettings = z.infer<typeof editablePollGuardrailSettingsSchema>;

export class PollGuardrailRevisionConflictError extends Error {
  override readonly name = "PollGuardrailRevisionConflictError";
}

function editableValuesEqual(
  current: PollGuardrailSettings,
  input: EditablePollGuardrailSettings,
): boolean {
  return (
    current.mode === input.mode &&
    current.audienceMask === audienceMaskFromNames(input.audiences) &&
    current.windowMs === input.windowMs &&
    current.nudgeThreshold === input.nudgeThreshold &&
    current.interruptThreshold === input.interruptThreshold &&
    current.interruptDelayMs === input.interruptDelayMs
  );
}

/**
 * Serialize project-local settings revisions and resolve every active episode
 * against the same commit. Callers provide their existing transaction so a
 * transfer can merge policies and settings atomically.
 */
export async function updateProjectPollGuardrailSettings(
  tx: Tx,
  args: {
    projectId: string;
    input: EditablePollGuardrailSettings;
    expectedRevision?: number;
    conflictError?: () => Error;
    now?: Date;
  },
): Promise<{ settings: PollGuardrailSettings; changed: boolean }> {
  const input = editablePollGuardrailSettingsSchema.parse(args.input);
  const [project] = await tx
    .select({ settings: projects.pollGuardrailSettings })
    .from(projects)
    .where(eq(projects.id, args.projectId))
    .limit(1)
    .for("no key update");
  if (!project) throw new Error("Project not found");

  const current = pollGuardrailSettingsSchema.parse(project.settings);
  if (editableValuesEqual(current, input)) return { settings: current, changed: false };
  if (args.expectedRevision !== undefined && current.revision !== args.expectedRevision) {
    throw (
      args.conflictError?.() ?? new PollGuardrailRevisionConflictError("Polling settings changed")
    );
  }
  if (current.revision === 2_147_483_647) {
    throw new Error("Poll guardrail settings revision is exhausted");
  }

  const settings = pollGuardrailSettingsSchema.parse({
    version: 1,
    revision: current.revision + 1,
    mode: input.mode,
    audienceMask: audienceMaskFromNames(input.audiences),
    windowMs: input.windowMs,
    nudgeThreshold: input.nudgeThreshold,
    interruptThreshold: input.interruptThreshold,
    interruptDelayMs: input.interruptDelayMs,
  });
  const now = args.now ?? new Date();
  const completedAt = now.toISOString();

  await tx
    .update(projects)
    .set({ pollGuardrailSettings: settings })
    .where(eq(projects.id, args.projectId));
  const ended = await tx
    .update(pollGuardrailEpisodes)
    .set({
      endedAt: now,
      retentionDueAt: mergeDueDemandForColumn(
        pollGuardrailEpisodes.retentionDueAt,
        sql`${new Date(now.getTime() + POLL_GUARDRAIL_RETENTION_DAYS * 86_400_000)}::timestamptz`,
      ),
      endReason: "settings_changed",
      interruptDueAt: null,
      actions: sql`CASE
        WHEN ${pollGuardrailEpisodes.actions} -> 'interrupt' IS NOT NULL
          AND ${pollGuardrailEpisodes.actions} #>> '{interrupt,status}' IN ('pending','claimed')
        THEN jsonb_set(
          ${pollGuardrailEpisodes.actions},
          '{interrupt}',
          (${pollGuardrailEpisodes.actions} -> 'interrupt') || jsonb_build_object(
            'status', 'skipped',
            'completedAt', ${completedAt}::text,
            'outcome', 'settings_changed'
          ),
          true
        )
        ELSE ${pollGuardrailEpisodes.actions}
      END`,
    })
    .where(
      and(
        isNull(pollGuardrailEpisodes.endedAt),
        sql`COALESCE(${pollGuardrailEpisodes.actions} #>> '{interrupt,status}', '') <> 'dispatching'`,
        sql`EXISTS (
          SELECT 1 FROM ${tasks}
          WHERE ${tasks.id} = ${pollGuardrailEpisodes.taskId}
            AND ${tasks.projectId} = ${args.projectId}
        )`,
      ),
    )
    .returning({ agentId: pollGuardrailEpisodes.agentId });
  for (const agentId of new Set(ended.map((row) => row.agentId)))
    await armPollGuardrailRetention(tx, agentId, now);

  return { settings, changed: true };
}

/**
 * Command denials every new project starts with. An agent that shells out to
 * `sleep` or `tail -f` holds its turn open against a command that will not
 * return on its own, and every idle second of it is billed context. The nudge
 * loop can only correct the agent after the command finally exits, so these are
 * denied up front instead. All audiences, since no agent has a reason to wait.
 */
export const SEED_COMMAND_DENIALS: readonly {
  name: string;
  reason: string;
  commandPrefix: readonly string[];
}[] = Object.freeze([
  {
    name: "no sleep",
    reason: "Don't wait on a timer. End your turn — you are woken when there is something to do.",
    commandPrefix: ["sleep"],
  },
  {
    name: "no wait",
    reason: "Don't block on a background job. Run the work in the foreground, or end your turn.",
    commandPrefix: ["wait"],
  },
  {
    name: "no until",
    reason: "Don't spin in a shell loop. Check once, and end your turn if the answer is not ready.",
    commandPrefix: ["until"],
  },
  {
    name: "no tail",
    reason: "Follow mode never returns. Read the log with `tail -n` instead.",
    commandPrefix: ["tail", "-f"],
  },
  {
    name: "no watch",
    reason: "Don't re-run a command forever. Run it once, and end your turn.",
    commandPrefix: ["watch"],
  },
  {
    name: "no inotify",
    reason: "Monitor mode never returns. Check the file once instead.",
    commandPrefix: ["inotifywait", "-m"],
  },
]);
