import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure } from "@/server/trpc/init";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  projectHookCleanups as cleanups,
  projectWebhookRegistrations as attempts,
} from "@/server/db/schema";
import type { RemoteHookManualOwner } from "@/server/git/remote-hook-contracts";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
} from "@/server/engine/user-signals";
import { registration } from "@/server/git/remote-lifecycle";
import { recoverHookAttempt } from "@/server/git/remote-hook-cleanup";
import {
  registrationPending,
  RemoteHookRegistrationPendingError,
} from "@/server/git/remote-hook-registration";
import {
  canRetryRemoteHookCleanup,
  retryRemoteHookCleanupWithVerifiedRegistrar,
} from "@/server/git/remote-hook-jobs";
import { resolveRemoteHookCleanupWitness } from "@/server/git/remote-hook-dispatch";
import { remoteHookManualResolutionSchema } from "@/server/git/remote-hook-contracts";
import {
  frozenRemoteHookSelection,
  lockRemoteCoverage,
  type RemoteRef,
} from "@/server/git/remote-connection";
import { lockRemoteSettings, stale } from "@/server/git/remote-settings-lock";
import { lockRemoteActor, canRecover } from "@/server/git/setup-actor";
import { remoteForgeAutomationRefInput as ref } from "@/server/integrations/forge/automation";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";

const write = ref.extend({ version: z.string().length(64) });
const manual = write.extend({
  generation: z.uuid(),
  owner: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("registration"), attemptId: z.uuid() }),
    z.strictObject({ kind: z.literal("cleanup"), cleanupId: z.string().min(1).max(1024) }),
  ]),
});

async function authorize(tx: Tx, input: RemoteRef & { version?: string }, userId: string) {
  const actor = await lockRemoteActor(tx, input.accountId, userId);
  const admin = canRecover(actor.role);
  if (input.version && !admin) throw new TRPCError({ code: "FORBIDDEN" });
  const settings = await lockRemoteSettings(tx, input, input.version);
  const row = settings.rows.find((r) => r.id === input.remoteId);
  if (!row || settings.project.gitUpgrade || (row.state !== "attached" && row.state !== "retiring"))
    stale();
  return { row, admin, memberId: actor.id, version: settings.version };
}

/** Admin-only, frozen recovery coordinates. Never return the witness or callback. */
export async function recoveryCoordinates(
  tx: Tx,
  ref: RemoteRef,
  owner: RemoteHookManualOwner,
  generation: string,
) {
  // Use database time, never the browser clock, to decide whether a lease is live.
  const future = (until: SQL): SQL<Date | null> =>
    sql`case when ${until} > clock_timestamp() then ${until} end`.mapWith(
      cleanups.providerDispatchLeaseUntil,
    );
  const cleanupUntil = sql`greatest(${cleanups.claimUntil}, ${cleanups.providerDispatchLeaseUntil})`;
  const attemptUntil = sql`coalesce(${attempts.providerDispatchLeaseUntil}, ${attempts.createdAt} + interval '180 seconds')`;
  const [row] =
    owner.kind === "registration"
      ? await tx
          .select({
            notBefore: future(sql`${attempts.providerDispatchLeaseUntil}`),
            retryAfter: future(attemptUntil),
            retryable: sql<boolean>`${attempts.purpose} = 'register' and ${attempts.state} <> 'retired'`,
            resolvable: sql<boolean>`${attempts.state} in ('unknown', 'failed')`,
            provider: attempts.provider,
            repo: attempts.repoUrl,
            id: attempts.forgeRepoId,
            witness: attempts.credentialWitness,
            hook: attempts.webhookId,
            marker: attempts.id,
            block: attempts.manualBlock,
            resolution: attempts.manualResolution,
          })
          .from(attempts)
          .where(
            and(
              eq(attempts.id, owner.attemptId),
              eq(attempts.projectId, ref.projectId),
              eq(attempts.remoteId, ref.remoteId),
            ),
          )
      : await tx
          .select({
            notBefore: future(cleanupUntil),
            retryAfter: sql<null>`null`,
            retryable: sql<boolean>`true`,
            resolvable: sql<boolean>`${cleanups.outcome} is null or ${cleanups.outcome} = 'gave_up'`,
            provider: cleanups.provider,
            repo: cleanups.repoUrl,
            id: cleanups.forgeRepoId,
            witness: cleanups.credentialWitness,
            hook: cleanups.hookId,
            marker: cleanups.registrationId,
            block: cleanups.manualBlock,
            resolution: cleanups.manualResolution,
          })
          .from(cleanups)
          .where(
            and(
              eq(cleanups.id, owner.cleanupId),
              eq(cleanups.accountId, ref.accountId),
              eq(cleanups.remoteProjectId, ref.projectId),
              eq(cleanups.remoteId, ref.remoteId),
            ),
          );
  if (!row || row.block?.generation !== generation || row.resolution) return null;
  const url = URL.parse(row.repo);
  if (!row.witness || !row.id || !url?.host) return null;
  const hookId = owner.kind === "cleanup" && row.marker ? null : row.hook;
  const marker = row.provider === "gitlab" ? row.marker : null;
  const hasProofTarget = !!(hookId ?? marker);
  const retryable = row.block.code === "credential_unavailable" && row.retryable;
  const canRetry =
    hasProofTarget &&
    retryable &&
    !row.notBefore &&
    !row.retryAfter &&
    (owner.kind === "cleanup"
      ? await canRetryRemoteHookCleanup(
          tx,
          ref,
          { cleanupId: owner.cleanupId, expectedManualGeneration: generation },
          resolveRemoteHookCleanupWitness,
        )
      : !!(await frozenRemoteHookSelection(
          tx,
          {
            accountId: ref.accountId,
            projectId: ref.projectId,
            remoteId: ref.remoteId,
            provider: row.provider,
            origin: url.origin,
            repoUrl: row.repo,
            forgeRepoId: row.id,
          },
          row.witness,
          ref.projectId,
          false,
        )));
  return {
    canRetry,
    canAcknowledge: hasProofTarget && row.resolvable && !row.notBefore,
    notBefore: row.notBefore ?? (retryable ? row.retryAfter : null),
    provider: row.provider,
    host: url.host,
    repositoryId: row.id,
    registrar: row.witness.kind,
    integrationId: row.witness.integrationId,
    hookId,
    marker,
  };
}

