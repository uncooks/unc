import { PINNED_PR_PREFIX } from "@/server/engine/results/pinned-pr-key";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { forgeSelfOperations, gitPushRequests, integrationOutbox } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { forgePayloadSchema } from "../forge/contracts";
import { RoutingRetry } from "./settlement-errors";
import type { InboxOccurrence } from "./registry";

/** Call on a root connection, or in the transaction committed before dispatch. */
export async function recordForgeSelfOperation(
  db: AppDbOrTx,
  input: typeof forgeSelfOperations.$inferInsert,
) {
  await db.insert(forgeSelfOperations).values(input);
}

export const SELF_ACTIVITY_PUSH_WAIT_MS = 10 * 60 * 1000;

/** Provider identities are not evidence: only exact operations suppress human activity. */
export async function classifySelfActivity(
  tx: Tx,
  inbox: Pick<InboxOccurrence, "accountId" | "provider" | "receivedAt" | "payload">,
): Promise<boolean> {
  if (inbox.provider !== "github" && inbox.provider !== "gitlab") return false;
  const parsed = forgePayloadSchema.safeParse(inbox.payload);
  if (!parsed.success) return false;
  const payload = parsed.data;
  if (payload.kind === "comment") {
    const markers = [
      ...payload.body.matchAll(
        /<!-- unc:outbox:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}) -->/g,
      ),
    ]
      .map((m) => m[1])
      .filter((id): id is string => !!id);
    const rows = await tx
      .select()
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.accountId, inbox.accountId),
          or(
            eq(integrationOutbox.providerMessageId, payload.commentId),
            markers.length ? inArray(integrationOutbox.id, markers) : undefined,
          ),
        ),
      );
    return rows.some((row) => {
      const c = row.destination.coordinates;
      return (
        row.destination.provider === inbox.provider &&
        c.host === payload.repository.host &&
        c.repoId === payload.repository.id &&
        c.number === payload.target.number &&
        c.targetKind === payload.target.kind
      );
    });
  }
  let kind: "push" | "pr_open" | "pr_merge";
  let target: string;
  let sha: string | null;
  if (payload.kind === "push" && payload.branch && payload.headSha) {
    kind = "push";
    target = payload.branch;
    sha = payload.headSha;
  } else if (payload.kind === "pr" && !payload.reviewState) {
    if (
      (inbox.provider === "github" && payload.action === "opened") ||
      (inbox.provider === "gitlab" && payload.action === "open")
    ) {
      kind = "pr_open";
      target = payload.headBranch;
      sha = null;
    } else if (
      (inbox.provider === "github" && payload.action === "synchronize") ||
      (inbox.provider === "gitlab" && payload.action === "update" && payload.oldrev)
    ) {
      kind = "push";
      target = payload.headBranch;
      sha = payload.headSha;
    } else if (
      (inbox.provider === "github" && payload.action === "closed" && payload.merged) ||
      (inbox.provider === "gitlab" && payload.action === "merge")
    ) {
      kind = "pr_merge";
      target = String(payload.target.number);
      sha = payload.headSha;
    } else return false;
  } else return false;
  const scope = and(
    eq(forgeSelfOperations.accountId, inbox.accountId),
    eq(forgeSelfOperations.provider, inbox.provider),
    eq(forgeSelfOperations.host, payload.repository.host),
    eq(forgeSelfOperations.repoId, payload.repository.id),
    eq(forgeSelfOperations.kind, kind),
    eq(forgeSelfOperations.target, target),
  );
  const [match] = await tx
    .select({ id: forgeSelfOperations.id })
    .from(forgeSelfOperations)
    .leftJoin(gitPushRequests, eq(gitPushRequests.id, forgeSelfOperations.pushRequestId))
    .where(
      and(
        scope,
        sha === null ? undefined : eq(forgeSelfOperations.sha, sha),
        kind === "pr_open" && payload.kind === "pr"
          ? or(
              isNull(forgeSelfOperations.taskId),
              sql`(${forgeSelfOperations.dispatchedAt} > ${inbox.receivedAt}::timestamptz - interval '23 hours'
                AND ${forgeSelfOperations.prEvidence} IS NOT NULL
                AND coalesce(${forgeSelfOperations.prEvidence}->>'knownUnsent', 'false') <> 'true'
                AND ${forgeSelfOperations.sha} = ${payload.headSha}
                AND ${forgeSelfOperations.prEvidence}->>'baseBranch' = ${payload.baseBranch}
                AND (coalesce(${forgeSelfOperations.ownerKey},'') NOT LIKE ${PINNED_PR_PREFIX + "%"} OR (
                  ${forgeSelfOperations.prEvidence}->>'completedAt' IS NOT NULL
                  AND ${forgeSelfOperations.prEvidence}->'request'->>'number' = ${String(payload.target.number)}
                  AND ${forgeSelfOperations.prEvidence}->'request'->>'url' = ${payload.url}
                  AND ${forgeSelfOperations.prEvidence}->'request'->>'sourceRepositoryId' = ${payload.headRepository?.id ?? null}
                  AND ${forgeSelfOperations.prEvidence}->'request'->>'targetRepositoryId' = ${payload.repository.id}
                ))
                AND (${forgeSelfOperations.prEvidence}->'request' IS NULL
                  OR ${forgeSelfOperations.prEvidence}->'request'->>'number' = ${String(payload.target.number)}))`,
            )
          : undefined,
        kind === "push"
          ? or(isNull(forgeSelfOperations.pushRequestId), eq(gitPushRequests.state, "succeeded"))
          : undefined,
      ),
    )
    .limit(1);
  if (match) return true;
  if (kind === "push") {
    const [pending] = await tx
      .select({ id: forgeSelfOperations.id })
      .from(forgeSelfOperations)
      .innerJoin(gitPushRequests, eq(gitPushRequests.id, forgeSelfOperations.pushRequestId))
      .where(
        and(
          scope,
          isNull(forgeSelfOperations.sha),
          inArray(gitPushRequests.state, ["dispatching", "awaiting_result", "running"]),
        ),
      )
      .limit(1);
    if (
      pending &&
      (await dueWorkTime(tx)).getTime() - inbox.receivedAt.getTime() < SELF_ACTIVITY_PUSH_WAIT_MS
    )
      throw new RoutingRetry("self_activity_push_pending");
  }
  return false;
}
