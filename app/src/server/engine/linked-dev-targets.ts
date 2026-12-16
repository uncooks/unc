import {
  mountedMetadataMode,
  projectRepositoryMetadata,
} from "@/server/git/project-repository-metadata";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectLinks, projects, tasks, workflows } from "@/server/db/schema";
import { resolveChildWorkflowPolicy } from "./goal-child-workflows";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { authorizeHandoffUse, HandoffRefusal, lockHandoffAuthority } from "./handoff-authority";

interface LinkedDevTarget {
  projectId: string;
  slug: string;
  defaultBranch: string | null;
  hasRepo: boolean;
  /** The session's own project; listed first and needs no link. */
  current: boolean;
  workflows: { id: string; name: string }[];
}
/** The session's own project, then every directly linked project the session may hand work to. */
export async function listLinkedDevTargets(
  db: AppDb,
  session: ResolvedMcpSession,
): Promise<LinkedDevTarget[]> {
  return db.transaction(async (tx) => {
    const own = await tx
      .select({
        projectId: projects.id,
        slug: projects.slug,
      })
      .from(projects)
      .where(and(eq(projects.id, session.projectId), eq(projects.accountId, session.accountId)))
      .limit(1);
    const linked = await tx
      .select({
        projectId: projects.id,
        slug: projects.slug,
      })
      .from(projectLinks)
      .innerJoin(
        projects,
        and(
          eq(projects.id, projectLinks.targetProjectId),
          eq(projects.accountId, projectLinks.accountId),
        ),
      )
      .where(
        and(
          eq(projectLinks.accountId, session.accountId),
          eq(projectLinks.sourceProjectId, session.projectId),
        ),
      )
      .orderBy(asc(projectLinks.targetProjectId));
    const prelocked: typeof linked = [];
    // Lock every edge/member before discovery takes the common source-task lock.
    for (const target of linked) {
      try {
        await lockHandoffAuthority(tx, {
          accountId: session.accountId,
          sourceProjectId: session.projectId,
          sourceTaskId: session.taskId,
          targetProjectId: target.projectId,
        });
        prelocked.push(target);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
      }
    }
    const eligible: typeof linked = [];
    for (const target of prelocked) {
      try {
        await authorizeHandoffUse(tx, {
          accountId: session.accountId,
          sourceProjectId: session.projectId,
          sourceTaskId: session.taskId,
          targetProjectId: target.projectId,
        });
        eligible.push(target);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
      }
    }
    const authorized = [
      ...own.map((target) => ({ ...target, current: true })),
      ...eligible
        .filter((target) => target.projectId !== session.projectId)
        .map((target) => ({ ...target, current: false })),
    ];
    const repositories = await projectRepositoryMetadata(
      tx,
      authorized.map((t) => t.projectId),
      mountedMetadataMode,
      { accountId: session.accountId },
    );
    const targets = authorized.flatMap((target) => {
      const repo = repositories.get(target.projectId);
      return repo
        ? [{ ...target, defaultBranch: repo.summary.defaultBranch, hasRepo: repo.hasRepository }]
        : [];
    });
    const active = targets.length
      ? await tx
          .select({
            id: workflows.id,
            projectId: workflows.projectId,
            name: workflows.name,
            isGoalWorkflow: workflows.isGoalWorkflow,
          })
          .from(workflows)
          .where(
            and(
              inArray(
                workflows.projectId,
                targets.map((t) => t.projectId),
              ),
              eq(workflows.isManagerWorkflow, false),
              eq(workflows.isCollabWorkflow, false),
              isNull(workflows.deletedAt),
            ),
          )
      : [];
    // A collab coordinator discovers its children's workflows here, so its
    // per-project allow-list narrows each target's list.
    const collab =
      session.childParent === "collab"
        ? (
            await tx
              .select({
                projectId: tasks.projectId,
                workerAgentOverrides: tasks.workerAgentOverrides,
              })
              .from(tasks)
              .where(eq(tasks.id, session.taskId))
              .limit(1)
          )[0]
        : undefined;
    // Sequential: one transaction is one connection.
    const listed: LinkedDevTarget[] = [];
    for (const target of targets) {
      const policy = collab
        ? await resolveChildWorkflowPolicy(tx, { ...collab, kind: "collab" }, target.projectId)
        : null;
      listed.push({
        projectId: target.projectId,
        slug: target.slug,
        defaultBranch: target.defaultBranch,
        hasRepo: target.hasRepo,
        current: target.current,
        workflows: active
          .filter(
            (w) =>
              w.projectId === target.projectId &&
              // A goal workflow needs Code, which needs a repository.
              (!w.isGoalWorkflow || target.hasRepo) &&
              (!policy || policy.has(w.id)),
          )
          .map((w) => ({ id: w.id, name: w.name })),
      });
    }
    return listed;
  });
}