export const hookProcedures = {
  hookStatus: protectedProcedure.input(ref).query(({ ctx, input }) =>
    ctx.db.transaction(
      async (tx) => {
        const { admin, row, version } = await authorize(tx, input, ctx.session.user.id);
        const status = await registration.status(tx, input);
        const pending = await registrationPending(tx, input);
        return {
          version,
          canManage: admin,
          registrationPending: pending,
          recovery:
            admin && status.manualBlock
              ? await recoveryCoordinates(
                  tx,
                  input,
                  status.manualBlock.owner,
                  status.manualBlock.generation,
                )
              : null,
          isSet: status.isSet,
          source: status.source,
          authentication: status.authentication ?? null,
          registrarKind: status.registrar?.kind ?? null,
          replacementPending: status.replacementPending,
          failure: status.setupFailure?.code ?? null,
          manualBlock: admin ? status.manualBlock : null,
          canRegister:
            admin &&
            row.state === "attached" &&
            row.repositoryConflictRevision === null &&
            status.source !== "github_app" &&
            !pending &&
            !status.manualBlock,
        };
      },
      { isolationLevel: "repeatable read" },
    ),
  ),
  registerHook: protectedProcedure.input(write).mutation(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const { memberId, version, row, recovered } = await ctx.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, input.accountId);
      const actor = await authorize(tx, input, userId);
      if (actor.row.state !== "attached" || actor.row.repositoryConflictRevision !== null) stale();
      return { ...actor, recovered: await recoverHookAttempt(tx, actor.row) };
    });
    if (recovered) {
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);
      await publishProjectChanged(ctx.db, row.projectId);
      return { outcome: "pending" as const };
    }
    try {
      return {
        outcome: await registration.register(
          ctx.db,
          ref.parse({
            accountId: input.accountId,
            projectId: input.projectId,
            remoteId: input.remoteId,
          }),
          undefined,
          { userId, memberId, version },
        ),
      };
    } catch (error) {
      if (error instanceof RemoteHookRegistrationPendingError)
        return { outcome: "pending" as const, notBefore: error.notBefore };
      if (error instanceof Error && isRuntimeAbsentError(error))
        return { outcome: "runtime_required" as const };
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Hook setup could not finish. Refresh repository settings.",
      });
    } finally {
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);
      await publishProjectChanged(ctx.db, input.projectId);
    }
  }),
  retryHook: protectedProcedure.input(manual).mutation(async ({ ctx, input }) => {
    await ctx.db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, input.accountId);
      const { row } = await authorize(tx, input, ctx.session.user.id);
      const { owner, generation } = input;
      const ok =
        owner.kind === "registration"
          ? await recoverHookAttempt(tx, row, { attemptId: owner.attemptId, generation })
          : await retryRemoteHookCleanupWithVerifiedRegistrar(
              tx,
              input,
              { cleanupId: owner.cleanupId, expectedManualGeneration: generation },
              resolveRemoteHookCleanupWitness,
            );
      if (!ok) stale();
    });
    await publishNoticesToConnectedMembers(ctx.db, input.accountId);
    await publishProjectChanged(ctx.db, input.projectId);
    return { queued: true };
  }),
  acknowledgeHook: protectedProcedure
    .input(manual.extend({ evidence: remoteHookManualResolutionSchema.shape.evidence }))
    .mutation(async ({ ctx, input }) => {
      const actorUserId = ctx.session.user.id;
      await ctx.db.transaction(async (tx) => {
        await authorize(tx, input, actorUserId);
        if (
          !(await registration.acknowledgeInTransaction(tx, {
            ...input,
            ...input.owner,
            actorUserId,
          }))
        )
          stale();
      });
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);
      await publishProjectChanged(ctx.db, input.projectId);
      return { resolved: true };
    }),
};
