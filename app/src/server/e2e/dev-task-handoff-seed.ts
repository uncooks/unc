import { startRoutedTask } from "@/server/engine/routed-task-start";

import { flushFrozenResultInvalidationPostcommit } from "@/server/engine/results/invalidation";

import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";

import { initialHandoffTargetLabel } from "@/server/engine/handoff-reference-history";

import { createHash } from "node:crypto";

import { and, eq, like } from "drizzle-orm";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";

import { withTaskExecutionPolicy, taskCreationPolicy } from "@/lib/task-policy";

import type { AppDb } from "@/server/db/client";

import type { Tx } from "@/server/task-state/tx";

import { isUniqueViolation } from "@/server/db/errors";

import { accounts, events, projects, runtimes, taskHandoffs, tasks } from "@/server/db/schema";
import { codeDeliverableNotReady, projectRepoSelection, hasRepo } from "@/server/engine/repo";

import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";

import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";

import { publishInsertedTaskEventToUi } from "@/server/engine/events";

import { lockWorkflowForKind } from "@/server/engine/workflow-kind";

import type { ResolvedMcpSession } from "@/server/mcp/session";

import {
  assessRuntimeDispatchability,
  lockRuntimeForRouting,
} from "@/server/engine/runtime-dispatchability";

import { resolveTaskRoleConfigs } from "@/server/engine/initiator-runtime";

import { resolveTaskRuntimeCandidates } from "@/server/engine/runtime-pinning";

import {
  DuplicateCreateClaim,
  createTaskWithLifecycle,
  setCreatedTaskRouting,
} from "@/server/task-state/create";

import {
  authorizeHandoffUse,
  authorizeRecordedHandoff,
  HandoffRefusal,
} from "@/server/engine/handoff-authority";

export interface DevTaskHandoffSeedInput {
  target_project_id: string;
  workflow_id: string;
  idempotency_key: string;
  title: string;
  brief: string;
}
export interface DevTaskHandoffSeedResult {
  taskId: string;
  projectId: string;
  projectSlug: string;
  number: number;
  created: boolean;
  started: boolean;
  runtime: string | null;
}
function reservationId(sourceTaskId: string, key: string): string {
  return `devtask_${createHash("sha256").update(`${sourceTaskId}\0${key}`).digest("hex")}`;
}
async function withHandoffAuthority<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof HandoffRefusal)
      throw new Error(error.code === "target_deleted" ? "target deleted" : error.code, {
        cause: error,
      });
    throw error;
  }
}

async function creationResult(
  tx: Tx,
  handoff: typeof taskHandoffs.$inferSelect,
  created: boolean,
): Promise<DevTaskHandoffSeedResult> {
  const [project] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.id, handoff.targetProjectIdentity),
        eq(projects.accountId, handoff.accountId),
      ),
    );
  if (!project) throw new HandoffRefusal("target_deleted");
  const [task] = await tx
    .select({ runtime: runtimes.name })
    .from(tasks)
    .leftJoin(runtimes, eq(runtimes.id, tasks.runtimeId))
    .where(eq(tasks.id, handoff.targetTaskIdentity))
    .limit(1);
  const [start] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, handoff.targetTaskIdentity),
        like(events.dedupeKey, "task-first-start:%"),
      ),
    )
    .limit(1);
  return {
    taskId: handoff.targetTaskIdentity,
    projectId: handoff.targetProjectIdentity,
    projectSlug: project.slug,
    number: handoff.targetNumber,
    started: start !== undefined,
    runtime: task?.runtime ?? null,
    created,
  };
}
async function loadReservation(tx: Tx, session: ResolvedMcpSession, id: string) {
  const [row] = await tx
    .select()
    .from(taskHandoffs)
    .where(
      and(
        eq(taskHandoffs.id, id),
        eq(taskHandoffs.accountId, session.accountId),
        eq(taskHandoffs.sourceTaskIdentity, session.taskId),
      ),
    )
    .limit(1);
  if (!row) return null;
  await authorizeRecordedHandoff(tx, row);
  return row;
}

async function finishCreationFanout(
  db: AppDb,
  sourceTaskId: string,
  reservation: string,
): Promise<void> {
  const [sourceEvent] = await db
    .select()
    .from(events)
    .where(
      and(eq(events.taskId, sourceTaskId), eq(events.dedupeKey, `${reservation}:source-event`)),
    )
    .limit(1);
  // The shared creation tail carries the source artifact slice.
  if (sourceEvent) await publishInsertedTaskEventToUi(db, sourceEvent);
}

