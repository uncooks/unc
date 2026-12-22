import type { LinkedRepoOwner } from "@/server/task-state/spawn-dispatch-contract";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { TaskExecutionPausedBeforeDispatchError } from "@/server/runtime/command-errors";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { hasManagerAuthority, managerAuthorityRole } from "@/lib/manager-authority";
import { clearedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  parsePromptSnapshotFingerprint,
  promptSnapshotFingerprint,
  type CommandGuardrailPolicy,
} from "@/lib/agent-rules";
import type { CoverageFence } from "@/lib/connection-label";
import type { AppDb } from "@/server/db/client";
import { withReadConnection } from "@/server/db/read-connection";
import type {
  SpawnRepoExpiry,
  AgentConfig,
  AgentPromptSnapshotFingerprint,
} from "@/server/db/json-types";
import { agents, tasks, projects, roles, taskStates } from "@/server/db/schema";
import {
  classifyAgentAudience,
  loadProjectCommandGuardrailPolicy,
  projectCommandGuardrailRowsSql,
  resolveProjectCommandGuardrailPolicy,
} from "@/server/engine/agent-rule-prompts";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";

export interface PreparedAgentLaunch {
  initialPrompt: string;
  sessionId: string | undefined;
  sessionProvisional: boolean;
  sessionResumePolicy: "required" | "provisional";
  fingerprint: AgentPromptSnapshotFingerprint;
  guardrailPolicy: CommandGuardrailPolicy;
  spawnIncarnationId: string;
  /**
   * Coverage revisions of every credential the spawn carries (its own repo and
   * each linked repo); the dispatch fence re-checks them.
   */
  coverageFences?: readonly CoverageFence[];
  repoExpiries?: SpawnRepoExpiry[];
  gitRepoOwner?: LinkedRepoOwner;
  linkedRepoOwners?: LinkedRepoOwner[];
  requireCurrentLinkedSlug?: boolean;
}

/**
 * Preparation lost only the mutable session snapshot while the exact durable
 * spawn owner stayed installed. No runtime bytes can have been sent yet, so
 * the effect dispatcher can safely re-arm the same logical spawn and prepare
 * it again from the promoted or replacement session.
 */
export class AgentLaunchSessionSnapshotChangedError extends Error {
  constructor() {
    super("Agent session advanced while preparing launch; retry the same spawn");
    this.name = "AgentLaunchSessionSnapshotChangedError";
  }
}

export function isCompatibleAgentLaunchSessionAdvance(
  prepared: Pick<
    PreparedAgentLaunch,
    "initialPrompt" | "sessionId" | "sessionProvisional" | "fingerprint"
  >,
  current: Pick<
    typeof agents.$inferSelect,
    "sessionId" | "sessionProvisional" | "promptSnapshot" | "promptSnapshotFingerprint"
  >,
): boolean {
  if (
    prepared.sessionId === undefined ||
    !prepared.sessionProvisional ||
    current.sessionId === null ||
    (current.sessionId === prepared.sessionId && current.sessionProvisional)
  ) {
    return false;
  }
  if (current.promptSnapshot !== prepared.initialPrompt) return false;
  try {
    return fingerprintsEqual(
      parsePromptSnapshotFingerprint(current.promptSnapshotFingerprint),
      prepared.fingerprint,
    );
  } catch {
    return false;
  }
}

function fingerprintsEqual(
  left: AgentPromptSnapshotFingerprint,
  right: AgentPromptSnapshotFingerprint,
): boolean {
  return (
    left.audience === right.audience &&
    left.agentConfig.type === right.agentConfig.type &&
    left.agentConfig.model === right.agentConfig.model &&
    left.agentConfig.effort === right.agentConfig.effort
  );
}

