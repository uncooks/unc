import { and, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  members,
  projects,
  projectGitRemotes as remotes,
  hardDeletionRequests as requests,
  projectWebhookRegistrations as attempts,
  projectHookCleanups as cleanups,
} from "@/server/db/schema";
import { lockRemoteCoverage, type RemoteRef } from "@/server/git/remote-connection";
import { registration } from "@/server/git/remote-lifecycle";
import { uncertainDelete, wakeDeletion } from "@/server/git/remote-hook-cleanup";
import { resolveRemoteHookCleanupWitness } from "@/server/git/remote-hook-dispatch";
import { remoteHookManualResolutionSchema } from "@/server/git/remote-hook-contracts";
import { protectedProcedure } from "@/server/trpc/init";
import type { Tx } from "@/server/task-state/tx";

const scope = z.object({ accountId: z.string(), projectId: z.string(), requestId: z.string() });
const key = scope.extend({ remoteId: z.string(), generation: z.uuid() });
const child = key.extend({ kind: z.literal("cleanup"), cleanupId: z.string() });
const evidence = remoteHookManualResolutionSchema.shape.evidence;
function stale(): never {
  throw new TRPCError({ code: "CONFLICT", message: "Refresh deletion status" });
}

async function authorize(tx: Tx, input: z.infer<typeof scope>, actor: string) {
  const { accountId, projectId, requestId } = input;
  const account = await lockRemoteCoverage(tx, accountId, { deletionOwned: true });
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, accountId), eq(members.userId, actor)))
    .for("share");
  if (member?.role !== "owner" && (account.deletionStartedAt || member?.role !== "admin"))
    throw new TRPCError({ code: "FORBIDDEN" });
  const [p] = await tx
    .select({ clock: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.accountId, accountId), eq(projects.id, projectId)))
    .for("no key update");
  const [request] = await tx
    .select()
    .from(requests)
    .where(and(eq(requests.id, requestId), eq(requests.accountId, accountId)))
    .for("no key update");
  if (
    !p ||
    !request ||
    (account.deletionStartedAt
      ? request.kind !== "account" || requestId !== accountId
      : !p.clock ||
        request.kind !== "project" ||
        request.projectId !== projectId ||
        requestId !== projectId)
  )
    stale();
}
const available = sql`(greatest(${cleanups.claimUntil},${cleanups.providerDispatchLeaseUntil})>clock_timestamp()) is not true`;
function cleanupScope(input: z.infer<typeof scope>) {
  return and(
    eq(cleanups.accountId, input.accountId),
    eq(cleanups.projectId, input.projectId),
    eq(cleanups.remoteProjectId, input.projectId),
    eq(cleanups.deletionRequestId, input.requestId),
    isNull(cleanups.completedAt),
    available,
  );
}
async function lockChild(tx: Tx, input: RemoteRef & z.infer<typeof child>) {
  const [remote] = await tx
    .select({ id: remotes.id })
    .from(remotes)
    .where(
      and(
        eq(remotes.accountId, input.accountId),
        eq(remotes.projectId, input.projectId),
        eq(remotes.id, input.remoteId),
      ),
    )
    .for("no key update");
  if (!remote) stale();
  const [row] = await tx
    .select({ cleanup: cleanups, uncertain: sql<boolean>`${uncertainDelete}` })
    .from(cleanups)
    .where(
      and(
        cleanupScope(input),
        eq(cleanups.id, input.cleanupId),
        eq(cleanups.remoteId, input.remoteId),
      ),
    )
    .for("update");
  if (!row || row.cleanup.manualBlock?.generation !== input.generation) stale();
  return { ...row.cleanup, uncertain: row.uncertain };
}

export const deletionHooks = {
  deletionHookStatus: protectedProcedure.input(scope).query(({ ctx, input }) =>
    ctx.db.transaction(async (tx) => {
      await authorize(tx, input, ctx.session.user.id);
      const rows = await tx
        .select({
          remoteId: cleanups.remoteId,
          cleanupId: cleanups.id,
          block: cleanups.manualBlock,
        })
        .from(cleanups)
        .where(cleanupScope(input));
      const registrations = await tx
        .select({
          remoteId: attempts.remoteId,
          attemptId: attempts.id,
          block: attempts.manualBlock,
        })
        .from(attempts)
        .where(
          and(
            eq(attempts.projectId, input.projectId),
            isNull(attempts.manualResolution),
            sql`${attempts.state} in ('unknown','failed') and (${attempts.providerDispatchLeaseUntil}>clock_timestamp()) is not true`,
          ),
        );
      return [...rows, ...registrations].filter((r) => r.remoteId && r.block);
    }),
  ),
  retryDeletionHook: protectedProcedure.input(child).mutation(({ ctx, input }) =>
    ctx.db.transaction(async (tx) => {
      await authorize(tx, input, ctx.session.user.id);
      const row = await lockChild(tx, input);
      if (
        row.manualBlock?.code === "callback_changed" ||
        row.retryLastError === "deletion_dispatch_unknown" ||
        (row.registrationId ? row.provider !== "gitlab" : row.uncertain)
      )
        stale();
      const witness = await resolveRemoteHookCleanupWitness(tx, row);
      if (
        !witness ||
        witness.integrationId !== row.credentialWitness?.integrationId ||
        witness.kind !== row.credentialWitness.kind
      )
        stale();
      await tx
        .update(cleanups)
        .set({
          credentialWitness: witness,
          manualBlock: null,
          claimToken: null,
          claimUntil: null,
          retryFirstFailedAt: null,
          retryAttempts: 0,
          retryGaveUpAt: null,
          retryLastError: null,
          retryNotBefore: null,
          dueAt: sql`clock_timestamp()`,
        })
        .where(eq(cleanups.id, row.id));
      await wakeDeletion(tx, input.requestId);
      return { queued: true };
    }),
  ),
  acknowledgeDeletionHook: protectedProcedure
    .input(
      z.discriminatedUnion("kind", [
        child.extend({ evidence }),
        key.extend({ kind: z.literal("registration"), attemptId: z.uuid(), evidence }),
      ]),
    )
    .mutation(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const actorUserId = ctx.session.user.id;
        await authorize(tx, input, actorUserId);
        if (input.kind === "cleanup") await lockChild(tx, input);
        if (!(await registration.acknowledgeInTransaction(tx, { ...input, actorUserId }))) stale();
        await wakeDeletion(tx, input.requestId);
        return { resolved: true };
      }),
    ),
};
