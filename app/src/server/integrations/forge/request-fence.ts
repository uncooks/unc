import { runtimeLeaseDeadlineSql, runtimeSessionLiveSql } from "@/server/runtime/connection-lease";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import { isDeepStrictEqual } from "node:util";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  tasks,
} from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import type { RemoteAnchor } from "@/server/git/remote-connection";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { lockedCiTask, type StructuralCiOwner } from "./ci-pinned-owners";
import { REQUEST_KEY } from "./machine-inbox";

// A request poll has no offline provider transition. Obsolete bindings
// retire separately, even in an account with no usable runtime.
export function requestRuntimeReady(account: SQL, provider: SQL) {
  const required = sql.join(
    PINNED_GITLAB_CI.map((c) => sql`${c}`),
    sql`,`,
  );
  return sql<boolean>`(select true from runtimes poll_rt
    where poll_rt.account_id=${account} and poll_rt.status='connected' and coalesce(poll_rt.connection_lease_at,'-infinity'::timestamptz) > ${runtimeLeaseDeadlineSql(sql`statement_timestamp()`)}
    and ${runtimeSessionLiveSql({ alias: "poll_rt", now: sql`statement_timestamp()` })}
    and (${provider}<>'gitlab' or poll_rt.capabilities @> array[${required}]::text[]) order by poll_rt.account_id limit 1) is true`;
}

export const requestSchema = z.strictObject({
  taskId: z.string(),
  remoteId: z.string(),
  projectId: z.string(),
  repoId: z.string(),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  number: z.number().int().positive(),
  requestId: z.string().min(1),
  url: z.url(),
  branch: z.string().min(1),
  base: z.string().min(1),
  artifactId: z.string().nullable(),
  designationId: z.string().nullable(),
});
export type RequestProof = z.infer<typeof requestSchema>;
export const requestFenceSchema = z.strictObject({
  request: requestSchema,
  deliveryId: z.uuid(),
  token: z.string(),
});
export type RequestFence = z.infer<typeof requestFenceSchema>;

export function requestsFor(owner: StructuralCiOwner, sha: string, base: string | null) {
  const { pin, taskId } = owner;
  const common = {
    taskId,
    remoteId: pin.remoteId,
    projectId: pin.projectId,
    repoId: pin.forgeRepoId,
    sha,
    base,
  };
  const d = owner.attempt?.designation;
  const candidates: object[] = owner.prs.map((a) => ({
    ...common,
    artifactId: a.id,
    designationId: owner.attempt?.pr?.id === a.id ? (d?.id ?? null) : null,
    number: a.prNumber,
    requestId: a.refData.providerId,
    url: a.prUrl,
    branch: a.refData.headBranch,
  }));
  if (owner.linked && d?.baseBranch === base)
    candidates.push({
      ...common,
      artifactId: null,
      designationId: d.id,
      number: d.providerPullRequestNumber,
      requestId: d.providerPullRequestId,
      url: d.providerPullRequestUrl,
      branch: d.headBranch,
    });
  return candidates.flatMap((r) => requestSchema.safeParse(r).data ?? []);
}

export async function assertRequest(tx: Tx, anchor: RemoteAnchor | undefined, fence: RequestFence) {
  const { request: r } = fence;
  const owner = await lockedCiTask(tx, r.taskId, r.sha);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, r.taskId));
  if (
    !owner ||
    !task ||
    (anchor && !isDeepStrictEqual(anchor, owner.pin)) ||
    !requestsFor(owner, r.sha, task.baseBranch).some((v) => isDeepStrictEqual(v, r))
  )
    throw new CoverageChangedError();
  const [row] = await tx
    .select({ work, inbox })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(work.id, fence.deliveryId),
        eq(work.claimToken, fence.token),
        eq(inbox.connectionKey, REQUEST_KEY),
        liveRequestOwnerSql(sql`${inbox}`),
      ),
    )
    .for("update", { noWait: true });
  if (
    row?.work.status !== "pending" ||
    !row.work.claimUntil ||
    row.work.claimUntil <= (await dueWorkTime(tx)) ||
    !isDeepStrictEqual(row.inbox.payload, r)
  )
    throw new CoverageChangedError();
  return { owner, task, row };
}
