import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  readTaskBinding,
  remoteIdentityColumns,
  taskPinColumns,
} from "@/server/git/task-repository-metadata";
import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { executionGitRepository } from "@/server/git/verified-repository-owner";
import {
  pinnedRepository,
  pinnedRepositoryMatchesSnapshot,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { GitProviderError } from "@/server/git/errors";
import { taskRepositoryMode } from "@/server/git/task-repository";
import {
  mcpListCollabChildren,
  mcpCollabFindingDecision,
  collabChildToolPrelock,
} from "@/server/engine/collab-child-tools";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import { mcpTaskVisibleSql } from "@/lib/manager-task-mcp-visibility";

import { hasManagerAuthority } from "@/lib/manager-authority";

import { notifyOwnerOfDescendantTask } from "@/server/engine/goal-bridge";
import {
  findDescendantTaskOwners,
  lockDraftOwnerCandidates,
  type TaskOwnerCandidate,
} from "@/server/engine/goal-ownership";

import * as invalidationModule from "@/server/engine/results/invalidation";

import {
  cancellationCanvasPrelock,
  collabDraftCancellationCanvasPrelock,
} from "../cancellation-prelock";
import { mcpCancelCollabDraft } from "@/server/engine/collab-drafts";

import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";

import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import {
  hasUntrustedSpan,
  UNTRUSTED_NOTICE,
  withoutUntrustedNotice,
} from "@/server/engine/messages/untrusted-input";
import { withTaskExecutionPolicy } from "@/lib/task-policy";

import { projectRepoSelection } from "@/server/engine/repo";

import { publishPostCommitTaskMutation } from "@/server/engine/user-signals";

import { presentedAgentState } from "@/server/engine/idle-agent-rest";

import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";

import { ulid } from "ulid";

import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";

import * as z from "zod";

import { slugFieldSchema } from "@/lib/slug-regex";

import { taskContentSchema, taskTitleSchema, taskUpdateContentSchema } from "@/lib/task-schemas";

import type { AppDb } from "@/server/db/client";

import {
  agents,
  projects,
  projectLinks,
  projectGitRemotes as remotes,
  taskStates,
  tasks,
  workflows,
  validationFindings,
  validations,
} from "@/server/db/schema";

import { taskStateStatusLabel, taskStatusEnum } from "@/lib/task-state/dashboard";

import { resolveTaskState } from "@/server/task-state/resolve";

import { taskStatePredicateOrMissing, taskStatusFilterSql } from "@/server/task-state/query";

import { mcpNullableInput } from "@/server/mcp/input-schemas";

import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";

import { resolveTaskAgentIdFromHandle } from "@/server/engine/agent-handles";

import { McpToolError } from "@/server/engine/mcp-tool-error";

import { appendTaskEvent } from "@/server/engine/events";

import { mcpAssign } from "@/server/engine/todo-create";

import { registerAskUserTool } from "@/server/mcp/tools/ask-user";

import { mcpAddWorker, mcpForkAgent, mcpStopAgent, mcpSubmitPlan } from "@/server/engine/plan";

import { cancelCreatedTask } from "@/server/engine/task-cancel";

import { hasExactTerminalCommandReplay } from "@/server/task-state/terminal-writers";

import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";

import { descendantTaskIds, isDescendantTask } from "@/server/engine/task-tree";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";

import { resolveChildWorkflowPolicy } from "@/server/engine/goal-child-workflows";

import { resolveWorkflowList } from "@/server/engine/task-views";

import { loadLatestContextLengths } from "@/server/engine/task-views";

import { commitSetupTaskEditForMcp as commitSetupTaskEdit } from "@/server/mcp/setup-task";

import { listLinkedDevTargets } from "@/server/engine/linked-dev-targets";

import {
  lockWorkflowForKind,
  resolveGeneralTaskKindForWorkflow,
} from "@/server/engine/workflow-kind";

import { loadAgentRoleName } from "@/server/mcp/session";

import { codeDeliverableNotReady, defaultTaskDeliverable } from "@/server/engine/repo";

import { taskCreationPolicy } from "@/lib/task-policy";

import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";

import {
  formatPlanRevisionRefById,
  resolveCurrentPlanRevisionRef,
} from "@/server/engine/plan-refs";

import {
  createTaskWithLifecycle,
  withInferredProductReplay,
  DuplicateCreateClaim,
  recoverTaskCreateClaim,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";

import type { ResolvedMcpSession } from "@/server/mcp/session";

import { mcpToolCommandId } from "@/server/mcp/command-id";

import { assertSubmittingRuntimeConnected } from "@/server/engine/results/publication-intent";

import { submitResult } from "@/server/engine/results/service";

import type { FrozenResultItem, ResultAttemptView } from "@/server/engine/results/types";

import { submissionValidatorPrelock } from "@/server/engine/validator-selection";

import { loadSubmissionOutlook } from "@/server/engine/submission-outlook";

import { formatSubmissionOutlook } from "@/server/engine/messages";

import { formatFindingDecisionReceiptGuidance } from "@/server/engine/messages/finding-decision-guidance";

import {
  decideFinding,
  FINDING_DECISION_OPTIONS_MAX,
  FINDING_DECISION_OPTIONS_MIN,
} from "@/server/engine/findings";

import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";

import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";

import {
  withEntityRef,
  withMcpMeta,
  type RunMutationTool,
  type RunPhasedMutationTool,
  type RunResultMutationTool,
  type RunTool,
  type ToolRegistrar,
  type ToolCallExtra,
  unfencedMutationRunner,
  unfencedPhasedMutationRunner,
  unfencedResultMutationRunner,
} from "../register-tools";

const taskRefInputSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "task", "Expected a canonical task ref");

const planRevisionRefInputSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "planRevision",
    "Expected a versioned unc:// project plan ref",
  );

async function resolveCoordinatorFindingRef(
  db: AppDb,
  session: ResolvedMcpSession,
  value: string,
): Promise<string> {
  const ref = parseUncRef(value);
  if (ref?.kind !== "validationFinding" || ref.projectSlug !== session.projectSlug) {
    throw new McpToolError(`finding ref '${value}' is invalid`);
  }
  const [row] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(
      and(
        eq(validations.projectId, session.projectId),
        or(
          eq(validations.taskId, session.taskId),
          eq(validationFindings.carriedToTaskId, session.taskId),
        ),
        eq(validations.number, ref.validationSequence),
        eq(validationFindings.position, ref.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError(`finding ref '${value}' was not found on this task`);
  return row.id;
}

function parseTaskRefForSession(session: ResolvedMcpSession, value: string): number | null {
  const ref = parseUncRef(value);
  return ref?.kind === "task" && ref.projectSlug === session.projectSlug ? ref.taskNumber : null;
}

async function relatedTaskRef(
  db: AppDb,
  projectId: string,
  projectSlug: string,
  relatedTaskId: string | null,
  sessionTaskId: string,
): Promise<string | null> {
  if (relatedTaskId === null) return null;
  const [related] = await db
    .select({ number: tasks.number })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, relatedTaskId),
        eq(tasks.projectId, projectId),
        mcpTaskVisibleSql(sessionTaskId, tasks),
      ),
    )
    .limit(1);
  if (related === undefined) return null;
  return formatTaskRef(projectSlug, related.number);
}

