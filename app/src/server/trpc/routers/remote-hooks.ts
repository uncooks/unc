import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure } from "@/server/trpc/init";
import type { Tx } from "@/server/task-state/tx";
import {
  publishNoticesToConnectedMembers,
  publishProjectChanged,
} from "@/server/engine/user-signals";
import { remoteLifecycle } from "@/server/git/remote-lifecycle";
import { recoverHookAttempt } from "@/server/git/remote-hook-cleanup";
import {
  registrationState,
  RemoteHookRegistrationPendingError,
} from "@/server/git/remote-hook-registration";
import { lockRemoteCoverage, type RemoteRef } from "@/server/git/remote-connection";
import { lockRemoteSettings, stale } from "@/server/git/remote-settings-lock";
import { lockRemoteActor, canRecover } from "@/server/git/setup-actor";
import { remoteForgeAutomationRefInput as ref } from "@/server/integrations/forge/automation-input";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { withDbRetry } from "@/server/db/retry";

const write = ref.extend({ version: z.string().length(64) });
async function authorize(tx: Tx, input: RemoteRef & { version?: string }, userId: string) {
  const actor = await lockRemoteActor(tx, input.accountId, userId);
  const admin = canRecover(actor.role);
  if (input.version && !admin) throw new TRPCError({ code: "FORBIDDEN" });
  const settings = await lockRemoteSettings(tx, input, input.version);
  const row = settings.rows.find((r) => r.id === input.remoteId);
  if (!row || (row.state !== "attached" && row.state !== "retiring")) stale();
  return { row, admin, memberId: actor.id, version: settings.version };
}

export const hookProcedures = {
  hookStatus: protectedProcedure.input(ref).query(({ ctx, input }) =>
    ctx.db.transaction(
      async (tx) => {
        const { admin, row, version } = await authorize(tx, input, ctx.session.user.id);
        const status = await remoteLifecycle().registration.status(tx, input);
        const state = await registrationState(tx, input);
        return {
          version,
          canManage: admin,
          registrationPending: state === "pending",
          ...(state === "failed" ? { registrationFailed: true } : {}),
          isSet: status.isSet,
          source: status.source,
          authentication: status.authentication ?? null,
          registrarKind: status.registrar?.kind ?? null,
          replacementPending: status.replacementPending,
          failure: status.setupFailure?.code ?? null,
          canRegister:
            admin &&
            row.state === "attached" &&
            row.repositoryConflictRevision === null &&
            status.source !== "github_app" &&
            !state,
        };
      },
      { isolationLevel: "repeatable read" },
    ),
  ),
  registerHook: protectedProcedure.input(write).mutation(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const checkSettings = () =>
      ctx.db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, input.accountId);
        const actor = await authorize(tx, input, userId);
        if (actor.row.state !== "attached" || actor.row.repositoryConflictRevision !== null)
          stale();
        return { ...actor, recovered: await recoverHookAttempt(tx, actor.row) };
      });
    const { memberId, version, row, recovered } = await withDbRetry(checkSettings, {
      extraRetryableCodes: new Set(["55P03"]),
    });
    if (recovered) {
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);
      await publishProjectChanged(ctx.db, row.projectId);
      return { outcome: "pending" as const };
    }
    try {
      return {
        outcome: await remoteLifecycle().registration.register(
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
};
