import { assertSelectedBaseProvisionRecipe } from "@/server/task-state/goal-base-provision-intent";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { REPOSITORY_BOUND_BRANCHES_CAPABILITY } from "@/server/runtime/protocol";
import { forgeFailureNotice } from "@/server/engine/chat-failure-stages/forge";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  assertEffectExternalOperation,
  withExternalEffect,
  effectExternalFailure,
} from "@/server/task-state/effects/external";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { isRepositoryRuntimeWaitable } from "@/server/runtime/repository-reach";
import { reportPublicFailure } from "@/server/public-error";
import { projectRepoSelection } from "@/server/engine/repo";
import type { RouteFailure } from "@/server/db/json-types";
import {
  chatRoutingContext,
  ChatRoutingCancelled,
  chatIsCancelled,
} from "@/server/engine/chat-routing-context";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, roles, tasks } from "@/server/db/schema";
import {
  joinMentionedRoles,
  routeChatMentions,
  type MentionTarget,
} from "@/server/engine/chat-mentions";
import {
  ensureBaseBranchAvailable,
  ensureSelectedBaseBranchAvailable,
} from "@/server/engine/runtime-pinning";
import { GitProviderError } from "@/server/git/errors";
import { isTransientProviderError } from "@/server/external-failure/classify";
import { EFFECT_INTENT_SPECS } from "./intents";
import type { TaskEffectRow } from "./claim";
import type { EffectHandlerResult } from "./routing";

/** Durable owners of browser work admitted before runtime or provider I/O. */
async function handleBrowserFollowupInner(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const [snapshot] = await db
    .select({ task: tasks, project: projectRepoSelection() })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (!snapshot) return { outcome: "compensated", error: "Task owner is missing" };
  const { task, project } = snapshot;
  if (effect.effectKind === "base_branch_provision") {
    const payload = EFFECT_INTENT_SPECS.base_branch_provision.payloadSchema.parse(effect.payload);
    try {
      if (payload.bound) {
        const selected = await assertSelectedBaseProvisionRecipe(db, task, payload);
        await ensureSelectedBaseBranchAvailable(db, selected, payload);
      } else {
        const selection = await readTaskExecutionRepository(db, task);
        if (
          selection.kind !== "legacy" ||
          project.id !== payload.projectId ||
          project.repoUrl !== payload.repoUrl ||
          task.baseBranch !== payload.branch
        )
          return { outcome: "compensated", error: "Base branch repository owner changed" };
        await assertEffectExternalOperation("checkBranch");
        await ensureBaseBranchAvailable(
          { ...project, defaultBranch: payload.defaultBranch },
          payload.branch,
          { provisionIfMissing: true, taskId: task.id, actor: { userId: task.createdBy } },
          db,
        );
      }
    } catch (error) {
      if (error instanceof UnsentDispatchContentionError)
        return { outcome: "contention_waiting" as const, site: error.site };
      if (!(error instanceof Error)) {
        return {
          outcome: "compensated",
          error: "Base branch provisioning failed",
          chatFailure: forgeFailureNotice("base_branch", undefined, undefined, "unknown"),
        };
      }
      if (
        isRuntimeAbsentError(error) &&
        (await isRepositoryRuntimeWaitable(
          db,
          project.accountId,
          payload.bound ? REPOSITORY_BOUND_BRANCHES_CAPABILITY : undefined,
        ))
      )
        return { outcome: "waiting", reason: "base branch provisioning waits for a runtime" };
      const external = await effectExternalFailure(error, "checkBranch");
      if (external)
        return {
          outcome: "retryable",
          error: external.failure.message,
          chatFailure: forgeFailureNotice("base_branch", error, external.failure.disposition),
          external:
            external.failure.disposition === "ambiguous"
              ? {
                  ...external,
                  // A new attempt checks branch existence before any creation retry.
                  failure: { ...external.failure, disposition: "transient" },
                }
              : external,
        };
      // Each retry checks whether the branch exists before creating it.
      // Reconcile an ambiguous creation through the same backoff.
      const retryable =
        isTransientProviderError(error) ||
        (error instanceof GitProviderError && error.errorClass === "ambiguous");
      return {
        outcome: retryable ? "retryable" : "compensated",
        error: reportPublicFailure(error, "browser-followup"),
        chatFailure: forgeFailureNotice(
          "base_branch",
          error,
          undefined,
          retryable ? "provider_unavailable" : "unknown",
        ),
      };
    }
    return { outcome: "succeeded" };
  }
  if (effect.effectKind === "chat_mention_route") {
    const payload = EFFECT_INTENT_SPECS.chat_mention_route.payloadSchema.parse(effect.payload);
    if (await chatIsCancelled(db, task.id, payload.eventId))
      return { outcome: "compensated", error: "Message discarded" };
    const targets: MentionTarget[] = [];
    const initialFailures: RouteFailure[] = [];
    for (const target of payload.targets) {
      const [role] = await db
        .select()
        .from(roles)
        .where(and(eq(roles.id, target.roleId), eq(roles.projectId, task.projectId)))
        .limit(1);
      if (!role) {
        initialFailures.push({
          recipient: {
            roleId: target.roleId,
            agentId: target.agentId,
            wire: target.wire ?? target.roleId,
          },
          cause: "not_joinable",
          message: "Mention role owner is missing",
        });
        continue;
      }
      if (target.agentId === null) {
        targets.push({ kind: "join", role, wire: target.wire });
        continue;
      }
      const [agent] = await db
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.id, target.agentId),
            eq(agents.taskId, task.id),
            eq(agents.roleId, role.id),
          ),
        )
        .limit(1);
      if (!agent) {
        initialFailures.push({
          recipient: {
            roleId: target.roleId,
            agentId: target.agentId,
            wire: target.wire ?? role.name,
          },
          cause: "refused",
          message: "Mention agent owner is missing",
        });
        continue;
      }
      targets.push({ kind: "agent", role, agent, wire: target.wire });
    }
    const mentions = {
      targets,
      coordinatorAddressed: payload.coordinatorAddressed,
      mentionOnly: payload.mentionOnly,
    };
    if (mentions.coordinatorAddressed) {
      try {
        await chatRoutingContext.run(
          {
            taskId: task.id,
            origin: {
              userChatEventId: payload.eventId,
              recipient: null,
              attemptId: payload.attemptId ?? payload.eventId,
            },
          },
          () => joinMentionedRoles(db, task, mentions),
        );
      } catch (error) {
        if (!(error instanceof ChatRoutingCancelled)) throw error;
      }
    } else
      await routeChatMentions(db, {
        task,
        mentions,
        ...payload,
        userChatEventId: payload.eventId,
        initialFailures,
      });
    return { outcome: "succeeded" };
  }
  return { outcome: "compensated", error: "Unsupported browser followup kind" };
}

export function handleBrowserFollowup(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, () => handleBrowserFollowupInner(db, effect));
}