/**
 * Task kinds a coordinator's own MCP tools may resolve/operate on when cross-
 * task-reading or targeting another task by id. `'manager'` tasks are never
 * reachable here (manager MCP tools are separate — see
 * `MANAGER_OPERABLE_TASK_KINDS` in manager.ts, which mirrors this list).
 * `'goal'` is included so a goalie (a coordinator whose own task is
 * `kind='goal'`) can resolve its own task via these tools same as any regular
 * coordinator. `'collab'` likewise: a collab coordinator must be able to read
 * and operate its own conversational task, or every task tool answers "task not
 * found" on it.
 */
const COORDINATOR_OPERABLE_TASK_KINDS = ["regular", "goal", "collab"] as const;
function isCoordinatorOperableTaskKind(kind: string | undefined): boolean {
  return (
    kind !== undefined && (COORDINATOR_OPERABLE_TASK_KINDS as readonly string[]).includes(kind)
  );
}

/** Latest context-window occupancy per numeric agent id for a task. */
async function loadContextUsageMap(
  db: AppDb,
  taskId: string,
): Promise<Map<number, { tokensUsed: number; tokensMax: number; compactions: number }>> {
  const rows = await loadLatestContextLengths(db, taskId);
  return new Map(
    rows.map((r) => [
      r.agentId,
      { tokensUsed: r.tokensUsed, tokensMax: r.tokensMax, compactions: r.compactions },
    ]),
  );
}

/**
 * Context-usage fields for an agent-listing tool. Omitted entirely when there is
 * no ContextLength data (never-spawned worker) or an unusable max.
 */
function contextUsageFields(
  usage: { tokensUsed: number; tokensMax: number; compactions: number } | undefined,
): { context_pct?: number; compactions: number } | Record<string, never> {
  if (!usage) return {};
  return usage.tokensMax > 0
    ? {
        context_pct: Math.round((usage.tokensUsed / usage.tokensMax) * 100),
        compactions: usage.compactions,
      }
    : { compactions: usage.compactions };
}

/** Where a primary item's content comes from: its frozen document, observation or branch ref. */
function primaryItemSource(item: FrozenResultItem): string | null {
  const metadata = item.displayMetadata;
  const key =
    item.type === "document_proposal"
      ? "ref"
      : item.type === "document_revision"
        ? "document"
        : item.type === "provider_observation"
          ? "observation"
          : null;
  if (key !== null) {
    const ref = metadata[key];
    return typeof ref === "string" ? ref : null;
  }
  const { branch, headSha } = metadata;
  return typeof branch === "string" && typeof headSha === "string" ? `${branch}@${headSha}` : null;
}

/**
 * What `submit_result` returns to the agent: identity, state, the primary items
 * under review, and only a count of supporting items. A long task carries
 * hundreds of supporting artifacts, which the agent never needs.
 */
function agentSubmittedResultView(view: ResultAttemptView) {
  const primary = view.items.filter((item) => item.role === "primary");
  return {
    resultRef: view.resultRef,
    resultState: view.resultState,
    attemptRef: view.attemptRef,
    attemptNumber: view.attemptNumber,
    attemptState: view.attemptState,
    items: primary.map((item) => ({
      ref: item.ref,
      type: item.type,
      title: item.title,
      source: primaryItemSource(item),
    })),
    supportingItemCount: view.items.length - primary.length,
    publication: view.publication,
    validation: view.validation,
    review: view.review,
  };
}

