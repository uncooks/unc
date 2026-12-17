import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { visibleIntegrationProvider } from "@/server/integrations/visible-provider";
import {
  externalMutationTransaction,
  lockExternalCauseMutation,
} from "@/server/external-failure/mutation-fence";
import { z } from "zod";
import { and, eq, inArray, isNotNull, sql, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  accountIntegrations,
  externalFailureCauses as causes,
  externalFailureBlockedWork as links,
} from "@/server/db/schema";
import { protectedProcedure, requireActiveOrganizationId, router } from "../init";
import { assertAdminOfAccount, assertMemberOfAccount, getProjectForUser } from "../access";
import { clearExternalFailureCauses } from "@/server/external-failure/cause";
import { externalFailureGroups, publicExternalFailure } from "@/server/external-failure/surfacing";

export const externalFailureRouter = router({
  listForProject: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const membership = await assertMemberOfAccount(
        ctx.db,
        ctx.session.user.id,
        project.accountId,
      );
      const summaries = async (db: AppDbOrTx, pinned?: string[]) => {
        const rows = await db
          .select()
          .from(causes)
          .where(
            and(
              eq(causes.accountId, project.accountId),
              inArray(causes.system, ["github", "gitlab", "git"]),
              or(
                pinned?.length ? inArray(causes.id, pinned) : undefined,
                and(
                  pinned
                    ? sql`not exists(select 1 from ${links} where ${links.causeId}=${causes.id} and ${links.workKind}='forge_ci_head_states')`
                    : undefined,
                  sql`(${causes.projectId} = ${input.projectId} OR EXISTS (SELECT 1 FROM ${links} WHERE ${links.causeId} = ${causes.id} AND ${links.projectId} = ${input.projectId}))`,
                ),
              ),
              isNotNull(causes.blockedAt),
            ),
          );
        return rows.map(publicExternalFailure);
      };
      // Retry can atomically replace a blocked credential between eligibility
      // and the public read. Both queries must see the same linked cause.
      const failures = taskRepositoryExecutionEnabled()
        ? await ctx.db.transaction(
            async (tx) => {
              const { pinnedProjectCauses } =
                await import("@/server/integrations/forge/ci-pinned-links");
              return summaries(
                tx,
                await pinnedProjectCauses(tx, project.accountId, input.projectId),
              );
            },
            { isolationLevel: "repeatable read", accessMode: "read only" },
          )
        : await summaries(ctx.db);
      return {
        canRetry: ["admin", "owner"].includes(membership.role),
        failures,
      };
    }),
  listForIntegration: protectedProcedure
    .input(z.object({ integrationId: z.string() }))
    .query(async ({ ctx, input }) => {
      const accountId = requireActiveOrganizationId(ctx.session);
      const membership = await assertMemberOfAccount(ctx.db, ctx.session.user.id, accountId);
      const [integration] = await ctx.db
        .select()
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, input.integrationId),
            visibleIntegrationProvider(),
            eq(accountIntegrations.accountId, accountId),
          ),
        );
      if (!integration) throw new TRPCError({ code: "NOT_FOUND" });
      const rows = await ctx.db
        .select()
        .from(causes)
        .where(
          and(
            eq(causes.accountId, accountId),
            eq(causes.integrationId, input.integrationId),
            isNotNull(causes.blockedAt),
          ),
        );
      return {
        canRetry: ["admin", "owner"].includes(membership.role),
        failures: rows.map(publicExternalFailure),
      };
    }),
  retry: protectedProcedure
    .input(
      z.union([
        z.object({ causeId: z.string() }).strict(),
        z.object({ noticeKey: z.string() }).strict(),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const accountId = requireActiveOrganizationId(ctx.session);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, accountId);
      const ids =
        "causeId" in input
          ? [input.causeId]
          : (await externalFailureGroups(ctx.db, accountId, ctx.session.user.id)).find(
              (group) => group.key === input.noticeKey,
            )?.causeIds;
      if (!ids?.length) throw new TRPCError({ code: "NOT_FOUND" });
      await externalMutationTransaction(ctx.db, async (tx) => {
        await lockExternalCauseMutation(tx, accountId);
        for (const id of [...ids].sort()) {
          const [cause] = await tx
            .select()
            .from(causes)
            .where(and(eq(causes.id, id), eq(causes.accountId, accountId)))
            .for("update");
          if (!cause) throw new TRPCError({ code: "NOT_FOUND" });
          await clearExternalFailureCauses(tx, { accountId, causeId: id }, "admin_retry");
        }
      });
      return { ok: true };
    }),
});