function assertReusableSnapshot(
  row: Pick<
    typeof agents.$inferSelect,
    "promptSnapshot" | "promptSnapshotFingerprint" | "sessionId"
  >,
  expected: AgentPromptSnapshotFingerprint,
): string {
  if (row.promptSnapshot === null || row.promptSnapshotFingerprint === null) {
    throw new Error("Agent prompt snapshot is incomplete for an existing session");
  }
  const actual = parsePromptSnapshotFingerprint(row.promptSnapshotFingerprint);
  if (!fingerprintsEqual(actual, expected)) {
    throw new Error(
      "Agent prompt snapshot fingerprint does not match the effective launch identity",
    );
  }
  return row.promptSnapshot;
}

/**
 * Resolve and persist the exact prompt for a provider session.
 *
 * Fresh launches always rematerialize. Existing sessions reuse their immutable
 * snapshot. Pre-snapshot legacy sessions may adopt exactly once through a CAS;
 * every partial or identity-mismatched state fails closed.
 */
export async function prepareAgentLaunch(
  db: AppDb,
  opts: {
    agentId: number;
    checkHost?: (host: {
      taskId: string;
      kind: typeof tasks.$inferSelect.kind;
      workflowId: string | null;
    }) => void;
    /**
     * The execution generation the caller CLAIMED before dispatching this
     * spawn. Every durable write below CASes on it as well as on session
     * identity.
     *
     * Session identity alone is not sufficient: a fresh execution reset
     * commits generation N+1 with `sessionId = null`, which is exactly the
     * state a stale generation-N preparation also matches. Without this fence
     * the stale caller would overwrite the replacement's prompt snapshot and
     * `turnIncarnationId`, and the generation verifier — which only rejects the
     * stale caller's own spawn — would not restore them. The replacement's live
     * process would then have every signal rejected on incarnation mismatch and
     * the agent would be stuck. Failing closed here is safe: the caller's catch
     * compensates against the generation it owns.
     */
    executionGeneration: number;
    agentConfig: AgentConfig;
    renderPrompt: () => Promise<string>;
    /** Already materialized before entry; permits DB-only launch preparation. */
    preparedPrompt?: string;
    /** Durable incarnation already armed by a task-state runtime effect. */
    spawnIncarnationId?: string;
    expectedRuntimeId?: string;
    expectedSpawnIncarnationId?: string;
    authority?: SessionAuthority;
    /** Runs in the incarnation write's transaction, fenced by `authority` when given. */
    beforeIncarnationWrite?: (writer: AppDbOrTx, spawnIncarnationId: string) => Promise<void>;
  },
): Promise<PreparedAgentLaunch> {
  const fencedWrite = async <T>(write: (writer: AppDbOrTx) => Promise<T>): Promise<T> => {
    const lockedWrite = async (writer: AppDbOrTx): Promise<T> => {
      await writer
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .for(TASK_ROW_LOCK);
      await writer
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, row.taskId))
        .for("update");
      await writer
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, opts.agentId))
        .for("update");
      // Pause holds every affected exact agent, including validators on other tasks.
      if (await readTaskExecutionPaused(writer, { taskId: row.taskId, agentId: opts.agentId }))
        throw new TaskExecutionPausedBeforeDispatchError();
      return write(writer);
    };
    if (!opts.authority) return db.transaction(lockedWrite);
    const result = await opts.authority.runFenced(db, lockedWrite);
    if (result === undefined) throw new SessionSupersededError();
    return result;
  };
  const ownsGeneration = and(
    eq(agents.id, opts.agentId),
    eq(agents.executionGeneration, opts.executionGeneration),
  );
  const { row, expected, preparedGuardrailPolicy } = await withReadConnection(
    db,
    async (reader) => {
      const [row] = await reader
        .select({
          taskId: tasks.id,
          projectId: tasks.projectId,
          guardrailRows:
            opts.preparedPrompt === undefined
              ? sql<null>`NULL`
              : projectCommandGuardrailRowsSql(sql`tasks.project_id`),
          managerRoleId: projects.managerRoleId,
          roleId: agents.roleId,
          wireName: agents.wireName,
          source: agents.source,
          isValidator: roles.isValidator,
          taskKind: tasks.kind,
          workflowId: tasks.workflowId,
          sessionId: agents.sessionId,
          sessionProvisional: agents.sessionProvisional,
          promptSnapshot: agents.promptSnapshot,
          promptSnapshotFingerprint: agents.promptSnapshotFingerprint,
          runtimeId: agents.runtimeId,
          turnIncarnationId: agents.turnIncarnationId,
          pid: agents.pid,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(roles, eq(roles.id, agents.roleId))
        .where(ownsGeneration)
        .limit(1);
      if (!row) {
        throw new Error(
          "Cannot prepare launch: agent is missing or its execution generation has advanced",
        );
      }
      opts.checkHost?.({ taskId: row.taskId, kind: row.taskKind, workflowId: row.workflowId });
      const expected = promptSnapshotFingerprint(
        classifyAgentAudience({
          isManager: hasManagerAuthority({
            ...row,
            role: managerAuthorityRole(row),
          }),
          isCoordinator: row.wireName === "coordinator",
          isValidator: row.isValidator,
          taskKind: row.taskKind,
        }),
        opts.agentConfig,
      );
      if (
        (opts.expectedRuntimeId !== undefined && row.runtimeId !== opts.expectedRuntimeId) ||
        (opts.expectedSpawnIncarnationId !== undefined &&
          row.turnIncarnationId !== opts.expectedSpawnIncarnationId) ||
        (opts.expectedSpawnIncarnationId !== undefined && row.pid !== null)
      ) {
        throw new Error("Cannot prepare launch: exact runtime spawn owner changed");
      }

      const preparedGuardrailPolicy =
        row.guardrailRows === null
          ? undefined
          : resolveProjectCommandGuardrailPolicy(row.guardrailRows, expected);
      return { row, expected, preparedGuardrailPolicy };
    },
  );

  const finalize = async (
    initialPrompt: string,
    sessionId: string | undefined,
    sessionProvisional: boolean,
    persistFreshPrompt = false,
  ): Promise<PreparedAgentLaunch> => {
    const guardrailPolicy =
      preparedGuardrailPolicy ??
      (await withReadConnection(db, (reader) =>
        loadProjectCommandGuardrailPolicy(reader, {
          projectId: row.projectId,
          fingerprint: expected,
        }),
      ));
    const spawnIncarnationId = opts.spawnIncarnationId ?? crypto.randomUUID();
    const updated = await fencedWrite(async (writer) => {
      await opts.beforeIncarnationWrite?.(writer, spawnIncarnationId);
      return writer
        .update(agents)
        .set({
          ...(persistFreshPrompt
            ? { promptSnapshot: initialPrompt, promptSnapshotFingerprint: expected }
            : {}),
          ...clearedSpawnReservationValues,
          turnIncarnationId: spawnIncarnationId,
          ...clearResourceUsageOnProcessChange({ turnIncarnationId: spawnIncarnationId }),
          turnEpoch: 0,
        })
        .where(
          and(
            ownsGeneration,
            sessionId === undefined ? isNull(agents.sessionId) : eq(agents.sessionId, sessionId),
            eq(agents.sessionProvisional, sessionProvisional),
            ...(opts.expectedRuntimeId === undefined
              ? []
              : [eq(agents.runtimeId, opts.expectedRuntimeId)]),
            ...(opts.expectedSpawnIncarnationId === undefined
              ? []
              : [
                  eq(agents.turnIncarnationId, opts.expectedSpawnIncarnationId),
                  isNull(agents.pid),
                ]),
          ),
        )
        .returning();
    });
    if (!updated[0]) {
      // A provisional session may become resumable, or may be replaced by the
      // guarded missing-rollout fallback, after the read above. Those are the
      // only session changes that can retry this exact durable child. Prove
      // every other owner and prompt field before giving the dispatcher the
      // typed no-send result. Generation/incarnation/runtime loss and prompt
      // drift keep the deterministic failure path below.
      if (
        opts.expectedRuntimeId !== undefined &&
        opts.expectedSpawnIncarnationId !== undefined &&
        sessionId !== undefined &&
        sessionProvisional
      ) {
        const [current] = await db
          .select({
            sessionId: agents.sessionId,
            sessionProvisional: agents.sessionProvisional,
            promptSnapshot: agents.promptSnapshot,
            promptSnapshotFingerprint: agents.promptSnapshotFingerprint,
            runtimeId: agents.runtimeId,
            turnIncarnationId: agents.turnIncarnationId,
            pid: agents.pid,
          })
          .from(agents)
          .where(ownsGeneration)
          .limit(1);
        if (
          current?.runtimeId === opts.expectedRuntimeId &&
          current.turnIncarnationId === opts.expectedSpawnIncarnationId &&
          current.pid === null &&
          isCompatibleAgentLaunchSessionAdvance(
            {
              initialPrompt,
              sessionId,
              sessionProvisional,
              fingerprint: expected,
            },
            current,
          )
        ) {
          throw new AgentLaunchSessionSnapshotChangedError();
        }
      }
      throw new Error(
        "Agent disappeared or its execution generation advanced while preparing launch incarnation",
      );
    }
    return {
      initialPrompt,
      sessionId,
      sessionProvisional,
      sessionResumePolicy: sessionProvisional ? "provisional" : "required",
      fingerprint: expected,
      guardrailPolicy,
      spawnIncarnationId,
    };
  };

  const hasSnapshot = row.promptSnapshot !== null;
  const hasFingerprint = row.promptSnapshotFingerprint !== null;
  if (hasSnapshot !== hasFingerprint) {
    throw new Error("Agent prompt snapshot is incomplete");
  }

  if (row.sessionId === null) {
    const initialPrompt = opts.preparedPrompt ?? (await opts.renderPrompt());
    // With no intervening owner hook, snapshot and incarnation are one fenced write.
    if (!opts.beforeIncarnationWrite) return finalize(initialPrompt, undefined, false, true);
    const updated = await fencedWrite((writer) =>
      writer
        .update(agents)
        .set({
          promptSnapshot: initialPrompt,
          promptSnapshotFingerprint: expected,
        })
        .where(and(ownsGeneration, isNull(agents.sessionId), eq(agents.sessionProvisional, false)))
        .returning(),
    );
    if (!updated[0]) {
      throw new Error(
        "Agent session or execution generation changed while preparing a fresh prompt snapshot",
      );
    }
    return finalize(initialPrompt, undefined, false);
  }

  if (hasSnapshot) {
    return finalize(assertReusableSnapshot(row, expected), row.sessionId, row.sessionProvisional);
  }

  const initialPrompt = opts.preparedPrompt ?? (await opts.renderPrompt());
  const sessionId = row.sessionId;
  const adopted = await fencedWrite((writer) =>
    writer
      .update(agents)
      .set({
        promptSnapshot: initialPrompt,
        promptSnapshotFingerprint: expected,
      })
      .where(
        and(
          ownsGeneration,
          eq(agents.sessionId, sessionId),
          eq(agents.sessionProvisional, row.sessionProvisional),
          isNull(agents.promptSnapshot),
          isNull(agents.promptSnapshotFingerprint),
        ),
      )
      .returning(),
  );
  if (adopted[0]) {
    return finalize(initialPrompt, sessionId, row.sessionProvisional);
  }

  const racedRows = await db
    .select({
      sessionId: agents.sessionId,
      sessionProvisional: agents.sessionProvisional,
      promptSnapshot: agents.promptSnapshot,
      promptSnapshotFingerprint: agents.promptSnapshotFingerprint,
    })
    .from(agents)
    .where(ownsGeneration)
    .limit(1);
  const raced = racedRows[0];
  if (raced?.sessionId !== sessionId || raced.sessionProvisional !== row.sessionProvisional) {
    throw new Error(
      "Agent session or execution generation changed while adopting a legacy prompt snapshot",
    );
  }
  return finalize(
    assertReusableSnapshot(raced, expected),
    raced.sessionId,
    raced.sessionProvisional,
  );
}