export function registerCoordinatorTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
  runResultMutationTool: RunResultMutationTool = unfencedResultMutationRunner(db, runTool),
  runPhasedMutationTool: RunPhasedMutationTool = unfencedPhasedMutationRunner(db, runTool),
): void {
  const submitResultInputShape = {
    command_id: z
      .string()
      .min(1)
      .max(256)
      .describe("Stable id for safe retries of this submission"),
    summary: z.string().min(1).max(65_535).describe("Concise markdown Result summary"),
    include: z
      .array(z.string().min(1).max(256))
      .max(100)
      .optional()
      .describe("Exact refs to include in the Result, in manifest order."),
    exclude: z
      .array(z.string().min(1).max(256))
      .max(100)
      .optional()
      .describe(
        "Resubmission only: refs of documents from the previous attempt to leave out (document, revision, proposal or Slack observation ref). Every other document of the previous attempt carries forward.",
      ),
  };

  if (session.terminalMemoryRepairOnly !== true) {
    server.registerTool(
      "submit_result",
      {
        description:
          "Submit an immutable Result attempt. A resubmission keeps the previous attempt's documents; list a document in `exclude` to drop it.",
        inputSchema: submitResultInputShape,
      },
      async (input) =>
        runResultMutationTool("submit_result", input, async (rootDb) => {
          // Before replay, policy and every Result kind: with the runtime
          // socket down this control plane has not seen the agent's latest
          // repository signals.
          if (session.source === "runtime")
            assertSubmittingRuntimeConnected(session.agentRuntimeId);
          return agentSubmittedResultView(
            await submitResult(
              rootDb,
              {
                taskId: session.taskId,
                projectId: session.projectId,
                coordinatorAgentId: session.agentId,
                executionGeneration: session.executionGeneration,
              },
              {
                commandId: input.command_id,
                summary: input.summary,
                include: input.include ?? [],
                exclude: input.exclude ?? [],
              },
            ),
          );
        }),
    );
  }

  if (!session.isGoalie) {
    server.registerTool(
      "finding_decision",
      {
        description:
          "Record your decision on a validation finding: fixed when you repaired it, wont_fix when you disagree, needs_decision when the owner must answer. Every open finding needs one before you submit again, and a newer owner comment asks for a fresh one. A wont_fix on MINOR advice counts when the running round settles; otherwise fixed and wont_fix take effect when you next submit_plan or submit_result, and a rejected Plan or Result stays rejected until then. The response names its state and your next step. Only needs_decision reaches the owner: put the question in comment and 2-4 options, each a complete instruction the owner can pick as written. A pending finding is the owner's until they answer; do not duplicate it through ask_user.",
        inputSchema: {
          ref: z.string().min(1).max(256),
          decision:
            session.childParent === "collab"
              ? z.enum(["fixed", "wont_fix", "needs_decision", "answer", "reject"])
              : z.enum(["fixed", "wont_fix", "needs_decision"]),
          ...(session.childParent === "collab"
            ? {
                option: z.number().int().min(1).max(4).optional(),
                answer: z.string().trim().min(1).max(32768).optional(),
              }
            : {}),
          comment: z
            .string()
            .trim()
            .min(1)
            .max(16_384)
            .optional()
            .describe(
              "The question for needs_decision, rationale for wont_fix, optional note for fixed.",
            ),
          options: z
            .array(z.string().trim().min(1).max(512))
            .min(FINDING_DECISION_OPTIONS_MIN)
            .max(FINDING_DECISION_OPTIONS_MAX)
            .optional()
            .describe(
              "needs_decision only: the owner's choices, each a complete instruction you will follow as written if picked.",
            ),
        },
      },
      async (
        {
          ref,
          decision,
          comment,
          options,
          option,
          answer,
        }: {
          ref: string;
          decision: "fixed" | "wont_fix" | "needs_decision" | "answer" | "reject";
          comment?: string;
          options?: string[];
          option?: number;
          answer?: string;
        },
        extra,
      ) =>
        runMutationTool(
          "finding_decision",
          { ref, decision },
          async (toolDb) => {
            if (decision === "answer" || decision === "reject") {
              const decided = await mcpCollabFindingDecision(
                toolDb,
                session,
                { ref, decision, comment, option, answer },
                { commandId: mcpToolCommandId(session, "finding_decision", extra.requestId) },
              );
              return withEntityRef(
                { ok: true },
                { kind: "validation", validationId: decided.validationId },
              );
            }
            const findingId = await resolveCoordinatorFindingRef(toolDb, session, ref);
            const decided = await decideFinding(toolDb, {
              findingId,
              decision,
              comment,
              ...(options === undefined ? {} : { options }),
              actor: { kind: "coordinator", agentId: session.agentId },
              commandId: mcpToolCommandId(session, "finding_decision", extra.requestId),
            });
            const [pass] = await toolDb
              .select({ kind: validations.kind })
              .from(validations)
              .where(eq(validations.id, decided.validationId))
              .limit(1);
            const outlook = pass
              ? await loadSubmissionOutlook(toolDb, { taskId: session.taskId, kind: pass.kind })
              : null;
            return withEntityRef(
              {
                ref,
                decision,
                guidance: formatFindingDecisionReceiptGuidance(decision),
                ...(outlook ? { next: formatSubmissionOutlook(outlook) } : {}),
              },
              { kind: "validation", validationId: decided.validationId },
            );
          },
          {
            ...(decision === "answer" || decision === "reject"
              ? collabChildToolPrelock(session, ref, "accept", {
                  commandId: mcpToolCommandId(session, "finding_decision", extra.requestId),
                  text: {
                    kind: "finding_decision",
                    decision,
                    ...(option === undefined ? {} : { option }),
                    ...(answer === undefined ? {} : { answer }),
                    ...(comment === undefined ? {} : { comment }),
                  },
                })
              : {}),
            postCommit: (rootDb) =>
              publishPostCommitTaskMutation(rootDb, {
                taskId: session.taskId,
                projectId: session.projectId,
                signals: [{ tag: "validationChanged" }, { tag: "taskChanged" }],
                entitySources: ["validations"],
              }),
          },
        ),
    );
  }

  // Linked-target discovery is a runtime coordinator capability; every task is
  // visible in the web UI, so it needs no task channel.
  if (session.source === "runtime") {
    server.registerTool(
      "list_linked_dev_targets",
      {
        description:
          "List this project (current) and directly linked projects, whether each has a repository (hasRepo), and their standard workflows.",
        inputSchema: {},
      },
      async () =>
        runTool("list_linked_dev_targets", {}, async () => {
          return listLinkedDevTargets(db, session);
        }),
    );
  }

  server.registerTool(
    "get_project",
    { description: "Project config and repo info (no secrets)", inputSchema: {} },
    async () =>
      runTool("get_project", {}, async () => {
        // The repo answer must describe the checkout the agent is STANDING IN.
        // An advisory agent scoped to a linked project works in a read-only
        // checkout of that project's repo; telling it the superproject's
        // `repo_url` and `default_branch` is a wrong answer to the only
        // question this tool is asked. `scopeProjectId` is already derived from
        // the immutable execution snapshot and link-validated at session
        // resolve — no second derivation, no throw, no write.
        const ownerProjectId = session.scopeProjectId ?? session.projectId;
        const scoped = ownerProjectId !== session.projectId;
        const p = await db.transaction(
          async (tx) => {
            const [row] = await tx
              .select({ slug: projects.slug, task: taskPinColumns, snapshot: agents.executionRepo })
              .from(tasks)
              .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, session.agentId)))
              .innerJoin(
                projects,
                and(eq(projects.id, ownerProjectId), eq(projects.accountId, session.accountId)),
              )
              .where(
                and(
                  eq(tasks.id, session.taskId),
                  eq(tasks.projectId, session.projectId),
                  projectAccessSql(projects.id),
                  projectAccessSql(tasks.projectId),
                ),
              );
            if (!row) throw new McpToolError("project not found");
            const { slug, task, snapshot } = row;
            const empty = { slug, repoUrl: null, gitProvider: null, defaultBranch: null };
            if (!scoped) {
              const binding = await readTaskBinding(tx, task);
              if (binding.kind === "legacy") return { slug, ...binding.summary };
              if (
                binding.kind !== "pinned" ||
                (snapshot && !pinnedRepositoryMatchesSnapshot(binding, snapshot))
              )
                return empty;
              return {
                slug,
                repoUrl: binding.savedUrl,
                gitProvider: binding.verifiedOwner.provider,
                defaultBranch: binding.baseBranch,
              };
            }
            const [link] = await tx
              .select({ id: projectLinks.id })
              .from(projectLinks)
              .where(
                and(
                  eq(projectLinks.sourceProjectId, session.projectId),
                  eq(projectLinks.targetProjectId, ownerProjectId),
                  eq(projectLinks.accountId, session.accountId),
                ),
              );
            if (!link) throw new McpToolError("project not found");
            const metadata = (
              await projectRepositoryMetadata(tx, [ownerProjectId], mountedMetadataMode, {
                accountId: session.accountId,
              })
            ).get(ownerProjectId);
            if (metadata?.legacy) return { slug, ...metadata.summary };
            const owner = executionGitRepository(snapshot)?.verifiedOwner;
            if (!owner || snapshot?.kind !== "git" || !snapshot.readOnly) return empty;
            const [remote] = await tx
              .select(remoteIdentityColumns)
              .from(remotes)
              .where(
                and(
                  eq(remotes.accountId, session.accountId),
                  eq(remotes.projectId, ownerProjectId),
                  eq(remotes.state, "attached"),
                  eq(remotes.origin, owner.forgeOrigin),
                  eq(remotes.gitProvider, owner.provider),
                  eq(remotes.forgeRepoId, owner.repositoryId),
                  isNull(remotes.repositoryConflictRevision),
                ),
              );
            if (!remote) return empty;
            try {
              if (
                !pinnedRepositoryMatchesSnapshot(
                  pinnedRepository(remote, snapshot.defaultBranch),
                  snapshot,
                )
              )
                return empty;
            } catch (error) {
              if (error instanceof TaskRepositoryUnavailable || error instanceof GitProviderError)
                return empty;
              throw error;
            }
            return {
              slug,
              repoUrl: remote.repoUrl,
              gitProvider: remote.gitProvider,
              defaultBranch: snapshot.defaultBranch,
            };
          },
          { isolationLevel: "repeatable read", accessMode: "read only" },
        );
        return {
          // Identity stays the HOST's: every other tool this agent calls —
          // tasks, todos, memory writes — is host-owned, so an id/slug naming
          // the advisory project would not address anything it can act on.
          // `session.projectSlug` IS the host slug, so this is unchanged for an
          // unscoped agent.
          id: session.projectWire,
          slug: session.projectSlug,
          repo_url: p.repoUrl,
          default_branch: p.defaultBranch,
          git_provider: p.gitProvider,
          // Present only when they differ, so an unscoped agent's payload is
          // exactly what it has always been.
          ...(scoped ? { execution_project: p.slug, read_only: true } : {}),
        };
      }),
  );

  server.registerTool(
    "get_agent",
    {
      description:
        "Get an agent's current state, role, worktree, branch, context percentage, and completed compaction count when known",
      inputSchema: { agent_id: z.string().describe("Agent id") },
    },
    async ({ agent_id }) =>
      runTool("get_agent", { agent_id }, async () => {
        const numericId = await resolveTaskAgentIdFromHandle(db, session.taskId, agent_id);
        const rows = await db.select().from(agents).where(eq(agents.id, numericId)).limit(1);
        const a = rows[0];
        if (a?.taskId !== session.taskId) throw new McpToolError("agent not found");
        const rn = await loadAgentRoleName(db, a.roleId);
        const contextByAgent = await loadContextUsageMap(db, session.taskId);
        return {
          agent_id: a.wireName,
          role: rn,
          state: presentedAgentState(a),
          worktree_path: a.worktreePath,
          branch_name: a.branchName,
          ...contextUsageFields(contextByAgent.get(a.id)),
        };
      }),
  );

  server.registerTool(
    "list_agents",
    {
      description:
        "List all agents on this task with their states, roles, context percentage, and completed compaction count. Prefer workers with fewer compactions and context headroom. A stopped worker takes work again through assign, ask_agent, or as a fork_agent source. add_worker always creates new instances.",
      inputSchema: {},
    },
    async () =>
      runTool("list_agents", {}, async () => {
        const rows = await db.select().from(agents).where(eq(agents.taskId, session.taskId));
        const contextByAgent = await loadContextUsageMap(db, session.taskId);
        const out = [];
        for (const a of rows) {
          out.push({
            agent_id: a.wireName,
            role: await loadAgentRoleName(db, a.roleId),
            state: presentedAgentState(a),
            ...contextUsageFields(contextByAgent.get(a.id)),
          });
        }
        return { agents: out };
      }),
  );

  server.registerTool(
    "submit_plan",
    {
      description:
        "Submit or update the execution plan from an absolute UTF-8 file path under $UNC_AGENT_DIR.",
      inputSchema: {
        current_plan: mcpNullableInput(planRevisionRefInputSchema).describe(
          "Exact current Plan revision ref from `read`, or null for the first plan",
        ),
        // The runtime MCP proxy intercepts this tool call, reads the file at `path`
        // and replaces this field's value with the file contents before forwarding.
        // So by the time this handler runs, `path` holds the plan markdown — the
        // .max() below caps the plan content, not the filesystem path.
        path: z
          .string()
          .min(1)
          .max(65535)
          .describe("Absolute path to the plan file under $UNC_AGENT_DIR"),
      },
    },
    async ({ path, current_plan }, extra) =>
      runMutationTool(
        "submit_plan",
        { current_plan },
        async (db) => {
          const currentPlanId =
            current_plan === null
              ? null
              : await resolveCurrentPlanRevisionRef(db, {
                  accountId: session.accountId,
                  projectId: session.projectId,
                  projectSlug: session.projectSlug,
                  taskId: session.taskId,
                  ref: current_plan,
                });
          const { planId } = await mcpSubmitPlan(db, session, path, {
            commandId: mcpToolCommandId(session, "submit_plan", extra.requestId),
            currentPlanId,
          });
          const ref = await formatPlanRevisionRefById(db, {
            projectId: session.projectId,
            projectSlug: session.projectSlug,
            taskId: session.taskId,
            planId,
          });
          return withEntityRef({ id: ref }, { kind: "plan", planId, taskDbId: session.taskId });
        },
        // Submission admission locks validator runtime capacity. Under the
        // fence those rows must come before the task row, and the goal row
        // before the child row, so the candidate set cannot move after the
        // fence has read it.
        submissionValidatorPrelock(session.taskId),
      ),
  );

  server.registerTool(
    "stop_agent",
    {
      description:
        "Stop a worker agent. A running worker is prompted to update memories before shutdown. A failed or unreachable worker (errored, never started, runtime gone) is retired immediately instead — its open assignments and questions are cancelled so the task is no longer waiting on work it can never deliver.",
      inputSchema: { agent_id: z.string().min(1).describe("Agent id") },
    },
    async ({ agent_id }) =>
      runPhasedMutationTool("stop_agent", { agent_id }, async (rootDb, fence) =>
        withMcpMeta(await mcpStopAgent(rootDb, session, agent_id, fence), {
          presentation: { agent: agent_id },
        }),
      ),
  );

  // Not registered for the goalie: a goal's children are created with
  // `create_child` (goal runtime, goal branch, goal-scoped wiring), and the
  // goalie's own workflow is a goal workflow — inheriting it here would mint a
  // `kind='regular'` task bound to a goal workflow.
  if (!session.isGoalie || hasManagerAuthority(session)) {
    const createTaskInputSchema =
      session.source === "runtime"
        ? z
            .strictObject({
              slug: slugFieldSchema(31).describe("Short URL-safe task name"),
              title: taskTitleSchema.describe("Short one-sentence title for the task"),
              content: taskContentSchema.optional(),
              content_path: agentFilePathInputSchema.optional(),
              workflow: z
                .string()
                .min(1)
                .optional()
                .describe(
                  "Suggested standard or collab workflow (as shown by list_workflows). Defaults to this task's own workflow and determines the new task kind.",
                ),
            })
            .refine(
              (input) => hasExactlyOneInput(input.content, input.content_path),
              "Exactly one of content or content_path is required",
            )
        : z.strictObject({
            slug: slugFieldSchema(31).describe("Short URL-safe task name"),
            title: taskTitleSchema.describe("Short one-sentence title for the task"),
            content: taskContentSchema.describe("What needs to be done, in markdown format"),
            workflow: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Suggested standard or collab workflow (as shown by list_workflows). Defaults to this task's own workflow and determines the new task kind.",
              ),
          });
    server.registerTool(
      "create_task",
      {
        taskListPublication: "committed_creation",
        description: "Create new task. Goes to the project backlog for the user to run later.",
        inputSchema: createTaskInputSchema,
      },
      async (
        input: {
          slug: string;
          title: string;
          content?: string;
          content_path?: string;
          workflow?: string;
        },
        extra: ToolCallExtra,
      ) => {
        const { slug, title, workflow } = input;
        const content = requireInlineInput(
          input.content,
          "content_path" in input ? input.content_path : undefined,
          "content_path",
        );
        return runMutationTool(
          "create_task",
          { slug, title, content, workflow },
          async (db) => {
            const parentRows = await db
              .select({ createdBy: tasks.createdBy, workflowId: tasks.workflowId })
              .from(tasks)
              .where(eq(tasks.id, session.taskId))
              .limit(1);
            const parent = parentRows[0];
            if (!parent?.createdBy) throw new McpToolError("task not found");

            const projectRows = await db
              .select(projectRepoSelection())
              .from(projects)
              .where(eq(projects.id, session.projectId))
              .limit(1);
            const project = projectRows[0];
            if (!project) throw new McpToolError("project not found");
            let resolvedWorkflowId: string | null;
            if (workflow !== undefined) {
              const wfRows = await db
                .select()
                .from(workflows)
                .where(
                  and(
                    eq(workflows.projectId, session.projectId),
                    eq(workflows.name, workflow),
                    isNull(workflows.deletedAt),
                  ),
                )
                .limit(1);
              const wf = wfRows[0];
              if (!wf) throw new McpToolError(`workflow "${workflow}" not active in project`);
              resolvedWorkflowId = wf.id;
            } else if (parent.workflowId !== null) {
              resolvedWorkflowId = parent.workflowId;
            } else {
              resolvedWorkflowId = null;
            }

            const id = ulid();
            const commandId = mcpToolCommandId(session, "create_task", extra.requestId);
            const taskArtifactId = ulid();
            let taskId = id;
            let newNumber = 0;
            let createRequest: CreateTaskWithLifecycleInput | undefined;
            let created = false;
            let draftOwners: TaskOwnerCandidate[] = [];
            const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
              [];
            try {
              await db.transaction(async (tx) => {
                await lockNormalTaskCreation(tx, session.projectId);
                await lockProjectInsertFence(tx, session.projectId);
                let kind: "regular" | "collab" = "regular";
                if (resolvedWorkflowId !== null) {
                  const lockedWorkflow = await lockWorkflowForKind(tx, resolvedWorkflowId, "share");
                  if (
                    lockedWorkflow?.projectId !== session.projectId ||
                    lockedWorkflow.deletedAt !== null
                  ) {
                    throw new McpToolError("workflow not active in project");
                  }
                  const workflowKind = resolveGeneralTaskKindForWorkflow(
                    lockedWorkflow,
                    (message) => new McpToolError(message),
                  );
                  if (workflowKind === "goal") {
                    throw new McpToolError(
                      "workflow is a goal workflow — pick a non-goal workflow",
                    );
                  }
                  kind = workflowKind;
                }
                let artifactReservation:
                  | Awaited<ReturnType<typeof reserveArtifactInsert>>
                  | undefined;
                const mode = await taskRepositoryMode(tx, session.projectId);
                const deliverable =
                  kind === "collab"
                    ? "answer"
                    : mode === "legacy"
                      ? defaultTaskDeliverable(project)
                      : mode === "attached"
                        ? "code"
                        : "answer";
                const notReady =
                  mode === "legacy" && (await codeDeliverableNotReady(tx, project, deliverable));
                if (notReady) throw new McpToolError(notReady.message);
                const num = await allocateProjectOwnedSerial(tx, session.projectId, "task");
                newNumber = num;
                const creationPolicy = taskCreationPolicy({
                  product: deliverable === "code" ? "code" : "other",
                });
                const preferredEffort = await preferredValidationEffort(tx, {
                  userId: parent.createdBy,
                  taskId: id,
                  kind,
                  deliveryCode: creationPolicy.deliveryCode,
                  currentEffort: "off",
                  workflowId: resolvedWorkflowId,
                });
                createRequest = withInferredProductReplay({
                  task: withTaskExecutionPolicy({
                    id,
                    projectId: session.projectId,
                    number: num,
                    relatedTaskId: session.taskId,
                    workflowId: resolvedWorkflowId,
                    kind,
                    slug,
                    title,
                    content,
                    ...creationPolicy,
                    ...(preferredEffort !== null ? { validationEffort: preferredEffort } : {}),
                    createdBy: parent.createdBy,
                    requirePlanApproval: kind !== "collab",
                  }),
                  // The preferred effort is a mutable default, not request input.
                  replayOmittedFields: ["validationEffort"],
                  commandId,
                  ingress: "mcp_agent",
                  receipt: { scope: "task", scopeId: session.taskId },
                  publicationTargets: [
                    {
                      taskId: session.taskId,
                      get sources() {
                        return [
                          ...(["artifacts", "artifacts.detail"] as const),
                          ...(resultInvalidationPostcommit.some(
                            (item) => item.taskId === session.taskId,
                          )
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
                  resultInvalidationPostcommit,
                });
                taskId = await createTaskWithLifecycle(tx, createRequest);
                // The prelock holds every candidate owner, so a closing owner
                // either committed first (refuse here) or waits for this draft.
                draftOwners = await findDescendantTaskOwners(tx, taskId);
                for (const owner of draftOwners) {
                  if ((await readTaskLifecycleState(tx, owner.id))?.phase === "closed")
                    throw new McpToolError("owning task is closed");
                }
                await associateWireframeReferencesInTransaction(tx, {
                  kind: "author_controlled_wireframe_text",
                  markdown: content,
                  taskId,
                  actor: { kind: "agent" },
                });
                if (artifactReservation === undefined) {
                  throw new Error("task artifact ownership reservation missing");
                }
                await insertArtifact(
                  tx,
                  {
                    id: taskArtifactId,
                    taskId: session.taskId,
                    agentId: session.agentId,
                    type: "task",
                    title,
                    refData: { child_task_number: num, child_task_id: taskId },
                  },
                  { reservation: artifactReservation, resultInvalidationPostcommit },
                );
              });
              created = true;
            } catch (error) {
              if (
                createRequest === undefined ||
                (!(error instanceof DuplicateCreateClaim) &&
                  (!(error instanceof Error) || error.name !== "DuplicateCreateClaim"))
              ) {
                throw error;
              }
              taskId = await recoverTaskCreateClaim(db, createRequest);
              const [winner] = await db
                .select({ number: tasks.number })
                .from(tasks)
                .where(eq(tasks.id, taskId))
                .limit(1);
              if (!winner) throw new Error("committed coordinator task creation is missing");
              newNumber = winner.number;
            }
            if (created) {
              await invalidationModule.flushFrozenResultInvalidationPostcommit(
                db,
                resultInvalidationPostcommit,
              );
              await appendTaskEvent(db, {
                taskId: session.taskId,
                agentId: session.agentId,
                eventType: "ArtifactCreated",
                source: "system",
                payload: {
                  type: "ArtifactCreated",
                  artifactType: "task",
                  title: `Task #${String(newNumber)}: ${title}`,
                  artifactId: taskArtifactId,
                  taskDbId: taskId,
                },
              });
            }

            if (created) {
              // The insert savepoint releases before the MCP fence commits.
              // Owner triage is optional and must not run on the fenced writer.
              const newTaskId = taskId;
              const owners = draftOwners;
              runAfterCommit(
                db,
                `[create_task] notify owners of descendant task ${newTaskId}`,
                async (root) => {
                  for (const owner of owners) {
                    await notifyOwnerOfDescendantTask(root, {
                      ownerTaskId: owner.id,
                      creatorTaskId: session.taskId,
                      newTaskId,
                    });
                  }
                },
              );
            }

            return withEntityRef(
              { id: formatTaskRef(session.projectSlug, newNumber) },
              { kind: "task", taskDbId: taskId },
            );
          },
          // Account and project precede the owner rows, which precede the
          // session task the fence locks (project → parent → child).
          {
            beforeTaskLock: async (tx) => {
              await lockNormalTaskCreation(tx, session.projectId);
              await lockDraftOwnerCandidates(tx, session.taskId);
            },
          },
        );
      },
    );
  }

  const fillTaskDetailsInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            title: taskTitleSchema.describe("Short one-sentence title"),
            content: taskContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.content, input.content_path),
            "Exactly one of content or content_path is required",
          )
      : z.strictObject({
          title: taskTitleSchema.describe("Short one-sentence title"),
          content: taskContentSchema.describe("What needs to be done, in markdown"),
        });
  server.registerTool(
    "fill_task_details",
    {
      description:
        "Fill in the title and content of a brief-only task. The task's slug was already set at creation and cannot be changed here.",
      inputSchema: fillTaskDetailsInputSchema,
    },
    async (input: { title: string; content?: string; content_path?: string }) => {
      const { title } = input;
      const content = requireInlineInput(
        input.content,
        "content_path" in input ? input.content_path : undefined,
        "content_path",
      );
      return runMutationTool("fill_task_details", { title, content }, async (db) => {
        const trows = await db.select().from(tasks).where(eq(tasks.id, session.taskId)).limit(1);
        const task = trows[0];
        if (!task) throw new McpToolError("task not found");
        await commitSetupTaskEdit(
          db,
          {
            projectId: session.projectId,
            taskId: task.id,
            title,
            content,
            // No setup-phase gate, unlike every other caller: a coordinator only
            // exists once first start committed `begin_plan_authoring`, so its
            // own task is already in the `plan` phase when it fills the details
            // its assignment told it to fill. `requireBrief` keeps the tool
            // scoped to brief-created tasks.
            requireSetup: false,
            requireBrief: true,
            projectSupportsDeliverable: () => true,
          },
          {
            beforeCommit: async (tx) => {
              await associateWireframeReferencesInTransaction(tx, {
                kind: "author_controlled_wireframe_text",
                markdown: content,
                taskId: task.id,
                actor: { kind: "agent" },
              });
            },
          },
        );
        return { ok: true, title };
      });
    },
  );

  server.registerTool(
    "list_tasks",
    {
      description: "List tasks in the project, optionally filtered by status",
      inputSchema: z.strictObject({
        status: z
          .array(z.enum(taskStatusEnum))
          .optional()
          .describe(
            "Only tasks in one of these statuses: created (not started), planning, running, review, completed, cancelled, failed. Omit for all.",
          ),
        related_task_id: mcpNullableInput(taskRefInputSchema)
          .optional()
          .describe("Filter by canonical related-task ref. Pass null for top-level tasks only."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(5)
          .describe("Max tasks to return (default 5)"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe("Number of tasks to skip for pagination (default 0)"),
      }),
    },
    async (input) =>
      runTool("list_tasks", input, async () => {
        if (session.childParent === "collab") return mcpListCollabChildren(db, session, input);
        const conditions = [
          eq(tasks.projectId, session.projectId),
          mcpTaskVisibleSql(session.taskId, tasks),
        ];
        const stateFilter = taskStatePredicateOrMissing(taskStatusFilterSql(input.status ?? []));
        if (stateFilter !== undefined) conditions.push(stateFilter);
        // "Related-of-related is related": a task's descendants are every task
        // whose `relatedTaskId` chain leads back to it — not just its direct
        // children. Both the goalie and the regular `related_task_id` filter
        // resolve that transitive set via `descendantTaskIds`.
        if (session.isGoalie && session.scopeTaskId !== null) {
          // Goalie variant: a goalie sees its whole goal subtree — direct
          // children (created via `create_child`, `relatedTaskId = goal`)
          // AND any backlog tasks those children spun off. Rooted at the goal.
          const ids = await descendantTaskIds(db, session.projectId, session.scopeTaskId);
          if (ids.length === 0) return { tasks: [], has_more: false };
          conditions.push(inArray(tasks.id, ids));
        } else if (input.related_task_id === null) {
          conditions.push(isNull(tasks.relatedTaskId));
        } else if (input.related_task_id !== undefined) {
          const num = parseTaskRefForSession(session, input.related_task_id);
          if (num === null) throw new McpToolError("invalid related_task_id");
          const prow = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.projectId, session.projectId),
                eq(tasks.number, num),
                mcpTaskVisibleSql(session.taskId, tasks),
              ),
            )
            .limit(1);
          const pid = prow[0]?.id;
          if (pid === undefined) {
            throw new McpToolError("related task not found");
          }
          const ids = await descendantTaskIds(db, session.projectId, pid);
          if (ids.length === 0) return { tasks: [], has_more: false };
          conditions.push(inArray(tasks.id, ids));
        }
        const rows = await db
          .select()
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(and(...conditions))
          .orderBy(desc(tasks.number))
          .limit(input.limit + 1)
          .offset(input.offset);
        const hasMore = rows.length > input.limit;
        const page = hasMore ? rows.slice(0, input.limit) : rows;
        const projected = await Promise.all(
          page.map(async ({ tasks: t }) => {
            const state = await resolveTaskState(db, t.id);
            if (state === null) throw new McpToolError("task not found");
            return {
              id: formatTaskRef(session.projectSlug, t.number),
              status: taskStateStatusLabel(state),
              expected_goal_task_id: await relatedTaskRef(
                db,
                session.projectId,
                session.projectSlug,
                t.relatedTaskId,
                session.taskId,
              ),
              title: withoutUntrustedNotice(composeTaskFieldForAgent(t, "title")),
              slug: t.slug,
              ...(t.brief ? { has_brief: true as const } : {}),
            };
          }),
        );
        return {
          ...(projected.some((task) => hasUntrustedSpan(task.title))
            ? { untrusted_notice: UNTRUSTED_NOTICE }
            : {}),
          tasks: projected,
          has_more: hasMore,
          ...(hasMore ? { next_offset: input.offset + input.limit } : {}),
        };
      }),
  );

  const updateTaskInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            task_id: z.string().min(1).describe("Canonical task ref"),
            title: taskTitleSchema.optional(),
            content: taskUpdateContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
            brief: z
              .string()
              .max(65535)
              .optional()
              .describe("Brief — short description that seeded the task"),
          })
          .refine(
            (input) => hasAtMostOneInput(input.content, input.content_path),
            "content and content_path are mutually exclusive",
          )
      : z.strictObject({
          task_id: z.string().min(1).describe("Canonical task ref"),
          title: taskTitleSchema.optional(),
          content: taskUpdateContentSchema.optional(),
          brief: z
            .string()
            .max(65535)
            .optional()
            .describe("Brief — short description that seeded the task"),
        });
  server.registerTool(
    "update_task",
    {
      description: "Update title/content/brief for task you've created",
      inputSchema: updateTaskInputSchema,
    },
    async (rawInput: {
      task_id: string;
      title?: string;
      content?: string;
      content_path?: string;
      brief?: string;
    }) => {
      const input = {
        task_id: rawInput.task_id,
        title: rawInput.title,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        brief: rawInput.brief,
      };
      return runMutationTool("update_task", input, async (db) => {
        const num = parseTaskRefForSession(session, input.task_id);
        if (num === null) throw new McpToolError("invalid task_id");
        const rows = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, num)))
          .limit(1);
        const t = rows[0];
        // "Related-of-related is related": reachable when this task is a direct
        // child (fast path) OR a transitive descendant of the caller's own task.
        const reachable =
          isCoordinatorOperableTaskKind(t?.kind) &&
          t !== undefined &&
          (t.relatedTaskId === session.taskId ||
            (await isDescendantTask(db, session.projectId, session.taskId, t.id)));
        if (!reachable) {
          throw new McpToolError("task not found");
        }
        if (input.title === undefined && input.content === undefined && input.brief === undefined) {
          throw new McpToolError("no fields to update");
        }
        await commitSetupTaskEdit(
          db,
          {
            projectId: session.projectId,
            taskId: t.id,
            title: input.title,
            content: input.content,
            brief: input.brief,
            requireSetup: true,
            projectSupportsDeliverable: () => true,
          },
          {
            beforeCommit: async (tx) => {
              for (const markdown of [input.content, input.brief]) {
                if (markdown === undefined) continue;
                await associateWireframeReferencesInTransaction(tx, {
                  kind: "author_controlled_wireframe_text",
                  markdown,
                  taskId: t.id,
                  actor: { kind: "agent" },
                });
              }
            },
          },
        );
        return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
      });
    },
  );

  // Registered for the goalie too: a goal's own children are cancelled with
  // `cancel_child` (goal ownership/branch bookkeeping), but a goalie must also be
  // able to cancel a `created` BACKLOG task one of its children spun off — a
  // transitive descendant of the goal, not a direct goal child. The reachability
  // gate below already scopes both regular coordinators and the goalie correctly.
  server.registerTool(
    "cancel_task",
    {
      description:
        "Cancel a backlog task you (or a task under you) created. Required cleanup is queued; cancelling a goal queues closure of its still-open descendants.",
      inputSchema: {
        task_id: z.string().min(1).describe("Canonical task ref"),
      },
    },
    async (input, extra) =>
      runMutationTool(
        "cancel_task",
        input,
        async (db) => {
          if (session.childParent === "collab") {
            const { taskDbId, projectId } = await mcpCancelCollabDraft(db, session, input, {
              commandId: mcpToolCommandId(session, "cancel_task", extra.requestId),
            });
            return withEntityRef(
              { ok: true as const },
              {
                kind: "task",
                taskDbId,
                ...(projectId !== session.projectId ? { projectId } : {}),
              },
            );
          }
          const num = parseTaskRefForSession(session, input.task_id);
          if (num === null) throw new McpToolError("invalid task_id");
          const rows = await db
            .select()
            .from(tasks)
            .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, num)))
            .limit(1);
          const t = rows[0];
          // Same gate as `update_task`: a task this coordinator created OR any
          // transitive descendant of it is reachable ("related-of-related is
          // related"). Anything else — the coordinator's own task, an unrelated
          // or cross-project task, a manager task — reads as missing.
          const reachable =
            isCoordinatorOperableTaskKind(t?.kind) &&
            t !== undefined &&
            (t.relatedTaskId === session.taskId ||
              (await isDescendantTask(db, session.projectId, session.taskId, t.id)));
          if (!reachable) {
            throw new McpToolError("task not found");
          }
          const commandId = mcpToolCommandId(session, "cancel_task", extra.requestId);
          if (
            await hasExactTerminalCommandReplay(db, {
              taskId: t.id,
              commandId,
              ingress: "mcp_agent",
              actionOwner: { ownerKind: "task", ownerId: null },
              proposal: {
                type: "close",
                fromPhase: "setup",
                closure: { outcome: "abandoned", cause: "agent" },
              },
            })
          ) {
            return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
          }
          const state = await resolveTaskState(db, t.id);
          if (state?.phase !== "setup") {
            throw new McpToolError(
              `Task ${input.task_id} cannot be cancelled (phase: ${state?.phase ?? "missing"}, required: setup)`,
            );
          }
          await cancelCreatedTask(db, {
            task: t,
            projectId: session.projectId,
            agentId: session.agentId,
            identity: {
              commandId,
              ingress: "mcp_agent",
            },
          });
          return withEntityRef({ ok: true as const }, { kind: "task", taskDbId: t.id });
        },
        session.childParent === "collab"
          ? collabDraftCancellationCanvasPrelock(session, input.task_id)
          : cancellationCanvasPrelock(session, input.task_id),
      ),
  );

  const assignInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            agent_id: z.string().min(1).describe("Worker agent id"),
            content: z.string().min(1).max(32768).optional(),
            content_path: agentFilePathInputSchema.optional(),
            parent_id: z
              .number()
              .int()
              .positive()
              .optional()
              .describe("Optional: id of dependent todo you hold"),
          })
          .refine(
            (input) => hasExactlyOneInput(input.content, input.content_path),
            "Exactly one of content or content_path is required",
          )
      : z.strictObject({
          agent_id: z.string().min(1).describe("Worker agent id"),
          content: z.string().min(1).max(32768).describe("What they should do"),
          parent_id: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Optional: id of dependent todo you hold"),
        });
  server.registerTool(
    "assign",
    {
      description:
        "Creates an assignment todo on a worker. You need to be idle to receive their response.",
      inputSchema: assignInputSchema,
    },
    async (
      rawInput: {
        agent_id: string;
        content?: string;
        content_path?: string;
        parent_id?: number;
      },
      extra: { requestId: string | number },
    ) => {
      const input = {
        agent_id: rawInput.agent_id,
        content: requireInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        parent_id: rawInput.parent_id,
      };
      return runMutationTool(
        "assign",
        input,
        async (db) => {
          const { id, queued } = await mcpAssign(db, session, input);
          return { id, ...(queued !== undefined ? { queued } : {}) };
        },
        { invocationId: mcpToolCommandId(session, "assign", extra.requestId) },
      );
    },
  );

  registerAskUserTool(server, session, runMutationTool);

  // A Manager task never takes colleagues, so its coordinator cannot spawn any.
  if (session.taskKind !== "manager") {
    const forkAgentInputSchema =
      session.source === "runtime"
        ? z
            .strictObject({
              source_agent_id: z
                .string()
                .min(1)
                .describe("Wire id of the idle worker to fork (e.g. ts)"),
              n: z.number().int().min(1).max(8).describe("Number of forks to create"),
              assignments: z.array(z.string().min(1).max(32768)).min(1).max(8).optional(),
              assignment_paths: z.array(agentFilePathInputSchema).min(1).max(8).optional(),
              source_assignment: z.string().min(1).max(32768).optional(),
              source_assignment_path: agentFilePathInputSchema.optional(),
            })
            .refine(
              (input) => hasExactlyOneInput(input.assignments, input.assignment_paths),
              "Exactly one of assignments or assignment_paths is required",
            )
            .refine(
              (input) => hasAtMostOneInput(input.source_assignment, input.source_assignment_path),
              "source_assignment and source_assignment_path are mutually exclusive",
            )
        : z.strictObject({
            source_agent_id: z
              .string()
              .min(1)
              .describe("Wire id of the idle worker to fork (e.g. ts)"),
            n: z.number().int().min(1).max(8).describe("Number of forks to create"),
            assignments: z
              .array(z.string().min(1).max(32768))
              .min(1)
              .max(8)
              .describe("Per-fork assignment texts — must have exactly n entries"),
            source_assignment: z
              .string()
              .min(1)
              .max(32768)
              .optional()
              .describe(
                "Optional: assignment for the SOURCE agent, delivered atomically within this call",
              ),
          });
    server.registerTool(
      "fork_agent",
      {
        description:
          "Fan an idle or eligible stopped worker into N parallel copies that resume its CLI session (reusing prompt cache). A stopped source is woken to capture its resumable session, even without source_assignment, and stays idle after capture. Each fork gets its own branch and assignment. Entries report spawned, waiting, or failed. Waiting commits the fork and assignment for automatic slot admission; its message explains capacity or a limit too small for the fork. Do not recreate waiting forks. Pass `source_assignment` to give the SOURCE a slice after every fork has copied its session. A separate `assign` can race session capture.",
        inputSchema: forkAgentInputSchema,
      },
      async (rawInput: {
        source_agent_id: string;
        n: number;
        assignments?: string[];
        assignment_paths?: string[];
        source_assignment?: string;
        source_assignment_path?: string;
      }) => {
        const input = {
          source_agent_id: rawInput.source_agent_id,
          n: rawInput.n,
          assignments: [
            ...requireInlineInput(
              rawInput.assignments,
              "assignment_paths" in rawInput ? rawInput.assignment_paths : undefined,
              "assignment_paths",
            ),
          ],
          source_assignment: optionalInlineInput(
            rawInput.source_assignment,
            "source_assignment_path" in rawInput ? rawInput.source_assignment_path : undefined,
            "source_assignment_path",
          ),
        };
        // Phased: the fork rows commit in a short fenced transaction before any
        // SpawnAgent, and the context-capture wait runs with no transaction
        // open. The runtime's ForkContextCaptured handler locks the runtime row,
        // so a fence held across that wait can never be released.
        return runPhasedMutationTool("fork_agent", input, async (rootDb, fence) => {
          const { failure, ...data } = await mcpForkAgent(rootDb, session, input, fence);
          return failure ? withMcpMeta(data, { failure }) : data;
        });
      },
    );

    const addWorkerInputSchema =
      session.source === "runtime"
        ? z
            .strictObject({
              role: z
                .string()
                .min(1)
                .describe("Role slug to instantiate, as shown by list_agents (e.g. dev)"),
              n: z.number().int().min(1).max(8).describe("Number of fresh worker instances to add"),
              assignments: z.array(z.string().min(1).max(32768)).min(1).max(8).optional(),
              assignment_paths: z.array(agentFilePathInputSchema).min(1).max(8).optional(),
            })
            .refine(
              (input) => hasExactlyOneInput(input.assignments, input.assignment_paths),
              "Exactly one of assignments or assignment_paths is required",
            )
        : z.strictObject({
            role: z
              .string()
              .min(1)
              .describe("Role slug to instantiate, as shown by list_agents (e.g. dev)"),
            n: z.number().int().min(1).max(8).describe("Number of fresh worker instances to add"),
            assignments: z
              .array(z.string().min(1).max(32768))
              .min(1)
              .max(8)
              .describe("Per-worker assignment texts — must have exactly n entries"),
          });
    server.registerTool(
      "add_worker",
      {
        description:
          "Add N new worker instances of a role, each with a CLEAN context (new session, no inherited conversation), its own branch and assignment. Never reuses or revives stopped agents; use assign, ask_agent, or fork_agent with a stopped source to recover one. Accepts workflow worker roles and non-validator worker roles already on this task, including user-added roles. Use this for self-contained work that does not need an existing agent's context; fork_agent inherits the source conversation. Role is selected by slug; other instances keep running. A spawned entry commits the row, assignment and durable spawn owner, dispatched after commit and retried by the sweeper if needed. A failed entry commits nothing for that worker; error says why.",
        inputSchema: addWorkerInputSchema,
      },
      async (rawInput: {
        role: string;
        n: number;
        assignments?: string[];
        assignment_paths?: string[];
      }) => {
        const input = {
          role: rawInput.role,
          n: rawInput.n,
          assignments: [
            ...requireInlineInput(
              rawInput.assignments,
              "assignment_paths" in rawInput ? rawInput.assignment_paths : undefined,
              "assignment_paths",
            ),
          ],
        };
        return runMutationTool("add_worker", input, async (db) => {
          const { failure, ...data } = await mcpAddWorker(db, session, input);
          return failure ? withMcpMeta(data, { failure }) : data;
        });
      },
    );
  }

  // Every coordinator gets this — a regular one picks a `workflow` for
  // `create_task`, the goalie picks one for `create_child`. Goal
  // Goal workflows are filtered out for both (`forGoal: false`). A regular
  // coordinator may create standard or collab tasks; a goalie may create only
  // standard code children, so its result is narrowed further below.
  server.registerTool(
    "list_workflows",
    {
      description:
        "List workflows available for task creation. Regular coordinators see standard and collab workflows; goalies see standard workflows only.",
      inputSchema: {},
    },
    async () =>
      runTool("list_workflows", {}, async () => {
        let rows = await resolveWorkflowList(db, session.projectId, false);
        if (session.isGoalie) rows = rows.filter((workflow) => !workflow.isCollabWorkflow);
        // Goalie: honor the goal's child-workflow allow-list. When the
        // goal restricts its children to a subset, only those are offerable here;
        // an unrestricted goal (no allow-list) sees every non-goal workflow.
        if (session.isGoalie && session.scopeTaskId !== null) {
          const goalRows = await db
            .select({
              projectId: tasks.projectId,
              workerAgentOverrides: tasks.workerAgentOverrides,
            })
            .from(tasks)
            .where(eq(tasks.id, session.scopeTaskId))
            .limit(1);
          const goal = goalRows[0];
          if (goal) {
            const policy = await resolveChildWorkflowPolicy(db, { ...goal, kind: "goal" });
            if (policy) rows = rows.filter((w) => policy.has(w.id));
          }
        }
        return withMcpMeta(
          {
            workflows: rows.map((w) => ({
              name: w.name,
              description: w.description,
              coordinator_role: w.coordinatorRole,
              worker_roles: w.workerRoles,
              is_collab_workflow: w.isCollabWorkflow,
            })),
          },
          {
            presentation: {
              workflowRows: rows.map((w) => ({
                workerMemberships: w.workerMemberships.map(({ name, isValidator }) => ({
                  name,
                  isValidator,
                })),
              })),
            },
          },
        );
      }),
  );
}
