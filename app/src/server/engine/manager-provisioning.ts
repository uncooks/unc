import { patHostSql } from "@/lib/manager-task";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Shared provisioning helpers for manager tasks and client-MCP agent rows.
 * These are pure DB operations — no runtime calls.
 */
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { AgentConfig } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { taskCreationPolicy } from "@/lib/task-policy";
import { agents, members, projects, tasks, userApiTokens } from "@/server/db/schema";
import { DuplicateCreateClaim, createTaskWithLifecycle } from "@/server/task-state/create";
import { appendAgentCreatedBaseline } from "@/server/lifecycle/projector";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";

/**
 * Find or create the singleton PAT host for a (userId, projectId) pair.
 * Creates one coherent revision-1 setup task if absent, without a chat agent.
 *
 * @param slug - Used only when a new task must be inserted; ignored if a task
 *               already exists. Defaults to `"manager"`.
 */
export async function ensureManagerTask(
  db: AppDb,
  opts: { userId: string; projectId: string; slug?: string },
): Promise<typeof tasks.$inferSelect> {
  const existingRows = await db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.projectId, opts.projectId), eq(tasks.createdBy, opts.userId), patHostSql(tasks)),
    )
    .limit(1);

  const existing = existingRows[0];
  if (existing) return existing;

  const taskId = crypto.randomUUID();
  const commandId = `pat-host:${opts.projectId}:${opts.userId}`;
  try {
    await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, opts.projectId);
      await lockProjectInsertFence(tx, opts.projectId);
      const projectRows = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, opts.projectId))
        .limit(1);
      const project = projectRows[0];
      if (!project) throw new Error("ensureManagerTask: project not found");
      const taskNumber = await allocateProjectOwnedSerial(tx, opts.projectId, "task");
      await createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: opts.projectId,
          number: taskNumber,
          kind: "manager",
          ...taskCreationPolicy({ product: "other" }),
          slug: opts.slug ?? "manager",
          title: "PAT host",
          content: "PAT host",
          requirePlanApproval: false,
          createdBy: opts.userId,
        }),
        commandId,
        ingress: "browser",
        receipt: { scope: "project", scopeId: opts.projectId },
      });
    });
  } catch (err) {
    // Unique-index race: another call created it concurrently — re-read.
    const isDuplicateClaim =
      err instanceof DuplicateCreateClaim ||
      (err instanceof Error && err.name === "DuplicateCreateClaim");
    const isUniqueViolation =
      err instanceof Error && "code" in err && (err as { code: string }).code === "23505";
    if (!isDuplicateClaim && !isUniqueViolation) throw err;

    const retryRows = await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.projectId, opts.projectId),
          eq(tasks.createdBy, opts.userId),
          patHostSql(tasks),
        ),
      )
      .limit(1);
    if (retryRows[0]) return retryRows[0];
    throw err;
  }

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  if (!task) {
    throw new Error("ensureManagerTask: failed to load created manager task");
  }
  return task;
}

interface PatAgentOptions {
  taskId: string;
  roleId: string;
  agentConfig: AgentConfig;
}

/** Provision an agent identity only; browser credential issuance uses issueClientMcpPat. */
export async function insertClientMcpManagerAgent(db: AppDb, opts: PatAgentOptions) {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, opts.taskId, async (ownerTx) => ({
        value: await insertPatAgent(ownerTx, opts),
        sources: ["agents"],
      })),
    ),
    [opts.taskId],
  );
}

/** A dedicated, non-runnable agent isolates attribution and memory state for this credential. */
async function insertPatAgent(tx: Tx, opts: PatAgentOptions) {
  const identity = await nextPatIdentity(tx, opts.taskId);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Both callers hold the task mutation boundary and publish the agents source.
  const [agent] = await tx
    .insert(agents)
    .values({
      taskId: opts.taskId,
      runtimeId: null,
      roleId: opts.roleId,
      state: "unknown",
      agentConfig: opts.agentConfig,
      worktreePath: "",
      branchName: "",
      instanceIndex: identity.instanceIndex,
      wireName: identity.wireName,
      source: "client_mcp",
    })
    .returning();
  if (!agent) throw new Error("PAT agent insert returned no row");
  await appendAgentCreatedBaseline(tx, {
    taskId: opts.taskId,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    source: "system",
  });
  return agent;
}

/** Issue a PAT and its dedicated agent under the membership witnessed at admission. */
export async function issueClientMcpPat(
  db: AppDb,
  opts: {
    taskId: string;
    roleId: string;
    membershipId: string;
    token: Pick<
      typeof userApiTokens.$inferInsert,
      | "id"
      | "userId"
      | "accountId"
      | "projectId"
      | "label"
      | "tokenPrefix"
      | "tokenLastFour"
      | "tokenHash"
    >;
  },
): Promise<{ createdAt: Date } | null> {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction(async (tx) => {
      // member.remove takes UPDATE on this same row before its revocation sweep.
      // Matching the witness also refuses an intervening remove/rejoin.
      const [membership] = await tx
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.id, opts.membershipId),
            eq(members.userId, opts.token.userId),
            eq(members.organizationId, opts.token.accountId),
          ),
        )
        .for("share");
      if (!membership) return { value: null, installs: [] };

      return boundary.mutateInTransaction(tx, opts.taskId, async (ownerTx) => {
        const agent = await insertPatAgent(ownerTx, {
          taskId: opts.taskId,
          roleId: opts.roleId,
          agentConfig: { type: "claude", model: "none" },
        });
        const [token] = await ownerTx
          .insert(userApiTokens)
          .values({ ...opts.token, agentId: agent.id })
          .returning();
        if (!token) throw new Error("PAT insert returned no row");
        return { value: { createdAt: token.createdAt }, sources: ["agents"] };
      });
    }),
    [opts.taskId],
  );
}

/** Call under the task mutation lock; existing identities remain untouched. */
async function nextPatIdentity(db: AppDbOrTx, taskId: string) {
  const rows = await db
    .select({ wireName: agents.wireName, instanceIndex: agents.instanceIndex })
    .from(agents)
    .where(eq(agents.taskId, taskId));
  const names = new Set(rows.map((row) => row.wireName));
  let instanceIndex = rows.reduce((max, row) => Math.max(max, row.instanceIndex), 0) + 1;
  while (names.has(`pat_${String(instanceIndex)}`)) instanceIndex += 1;
  return { wireName: `pat_${String(instanceIndex)}`, instanceIndex };
}