/**
 * Seeds a development handoff record (target task, routing, `task_handoffs` row,
 * source artifact and `:source-event`) for tests and e2e fixtures that exercise
 * existing handoff returns, notices, cards and journal redaction. Replays of the
 * same `idempotency_key` return the recorded handoff.
 */
export async function seedDevTaskHandoff(
  db: AppDb,
  session: ResolvedMcpSession,
  input: DevTaskHandoffSeedInput,
  options: { dispatch?: boolean } = {},
): Promise<DevTaskHandoffSeedResult> {
  const rid = reservationId(session.taskId, input.idempotency_key);
  const postcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
    [];
  let result: DevTaskHandoffSeedResult | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      result = await withHandoffAuthority(() =>
        db.transaction(async (tx) => {
          await lockNormalWorkAccounts(tx, { accountIds: [session.accountId] });
          // Replay identity is independent of mutable request fields; authority is always current.
          const existing = await loadReservation(tx, session, rid);
          if (existing) return creationResult(tx, existing, false);
          const authority = await authorizeHandoffUse(tx, {
            accountId: session.accountId,
            sourceTaskId: session.taskId,
            sourceProjectId: session.projectId,
            targetProjectId: input.target_project_id,
          });
          await lockNormalWorkProjects(tx, [session.projectId, input.target_project_id]);
          const [target] = await tx
            .select({ project: projectRepoSelection(), accountSlug: accounts.slug })
            .from(projects)
            .innerJoin(accounts, eq(accounts.id, projects.accountId))
            .where(
              and(
                eq(projects.id, input.target_project_id),
                eq(projects.accountId, session.accountId),
              ),
            )
            .limit(1);
          if (!target || !hasRepo(target.project))
            throw new Error("linked target project not found or has no configured repository");
          const notReady = await codeDeliverableNotReady(tx, target.project, "code");
          if (notReady) throw new Error(notReady.message);
          await lockProjectInsertFence(tx, input.target_project_id);
          const [targetLabel] = await tx
            .select({ slug: projects.slug })
            .from(projects)
            .where(eq(projects.id, input.target_project_id));
          if (!targetLabel) throw new Error("target project unavailable");
          const workflow = await lockWorkflowForKind(tx, input.workflow_id, "share");
          if (
            !workflow ||
            workflow.projectId !== input.target_project_id ||
            workflow.deletedAt ||
            workflow.isGoalWorkflow ||
            workflow.isManagerWorkflow ||
            workflow.isCollabWorkflow
          )
            throw new Error("workflow is not an active standard workflow in the target project");
          const id = ulid();
          const number = await allocateProjectOwnedSerial(tx, input.target_project_id, "task");
          let artifactReservation: Awaited<ReturnType<typeof reserveArtifactInsert>> | undefined;
          await createTaskWithLifecycle(tx, {
            task: withTaskExecutionPolicy({
              id,
              projectId: input.target_project_id,
              number,
              kind: "regular",
              ...taskCreationPolicy({ product: "code" }),
              origin: "ui",
              source: authority.source.source,
              workflowId: input.workflow_id,
              slug:
                input.title
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/^-|-$/g, "")
                  .slice(0, 31) || "dev-task",
              title: input.title,
              content: input.brief,
              brief: input.brief,
              baseBranch: target.project.defaultBranch,
              requirePlanApproval: true,
              createdBy: authority.principalUserId,
            }),
            commandId: rid,
            ingress: "mcp_agent",
            receipt: { scope: "task", scopeId: session.taskId },
            publicationTargets: [
              {
                taskId: session.taskId,
                get sources() {
                  return [
                    ...(["artifacts", "artifacts.detail"] as const),
                    ...(postcommit.some((item) => item.taskId === session.taskId)
                      ? ([
                          "reducer",
                          "result_attempts",
                          "validations",
                          "todos",
                          "agents",
                          "task_effects",
                        ] as const)
                      : []),
                  ];
                },
              },
            ],
            beforeCardAllocation: async (createTx) => {
              artifactReservation = await reserveArtifactInsert(createTx, {
                projectId: session.projectId,
                taskId: session.taskId,
              });
              return null;
            },
          });
          const placement = {
            id,
            projectId: input.target_project_id,
            runtimeId: null,
            createdBy: authority.principalUserId,
            accountId: session.accountId,
          };
          const roleConfigs = await resolveTaskRoleConfigs(
            tx,
            {
              workflowId: input.workflow_id,
              workerAgentOverrides: {},
              coordinatorAgentOverride: null,
            },
            { lock: true },
          );
          if (!roleConfigs) throw new Error("target workflow missing");
          const selectRuntime = async (runtimeId: string) => {
            const locked = await lockRuntimeForRouting(tx, {
              runtimeId,
              projectId: placement.projectId,
              accountId: session.accountId,
              actorUserId: null,
              creatorUserId: placement.createdBy,
            });
            if (locked.kind === "blocked") return null;
            return assessRuntimeDispatchability({ runtime: locked.runtime, roleConfigs }).kind ===
              "blocked"
              ? null
              : locked.runtime;
          };
          const [sourceTask] = await tx
            .select({ runtimeId: tasks.runtimeId })
            .from(tasks)
            .where(eq(tasks.id, session.taskId))
            .limit(1);
          let runtime = sourceTask?.runtimeId ? await selectRuntime(sourceTask.runtimeId) : null;
          if (!runtime) {
            for (const candidate of await resolveTaskRuntimeCandidates(tx, placement, {
              presence: "placeable",
            })) {
              if (candidate.id === sourceTask?.runtimeId) continue;
              runtime = await selectRuntime(candidate.id);
              if (runtime) break;
            }
          }
          if (!runtime)
            throw new Error(
              `no eligible runtime can run workflow ${workflow.name} in the target project`,
            );
          await setCreatedTaskRouting(tx, id, runtime.id, { autoStart: true });
          const [handoff] = await tx
            .insert(taskHandoffs)
            .values({
              ...(await initialHandoffTargetLabel(tx, input.target_project_id, targetLabel.slug)),
              id: rid,
              accountId: session.accountId,
              sourceProjectId: session.projectId,
              targetProjectId: input.target_project_id,
              sourceProjectIdentity: session.projectId,
              targetProjectIdentity: input.target_project_id,
              sourceTaskId: session.taskId,
              targetTaskId: id,
              sourceTaskIdentity: session.taskId,
              targetTaskIdentity: id,
              sourceCoordinatorAgentId: session.agentId,
              principalUserId: authority.principalUserId,
              principalAdmission: {
                sourceTaskId: session.taskId,
                loopRevisionId: authority.source.loopRevisionId,
              },
              callerKey: input.idempotency_key,
              originLogicalKey:
                authority.source.integrationOriginChannelKey ??
                authority.channels.find((channel) => !channel.side)?.logicalKey ??
                null,
              targetNumber: number,
              targetProjectSlug: targetLabel.slug,
              targetTitle: input.title,
              queued: false,
            })
            .returning();
          if (!handoff || !artifactReservation) throw new Error("handoff reservation missing");
          await insertArtifact(
            tx,
            {
              id: rid,
              taskId: session.taskId,
              agentId: session.agentId,
              type: "task",
              title: input.title,
              refData: { handoff_id: rid },
            },
            { reservation: artifactReservation, resultInvalidationPostcommit: postcommit },
          );
          await tx.insert(events).values({
            id: taskEventIdSql(session.taskId),
            taskId: session.taskId,
            agentId: session.agentId,
            eventType: "ArtifactCreated",
            source: "system",
            dedupeKey: `${rid}:source-event`,
            payload: {
              type: "ArtifactCreated",
              artifactType: "task",
              title: "Development task",
              artifactId: rid,
            },
          });
          return creationResult(tx, handoff, true);
        }),
      );
      break;
    } catch (error) {
      if (
        !(
          error instanceof DuplicateCreateClaim ||
          (error instanceof Error && error.name === "DuplicateCreateClaim") ||
          (error instanceof Error && isUniqueViolation(error))
        ) ||
        attempt === 2
      )
        throw error;
    }
  }
  if (!result) throw new Error("could not seed dev task handoff");
  await flushFrozenResultInvalidationPostcommit(db, postcommit);
  if (result.created) await finishCreationFanout(db, session.taskId, rid);
  if (!options.dispatch) return result;
  const outcome = await startRoutedTask(db, result.taskId);
  return { ...result, started: result.started || outcome === "started" };
}
