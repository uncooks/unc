import { and, asc, eq, inArray, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { mcpTaskVisibleSql } from "@/lib/manager-task-mcp-visibility";
import type { AppDb } from "@/server/db/client";
import { goalPrivateDocumentProposalsSql } from "@/server/db/goal-document-provenance";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import {
  members,
  projectLinks,
  projects,
  taskAttachments,
  taskChildAdmissions,
  taskHandoffs,
  tasks,
} from "@/server/db/schema";
import { parseCanonicalReadRef } from "@/server/engine/canonical-ref-owner";
import { collabDraftReadProject } from "@/server/engine/collab-drafts";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  resolveExactRefTarget,
  type ExactRefTarget,
  type RefAttachmentKey,
} from "@/server/engine/exact-ref-target";
import {
  hasGoalCreateHeadAuthority,
  resolveDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import {
  authorizeRecordedHandoff,
  HandoffRefusal,
  lockRecordedHandoffAuthority,
} from "@/server/engine/handoff-authority";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { Tx } from "@/server/task-state/tx";

export { resolveExactRefTarget, type ExactRefTarget, type RefAttachmentKey };

export type RefReader = Pick<ResolvedMcpSession, "accountId" | "taskId" | "projectId">;

export type RefReadBranch = "host" | "link" | "ownedChild" | "attachment";
export type RefReadAuthority = { target: ExactRefTarget } & (
  | { branch: Exclude<RefReadBranch, "attachment">; attachmentId?: never }
  | { branch: "attachment"; attachmentId: string }
);

export function refUnavailable(ref: string): McpToolError {
  return new McpToolError(`Ref not found: ${ref}`);
}

function keySql(key: RefAttachmentKey) {
  const t = taskAttachments;
  switch (key.kind) {
    case "document":
      return and(eq(t.kind, key.kind), eq(t.documentId, key.documentId));
    case "wireframe":
      return and(eq(t.kind, key.kind), eq(t.wireframeId, key.wireframeId));
    case "wireframeRevision":
      return and(eq(t.kind, key.kind), eq(t.wireframeRevisionId, key.wireframeRevisionId));
    case "task":
      return and(eq(t.kind, key.kind), eq(t.retentionSourceTaskId, key.retentionSourceTaskId));
    case "todo":
      return and(eq(t.kind, key.kind), eq(t.todoId, key.todoId));
    case "plan":
      return and(
        eq(t.kind, key.kind),
        eq(t.retentionSourceTaskId, key.retentionSourceTaskId),
        eq(t.planCycle, key.planCycle),
      );
    case "planRevision":
      return and(eq(t.kind, key.kind), eq(t.planId, key.planId));
    case "result":
      return and(eq(t.kind, key.kind), eq(t.resultId, key.resultId));
    case "resultAttempt":
      return and(eq(t.kind, key.kind), eq(t.resultAttemptId, key.resultAttemptId));
    case "resultItem":
      return and(eq(t.kind, key.kind), eq(t.resultItemId, key.resultItemId));
    case "validation":
      return and(eq(t.kind, key.kind), eq(t.validationId, key.validationId));
    case "validationFinding":
      return and(eq(t.kind, key.kind), eq(t.validationFindingId, key.validationFindingId));
    case "artifact":
      return and(eq(t.kind, key.kind), eq(t.artifactId, key.artifactId));
    case "observation":
      return and(eq(t.kind, key.kind), eq(t.observationId, key.observationId));
  }
}

/** Resolve permitted holders, including a verified goal owner. Deleted hosts grant nothing. */
export async function resolveRefAttachmentHolders(
  db: AppDb | Tx,
  reader: RefReader,
): Promise<string[]> {
  const [host] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(
      projects,
      and(eq(projects.id, tasks.projectId), eq(projects.accountId, reader.accountId)),
    )
    .where(
      and(
        eq(tasks.id, reader.taskId),
        eq(tasks.projectId, reader.projectId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!host) return [];
  const goal = await resolveDocumentGoalContext(db, host.id);
  return goal && goal.goalTaskId !== host.id ? [host.id, goal.goalTaskId] : [host.id];
}

function grantScopeSql(
  reader: RefReader,
  holderTaskIds: readonly string[],
  sourceProjectId: string | SQLWrapper,
) {
  const t = taskAttachments;
  return and(
    holderTaskIds.length ? inArray(t.taskId, holderTaskIds) : sql`false`,
    eq(t.taskProjectId, reader.projectId),
    eq(t.accountId, reader.accountId),
    sql`${t.sourceProjectId} = ${sourceProjectId}`,
    projectAccessSql(reader.projectId),
    projectAccessSql(sourceProjectId),
    activeTaskAttachmentSql(t),
  );
}

/** Pure predicate for a verified wireframe and revision, including source capability queries. */
export function wireframeRefAttachmentCoversSql(
  input: RefReader & {
    holderTaskIds: readonly string[];
    sourceProjectId: string | SQLWrapper;
    wireframeId: string | SQLWrapper;
    revisionId: string | SQLWrapper;
    requiredAttachmentId?: string;
  },
) {
  const t = taskAttachments;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${t}
    WHERE ${and(
      grantScopeSql(input, input.holderTaskIds, input.sourceProjectId),
      input.requiredAttachmentId ? eq(t.id, input.requiredAttachmentId) : undefined,
      sql`${t.wireframeId} = ${input.wireframeId}`,
      or(
        eq(t.kind, "wireframe"),
        and(eq(t.kind, "wireframeRevision"), sql`${t.wireframeRevisionId} = ${input.revisionId}`),
      ),
    )}
  )`;
}

export async function resolveCoveringRefAttachment(
  db: AppDb | Tx,
  reader: RefReader,
  target: ExactRefTarget,
  requiredAttachmentId?: string,
): Promise<{ id: string; taskId: string } | null> {
  const holderTaskIds = await resolveRefAttachmentHolders(db, reader);
  if (holderTaskIds.length === 0 || target.coveringKeys.length === 0) return null;
  const t = taskAttachments;
  const [grant] = await db
    .select({ id: t.id, taskId: t.taskId })
    .from(t)
    .where(
      and(
        grantScopeSql(reader, holderTaskIds, target.project.id),
        or(...target.coveringKeys.map(keySql)),
        requiredAttachmentId ? eq(t.id, requiredAttachmentId) : undefined,
      ),
    )
    .orderBy(sql`(${t.taskId} = ${reader.taskId}) DESC`, asc(t.id))
    .limit(1);
  return grant ?? null;
}

function isTaskFamily(target: ExactRefTarget): boolean {
  return target.coveringKeys.some((key) => key.kind === "task");
}

async function canReadOwnedChild(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  target: ExactRefTarget,
) {
  if (!isTaskFamily(target) || !target.ownerTaskId) return false;
  const [admission] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(taskChildAdmissions, eq(taskChildAdmissions.childTaskId, tasks.id))
    .where(
      and(
        eq(tasks.id, target.ownerTaskId),
        eq(tasks.projectId, target.project.id),
        eq(tasks.parentTaskId, session.taskId),
        eq(taskChildAdmissions.accountId, session.accountId),
        eq(taskChildAdmissions.parentTaskId, session.taskId),
        eq(taskChildAdmissions.parentTaskIdentity, session.taskId),
        eq(taskChildAdmissions.childTaskIdentity, tasks.id),
        eq(taskChildAdmissions.childNumber, tasks.number),
        eq(taskChildAdmissions.sourceProjectIdentity, session.projectId),
        eq(taskChildAdmissions.sourceProjectId, session.projectId),
        eq(taskChildAdmissions.targetProjectIdentity, target.project.id),
        eq(taskChildAdmissions.targetProjectId, target.project.id),
        isNull(taskChildAdmissions.tombstoneState),
        projectAccessSql(session.projectId),
        projectAccessSql(target.project.id),
      ),
    )
    .limit(1);
  if (admission) return true;
  if (target.ref.kind !== "task") return false;
  const draft = await collabDraftReadProject(db, session, target.ownerTaskId);
  return draft?.id === target.project.id;
}

async function hasWireframeParticipant(db: AppDb | Tx, wireframeId: string) {
  const t = taskAttachments;
  const [row] = await db
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        eq(t.wireframeId, wireframeId),
        eq(t.kind, "wireframe"),
        eq(t.wireframeRole, "participation"),
        activeTaskAttachmentSql(t),
      ),
    )
    .limit(1);
  return !!row;
}

type RefHandoffReader = Pick<ResolvedMcpSession, "accountId" | "source" | "taskId" | "userId">;

async function checkHandoffRefAuthority(
  tx: Tx,
  session: RefHandoffReader,
  ownerTaskId: string | null,
  prelock: boolean,
) {
  if (!ownerTaskId) return;
  const handoffs = await tx
    .select()
    .from(taskHandoffs)
    .where(
      and(
        eq(taskHandoffs.accountId, session.accountId),
        eq(taskHandoffs.targetTaskIdentity, ownerTaskId),
      ),
    )
    .orderBy(asc(taskHandoffs.id));
  for (const handoff of handoffs) {
    const selfRead = session.source === "runtime" && session.taskId === ownerTaskId;
    try {
      if (prelock) await lockRecordedHandoffAuthority(tx, handoff);
      else await authorizeRecordedHandoff(tx, handoff);
      if (
        !selfRead &&
        (!session.userId ||
          !(await isEligibleUncUser(tx, {
            accountId: session.accountId,
            projectId: handoff.sourceProjectIdentity,
            userId: session.userId,
          })))
      )
        throw new HandoffRefusal("principal_ineligible");
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      if (!selfRead) throw refUnavailable("Requested ref");
    }
  }
}

/** Signed source requests recheck the same live provenance as the original read. */
export function assertExactRefHandoffReadAccess(
  tx: Tx,
  session: RefHandoffReader,
  ownerTaskId: string | null,
): Promise<void> {
  return checkHandoffRefAuthority(tx, session, ownerTaskId, false);
}

/** Prefix for callers that acquire a task fence after preparing authority. */
export async function prelockExactRefHandoffAuthority(
  tx: Tx,
  session: ResolvedMcpSession,
  value: string,
): Promise<void> {
  const ref = parseCanonicalReadRef(value);
  const target = ref && (await resolveExactRefTarget(tx, session.accountId, ref));
  if (target) await checkHandoffRefAuthority(tx, session, target.ownerTaskId, true);
}

async function canReadProposal(tx: Tx, session: ResolvedMcpSession, target: ExactRefTarget) {
  if (!target.documentProposalId || target.coveringKeys[0]?.kind !== "document") return false;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Shared provenance SQL is a read-only recursive SELECT.
  const privateHeads = await tx.execute(
    goalPrivateDocumentProposalsSql({
      documentId: target.coveringKeys[0].documentId,
      proposalId: target.documentProposalId,
    }),
  );
  if (!privateHeads.rows.length) return true;
  const goal = await resolveDocumentGoalContext(tx, session.taskId);
  if (goal && privateHeads.rows.some((row) => row.goal_task_id === goal.goalTaskId)) return true;
  if (!hasManagerAuthority(session) || !session.userId) return false;
  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.organizationId, session.accountId), eq(members.userId, session.userId)))
    .limit(1);
  return !!member;
}

/** DB-only eligibility. Call again under the serving fence; do not authorize from a prepared snapshot. */
export async function assertRefReadableInTransaction(
  tx: AppDb | Tx,
  session: ResolvedMcpSession,
  value: string,
  expected?: RefReadAuthority,
): Promise<RefReadAuthority> {
  if ("$client" in tx) {
    return tx.transaction((inner) =>
      assertRefReadableInTransaction(inner, session, value, expected),
    );
  }
  const ref = parseCanonicalReadRef(value);
  const target = ref && (await resolveExactRefTarget(tx, session.accountId, ref));
  if (!target || !(await resolveRefAttachmentHolders(tx, session)).length)
    throw refUnavailable(value);
  if (expected && !sameRefIdentity(target, expected.target)) throw refUnavailable(value);

  if (isTaskFamily(target)) {
    const [visible] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, target.ownerTaskId ?? ""),
          eq(tasks.projectId, target.project.id),
          mcpTaskVisibleSql(session.taskId, tasks),
        ),
      )
      .limit(1);
    if (!visible) throw refUnavailable(value);
  }

  let branch: Exclude<RefReadBranch, "attachment"> | undefined;
  const document = target.coveringKeys[0]?.kind === "document";
  if (document) {
    if (target.ref.kind === "documentProposal") {
      if (!(await canReadProposal(tx, session, target))) throw refUnavailable(value);
    } else if (target.documentState !== "live") {
      const key = target.coveringKeys[0];
      if (
        target.ref.kind !== "document" ||
        key?.kind !== "document" ||
        target.documentState !== "reserved" ||
        !(await hasGoalCreateHeadAuthority(tx, session.taskId, {
          id: key.documentId,
          state: target.documentState,
        }))
      ) {
        throw refUnavailable(value);
      }
    }
  }

  if (target.project.id === session.projectId) branch = "host";
  else if (!document && !hasManagerAuthority(session)) {
    const [link] = await tx
      .select({ id: projectLinks.id })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.accountId, session.accountId),
          eq(projectLinks.sourceProjectId, session.projectId),
          eq(projectLinks.targetProjectId, target.project.id),
        ),
      )
      .limit(1);
    if (link) branch = "link";
    if (!branch && (await canReadOwnedChild(tx, session, target))) branch = "ownedChild";
  }

  if (
    branch &&
    target.key &&
    "wireframeId" in target.key &&
    !(await hasWireframeParticipant(tx, target.key.wireframeId))
  )
    branch = undefined;
  if (expected && branch !== expected.branch) {
    if (expected.branch !== "attachment") throw refUnavailable(value);
    branch = undefined;
  }
  if (branch) {
    await assertExactRefHandoffReadAccess(tx, session, target.ownerTaskId);
    return { target, branch };
  }
  const grant = await resolveCoveringRefAttachment(tx, session, target, expected?.attachmentId);
  if (!grant) throw refUnavailable(value);
  await assertExactRefHandoffReadAccess(tx, session, target.ownerTaskId);
  return { target, branch: "attachment", attachmentId: grant.id };
}

/** Compare address resolution, not just slug/sequence. A bare wireframe also freezes its head. */
export function sameRefIdentity(left: ExactRefTarget, right: ExactRefTarget): boolean {
  return (
    left.project.id === right.project.id &&
    left.ref.kind === right.ref.kind &&
    left.ownerTaskId === right.ownerTaskId &&
    JSON.stringify(left.key) === JSON.stringify(right.key) &&
    left.documentRevisionId === right.documentRevisionId &&
    left.documentProposalId === right.documentProposalId &&
    left.wireframeRevision?.id === right.wireframeRevision?.id
  );
}
